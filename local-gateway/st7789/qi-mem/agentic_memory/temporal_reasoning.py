"""基于时间旁路证据执行少量可审计的确定性时间计算。"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from datetime import date
import re
from typing import Any, Dict, Iterable, Mapping, Optional


@dataclass(frozen=True)
class TemporalDerivation:
    """时间计算结果；只在问题与证据均无歧义时提供直接答案。"""

    status: str
    kind: str
    unit: Optional[str] = None
    reference_date: Optional[str] = None
    event_date: Optional[str] = None
    delta_days: Optional[int] = None
    source_memory_id: Optional[str] = None
    start_event_date: Optional[str] = None
    end_event_date: Optional[str] = None
    start_source_memory_id: Optional[str] = None
    end_source_memory_id: Optional[str] = None
    start_time_basis: Optional[str] = None
    end_time_basis: Optional[str] = None
    time_basis: Optional[str] = None
    answer: Optional[str] = None
    reason: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


def _parse_day(value: Any) -> Optional[date]:
    """基础设施：从 ISO 或 LongMemEval 时间字符串中读取日历日期。"""

    match = re.search(r"(?<!\d)(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?!\d)", str(value or ""))
    if not match:
        return None
    try:
        return date(int(match.group(1)), int(match.group(2)), int(match.group(3)))
    except ValueError:
        return None


def _elapsed_ago_unit(question: str) -> tuple[Optional[str], str]:
    """识别明确的“距离提问时点多少天/周/月/年前”意图。"""

    english = re.search(r"\bhow\s+many\s+(days?|weeks?|months?|years?)\s+ago\b", question, re.I)
    if english:
        token = english.group(1).casefold()
        unit = "day" if token.startswith("day") else "week" if token.startswith("week") else "month" if token.startswith("month") else "year"
        return unit, "english"
    chinese = re.search(r"(?:多少|几)\s*(天|周|星期|个月|月|年)\s*前", question)
    if chinese:
        token = chinese.group(1)
        unit = "day" if token == "天" else "week" if token in {"周", "星期"} else "month" if token in {"个月", "月"} else "year"
        return unit, "chinese"
    return None, "unknown"


def _exact_quantity(unit: str, event_day: date, reference_day: date) -> tuple[Optional[int], int]:
    """只返回无需近似或日历假设的整数结果。"""

    delta_days = (reference_day - event_day).days
    if delta_days < 0:
        return None, delta_days
    if unit == "day":
        return delta_days, delta_days
    if unit == "week":
        return (delta_days // 7 if delta_days % 7 == 0 else None), delta_days
    months = (reference_day.year - event_day.year) * 12 + reference_day.month - event_day.month
    if unit == "month" and reference_day.day == event_day.day:
        return months, delta_days
    if unit == "year" and reference_day.month == event_day.month and reference_day.day == event_day.day:
        return reference_day.year - event_day.year, delta_days
    return None, delta_days


_EN_WORD = re.compile(r"[a-zA-Z]+|[0-9]+")
_HAN_WORD = re.compile(r"[\u3400-\u9fff]+")
_EVENT_STOPWORDS = {
    "a", "an", "and", "at", "be", "by", "day", "did", "do", "for", "from",
    "had", "has", "have", "i", "in", "is", "it", "my", "of", "on", "the",
    "to", "was", "were", "when", "with", "的", "我", "了", "在", "把", "和",
}


def _event_terms(text: str) -> set[str]:
    """基础设施：用保守的词面匹配核验问题事件是否对应最终证据。"""

    terms: set[str] = set()
    for word in _EN_WORD.findall(text.casefold()):
        if word in _EVENT_STOPWORDS or len(word) < 3:
            continue
        terms.add(word)
        if word.endswith("ing") and len(word) > 5:
            terms.add(word[:-3])
        elif word.endswith("ed") and len(word) > 4:
            terms.add(word[:-2])
        elif word.endswith("s") and len(word) > 4:
            terms.add(word[:-1])
    for run in _HAN_WORD.findall(text):
        terms.update(run[i:i + 2] for i in range(len(run) - 1))
    return terms


def _between_event_clauses(question: str) -> Optional[tuple[str, str, str, str]]:
    """基础设施：仅识别明确要求比较两个事件的日期间隔问题。"""

    english_unit = re.search(r"\bhow\s+many\s+(days?|weeks?|months?|years?)\b", question, re.I)
    if english_unit and not re.search(r"\bago\b", question, re.I):
        token = english_unit.group(1).casefold()
        unit = "day" if token.startswith("day") else "week" if token.startswith("week") else "month" if token.startswith("month") else "year"
        patterns = (
            r"\bbetween\s+(?:the\s+day\s+)?(.+?)\s+and\s+(?:the\s+day\s+)?(.+?)[?.!]*$",
            r"\bsince\s+(.+?)\s+when\s+(.+?)[?.!]*$",
        )
        for pattern in patterns:
            match = re.search(pattern, question, re.I)
            if match:
                return unit, "english", match.group(1), match.group(2)
    chinese_unit = re.search(r"(?:多少|几)\s*(天|周|星期|个月|月|年)", question)
    if chinese_unit and "前" not in question:
        match = re.search(r"从(.+?)到(.+?)(?:相隔|间隔|经过|过去|过了)(?:了)?\s*(?:多少|几)", question)
        if match:
            token = chinese_unit.group(1)
            unit = "day" if token == "天" else "week" if token in {"周", "星期"} else "month" if token in {"个月", "月"} else "year"
            return unit, "chinese", match.group(1), match.group(2)
    return None


_ACTION_PATTERNS = {
    "visit": (r"\b(?:visit(?:ed)?|tour(?:ed)?|attend(?:ed)?|went\s+to|got\s+back\s+from|came\s+back\s+from|returned\s+from)\b", r"参观|参加|去过|回来"),
    "receive": (r"\breceiv(?:e|ed)\b", r"收到"),
    "plant": (r"\bplant(?:ed)?\b", r"种下|种了"),
    "photograph": (r"\bphotograph(?:ed)?\b|\btook\s+(?:a\s+)?(?:photo|picture)\b", r"拍照|拍了"),
    "join": (r"\bjoin(?:ed)?\b", r"加入"),
    "start": (r"\b(?:start(?:ed)?|began|subscrib(?:e|ed)|signed\s+up|activat(?:e|ed))\b", r"开始|开通|启用|订阅"),
    "stop": (r"\b(?:stop(?:ped)?|quit|cancel(?:led|ed)?|unsubscrib(?:e|ed)|terminat(?:e|ed))\b", r"取消|停止|退订|终止"),
}
_ACTION_TERMS = {
    "visit", "visited", "tour", "toured", "attend", "attended", "exhibit",
    "receive", "received", "receiv", "plant", "planted", "photograph", "photographed",
    "photo", "picture", "join", "joined", "start", "started", "subscribe",
    "subscribed", "stop", "stopped", "cancel", "cancelled", "canceled", "cancell",
    "参观", "参加", "收到", "开始", "取消", "停止", "加入",
}


def _strict_day(value: Any) -> Optional[date]:
    """基础设施：事件字段只能是完整 ISO 日历日期。"""

    if not isinstance(value, str):
        return None
    try:
        return date.fromisoformat(value)
    except ValueError:
        return None


def _dated_event(row: Mapping[str, Any], expected_transition: Optional[str] = None) -> Optional[date]:
    """基础设施：只消费最终入选 Atom 的有效 v2 单点事件时间。"""

    record = row.get("temporal_record")
    if not isinstance(record, Mapping) or record.get("schema_version") != 2 or record.get("validation_status") != "valid":
        return None
    atom_id = str(row.get("memory_id") or row.get("id") or "")
    if not atom_id or record.get("atom_id") != atom_id:
        return None
    if record.get("source_turn_role") != "user" or row.get("source_turn_role") != "user":
        return None
    if record.get("source_turn_index") != row.get("source_turn_index"):
        return None
    event, time_data = record.get("event"), record.get("time")
    if not isinstance(event, Mapping) or not isinstance(time_data, Mapping):
        return None
    if str(event.get("subject") or "").casefold() not in {"user", "the user", "用户", "我"}:
        return None
    if event.get("assertion") != "completed" or time_data.get("interval") is not None:
        return None
    transition = event.get("state_transition")
    if expected_transition in {"start", "stop"}:
        if transition != expected_transition:
            return None
    elif transition not in {"none", None}:
        return None
    if time_data.get("precision") != "day" or time_data.get("basis") not in {
        "explicit_date", "relative_expression", "observed_fallback",
    }:
        return None
    return _strict_day(time_data.get("event_time"))


def _event_time_basis(row: Mapping[str, Any]) -> str:
    """基础设施：原样返回同一 Atom 的 v2 时间依据。"""

    record = row.get("temporal_record") or {}
    basis = (record.get("time") or {}).get("basis")
    return str(basis) if basis in {"explicit_date", "relative_expression", "observed_fallback"} else "unknown"


def _query_action(clause: str) -> Optional[str]:
    """基础设施：只识别当前可核验的动作或状态方向。"""

    matches = [action for action, patterns in _ACTION_PATTERNS.items()
               if any(re.search(pattern, clause, re.I) for pattern in patterns)]
    if not matches and re.search(r"\bexhibit\b|展览", clause, re.I):
        return "visit"  # 双事件问句后半句可省略“参观”。
    return matches[0] if len(matches) == 1 else None


def _object_terms(text: str) -> set[str]:
    """基础设施：从词法候选中分离可核验的事件对象。"""

    return _event_terms(text) - _ACTION_TERMS - {"day", "days", "guided", "just", "today", "yesterday", "got", "back"}


def _unique_event_match(clause: str, rows: list[Mapping[str, Any]]) -> Optional[tuple[Mapping[str, Any], date]]:
    """基础设施：问题动作与结构化主体、对象、事实性和日期唯一对应才选证据。"""

    action = _query_action(clause)
    objects = _object_terms(clause)
    if action is None or not objects:
        return None
    candidates: list[tuple[Mapping[str, Any], date]] = []
    for row in rows:
        event_day = _dated_event(row, action if action in {"start", "stop"} else None)
        if event_day is None:
            continue
        event = row["temporal_record"]["event"]
        # 词法仅筛候选；最终还要求结构化事件的动作、主体、对象和发生性。
        event_action = _query_action(str(event.get("action") or "").replace("_", " "))
        if event_action != action:
            continue
        object_terms = _event_terms(str(event.get("object") or ""))
        missing_objects = objects - object_terms
        acronyms = {word.casefold() for word in _EN_WORD.findall(clause)
                    if sum(char.isupper() for char in word) >= 2}
        if missing_objects <= acronyms and len(missing_objects) <= 1 and objects & object_terms:
            candidates.append((row, event_day))
    return candidates[0] if len(candidates) == 1 else None


def derive_elapsed_between(question: str, memories: Iterable[Mapping[str, Any]]) -> TemporalDerivation:
    """基础设施：两个事件都可从最终证据唯一定位时，确定性计算日期差。"""

    clauses = _between_event_clauses(str(question))
    if clauses is None:
        return TemporalDerivation("not_applicable", "elapsed_between", reason="问题不是明确的双事件间隔")
    unit, language, first_clause, second_clause = clauses
    rows = list(memories)
    first = _unique_event_match(first_clause, rows)
    second = _unique_event_match(second_clause, rows)
    if first is None or second is None:
        return TemporalDerivation("insufficient", "elapsed_between", unit=unit, reason="两个事件未能分别唯一对应到带明确事件日的最终证据")
    first_row, first_day = first
    second_row, second_day = second
    first_id = str(first_row.get("memory_id") or first_row.get("selected_support_id") or first_row.get("id") or "")
    second_id = str(second_row.get("memory_id") or second_row.get("selected_support_id") or second_row.get("id") or "")
    if not first_id or not second_id or first_id == second_id:
        return TemporalDerivation("insufficient", "elapsed_between", unit=unit, reason="两个事件未能对应到不同的来源事实")
    first_action, second_action = _query_action(first_clause), _query_action(second_clause)
    first_objects, second_objects = _object_terms(first_clause), _object_terms(second_clause)
    if first_action == second_action and (
        first_day == second_day
        or first_objects <= second_objects or second_objects <= first_objects
    ):
        return TemporalDerivation("insufficient", "elapsed_between", unit=unit, reason="两个描述可能指向同一历史事件")
    quantity, delta_days = _exact_quantity(unit, first_day, second_day)
    common = {
        "kind": "elapsed_between", "unit": unit, "delta_days": delta_days,
        "start_event_date": first_day.isoformat(), "end_event_date": second_day.isoformat(),
        "start_source_memory_id": first_id, "end_source_memory_id": second_id,
        "start_time_basis": _event_time_basis(first_row),
        "end_time_basis": _event_time_basis(second_row),
    }
    if quantity is None:
        return TemporalDerivation("non_exact", answer=None, reason="事件顺序或目标单位无法无歧义地计算", **common)
    label = {"day": "天", "week": "周", "month": "个月", "year": "年"}[unit] if language == "chinese" else (unit if quantity == 1 else unit + "s")
    return TemporalDerivation("resolved", answer=f"{quantity}{label}" if language == "chinese" else f"{quantity} {label}", reason="由两个不同来源事实的明确事件日期确定性相减", **common)


def derive_temporal_answer(question: str, question_date: str, memories: Iterable[Mapping[str, Any]]) -> TemporalDerivation:
    """基础设施：区分事件到提问日与双事件间隔；不确定时交回回答模型。"""

    rows = list(memories)
    between = derive_elapsed_between(question, rows)
    if between.status != "not_applicable":
        return between
    return derive_elapsed_ago(question, question_date, rows)


def derive_elapsed_ago(
    question: str,
    question_date: str,
    memories: Iterable[Mapping[str, Any]],
) -> TemporalDerivation:
    """基础设施：为明确 elapsed-ago 问题生成可审计答案，不调用 LLM。

    只使用与问句事件唯一对应的用户已发生事实。日期无法解析、结果需要近似、
    事件发生在提问之后或问题不属于该意图时均不直接作答。
    """

    unit, language = _elapsed_ago_unit(str(question))
    if unit is None:
        return TemporalDerivation("not_applicable", "elapsed_ago", reason="问题不是明确的多少时间前")
    reference_day = _parse_day(question_date)
    if reference_day is None:
        return TemporalDerivation("insufficient", "elapsed_ago", unit=unit, reason="提问日期不可解析")

    target = re.search(
        r"\bhow\s+many\s+(?:days?|weeks?|months?|years?)\s+ago\b"
        r"|(?:多少|几)\s*(?:天|周|星期|个月|月|年)\s*前",
        str(question), re.I,
    )
    clause = str(question)[target.end():].strip(" ?？。") if target else ""
    match = _unique_event_match(clause, list(memories)) if clause else None
    if match is None:
        return TemporalDerivation(
            "insufficient", "elapsed_ago", unit=unit,
            reference_date=reference_day.isoformat(), reason="问题事件未能唯一对应到可靠的用户事实及事件日期",
        )
    chosen, event_day = match

    quantity, delta_days = _exact_quantity(unit, event_day, reference_day)
    common = {
        "kind": "elapsed_ago",
        "unit": unit,
        "reference_date": reference_day.isoformat(),
        "event_date": event_day.isoformat(),
        "delta_days": delta_days,
        "source_memory_id": str(chosen.get("memory_id") or chosen.get("selected_support_id") or chosen.get("id") or ""),
        "time_basis": _event_time_basis(chosen),
    }
    if quantity is None:
        return TemporalDerivation(
            status="non_exact", answer=None,
            reason="日期差无法无歧义地表示为整数目标单位",
            **common,
        )

    if language == "chinese":
        label = {"day": "天", "week": "周", "month": "个月", "year": "年"}[unit]
        answer = f"{quantity}{label}"
    else:
        label = unit if quantity == 1 else unit + "s"
        answer = f"{quantity} {label}"
    return TemporalDerivation(
        status="resolved", answer=answer,
        reason="由最终证据事件日期与提问日期确定性相减",
        **common,
    )

