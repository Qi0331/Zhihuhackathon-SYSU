"""阶段 B 的确定性时间索引：为原子记忆保留可审计的时间线索。

基础设施，不改变创新点 1（类型化链接）、2（角色分层）、3（融合演化）或 4（关系触发审计）。
时间注释独立于 ROAM 关系和角色决策，不能反向改变 Primary/Evidence 或 read_view。
"""

from __future__ import annotations

from datetime import date, datetime, timedelta
import calendar
import copy
import re
from typing import Any, Dict, Iterable, List, Optional, Tuple
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


RESOLVER_VERSION = "phase_b_v4"
DEFAULT_TIME_ZONE = "Asia/Shanghai"


def _zone(time_zone: str) -> ZoneInfo:
    """基础设施：解析时区；未知时区应显式失败，禁止静默改变时间语义。"""

    try:
        return ZoneInfo(time_zone)
    except ZoneInfoNotFoundError as exc:
        raise ValueError(f"未知时区：{time_zone}") from exc


def parse_observed_at(value: str, time_zone: str = DEFAULT_TIME_ZONE) -> datetime:
    """基础设施：将记录时刻规范到指定时区，供相对时间解析锚定。"""

    if not isinstance(value, str) or not value.strip():
        raise ValueError("observed_at 不能为空")
    normalized = value.strip().split("#", 1)[0].replace("Z", "+00:00")
    # LongMemEval 的会话时间形如“2023/03/04 (Sat) 14:27”；后缀 #... 仅用于稳定排序。
    legacy = re.fullmatch(r"(\d{4})/(\d{1,2})/(\d{1,2})\s+\([^)]*\)\s+(\d{1,2}):(\d{2})", normalized)
    if legacy:
        normalized = (
            f"{int(legacy.group(1)):04d}-{int(legacy.group(2)):02d}-{int(legacy.group(3)):02d}"
            f"T{int(legacy.group(4)):02d}:{int(legacy.group(5)):02d}:00"
        )
    try:
        parsed = datetime.fromisoformat(normalized)
    except ValueError as exc:
        raise ValueError(f"observed_at 不是支持的 ISO 或 LongMemEval 会话时间：{value}") from exc
    zone = _zone(time_zone)
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=zone)
    return parsed.astimezone(zone)


def _source_calendar_observed_at(value: str, time_zone: str) -> datetime:
    """基础设施：显式偏移用原记录的当地日；无偏移沿用项目配置时区。"""

    normalized = value.strip().split("#", 1)[0].replace("Z", "+00:00")
    try:
        parsed = datetime.fromisoformat(normalized)
    except ValueError:
        return parse_observed_at(value, time_zone)
    if parsed.tzinfo is None:
        return parse_observed_at(value, time_zone)
    _zone(time_zone)  # 配置时区仍需有效，避免带偏移数据绕过配置校验。
    return parsed


def now_iso(time_zone: str = DEFAULT_TIME_ZONE) -> str:
    """基础设施：返回带时区偏移的当前记录时刻。"""

    return datetime.now(_zone(time_zone)).isoformat(timespec="seconds")


def _day_span(day: date) -> Tuple[str, str, str]:
    value = day.isoformat()
    return value, value, "day"


def _last_calendar_weekend(anchor: date) -> Tuple[str, str, str]:
    """将“上周末/last weekend”固定为当前自然周之前一周的周六至周日。"""

    current_monday = anchor - timedelta(days=anchor.weekday())
    previous_monday = current_monday - timedelta(days=7)
    saturday = previous_monday + timedelta(days=5)
    sunday = previous_monday + timedelta(days=6)
    return saturday.isoformat(), sunday.isoformat(), "range"


def _absolute_matches(content: str) -> List[Tuple[str, str]]:
    """返回明确的绝对日期表达；不把多个日期猜测为一个事件区间。"""

    matches: List[Tuple[str, str]] = []
    patterns = (
        r"(?<!\d)(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)",
        r"(?<!\d)(\d{4})年(\d{1,2})月(\d{1,2})日?(?!\d)",
    )
    for pattern in patterns:
        for item in re.finditer(pattern, content):
            try:
                value = date(int(item.group(1)), int(item.group(2)), int(item.group(3))).isoformat()
            except ValueError:
                continue
            matches.append((item.group(0), value))
    unique: List[Tuple[str, str]] = []
    seen: set[Tuple[str, str]] = set()
    for item in matches:
        if item not in seen:
            seen.add(item)
            unique.append(item)
    return unique


def _relative_matches(content: str, anchor: date) -> List[Tuple[str, str, str, str]]:
    """解析少量无歧义相对日期；无法确定的表达留空，禁止伪造精确时间。"""

    rules: List[Tuple[str, Tuple[str, str, str]]] = [
        (r"上周末", _last_calendar_weekend(anchor)),
        (r"\blast\s+weekend\b", _last_calendar_weekend(anchor)),
        (r"前天", _day_span(anchor - timedelta(days=2))),
        (r"昨天", _day_span(anchor - timedelta(days=1))),
        (r"今天", _day_span(anchor)),
        (r"明天", _day_span(anchor + timedelta(days=1))),
        (r"后天", _day_span(anchor + timedelta(days=2))),
        (r"\bthe\s+day\s+before\s+yesterday\b", _day_span(anchor - timedelta(days=2))),
        (r"\byesterday\b", _day_span(anchor - timedelta(days=1))),
        (r"\btoday\b", _day_span(anchor)),
        (r"\btomorrow\b", _day_span(anchor + timedelta(days=1))),
    ]
    matches: List[Tuple[str, str, str, str]] = []
    for expression, span in rules:
        found = re.search(expression, content, flags=re.IGNORECASE)
        if found:
            start, end, precision = span
            matches.append((found.group(0), start, end, precision))
    weekdays = {"monday": 0, "tuesday": 1, "wednesday": 2, "thursday": 3,
                "friday": 4, "saturday": 5, "sunday": 6}
    for found in re.finditer(r"\blast\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b", content, re.I):
        offset = (anchor.weekday() - weekdays[found.group(1).casefold()]) % 7 or 7
        start, end, precision = _day_span(anchor - timedelta(days=offset))
        matches.append((found.group(0), start, end, precision))
    return matches


def _vague_time_expressions(content: str) -> List[str]:
    """基础设施：保留近期线索，但不把 just/recently 猜成精确事件日期。"""

    pattern = r"\b(?:just|recently|lately)\b|刚刚|刚才|最近"
    return [match.group(0) for match in re.finditer(pattern, content, re.I)]


def _just_completed_event(content: str, source_role: str) -> Optional[str]:
    """基础设施：识别用户明确陈述的“刚完成”事件，供记录日保守回退。

    `just` 只有与完成、到达、返回或一次性经历动词相连时才表示近期事件；
    `just one`、`just a suggestion`、`just scratching` 等非时间用法不得触发。
    `recently/lately/最近` 跨度不确定，继续只作为模糊线索保存。
    """

    if source_role != "user":
        return None
    english = re.search(
        r"\bjust\s+(?:"
        r"got\s+back|came\s+back|returned|arrived|left|finished|completed|"
        r"visited|attended|went|travelled|traveled|took|received|bought|"
        r"booked|joined|cancelled|canceled|met|saw|watched|heard|did|made"
        r")\b",
        content,
        re.IGNORECASE,
    )
    if english:
        return english.group(0).split()[0]
    chinese = re.search(
        r"(?:刚刚|刚才)(?:已经)?(?:从.{0,40})?(?:回来|返回|到达|离开|完成|结束|"
        r"参观|参加|去过|收到|购买|预订|加入|取消|见到|看完|听完)",
        content,
    )
    if chinese:
        return "刚刚" if "刚刚" in chinese.group(0) else "刚才"
    return None


def _state_transition_kind(content: str, source_role: str) -> Optional[str]:
    """基础设施：只把用户已陈述的开始或停止识别为状态转换候选。"""

    if source_role != "user":
        return None
    text = content.strip()
    start_match = re.search(
        r"\b(?:started|began|begun|activated|subscribed|signed up)\b|开始|开通|启用",
        text,
        re.IGNORECASE,
    )
    stop_match = re.search(
        r"\b(?:stopped|quit|cancelled|canceled|terminated|unsubscribed)\b|取消|停止|终止|退订",
        text,
        re.IGNORECASE,
    )
    if bool(start_match) == bool(stop_match):
        return None
    match = start_match or stop_match
    assert match is not None
    prefix = text[:match.start()]
    # 只检查动词之前的语气；“开始实行新计划”中的“计划”是对象，不是将来意图。
    if re.search(r"[？?]", text) or re.search(
        r"\b(?:did not|didn't|never|not|will|would|should|could|might|"
        r"plan(?:s|ned)? to|want(?:s|ed)? to|going to|how to)\b"
        r"|没有|并未|未曾|还没|打算|(?:我|用户)计划|准备|将会|是否|要不要|应该|建议|如果",
        prefix,
        re.IGNORECASE,
    ):
        return None
    return "start" if start_match else "stop"


def annotate_atomic_fact(
    memory_id: str,
    content: str,
    observed_at: str,
    time_zone: str = DEFAULT_TIME_ZONE,
    source_role: str = "user",
) -> Dict[str, Any]:
    """基础设施：保留事件时间，并为明确的用户状态转换记录起止时间。

    一条事实只有一个明确日期、一个可确定的相对表达，或明确的“刚完成”用户事件时，
    才写入 event_start/event_end。
    状态转换优先使用该语义日期；未明说日期时按统一规则使用 observed_at，
    且标记时间来源。`just` 回退同样显式标记为 observed_fallback；普通事件仍不得
    借 observed_at 伪造事件日期。
    """

    if not isinstance(memory_id, str) or not memory_id:
        raise ValueError("memory_id 不能为空")
    if not isinstance(content, str) or not content.strip():
        raise ValueError("原子事实不能为空")
    anchor = parse_observed_at(observed_at, time_zone)
    absolute = _absolute_matches(content)
    relative = _relative_matches(content, anchor.date())
    vague_expressions = _vague_time_expressions(content)
    just_expression = _just_completed_event(content, source_role)
    expressions = [item[0] for item in absolute] + [item[0] for item in relative]
    record: Dict[str, Any] = {
        "memory_id": memory_id,
        "observed_at": anchor.isoformat(timespec="seconds"),
        "time_zone": time_zone,
        "event_start": None,
        "event_end": None,
        "precision": "unknown",
        "event_time_basis": None,
        "source_expressions": expressions,
        "vague_time_expressions": vague_expressions,
        "resolution_status": "none",
        "resolver_version": RESOLVER_VERSION,
        "state_transition": None,
        "state_started_at": None,
        "state_ended_at": None,
        "state_time_basis": None,
    }
    if len(absolute) == 1 and not relative:
        start, end, precision = _day_span(date.fromisoformat(absolute[0][1]))
        record.update({
            "event_start": start,
            "event_end": end,
            "precision": precision,
            "event_time_basis": "semantic_time",
            "resolution_status": "resolved_absolute",
        })
    elif not absolute and len(relative) == 1:
        _, start, end, precision = relative[0]
        record.update({
            "event_start": start,
            "event_end": end,
            "precision": precision,
            "event_time_basis": "semantic_time",
            "resolution_status": "resolved_relative",
        })
    elif expressions:
        record["resolution_status"] = "ambiguous"
    elif just_expression is not None:
        start, end, precision = _day_span(anchor.date())
        record.update({
            "event_start": start,
            "event_end": end,
            "precision": precision,
            "event_time_basis": "observed_fallback",
            "resolution_status": "resolved_observed_fallback",
        })
    transition = _state_transition_kind(content, source_role)
    if transition is not None:
        record["state_transition"] = transition
        if record["precision"] == "day" and record["event_start"] == record["event_end"]:
            transition_day = record["event_start"]
            record["state_time_basis"] = record.get("event_time_basis") or "semantic_time"
        elif not expressions:
            transition_day = anchor.date().isoformat()
            record["state_time_basis"] = "observed_fallback"
        else:
            transition_day = None
            record["state_time_basis"] = "ambiguous_semantic_time"
        if transition_day is not None:
            record["state_started_at" if transition == "start" else "state_ended_at"] = transition_day
    return record


def validate_temporal_record(value: Dict[str, Any], memory_id: str) -> Dict[str, Any]:
    """基础设施：加载存档时验证时间旁路数据，防止错误索引伪装为时间事实。"""

    if not isinstance(value, dict) or value.get("memory_id") != memory_id:
        raise ValueError("时间索引的 memory_id 无效")
    observed_at = value.get("observed_at")
    time_zone = value.get("time_zone", DEFAULT_TIME_ZONE)
    parse_observed_at(str(observed_at), str(time_zone))
    start, end = value.get("event_start"), value.get("event_end")
    if (start is None) != (end is None):
        raise ValueError("时间索引的起止时间必须同时存在或同时为空")
    if start is not None:
        try:
            start_day, end_day = date.fromisoformat(str(start)), date.fromisoformat(str(end))
        except ValueError as exc:
            raise ValueError("时间索引包含非法日期") from exc
        if start_day > end_day:
            raise ValueError("时间索引的开始时间晚于结束时间")
    event_basis = value.get("event_time_basis")
    if event_basis not in {None, "semantic_time", "observed_fallback"}:
        raise ValueError("事件时间来源无效")
    if start is None and event_basis is not None:
        raise ValueError("没有事件时间时不得设置事件时间来源")
    if start is not None and event_basis is None:
        raise ValueError("事件时间缺少来源类型")
    expressions = value.get("source_expressions", [])
    if not isinstance(expressions, list) or not all(isinstance(item, str) for item in expressions):
        raise ValueError("时间索引的 source_expressions 必须是字符串数组")
    vague = value.get("vague_time_expressions", [])
    if not isinstance(vague, list) or not all(isinstance(item, str) for item in vague):
        raise ValueError("时间索引的 vague_time_expressions 必须是字符串数组")
    transition = value.get("state_transition")
    started, ended = value.get("state_started_at"), value.get("state_ended_at")
    basis = value.get("state_time_basis")
    if transition not in {None, "start", "stop"}:
        raise ValueError("时间索引的状态转换类型无效")
    if basis not in {None, "semantic_time", "observed_fallback", "ambiguous_semantic_time"}:
        raise ValueError("时间索引的状态时间来源无效")
    if (transition != "start" and started is not None) or (transition != "stop" and ended is not None):
        raise ValueError("状态时间与转换类型不一致")
    for value_day in (started, ended):
        if value_day is not None:
            try:
                date.fromisoformat(str(value_day))
            except ValueError as exc:
                raise ValueError("时间索引包含非法状态转换日期") from exc
    if transition is None and basis is not None:
        raise ValueError("没有状态转换时不得设置状态时间来源")
    if transition is not None and basis is None:
        raise ValueError("状态转换缺少时间来源")
    return dict(value)


def rebuild_temporal_index(
    notes: Iterable[Any],
    time_zone: str = DEFAULT_TIME_ZONE,
) -> Dict[str, Dict[str, Any]]:
    """基础设施：旧档仅保留未核实记录，绝不以当前时间重建历史事件。"""

    records: Dict[str, Dict[str, Any]] = {}
    for note in notes:
        records[note.id] = legacy_unresolved_record(
            note.id, getattr(note, "observed_at", None) or getattr(note, "timestamp", None),
            getattr(note, "source_turn_role", "unknown"),
            getattr(note, "source_turn_index", None),
        )
    return records


# Temporal Schema v2：旧 annotate_atomic_fact 仅供历史协议审计和旧测试调用，
# 生产写入改由以下结构化校验入口完成，不重新猜测事件主体或完成性。
STRUCTURED_SCHEMA_VERSION = 2
STRUCTURED_RESOLVER_VERSION = "temporal_schema_v2"
ASSERTIONS = {"completed", "ongoing", "planned", "hypothetical", "negated", "uncertain", "unknown"}
TRANSITIONS = {"start", "stop", "none", "unknown"}
BASES = {"explicit_date", "relative_expression", "observed_fallback", "unspecified", "ambiguous"}
PRECISIONS = {"day", "month", "year", "unknown"}


def _iso_day(value: Any) -> Optional[date]:
    if not isinstance(value, str) or re.fullmatch(r"\d{4}-\d{2}-\d{2}", value) is None:
        return None
    try:
        return date.fromisoformat(value)
    except ValueError:
        return None


def _expression_days(expression: str, anchor: Optional[date]) -> List[date]:
    """基础设施：只解析来源时间词中的日历日期，供模型输出交叉核验。"""

    days = [date.fromisoformat(value) for _, value in _absolute_matches(expression)]
    if days:
        return days
    for match in re.finditer(r"(?<!\d)(\d{1,2})月(\d{1,2})日?", expression):
        if anchor is None:
            return []
        try:
            days.append(date(anchor.year, int(match.group(1)), int(match.group(2))))
        except ValueError:
            return []
    if days:
        return days
    month_names = "|".join(calendar.month_name[1:])
    for match in re.finditer(rf"\b({month_names})\s+(\d{{1,2}})(st|nd|rd|th)?(?:,?\s+(\d{{4}}))?\b", expression, re.I):
        month = list(calendar.month_name).index(match.group(1).title())
        day = int(match.group(2))
        suffix = match.group(3)
        expected_suffix = ("th" if 11 <= day % 100 <= 13 else
                           {1: "st", 2: "nd", 3: "rd"}.get(day % 10, "th"))
        if suffix and suffix.casefold() != expected_suffix:
            return []
        year = int(match.group(4)) if match.group(4) else (anchor.year if anchor else None)
        if year is None:
            return []
        try:
            days.append(date(year, month, day))
        except ValueError:
            return []
    if days:
        return days
    # 无年份的数字月日只在方向唯一时用于交叉核验；年份还需在调用处由同轮语境证明。
    for match in re.finditer(r"(?<![\d/])(\d{1,2})/(\d{1,2})(?![/\d])", expression):
        month, day = int(match.group(1)), int(match.group(2))
        if anchor is None or day <= 12:
            return []
        try:
            days.append(date(anchor.year, month, day))
        except ValueError:
            return []
    return days


def _coarse_period(expression: str, precision: str, anchor: Optional[date]) -> Optional[str]:
    """基础设施：核验粗时间表达；不把月/年转换成某一天。"""

    cue = expression.strip().casefold()
    if precision == "year":
        if cue in {"去年", "last year"} and anchor:
            return str(anchor.year - 1)
        if cue in {"今年", "this year"} and anchor:
            return str(anchor.year)
        match = re.fullmatch(r"(\d{4})年?", cue)
        return match.group(1) if match else None
    if precision == "month":
        if cue in {"上个月", "last month"} and anchor:
            previous = anchor.replace(day=1) - timedelta(days=1)
            return previous.strftime("%Y-%m")
        match = re.fullmatch(r"(\d{4})[-年/](\d{1,2})月?", cue)
        if match and 1 <= int(match.group(2)) <= 12:
            return f"{match.group(1)}-{int(match.group(2)):02d}"
    return None


def _relative_day(expression: str, anchor: date) -> Optional[date]:
    """基础设施：仅交叉核验无歧义的相对日，不解释事件是否发生。"""

    cue = expression.strip().casefold()
    offsets = {"today": 0, "今天": 0, "yesterday": 1, "昨天": 1,
               "the day before yesterday": 2, "前天": 2}
    if cue in offsets:
        return anchor - timedelta(days=offsets[cue])
    match = re.fullmatch(r"(\d+|one|two|three|four)\s+weeks?\s+ago", cue)
    if match:
        count = {"one": 1, "two": 2, "three": 3, "four": 4}.get(match.group(1))
        return anchor - timedelta(days=7 * (count if count is not None else int(match.group(1))))
    match = re.fullmatch(r"([一二三四五六七八九十]|\d+)周前", cue)
    if match:
        count = {char: index for index, char in enumerate("一二三四五六七八九十", 1)}.get(match.group(1))
        return anchor - timedelta(days=7 * (count if count is not None else int(match.group(1))))
    if cue.startswith("last "):
        weekdays = {name: index for index, name in enumerate(
            ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"))}
        target = weekdays.get(cue[5:])
        if target is not None:
            return anchor - timedelta(days=(anchor.weekday() - target) % 7 or 7)
    return None


def _multiple_point_days(content: str, anchor: Optional[date]) -> bool:
    """基础设施：单个 Atom 文本出现不同日期时，不凭单个 time 字段决定归属。"""

    days = set(_expression_days(content, anchor))
    if anchor is not None:
        for expression, start, end, precision in _relative_matches(content, anchor):
            if precision == "day" and start == end:
                days.add(date.fromisoformat(start))
    return len(days) > 1


def _fallback_expression_allowed(expression: Any) -> bool:
    """基础设施：仅近期完成提示可与来源日回退同存，粗时间词不可被覆盖。"""

    if expression is None:
        return True
    return isinstance(expression, str) and expression.strip().casefold() in {
        "just", "just now", "already", "no longer", "刚刚", "刚才", "已经", "不再",
    }


def _fallback_cue_from_content(content: str) -> Optional[str]:
    """基础设施：模型漏填近期原话时，只补录原子文本中确实存在的时间词。"""

    match = re.search(r"\b(?:just|already|no longer)\b|刚刚|刚才|已经|不再", content, re.I)
    return match.group(0) if match else None


def _has_higher_priority_time_cue(content: str) -> bool:
    """基础设施：校验回退是否遗漏了原事实中的时间词，不解释事件动作。"""

    month_names = "|".join(calendar.month_name[1:])
    return bool(re.search(r"(?<![\d/])\d{1,2}/\d{1,2}(?![/\d])", content)
                or _absolute_matches(content) or re.search(
        rf"\b(?:today|yesterday|tomorrow|last\s+(?:week|month|year|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|"
        rf"this\s+(?:year|month)|(?:\d+|one|two|three|four)\s+weeks?\s+ago|recently|lately|"
        rf"(?:{month_names})\s+\d{{1,2}}|\d{{4}})\b"
        r"|今天|昨天|明天|前天|去年|今年|上个月|这个月|本月|上周|最近|"
        r"(?:[一二三四五六七八九十]|\d+)周前|\d{1,2}月\d{1,2}日?",
        content, re.I,
    ))


def _unique_source_day_cue(
    content: str, source_turn_text: str, anchor: date,
) -> Optional[Tuple[str, str, str]]:
    """基础设施：只在单事件来源句与 Atom 共享唯一日级表达时修正 fallback。"""

    def same_statement(text: str) -> str:
        normalized = text.strip().casefold()
        normalized = re.sub(r"^(?:the user|user)\b", "i", normalized)
        normalized = re.sub(r"^用户", "我", normalized)
        return re.sub(r"[.!?。！？]+$", "", " ".join(normalized.split()))

    # 一旦事实被改写、消解指代或省略了原句子句，语法位置已不足以证明日期归属。
    if same_statement(content) != same_statement(source_turn_text):
        return None
    if re.search(
        r"\b(?:plan(?:ned|ning)?|will|would|might|could|should|not|never|if|"
        r"recommend(?:ed)?|suggest(?:ed)?|heard|read)\b|计划|打算|如果|没有|建议|听说",
        source_turn_text, re.I,
    ):
        return None
    # 多谓词来源句中的时间归属不能由日期词本身证明，例如航班 today 后又获得积分。
    if re.search(r"\b(?:and|but|then|after|before|while)\b|并且|然后|之后|[;；。]", source_turn_text, re.I):
        return None

    def cues(text: str) -> List[Tuple[str, str, str]]:
        found = [(expression, day, "explicit_date") for expression, day in _absolute_matches(text)]
        found.extend(
            (expression, start, "relative_expression")
            for expression, start, end, precision in _relative_matches(text, anchor)
            if precision == "day" and start == end
        )
        for match in re.finditer(r"\b(?:\d+|one|two|three|four)\s+weeks?\s+ago\b|(?:[一二三四五六七八九十]|\d+)周前", text, re.I):
            day = _relative_day(match.group(0), anchor)
            if day is not None:
                found.append((match.group(0), day.isoformat(), "relative_expression"))
        return found

    atom_cues, source_cues = cues(content), cues(source_turn_text)
    if len(atom_cues) != 1 or len(source_cues) != 1:
        return None
    expression, day, basis = atom_cues[0]
    source_expression, source_day, source_basis = source_cues[0]
    if (expression.casefold() != source_expression.casefold() or day != source_day
            or basis != source_basis or source_turn_text.casefold().count(expression.casefold()) != 1):
        return None
    return expression, day, basis


def legacy_unresolved_record(
    atom_id: str, observed_at: Any, source_role: str = "unknown",
    source_turn_index: Optional[int] = None, legacy_record: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """基础设施：无模型重释时完整封存旧索引，禁止旧日期冒充 v2 事件日。"""

    return {
        "schema_version": STRUCTURED_SCHEMA_VERSION,
        "resolver_version": STRUCTURED_RESOLVER_VERSION,
        "atom_id": atom_id,
        "source_turn_index": source_turn_index,
        "source_turn_role": source_role,
        "observed_at": observed_at,
        "source_time_provenance": "legacy",
        "event": None,
        "time": {"event_time": None, "precision": "unknown", "basis": "unspecified",
                 "source_expression": None, "anchor_turn_index": None, "period": None, "interval": None},
        "validation_status": "legacy_unresolved",
        "validation_errors": ["旧时间字段未经事件语义核验"],
        "legacy_record": dict(legacy_record) if isinstance(legacy_record, dict) else None,
    }


def build_temporal_record(
    atom_id: str, temporal: Any, observed_at: Any, source_role: str,
    source_turn_index: Optional[int], *, content: str = "",
    time_zone: str = DEFAULT_TIME_ZONE, source_time_provenance: str = "unknown",
    source_turn_text: Optional[str] = None,
) -> Dict[str, Any]:
    """基础设施：验证同轮 LLM 的时序结构并按 Atom ID 写入；局部错误不丢事实。"""

    errors: List[str] = []
    anchor: Optional[datetime] = None
    if observed_at is not None:
        try:
            anchor = _source_calendar_observed_at(str(observed_at), time_zone)
        except ValueError:
            errors.append("来源轮次 observed_at 无法解析")
    elif temporal is not None:
        errors.append("来源轮次 observed_at 缺失")
    normalized_time: Dict[str, Any] = {
        "event_time": None, "precision": "unknown", "basis": "unspecified",
        "source_expression": None, "anchor_turn_index": None, "period": None, "interval": None,
    }
    record: Dict[str, Any] = {
        "schema_version": STRUCTURED_SCHEMA_VERSION,
        "resolver_version": STRUCTURED_RESOLVER_VERSION,
        "atom_id": atom_id,
        "source_turn_index": source_turn_index,
        "source_turn_role": source_role,
        "observed_at": anchor.isoformat(timespec="seconds") if anchor else observed_at,
        "source_time_provenance": source_time_provenance,
        "event": None, "time": normalized_time,
        "validation_status": "unknown", "validation_errors": [],
    }
    if temporal is None:
        record["validation_errors"] = errors
        return record
    if not isinstance(source_turn_index, int) or isinstance(source_turn_index, bool) or source_turn_index < 0:
        errors.append("原子事实缺少有效来源轮次")
    if source_role not in {"user", "assistant", "system", "tool"}:
        errors.append("原子事实缺少有效来源角色")
    if not isinstance(temporal, dict):
        errors.append("temporal 必须是对象或 null")
    else:
        event, raw_time = temporal.get("event"), temporal.get("time")
        if not isinstance(event, dict) or not isinstance(raw_time, dict):
            errors.append("temporal.event 和 temporal.time 必须是对象")
        else:
            subject, action, target = (event.get(key) for key in ("subject", "action", "object"))
            assertion, transition = event.get("assertion"), event.get("state_transition")
            if not all(isinstance(value, str) and value.strip() for value in (subject, action, target)):
                errors.append("事件主体、动作或对象缺失")
            if assertion not in ASSERTIONS or transition not in TRANSITIONS:
                errors.append("事件事实性或状态方向非法")
            if not errors:
                record["event"] = {"subject": subject.strip(), "action": action.strip(),
                                   "object": target.strip(), "assertion": assertion,
                                   "state_transition": transition}
            basis, precision = raw_time.get("basis"), raw_time.get("precision")
            expression = raw_time.get("source_expression")
            event_time, period, interval = (raw_time.get(key) for key in ("event_time", "period", "interval"))
            turn = raw_time.get("anchor_turn_index")
            if basis not in BASES or precision not in PRECISIONS:
                errors.append("时间依据或精度非法")
            if expression is not None and (not isinstance(expression, str) or not expression.strip()):
                errors.append("source_expression 非法")
            if (content and isinstance(expression, str) and expression.strip()
                    and expression.casefold() not in content.casefold()):
                errors.append("来源时间表达未出现在原子事实文本中")
            if (source_turn_text is not None and isinstance(expression, str) and expression.strip()
                    and expression.casefold() not in source_turn_text.casefold()):
                errors.append("来源时间表达未出现在对应原始来源轮次")
            if turn is not None and (not isinstance(turn, int) or isinstance(turn, bool) or turn != source_turn_index):
                errors.append("时间锚点与事实来源轮次不一致")
            if basis in {"relative_expression", "observed_fallback"} and turn != source_turn_index:
                errors.append("相对时间或回退缺少同轮锚点")
            if event_time is not None and (_iso_day(event_time) is None or precision != "day"):
                errors.append("event_time 必须是有效的日级 ISO 日期")
            if event_time is not None and _multiple_point_days(content, anchor.date() if anchor else None):
                errors.append("单个原子事实含多个不同事件日期，无法证明该日期归属")
            if event_time is None and precision == "day" and interval is None:
                errors.append("日级精度缺少事件日期")
            if precision in {"month", "year"}:
                pattern = r"\d{4}-\d{2}" if precision == "month" else r"\d{4}"
                if event_time is not None or not isinstance(period, str) or re.fullmatch(pattern, period) is None:
                    errors.append("粗粒度日期必须保存为受检 period，不能补造日级日期")
                elif precision == "month" and not 1 <= int(period[-2:]) <= 12:
                    errors.append("月份超出范围")
                elif _coarse_period(str(expression or ""), precision, anchor.date() if anchor else None) != period:
                    errors.append("粗粒度来源表达与 period 不一致")
            elif period is not None:
                errors.append("非粗粒度时间不得设置 period")
            if interval is not None:
                if (not isinstance(interval, dict) or interval.get("precision") != "day"
                        or interval.get("basis") not in {"explicit_date", "relative_expression"}
                        or _iso_day(interval.get("start")) is None or _iso_day(interval.get("end")) is None):
                    errors.append("区间必须含可核验的日级起止时间")
                elif basis != interval["basis"]:
                    errors.append("区间与时间来源依据不一致")
                elif interval["start"] > interval["end"]:
                    errors.append("区间起点晚于终点")
                elif _expression_days(str(expression or ""), anchor.date() if anchor else None) != [
                    date.fromisoformat(interval["start"]), date.fromisoformat(interval["end"]),
                ]:
                    errors.append("区间日期与来源时间表达不一致")
                if event_time is not None:
                    errors.append("单个 Atom 不得将区间起点当作事件日")
            if (basis == "unspecified" and event_time is None and interval is None
                    and precision == "unknown" and anchor is not None
                    and assertion == "completed" and source_role == "user"
                    and str(subject).casefold() in {"user", "the user", "用户", "我"}
                    and _fallback_expression_allowed(expression)
                    and not _has_higher_priority_time_cue(content)
                    and isinstance(source_turn_text, str) and source_turn_text.strip()
                    and not _has_higher_priority_time_cue(source_turn_text)):
                basis = "observed_fallback"
                turn = source_turn_index
            if basis == "observed_fallback":
                if not isinstance(source_turn_text, str) or not source_turn_text.strip():
                    errors.append("observed_fallback 缺少可核验的原始来源轮次")
                elif _has_higher_priority_time_cue(source_turn_text):
                    correction = (_unique_source_day_cue(content, source_turn_text, anchor.date())
                                  if anchor is not None else None)
                    if correction is None:
                        errors.append("原始来源轮次存在更明确时间，无法证明其与当前事件的关系")
                    else:
                        expression, event_time, basis = correction
                        precision = "day"
                        turn = source_turn_index if basis == "relative_expression" else None
            if basis == "observed_fallback":
                if expression is None:
                    expression = _fallback_cue_from_content(content)
                if (anchor is None or assertion != "completed" or source_role != "user"
                        or str(subject).casefold() not in {"user", "the user", "用户", "我"}
                        or precision not in {"day", "unknown"} or period is not None or interval is not None):
                    errors.append("observed_fallback 缺少已完成用户事件或有效来源时间")
                elif event_time is not None and event_time != anchor.date().isoformat():
                    errors.append("回退日期与来源轮次日期不一致")
                elif not _fallback_expression_allowed(expression) or _has_higher_priority_time_cue(content):
                    errors.append("明确或粗粒度时间表达不得降级为 observed_fallback")
                else:
                    event_time = anchor.date().isoformat()
                    precision = "day"
            elif basis == "relative_expression" and event_time is not None:
                expected = _relative_day(str(expression or ""), anchor.date()) if anchor else None
                if expected is None or expected.isoformat() != event_time:
                    errors.append("相对日期未能由同轮来源时间核验")
            elif basis == "explicit_date" and event_time is not None:
                matches = _expression_days(str(expression or ""), anchor.date() if anchor else None)
                if isinstance(expression, str) and re.fullmatch(r"\d{1,2}/\d{1,2}", expression):
                    # 仅同轮唯一数字日期及近期语境能为无年份 M/D 提供年份依据。
                    recent = bool(isinstance(source_turn_text, str) and any(
                        re.search(rf"(?:\bon\s+|于\s*){re.escape(expression)}(?![/\d])", sentence, re.I)
                        and re.search(r"\b(?:recently|lately)\b|最近", sentence, re.I)
                        for sentence in re.split(r"[.!?。！？]+", source_turn_text)
                    ))
                    grounded = bool(
                        recent and anchor is not None and len(matches) == 1
                        and 0 <= (anchor.date() - matches[0]).days <= 90
                        and _expression_days(source_turn_text, anchor.date()) == matches
                        and source_turn_text.casefold().count(expression.casefold()) == 1
                    )
                    if not grounded:
                        matches = []
                if len(matches) != 1 or matches[0].isoformat() != event_time:
                    errors.append("明确日期表达与事件日期不一致")
            if basis in {"unspecified", "ambiguous"} and event_time is not None:
                errors.append("未知或模糊时间不得有事件日期")
            if event_time is not None and assertion in {"negated", "hypothetical", "uncertain", "unknown"}:
                errors.append("非确定事实不得保存已发生事件日")
            if not errors:
                normalized_time.update({
                    "event_time": event_time, "precision": precision, "basis": basis,
                    "source_expression": expression, "anchor_turn_index": turn,
                    "period": period, "interval": interval,
                })
    if errors:
        record["event"] = None
        record["time"] = {"event_time": None, "precision": "unknown", "basis": "unspecified",
                          "source_expression": None, "anchor_turn_index": None, "period": None, "interval": None}
        record["validation_status"] = "invalid"
        record["validation_errors"] = errors
    else:
        record["validation_status"] = "valid"
    return record


def build_temporal_ingestion_audit(
    atom_id: str, raw_llm_temporal: Any, write_temporal_candidate: Any,
    checked: Dict[str, Any], *, source_repair_applied: bool = False,
    source_before_repair: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """创新点 4：隔离保存原始时间候选和首次写入校验，不赋予审计数据回答权限。"""

    event = (write_temporal_candidate.get("event")
             if isinstance(write_temporal_candidate, dict) else None)
    if write_temporal_candidate is None:
        event_status = "not_checked"
    elif not isinstance(event, dict):
        event_status = "invalid"
    elif (all(isinstance(event.get(key), str) and event[key].strip()
              for key in ("subject", "action", "object"))
          and event.get("assertion") in ASSERTIONS
          and event.get("state_transition") in TRANSITIONS):
        event_status = "valid"
    else:
        event_status = "invalid"
    source_valid = (checked.get("source_turn_role") in {"user", "assistant", "system", "tool"}
                    and type(checked.get("source_turn_index")) is int
                    and checked["source_turn_index"] >= 0
                    and checked.get("observed_at") is not None)
    status = checked["validation_status"]
    if write_temporal_candidate is None or event_status != "valid" or not source_valid:
        time_status = "not_checked"
    else:
        time_status = "valid" if status == "valid" else "invalid"
    audit = {
        "audit_version": 1,
        "atom_id": atom_id,
        "source_turn_role": checked["source_turn_role"],
        "source_turn_index": checked["source_turn_index"],
        "observed_at": checked["observed_at"],
        "source_time_provenance": checked["source_time_provenance"],
        "raw_llm_temporal": copy.deepcopy(raw_llm_temporal),
        "initial_validation_status": status,
        "initial_validation_input": "write_temporal_candidate" if source_repair_applied else "raw_llm_temporal",
        "initial_validation_errors": copy.deepcopy(checked["validation_errors"]),
        "event_validation": event_status,
        "event_validation_scope": "structure_only",
        "time_validation": time_status,
        "repair_attempts": [],
        "final_validation_status": status,
        "source_repair_applied": bool(source_repair_applied),
    }
    if source_repair_applied:
        # 来源纠错时，首次 LLM 候选和最终提交校验的候选不同，分别保存。
        audit["write_temporal_candidate"] = copy.deepcopy(write_temporal_candidate)
        audit["source_before_repair"] = copy.deepcopy(source_before_repair)
    return audit


def validate_temporal_ingestion_audit(value: Any, atom_id: str) -> Dict[str, Any]:
    """创新点 4：归档只校验审计结构，不把候选重新解释为有效时间。"""

    if not isinstance(value, dict) or value.get("audit_version") != 1 or value.get("atom_id") != atom_id:
        raise ValueError("时间写入审计的 Atom ID 或版本无效")
    statuses = {"valid", "invalid", "unknown", "legacy_unresolved"}
    if (value.get("initial_validation_status") not in statuses
            or value.get("final_validation_status") not in statuses
            or value.get("event_validation") not in {"valid", "invalid", "not_checked"}
            or value.get("time_validation") not in {"valid", "invalid", "not_checked"}
            or value.get("initial_validation_input") not in {"raw_llm_temporal", "write_temporal_candidate"}
            or not isinstance(value.get("initial_validation_errors"), list)
            or not isinstance(value.get("repair_attempts"), list)
            or type(value.get("source_repair_applied")) is not bool):
        raise ValueError("时间写入审计的校验字段无效")
    if value["source_repair_applied"]:
        before = value.get("source_before_repair")
        if (value["initial_validation_input"] != "write_temporal_candidate"
                or "write_temporal_candidate" not in value
                or not isinstance(before, dict)
                or before.get("source_turn_role") not in {"user", "assistant", "system", "tool", "unknown"}
                or (before.get("source_turn_index") is not None
                    and type(before.get("source_turn_index")) is not int)):
            raise ValueError("来源纠错的原始候选或来源缺失")
    elif value["initial_validation_input"] != "raw_llm_temporal":
        raise ValueError("未纠错候选的校验输入标记无效")
    if "extra_llm_calls" in value:
        calls = value["extra_llm_calls"]
        seconds = value.get("repair_seconds")
        if (type(calls) is not int or not 0 <= calls <= 1
                or not isinstance(value.get("repair_candidate"), bool)
                or not isinstance(seconds, (int, float)) or seconds < 0):
            raise ValueError("时间恢复统计无效")
        if any(
            not isinstance(item, dict)
            or item.get("method") not in {"deterministic", "llm_targeted"}
            or not isinstance(item.get("status"), str)
            or type(item.get("model_calls")) is not int
            or item["model_calls"] not in {0, 1}
            or not isinstance(item.get("error_codes"), list)
            for item in value["repair_attempts"]
        ) or calls != sum(item["model_calls"] for item in value["repair_attempts"]):
            raise ValueError("时间恢复尝试记录无效")
    return copy.deepcopy(value)


def validate_structured_record(
    value: Dict[str, Any], atom_id: str, content: str = "",
    source_turn_text: Optional[str] = None,
) -> Dict[str, Any]:
    """基础设施：归档读取时验证 v2 原子时间的 ID 与结构，不重释旧事实。"""

    if not isinstance(value, dict) or value.get("schema_version") != STRUCTURED_SCHEMA_VERSION or value.get("atom_id") != atom_id:
        raise ValueError("v2 时间索引的 Atom ID 或 schema_version 无效")
    if value.get("validation_status") not in {"valid", "invalid", "unknown", "legacy_unresolved"}:
        raise ValueError("v2 时间索引的校验状态无效")
    if not isinstance(value.get("validation_errors"), list):
        raise ValueError("v2 时间索引的校验错误必须为数组")
    if value.get("validation_status") == "valid":
        event, time_data = value.get("event"), value.get("time")
        if not isinstance(event, dict) or not isinstance(time_data, dict):
            raise ValueError("v2 有效记录缺少事件或时间对象")
        if time_data.get("event_time") is not None and (_iso_day(time_data["event_time"]) is None or time_data.get("precision") != "day"):
            raise ValueError("v2 时间索引包含非法事件日期")
        if time_data.get("basis") not in BASES or event.get("assertion") not in ASSERTIONS:
            raise ValueError("v2 时间索引包含非法枚举")
        checked = build_temporal_record(
            atom_id, {"event": event, "time": time_data}, value.get("observed_at"),
            value.get("source_turn_role"), value.get("source_turn_index"),
            content=content,
            source_time_provenance=str(value.get("source_time_provenance") or "unknown"),
            source_turn_text=source_turn_text,
        )
        source_evidence_errors = {
            "原始来源轮次存在更明确时间，无法证明其与当前事件的关系",
            "observed_fallback 缺少可核验的原始来源轮次",
            "来源时间表达未出现在对应原始来源轮次",
        }
        if (checked["validation_status"] == "invalid" and checked["validation_errors"]
                and set(checked["validation_errors"]).issubset(source_evidence_errors)):
            # 旧存档不能再把未经原文核对的来源日作为 valid；保留旧值供审计。
            return legacy_unresolved_record(
                atom_id, value.get("observed_at"), value.get("source_turn_role", "unknown"),
                value.get("source_turn_index"), legacy_record=value,
            )
        if (checked["validation_status"] == "valid" and checked["event"] == event
                and checked["time"] != time_data
                and time_data.get("basis") == "observed_fallback"
                and checked["time"].get("basis") in {"explicit_date", "relative_expression"}):
            # 仅独立核实的唯一时间表达允许在载入时安全更正旧 fallback。
            return checked
        if (checked["validation_status"] != "valid" or checked["event"] != event
                or checked["time"] != time_data):
            raise ValueError("v2 时间索引未通过同轮结构与日期复核")
    return dict(value)
