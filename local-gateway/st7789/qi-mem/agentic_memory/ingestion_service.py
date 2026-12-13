"""统一 Episode 原子化、覆盖复核与事务写入流程。"""

from __future__ import annotations

import ast
import copy
from collections import deque
from dataclasses import dataclass, field
import json
import re
import time
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence

from .atomic_ingestion import (
    AtomicFactCandidate,
    AtomicFactExtractionError,
    AtomicFactExtractor,
    TEMPORAL_OUTPUT_SCHEMA,
    recover_temporal_from_turn,
    validate_atomic_sources,
)
from .temporal_index import build_temporal_record


@dataclass(frozen=True)
class PreparedEpisode:
    """创新点 1：把可回溯原文、Atom 候选与诊断绑定为一次待写入事务。"""

    source_text: str
    observed_at: str
    candidates: List[AtomicFactCandidate]
    diagnostics: List[Dict[str, Any]]
    turn_observed_at: Dict[int, Optional[str]] = field(default_factory=dict)
    turn_time_source: Dict[int, str] = field(default_factory=dict)
    turn_source_text: Dict[int, str] = field(default_factory=dict)


@dataclass(frozen=True)
class EpisodeWriteResult:
    """创新点 1：统一返回 Episode、原子记忆 ID 和写入前诊断。"""

    episode_id: str
    memory_ids: List[str]
    prepared: PreparedEpisode


def turn_units(turns: Iterable[Dict[str, Any]], max_chars: int) -> List[str]:
    """创新点 1：把历史轮次切成带说话者与轮次编号的稳定文本单元。"""

    if max_chars < 1:
        raise ValueError("max_chars 必须大于零")
    units: List[str] = []
    for turn_index, turn in enumerate(turns):
        role = str(turn.get("role", "unknown")).strip().casefold()
        if role not in {"user", "assistant", "system", "tool"}:
            role = "unknown"
        content = str(turn.get("content", "")).strip()
        if not content:
            continue
        prefix = f"[turn={turn_index} role={role}] "
        if "observed_at" in turn and turn["observed_at"] is not None:
            prefix += f"[source_observed_at={turn['observed_at']}] "
        room = max(1, max_chars - len(prefix))
        for start in range(0, len(content), room):
            units.append(prefix + content[start:start + room])
    return units


def chunk_turns(turns: Iterable[Dict[str, Any]], max_chars: int) -> List[str]:
    """创新点 1：在不丢失说话者标签的前提下合并历史轮次分块。"""

    chunks: List[str] = []
    current: List[str] = []
    current_size = 0
    for unit in turn_units(turns, max_chars):
        extra = len(unit) + (1 if current else 0)
        if current and current_size + extra > max_chars:
            chunks.append("\n".join(current))
            current = []
            current_size = 0
        current.append(unit)
        current_size += len(unit) + (1 if len(current) > 1 else 0)
    if current:
        chunks.append("\n".join(current))
    if not chunks:
        raise ValueError("历史对话不能为空")
    return chunks


def format_turns_source(turns: Iterable[Dict[str, Any]]) -> str:
    """创新点 1：保留历史 Session 的完整说话者标记，作为 Episode 原文。"""

    return "\n".join(turn_units(turns, 10**9))


class CoverageReviewParseError(ValueError):
    """创新点 4：复核文本无法解析为 JSON/Python 字面量。"""


class CoverageReviewShapeError(ValueError):
    """创新点 4：复核对象可解析，但缺少约定的报告结构。"""


class SemanticCoverageReviewer:
    """创新点 4：逐来源轮次审计明确遗漏，且不把空补录视为覆盖证明。"""

    REVIEW_SCHEMA: Dict[str, Any] = {
        "type": "object",
        "properties": {"turn_reviews": {"type": "array", "items": {
            "type": "object",
            "properties": {
                "source_role": {"type": "string", "enum": ["user", "assistant", "system", "tool"]},
                "source_turn_index": {"type": "integer", "minimum": 0},
                "missing_facts": {"type": "array", "items": {
                    "type": "object", "properties": {
                        "content": {"type": "string"},
                        "source_quote": {"type": "string"},
                        "temporal": TEMPORAL_OUTPUT_SCHEMA,
                        "replaces_content": {"type": ["string", "null"]},
                    },
                    "required": ["content", "source_quote", "temporal"],
                    "additionalProperties": False,
                }},
            },
            "required": ["source_role", "source_turn_index", "missing_facts"],
            "additionalProperties": False,
        }}},
        "required": ["turn_reviews"], "additionalProperties": False,
    }

    def __init__(self, controller: Any, retries: int = 5, stage: str = "原子事实覆盖复核") -> None:
        """创新点 4：retries 是首次请求之外的最多调用次数。"""

        if retries < 0:
            raise ValueError("覆盖复核重试次数不能小于零")
        self.controller = controller
        self.retries = retries
        self.stage = stage

    @staticmethod
    def needs_review(conversation: str) -> bool:
        """创新点 4：所有非空来源轮次均需复核，不能靠时间关键词推断覆盖。"""

        return bool(SemanticCoverageReviewer._source_turns(conversation))

    @staticmethod
    def _source_turns(conversation: str) -> Dict[tuple[int, str], str]:
        """创新点 4：按来源标记拆分待审原文；长轮次的同号片段合并。"""

        markers = list(re.finditer(r"\[turn=(\d+) role=(user|assistant|system|tool)\]", conversation))
        if not markers:
            return {(0, "user"): conversation.strip()} if conversation.strip() else {}
        turns: Dict[tuple[int, str], str] = {}
        for position, marker in enumerate(markers):
            end = markers[position + 1].start() if position + 1 < len(markers) else len(conversation)
            body = re.sub(r"^\s*\[source_observed_at=[^]]+\]\s*", "", conversation[marker.end():end]).strip()
            if body:
                key = (int(marker.group(1)), marker.group(2))
                turns[key] = (turns.get(key, "") + " " + body).strip()
        return turns

    @staticmethod
    def prompt(conversation: str, candidates: Sequence[AtomicFactCandidate], error: str = "",
               reference_context: str = "", *,
               target_turns: Optional[Sequence[tuple[int, str]]] = None,
               turn_issues: Optional[Dict[tuple[int, str], str]] = None) -> str:
        """创新点 4：要求逐轮列出遗漏与原文引句，且不得改写已有 Atom。"""

        existing = json.dumps(
            {"facts": [{"content": item.content, "source_role": item.source_turn_role,
                        "source_turn_index": item.source_turn_index} for item in candidates]},
            ensure_ascii=False,
        )
        repair = (
            f"\nThe previous audit response was invalid JSON: {error}. Return JSON only.\n"
            if error else ""
        )
        targeted = ""
        if target_turns is not None:
            labels = ", ".join(f"turn={index} role={role}" for index, role in target_turns)
            issues = "; ".join(
                f"turn={index} role={role}: {(turn_issues or {}).get((index, role), 'not yet audited')}"
                for index, role in target_turns
            )
            targeted = (
                "\nThis is a targeted recovery. Review ONLY these unfinished source turns: "
                f"{labels}. Valid reports for other turns have already been retained; do not repeat them. "
                f"Previous issues: {issues}. Return one row for each requested turn, including "
                "missing_facts=[] when it proposes no additions. Correct invalid facts or temporal "
                "objects instead of repeating them.\n"
            )
        return f"""Audit the first-pass atomic facts against EACH source turn in the conversation fragment.
Return JSON only: {{"turn_reviews":[{{"source_role":"user","source_turn_index":0,"missing_facts":[{{"content":"one missing self-contained fact","source_quote":"exact words from that turn","temporal":null}}]}}]}}.

Return exactly one turn_reviews entry for every nonempty [turn=N role=...] in the target fragment, including turns with no omissions (missing_facts=[]). If no marker exists, use user turn 0.
Within each turn, identify every explicit, independently assessable claim and event predicate BEFORE comparing it with the existing Atoms. A turn with one Atom may still omit another topic or an event folded into that Atom. For example, taking a flight and earning miles afterward are separate events.
Add only missing claims directly stated in THAT turn. For each addition, copy a nonempty source_quote verbatim from that same turn. The quote must support its action, quantity, negation and time. Earlier turns may resolve a pronoun only if exactly one antecedent is supported; they must not supply a new event, quantity, time or uncertain identity. Never use world knowledge to fill gaps.
If an existing Atom combines two independent events, return BOTH separate event facts as missing_facts and set replaces_content to that exact existing Atom content on BOTH entries. Otherwise omit replaces_content. Never replace a fact unless all its distinct event predicates are represented by the replacements; preserve negation, causal link, quantity, participant, source, and each event's own temporal object.
Preserve participant, action, object, quantity, and the time expression that belongs to this event. Do not assign another event's date to it. A new assistant recommendation stays attributed to the assistant; an assistant echo of a user fact is not new. Do not repeat an existing Atom.
For each added fact, include temporal under temporal_schema_v2 in this SAME response; use null when event identity is uncertain. Never invent a date or source turn. An empty missing_facts list means this audit proposed no additions, not that complete coverage has been proven.
{repair}
{targeted}
Existing extracted facts:
{existing}

Earlier turns for unique pronoun resolution ONLY (never extract facts from here):
{reference_context or '(none)'}

Conversation fragment:
{conversation}"""

    @staticmethod
    def _parse_review(raw: str) -> Dict[str, Any]:
        """创新点 4：解析带围栏或 Python 布尔值的单个复核对象。"""

        cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw.strip(), flags=re.I).strip()
        try:
            value = json.loads(cleaned)
        except json.JSONDecodeError:
            try:
                value = ast.literal_eval(cleaned)
            except (ValueError, SyntaxError) as exc:
                raise CoverageReviewParseError("覆盖复核不是有效 JSON 对象") from exc
        if not isinstance(value, dict) or not isinstance(value.get("turn_reviews"), list):
            raise CoverageReviewShapeError("覆盖复核缺少 turn_reviews 数组")
        return value

    @staticmethod
    def _numbers(value: str) -> set[str]:
        """创新点 4：新增事实中的数字必须能在该轮引句中逐项找到。"""

        return {item.replace(",", "") for item in re.findall(r"\d[\d,]*(?:\.\d+)?", value)}

    @staticmethod
    def _qualifiers_supported(fact: str, quote: str, reference_context: str) -> bool:
        """创新点 4：核对可直接观察的专名、否定和因果限定词。"""

        names = {
            token.casefold() for token in re.findall(r"\b[A-Z][A-Za-z0-9]+\b", fact)
            if token.casefold() not in {"the", "a", "an", "user", "i"}
        }
        support = (quote + " " + reference_context).casefold()
        if any(re.search(rf"\b{re.escape(name)}\b", support) is None for name in names):
            return False
        cues = (
            r"\b(?:not|never|no longer|didn't|doesn't|can't|cannot|won't)\b|"
            r"没有|从未|不再|未曾",
            r"\b(?:after|before|because|due to)\b|之后|之前|由于|因为|导致",
        )
        return all(not re.search(cue, fact, re.I) or re.search(cue, quote, re.I)
                   for cue in cues)

    @staticmethod
    def _split_qualifiers_preserved(original: str, replacements: Sequence[AtomicFactCandidate]) -> bool:
        """创新点 1：拆分只核对可直接观察的数量、专名及否定/因果词。"""

        combined = " ".join(item.content for item in replacements)
        if not SemanticCoverageReviewer._numbers(original).issubset(
            SemanticCoverageReviewer._numbers(combined)
        ):
            return False
        def names(value: str) -> set[str]:
            return {
                token.casefold() for token in re.findall(r"\b[A-Z][A-Za-z0-9]+\b", value)
                if token.casefold() not in {"the", "a", "an", "user", "i"}
            }
        replacement_words = {token.casefold() for token in re.findall(r"\b[A-Za-z0-9]+\b", combined)}
        if not names(original).issubset(replacement_words):
            return False
        cues = (r"\b(?:not|never|no longer|didn't|doesn't|can't|cannot|won't|"
                r"after|before|because|due to)\b|没有|从未|不再|未曾|之后|之前|由于|因为|导致")
        old_cues = {match.group(0).casefold() for match in re.finditer(cues, original, re.I)}
        new_cues = {match.group(0).casefold() for match in re.finditer(cues, combined, re.I)}
        return old_cues.issubset(new_cues)

    @staticmethod
    def _target_conversation(
        turns: Dict[tuple[int, str], str],
        requested: Sequence[tuple[int, str]],
        source_observed_at: Optional[Dict[int, Optional[str]]],
    ) -> str:
        """创新点 4：恢复请求只携带未完成轮次及其原有时间锚点。"""

        fragments: List[str] = []
        for index, role in requested:
            observed = (source_observed_at or {}).get(index)
            marker = f"[source_observed_at={observed}] " if observed is not None else ""
            fragments.append(f"[turn={index} role={role}] {marker}{turns[index, role]}")
        return "\n".join(fragments)

    def _validate_row(
        self,
        row: Dict[str, Any],
        turns: Dict[tuple[int, str], str],
        candidates: Sequence[AtomicFactCandidate],
        conversation: str,
        source_chunk_index: int,
        reference_context: str,
        source_observed_at: Optional[Dict[int, Optional[str]]],
    ) -> Dict[str, Any]:
        """创新点 4：一轮的补录及复合 Atom 替换作为不可拆的校验单元。"""

        if not isinstance(row, dict):
            raise ValueError("覆盖复核轮次必须是对象")
        index, role = row.get("source_turn_index"), row.get("source_role")
        if not isinstance(index, int) or isinstance(index, bool) or (index, role) not in turns:
            raise ValueError("覆盖复核来源轮次或角色不在当前分块")
        missing = row.get("missing_facts")
        if not isinstance(missing, list):
            raise ValueError("覆盖复核缺少 missing_facts 数组")
        validate_atomic_sources(
            [{"source_turn_role": role, "source_turn_index": index}], conversation,
        )
        existing = {
            (item.content, item.source_turn_role, item.source_turn_index)
            for item in candidates
        }
        additions: List[AtomicFactCandidate] = []
        accepted: List[Dict[str, str]] = []
        replacements: Dict[tuple[str, str, int], List[AtomicFactCandidate]] = {}
        for item in missing:
            if not isinstance(item, dict) or "temporal" not in item:
                raise ValueError("补录候选缺少 Temporal Schema v2 字段")
            fact, quote = item.get("content"), item.get("source_quote")
            if (not isinstance(fact, str) or not fact.strip()
                    or not isinstance(quote, str) or not quote.strip()):
                raise ValueError("补录事实或原文引句为空")
            fact, quote = fact.strip(), quote.strip()
            if quote not in turns[index, role]:
                raise ValueError("补录引句未出现在对应来源轮次")
            if not self._numbers(fact).issubset(self._numbers(quote)):
                raise ValueError("补录事实包含来源引句没有的数字")
            if not self._qualifiers_supported(fact, quote, reference_context):
                raise ValueError("补录事实中的专名、否定或因果限定缺少来源支持")
            temporal = item["temporal"]
            recovery_status = "provided" if temporal is not None else "not_needed"
            if temporal is None and role == "user":
                # 复核已确认事实来源后，只请求该事实的 Event/Time；失败不丢 Atom。
                temporal, recovery_status = recover_temporal_from_turn(
                    self.controller, fact, role, index, turns[index, role],
                    (source_observed_at or {}).get(index), source_quote=quote,
                )
            if temporal is not None:
                checked = build_temporal_record(
                    "coverage_candidate", temporal, (source_observed_at or {}).get(index),
                    role, index, content=fact, source_turn_text=turns[index, role],
                )
                if (checked["validation_status"] == "invalid"
                        and checked["validation_errors"] == [
                            "原始来源轮次存在更明确时间，无法证明其与当前事件的关系"
                        ] and isinstance(temporal, dict)
                        and isinstance(temporal.get("time"), dict)
                        and temporal["time"].get("basis") == "observed_fallback"):
                    # 只撤销未经证明的日期，保留原事件供复合 Atom 整组替换校验。
                    undated = copy.deepcopy(temporal)
                    undated["time"].update({
                        "event_time": None, "precision": "unknown", "basis": "ambiguous",
                        "anchor_turn_index": None, "period": None, "interval": None,
                    })
                    rechecked = build_temporal_record(
                        "coverage_candidate", undated, (source_observed_at or {}).get(index),
                        role, index, content=fact, source_turn_text=turns[index, role],
                    )
                    if rechecked["validation_status"] == "valid":
                        temporal, checked = undated, rechecked
                        recovery_status = "unverified_date_removed"
                if checked["validation_status"] != "valid":
                    detail = "；".join(checked["validation_errors"])
                    raise ValueError(f"补录事实的时间未通过 Temporal Schema v2 校验：{detail}")
                expression = checked["time"].get("source_expression")
                if isinstance(expression, str) and expression.casefold() not in quote.casefold():
                    raise ValueError("补录时间表达未出现在对应来源引句")
                temporal = {"event": checked["event"], "time": checked["time"]}
            replaces_content = item.get("replaces_content")
            if replaces_content is not None and (
                not isinstance(replaces_content, str)
                or (replaces_content, role, index) not in existing
            ):
                raise ValueError("待拆分 Atom 不在对应来源轮次")
            event = temporal.get("event") if isinstance(temporal, dict) else None
            if role == "assistant" and re.match(r"(?i)^(?:the user\b|user\b|用户)", fact):
                raise ValueError("助手轮次的补录事实不能直接写成用户已发生事实")
            if (role == "assistant" and isinstance(event, dict)
                    and event.get("assertion") == "completed"
                    and str(event.get("subject", "")).casefold() in
                    {"user", "the user", "用户", "我"}):
                raise ValueError("助手轮次不能补录为用户已完成事件")
            identity = (fact, role, index)
            if identity in existing:
                if replaces_content is not None:
                    raise ValueError("拆分替换与已有 Atom 重复")
                continue
            candidate = AtomicFactCandidate(
                fact, source_chunk_index, role, index, temporal,
            )
            additions.append(candidate)
            if replaces_content is not None:
                replacements.setdefault(
                    (replaces_content, role, index), [],
                ).append(candidate)
            existing.add(identity)
            accepted.append({"content": fact, "source_quote": quote,
                             "temporal_recovery_status": recovery_status})

        for original, split_facts in replacements.items():
            original_records = [
                item for item in candidates if (
                    item.content, item.source_turn_role, item.source_turn_index,
                ) == original
            ]
            if len(original_records) != 1:
                raise ValueError("待拆分 Atom 缺少唯一的原事件记录")
            original_temporal = original_records[0].temporal
            original_event = (
                original_temporal.get("event")
                if isinstance(original_temporal, dict) else None
            )
            if not isinstance(original_event, dict) or not all(
                isinstance(original_event.get(field), str) and original_event[field].strip()
                for field in ("subject", "action", "object")
            ):
                raise ValueError("待拆分 Atom 缺少可核对的原事件身份")
            original_key = tuple(str(original_event[field]).casefold() for field in
                                 ("subject", "action", "object"))
            event_keys = set()
            for split_fact in split_facts:
                split_event = split_fact.temporal["event"]
                event_keys.add(tuple(str(split_event[field]).casefold() for field in
                                     ("subject", "action", "object")))
            if len(split_facts) < 2 or len(event_keys) != len(split_facts):
                raise ValueError("拆分替换未覆盖至少两个不同事件")
            if original_key not in event_keys:
                raise ValueError("拆分替换没有保留原 Atom 的事件身份")
            if not self._split_qualifiers_preserved(original[0], split_facts):
                raise ValueError("拆分替换丢失原 Atom 的数量、专名、否定或因果词")
        return {
            "additions": additions,
            "accepted": accepted,
            "superseded": list(replacements),
        }

    def review(
        self,
        conversation: str,
        candidates: Sequence[AtomicFactCandidate],
        source_chunk_index: int,
        reference_context: str = "",
        source_observed_at: Optional[Dict[int, Optional[str]]] = None,
    ) -> tuple[List[AtomicFactCandidate], Dict[str, Any]]:
        """创新点 4：逐轮保留有效审计，按调用预算定向恢复未完成轮次。"""

        turns = self._source_turns(conversation)
        if not turns:
            return [], {
                "semantic_coverage_status": "not_needed",
                "semantic_coverage_review_status": "not_needed",
                "semantic_coverage_attempts": [],
                "semantic_coverage_turns": [],
                "semantic_recovered_fact_count": 0,
                "semantic_recovered_facts": [],
            }

        validated: Dict[tuple[int, str], Dict[str, Any]] = {}
        pending = set(turns)
        issues: Dict[tuple[int, str], str] = {}
        attempts: List[Dict[str, Any]] = []
        queue = deque([(list(turns), "full")])
        json_error = ""
        while queue and pending and len(attempts) < self.retries + 1:
            requested, mode = queue.popleft()
            batch = [key for key in requested if key in pending]
            if not batch:
                continue
            input_text = (
                conversation if mode == "full" else
                self._target_conversation(turns, batch, source_observed_at)
            )
            in_scope = [
                item for item in candidates
                if (item.source_turn_index, item.source_turn_role) in batch
            ]
            attempt: Dict[str, Any] = {
                "attempt_index": len(attempts),
                "mode": mode,
                "requested_turns": [
                    {"source_turn_index": index, "source_role": role}
                    for index, role in batch
                ],
            }
            started = time.monotonic()
            raw = ""
            valid_in_attempt: List[tuple[int, str]] = []
            try:
                prompt = self.prompt(
                    input_text, in_scope, json_error if mode != "full" else "",
                    reference_context,
                    target_turns=batch if mode != "full" else None,
                    turn_issues=issues,
                )
                structured = getattr(self.controller, "_complete_json", None)
                raw = (
                    structured(self.stage, prompt, self.REVIEW_SCHEMA)
                    if callable(structured) else self.controller._complete(self.stage, prompt)
                )
            except Exception as exc:
                attempt.update({
                    "status": "error", "error_kind": "model_error",
                    "error_type": type(exc).__name__, "error": str(exc),
                    "raw_preview": raw[:2000],
                })
                for key in batch:
                    issues[key] = f"复核调用失败：{exc}"
                json_error = ""
            else:
                try:
                    rows = self._parse_review(raw)["turn_reviews"]
                except (CoverageReviewParseError, CoverageReviewShapeError) as exc:
                    kind = (
                        "json_error" if isinstance(exc, CoverageReviewParseError)
                        else "schema_error"
                    )
                    attempt.update({
                        "status": "error", "error_kind": kind,
                        "error_type": type(exc).__name__, "error": str(exc),
                        "raw_preview": raw[:2000],
                    })
                    for key in batch:
                        issues[key] = str(exc)
                    json_error = str(exc) if kind == "json_error" else ""
                else:
                    json_error = ""
                    counts: Dict[tuple[int, str], int] = {}
                    invalid_rows: List[Dict[str, Any]] = []
                    for row in rows:
                        if not isinstance(row, dict):
                            invalid_rows.append({"error": "覆盖复核轮次必须是对象"})
                            continue
                        key = (row.get("source_turn_index"), row.get("source_role"))
                        if key not in batch:
                            invalid_rows.append({
                                "source_turn_index": row.get("source_turn_index"),
                                "source_role": row.get("source_role"),
                                "error": "来源轮次或角色不在本次复核范围",
                            })
                            for expected in batch:
                                if expected[0] == row.get("source_turn_index"):
                                    issues[expected] = "模型报告了错误的来源角色"
                            continue
                        counts[key] = counts.get(key, 0) + 1
                    for row in rows:
                        if not isinstance(row, dict):
                            continue
                        key = (row.get("source_turn_index"), row.get("source_role"))
                        if key not in batch:
                            continue
                        if counts[key] != 1:
                            issues[key] = "同一来源轮次被重复报告"
                            if counts[key] > 1:
                                counts[key] = 0
                                invalid_rows.append({
                                    "source_turn_index": key[0], "source_role": key[1],
                                    "error": issues[key],
                                })
                            continue
                        try:
                            result = self._validate_row(
                                row, turns, candidates, conversation,
                                source_chunk_index, reference_context, source_observed_at,
                            )
                        except (ValueError, TypeError, KeyError) as exc:
                            issues[key] = str(exc)
                            invalid_rows.append({
                                "source_turn_index": key[0], "source_role": key[1],
                                "error": str(exc),
                            })
                            continue
                        validated[key] = result
                        pending.discard(key)
                        issues.pop(key, None)
                        valid_in_attempt.append(key)
                    missing = [key for key in batch if key in pending]
                    for key in missing:
                        issues.setdefault(key, "上一份复核未报告该来源轮次")
                    if not missing and not invalid_rows:
                        attempt["status"] = "ok"
                    else:
                        attempt["status"] = "partial" if valid_in_attempt else "error"
                        attempt["error_kind"] = (
                            "invalid_rows" if invalid_rows else "incomplete_report"
                        )
                        attempt["error"] = (
                            f"未完成来源轮次：{', '.join(str(key[0]) for key in missing)}"
                        )
                    attempt.update({
                        "valid_turns": [
                            {"source_turn_index": index, "source_role": role}
                            for index, role in valid_in_attempt
                        ],
                        "pending_turns": [
                            {"source_turn_index": index, "source_role": role}
                            for index, role in missing
                        ],
                        "invalid_rows": invalid_rows,
                        "raw_preview": raw[:2000],
                    })
            finally:
                attempt["seconds"] = round(time.monotonic() - started, 3)
                attempts.append(attempt)

            remaining = [key for key in batch if key in pending]
            if remaining:
                if mode == "full" or valid_in_attempt:
                    queue.append((remaining, "targeted"))
                elif len(remaining) > 1:
                    middle = len(remaining) // 2
                    queue.append((remaining[:middle], "targeted"))
                    queue.append((remaining[middle:], "targeted"))

        additions: List[AtomicFactCandidate] = []
        superseded: List[tuple[str, str, int]] = []
        audits: List[Dict[str, Any]] = []
        for key in turns:
            index, role = key
            result = validated.get(key)
            accepted = result["accepted"] if result is not None else []
            if result is not None:
                additions.extend(result["additions"])
                superseded.extend(result["superseded"])
            audits.append({
                "source_turn_index": index, "source_role": role,
                "initial_fact_count": sum(
                    item.source_turn_index == index and item.source_turn_role == role
                    for item in candidates
                ),
                "semantic_coverage_status": (
                    "missing_detected" if accepted else "no_additions_found"
                ) if result is not None else "review_failed",
                "coverage_review_status": "complete" if result is not None else "failed",
                "semantic_recovered_fact_count": len(accepted),
                "accepted_missing_facts": accepted,
            })
        review_status = (
            "complete" if not pending else "partial" if validated else "failed"
        )
        coverage_status = (
            "missing_detected" if additions else "no_additions_found"
        ) if review_status == "complete" else (
            "review_partial" if review_status == "partial" else "review_failed"
        )
        audit: Dict[str, Any] = {
            "semantic_coverage_status": coverage_status,
            "semantic_coverage_review_status": review_status,
            "semantic_coverage_attempts": attempts,
            "semantic_coverage_turns": audits,
            "semantic_coverage_pending_turns": [
                {"source_turn_index": index, "source_role": role}
                for index, role in turns if (index, role) in pending
            ],
            "semantic_recovered_fact_count": len(additions),
            "semantic_recovered_facts": [item.content for item in additions],
            "semantic_superseded_facts": [
                {"content": content, "source_role": role, "source_turn_index": index}
                for content, role, index in superseded
            ],
        }
        if pending:
            audit["semantic_coverage_failure_kind"] = attempts[-1].get(
                "error_kind", "unresolved_turns",
            )
            audit["semantic_coverage_budget_exhausted"] = len(attempts) >= self.retries + 1
        return additions, audit


class EpisodeIngestionService:
    """创新点 1：让交互入口与 benchmark 共用同一摄取事务。"""

    def __init__(
        self,
        extractor: AtomicFactExtractor,
        coverage_reviewer: Optional[SemanticCoverageReviewer] = None,
    ) -> None:
        self.extractor = extractor
        self.coverage_reviewer = coverage_reviewer

    def prepare_turns(
        self,
        turns: Sequence[Dict[str, Any]],
        observed_at: str,
        source_text: Optional[str] = None,
    ) -> PreparedEpisode:
        """创新点 1：所有分块成功且覆盖审计结束后才产生可写入 Episode。"""

        chunks = chunk_turns(turns, self.extractor.max_chars)
        return self._prepare_chunks(turns, chunks, observed_at, source_text)

    def _prepare_chunks(
        self,
        turns: Sequence[Dict[str, Any]],
        chunks: List[str],
        observed_at: str,
        source_text: Optional[str] = None,
        reference_contexts: Optional[Sequence[str]] = None,
    ) -> PreparedEpisode:
        """创新点 1：两种抽取粒度共用覆盖复核、去重和 Episode 原文。"""

        candidates, diagnostics = self.extractor.extract_chunks(
            chunks, observed_at, reference_contexts=reference_contexts,
            full_source_turns={
                (index, str(turn.get("role", "unknown")).strip().casefold()):
                str(turn.get("content", "")).strip()
                for index, turn in enumerate(turns)
            },
            full_turn_observed_at={
                index: turn.get("observed_at", observed_at)
                for index, turn in enumerate(turns)
            },
        )
        by_chunk: Dict[int, List[AtomicFactCandidate]] = {}
        for candidate in candidates:
            by_chunk.setdefault(candidate.source_chunk_index, []).append(candidate)

        merged: List[AtomicFactCandidate] = []
        for chunk_index, conversation in enumerate(chunks):
            current = list(by_chunk.get(chunk_index, []))
            diagnostics[chunk_index]["initial_fact_count"] = len(current)
            if self.coverage_reviewer is not None:
                reference = (reference_contexts[chunk_index]
                             if reference_contexts is not None else "")
                additions, audit = self.coverage_reviewer.review(
                    conversation, current, chunk_index, reference,
                    {index: turn.get("observed_at", observed_at)
                     for index, turn in enumerate(turns)},
                )
            else:
                additions, audit = [], {
                    "semantic_coverage_status": "disabled",
                    "semantic_coverage_review_status": "not_needed",
                    "semantic_coverage_attempts": [],
                    "semantic_coverage_turns": [],
                    "semantic_coverage_pending_turns": [],
                    "semantic_recovered_fact_count": 0,
                    "semantic_recovered_facts": [],
                }
            current.extend(additions)
            superseded = {
                (row["content"], row["source_role"], row["source_turn_index"])
                for row in audit.get("semantic_superseded_facts", [])
            }
            if superseded:
                current = [item for item in current if (
                    item.content, item.source_turn_role, item.source_turn_index,
                ) not in superseded]
            diagnostics[chunk_index].update(audit)
            diagnostics[chunk_index]["fact_count"] = len(current)
            merged.extend(current)

        unique: List[AtomicFactCandidate] = []
        seen: set[tuple[str, str, int | None, str]] = set()
        for candidate in merged:
            key = (candidate.content, candidate.source_turn_role, candidate.source_turn_index,
                   json.dumps(candidate.temporal, sort_keys=True, ensure_ascii=False))
            if key not in seen:
                seen.add(key)
                unique.append(candidate)
        return PreparedEpisode(
            source_text=source_text if source_text is not None else format_turns_source(turns),
            observed_at=observed_at,
            candidates=unique,
            diagnostics=diagnostics,
            turn_observed_at={
                index: turn.get("observed_at", observed_at)
                for index, turn in enumerate(turns)
            },
            turn_time_source={
                index: "turn" if "observed_at" in turn else "session_inherited"
                for index, turn in enumerate(turns)
            },
            turn_source_text={
                index: str(turn.get("content", "")).strip()
                for index, turn in enumerate(turns)
            },
        )

    def prepare_text(self, source_text: str, observed_at: str) -> PreparedEpisode:
        """创新点 1：普通交互也通过带 user 来源的一轮 Episode 进入统一链路。"""

        return self.prepare_turns(
            [{"role": "user", "content": source_text}],
            observed_at,
            source_text=source_text,
        )

    @staticmethod
    def write_prepared(
        system: Any,
        prepared: PreparedEpisode,
        *,
        time: Optional[str] = None,
        observed_at: Optional[str] = None,
        episode_id: Optional[str] = None,
        analyze_metadata: bool = True,
        note_id_factory: Optional[Callable[[int, AtomicFactCandidate], str]] = None,
        on_atom_written: Optional[Callable[[int, str, str], None]] = None,
    ) -> EpisodeWriteResult:
        """创新点 1：将全部候选作为一次 ROAM 事务写入，任一失败则整体回滚。"""

        items: List[Dict[str, Any]] = []
        for index, candidate in enumerate(prepared.candidates):
            item: Dict[str, Any] = {
                "content": candidate.content,
                "source_chunk_index": candidate.source_chunk_index,
                "source_turn_role": candidate.source_turn_role,
                "source_turn_index": candidate.source_turn_index,
                "temporal": candidate.temporal,
                "source_temporal_before_repair": candidate.source_temporal_before_repair,
                "source_repair_applied": candidate.source_repair_applied,
                "source_before_repair": candidate.source_before_repair,
                "source_observed_at": prepared.turn_observed_at.get(candidate.source_turn_index),
                "source_time_provenance": prepared.turn_time_source.get(candidate.source_turn_index, "unknown"),
                "source_turn_text": prepared.turn_source_text.get(candidate.source_turn_index),
            }
            if note_id_factory is not None:
                item["id"] = note_id_factory(index, candidate)
            items.append(item)
        written_episode_id, memory_ids = system.add_episode(
            prepared.source_text,
            items,
            time=time or prepared.observed_at,
            observed_at=observed_at or prepared.observed_at,
            episode_id=episode_id,
            analyze_metadata=analyze_metadata,
            on_atom_written=on_atom_written,
        )
        return EpisodeWriteResult(written_episode_id, memory_ids, prepared)

