"""Temporal Schema v2：仅对写入阶段的单个 Atom 做有界时间恢复。"""

from __future__ import annotations

import copy
from datetime import date
import time
from typing import Any, Dict, Optional

from .atomic_ingestion import recover_temporal_from_turn
from .temporal_index import (
    DEFAULT_TIME_ZONE,
    _expression_days,
    _multiple_point_days,
    _relative_day,
    _source_calendar_observed_at,
    build_temporal_ingestion_audit,
    build_temporal_record,
)


# 只复核时间归属或时间表达错误；事件身份、来源元数据及发生性错误不能靠时间补丁掩盖。
RECOVERABLE_TIME_ERRORS = frozenset({
    "日级精度缺少事件日期",
    "明确日期表达与事件日期不一致",
    "相对日期未能由同轮来源时间核验",
    "来源时间表达未出现在原子事实文本中",
    "来源时间表达未出现在对应原始来源轮次",
    "时间锚点与事实来源轮次不一致",
    "相对时间或回退缺少同轮锚点",
    "单个原子事实含多个不同事件日期，无法证明该日期归属",
    "原始来源轮次存在更明确时间，无法证明其与当前事件的关系",
    "回退日期与来源轮次日期不一致",
    "明确或粗粒度时间表达不得降级为 observed_fallback",
})


def _field_changes(before: Any, after: Any) -> Dict[str, Dict[str, Any]]:
    """创新点 4：记录一次局部恢复对 Event/Time 字段的实际改动。"""

    if not isinstance(before, dict) or not isinstance(after, dict):
        return {}
    changes: Dict[str, Dict[str, Any]] = {}
    for section in ("event", "time"):
        left, right = before.get(section), after.get(section)
        if not isinstance(left, dict) or not isinstance(right, dict):
            if left != right:
                changes[section] = {"before": copy.deepcopy(left), "after": copy.deepcopy(right)}
            continue
        for key in sorted(left.keys() | right.keys()):
            if left.get(key) != right.get(key):
                changes[f"{section}.{key}"] = {
                    "before": copy.deepcopy(left.get(key)),
                    "after": copy.deepcopy(right.get(key)),
                }
    return changes


def _deterministic_day_candidate(
    temporal: Any, initial: Dict[str, Any], content: str,
    source_turn_text: str, observed_at: Any, time_zone: str,
) -> tuple[Optional[Dict[str, Any]], str]:
    """创新点 4：只补同轮唯一、Atom 自身也明确携带的缺失日级日期。"""

    if initial["validation_errors"] != ["日级精度缺少事件日期"]:
        return None, "other_validation_error"
    raw_time = temporal.get("time") if isinstance(temporal, dict) else None
    if not isinstance(raw_time, dict) or raw_time.get("event_time") is not None:
        return None, "not_missing_day"
    basis, expression = raw_time.get("basis"), raw_time.get("source_expression")
    if (raw_time.get("precision") != "day" or basis not in {"explicit_date", "relative_expression"}
            or not isinstance(expression, str) or not expression.strip()):
        return None, "no_unambiguous_day_expression"
    if (content.casefold().count(expression.casefold()) != 1
            or source_turn_text.casefold().count(expression.casefold()) != 1):
        return None, "source_expression_not_unique"
    try:
        anchor: date = _source_calendar_observed_at(str(observed_at), time_zone).date()
    except (TypeError, ValueError):
        return None, "source_time_unavailable"
    if _multiple_point_days(content, anchor) or _multiple_point_days(source_turn_text, anchor):
        return None, "multiple_source_dates"
    if basis == "explicit_date":
        days = _expression_days(expression, anchor)
        source_days = _expression_days(source_turn_text, anchor)
        if len(days) != 1 or source_days != days:
            return None, "date_not_unique_in_source"
        day = days[0]
    else:
        day = _relative_day(expression, anchor)
        if day is None:
            return None, "relative_day_unresolved"
    proposed = copy.deepcopy(temporal)
    proposed["time"]["event_time"] = day.isoformat()
    return proposed, "candidate"


def validate_and_repair_temporal(
    atom_id: str, content: str, source_role: str, source_turn_index: Optional[int],
    observed_at: Any, source_turn_text: Optional[str], raw_temporal: Any,
    controller: Any, *, time_zone: str = DEFAULT_TIME_ZONE,
    source_time_provenance: str = "unknown", source_repair_applied: bool = False,
    source_temporal_before_repair: Any = None,
    source_before_repair: Optional[Dict[str, Any]] = None,
) -> tuple[Dict[str, Any], Dict[str, Any], Dict[str, float]]:
    """创新点 4：首次校验后只修复本 Atom 的时间；任何失败保留原正式结果。"""

    def check(candidate: Any) -> Dict[str, Any]:
        return build_temporal_record(
            atom_id, candidate, observed_at, source_role, source_turn_index,
            content=content, time_zone=time_zone,
            source_time_provenance=source_time_provenance,
            source_turn_text=source_turn_text,
        )

    started = time.perf_counter()
    initial = check(raw_temporal)
    validation_seconds = time.perf_counter() - started
    started = time.perf_counter()
    audit = build_temporal_ingestion_audit(
        atom_id,
        source_temporal_before_repair if source_repair_applied else raw_temporal,
        raw_temporal, initial,
        source_repair_applied=source_repair_applied,
        source_before_repair=source_before_repair,
    )
    audit_seconds = time.perf_counter() - started
    audit.update({"repair_candidate": False, "extra_llm_calls": 0, "repair_seconds": 0.0})
    metrics = {"temporal_validation_seconds": validation_seconds,
               "temporal_ingestion_audit_seconds": audit_seconds,
               "temporal_repair_seconds": 0.0}
    if initial["validation_status"] != "invalid":
        return initial, audit, metrics

    repair_started = time.perf_counter()
    final = initial
    errors = set(initial["validation_errors"])
    grounded = (
        isinstance(source_turn_text, str) and bool(source_turn_text.strip())
        and source_role in {"user", "assistant", "system", "tool"}
        and type(source_turn_index) is int and source_turn_index >= 0
        and initial.get("observed_at") is not None
        and audit["event_validation"] == "valid"
        and isinstance(raw_temporal, dict)
        and raw_temporal["event"].get("assertion") in {"completed", "ongoing", "planned"}
    )
    eligible = bool(grounded and errors and errors <= RECOVERABLE_TIME_ERRORS)
    audit["repair_candidate"] = eligible
    if eligible and "日级精度缺少事件日期" in errors:
        try:
            proposed, reason = _deterministic_day_candidate(
                raw_temporal, initial, content, source_turn_text, observed_at, time_zone,
            )
        except Exception as exc:
            proposed, reason = None, "deterministic_error"
            deterministic_error_type = type(exc).__name__
        attempt: Dict[str, Any] = {
            "method": "deterministic", "status": "skipped" if proposed is None else "invalid",
            "reason": reason, "model_calls": 0,
            "candidate_before": copy.deepcopy(raw_temporal),
            "candidate_after": copy.deepcopy(proposed),
            "field_changes": _field_changes(raw_temporal, proposed),
            "error_codes": [],
        }
        if reason == "deterministic_error":
            attempt["error_type"] = deterministic_error_type
        if proposed is not None:
            try:
                checked = check(proposed)
            except Exception as exc:
                attempt["status"] = "revalidation_error"
                attempt["error_type"] = type(exc).__name__
            else:
                attempt["status"] = checked["validation_status"]
                attempt["error_codes"] = copy.deepcopy(checked["validation_errors"])
                if checked["validation_status"] == "valid":
                    final = checked
        audit["repair_attempts"].append(attempt)

    model_available = (callable(getattr(controller, "_complete_json", None))
                       or callable(getattr(controller, "_complete", None)))
    if final["validation_status"] != "valid" and eligible and source_repair_applied:
        audit["repair_attempts"].append({
            "method": "llm_targeted", "status": "skipped_prior_source_repair",
            "model_calls": 0, "error_codes": [],
        })
    elif final["validation_status"] != "valid" and eligible and not model_available:
        audit["repair_attempts"].append({
            "method": "llm_targeted", "status": "skipped_model_unavailable",
            "model_calls": 0, "error_codes": [],
        })
    elif final["validation_status"] != "valid" and eligible:
        details: Dict[str, Any] = {}
        try:
            proposed, status = recover_temporal_from_turn(
                controller, content, source_role, source_turn_index,
                source_turn_text, observed_at, stage="原子事实时间定向复核",
                previous_temporal=raw_temporal,
                validation_errors=initial["validation_errors"],
                diagnostics=details, time_zone=time_zone,
            )
        except Exception as exc:
            # 包括提示词序列化在内的任何局部故障都不能使整条 Atom 写入失败。
            proposed, status = None, "recheck_failed"
            details["error_type"] = type(exc).__name__
        audit["extra_llm_calls"] += details.get("model_calls", 0)
        llm_attempt = {
            "method": "llm_targeted", "status": status,
            "model_calls": details.get("model_calls", 0),
            "candidate_before": copy.deepcopy(raw_temporal),
            "candidate_after": copy.deepcopy(details.get("proposed_temporal")),
            "field_changes": _field_changes(raw_temporal, details.get("proposed_temporal")),
            "error_codes": copy.deepcopy(details.get("validation_errors", [])),
        }
        for field in ("proposed_identity", "error_type"):
            if field in details:
                llm_attempt[field] = copy.deepcopy(details[field])
        if (proposed is not None and isinstance(raw_temporal, dict)
                and proposed.get("event") != raw_temporal.get("event")):
            # 此入口只处理时间错误，不允许模型顺手改写已经固定的事件身份。
            llm_attempt["status"] = "event_changed"
            proposed = None
        if proposed is not None:
            try:
                checked = check(proposed)
            except Exception as exc:
                llm_attempt["status"] = "revalidation_error"
                llm_attempt["error_type"] = type(exc).__name__
            else:
                llm_attempt["status"] = checked["validation_status"]
                llm_attempt["error_codes"] = copy.deepcopy(checked["validation_errors"])
                if checked["validation_status"] == "valid":
                    final = checked
        audit["repair_attempts"].append(llm_attempt)
    audit["final_validation_status"] = final["validation_status"]
    audit["repair_seconds"] = time.perf_counter() - repair_started
    metrics["temporal_repair_seconds"] = audit["repair_seconds"]
    return final, audit, metrics


def summarize_temporal_repairs(audits: Dict[str, Dict[str, Any]]) -> Dict[str, Any]:
    """创新点 4：从已写入审计计算恢复量与额外调用；不触碰正式时间索引。"""

    values = list(audits.values())
    attempts = [attempt for audit in values for attempt in audit.get("repair_attempts", [])]
    return {
        "atom_count": len(values),
        "initial_invalid_count": sum(a.get("initial_validation_status") == "invalid" for a in values),
        "repair_candidate_count": sum(bool(a.get("repair_candidate")) for a in values),
        "deterministic_repair_success_count": sum(
            a.get("method") == "deterministic" and a.get("status") == "valid" for a in attempts),
        "llm_repair_attempt_count": sum(
            a.get("method") == "llm_targeted" and a.get("model_calls", 0) > 0
            for a in attempts),
        "llm_repair_success_count": sum(
            a.get("method") == "llm_targeted" and a.get("status") == "valid" for a in attempts),
        "final_invalid_count": sum(a.get("final_validation_status") == "invalid" for a in values),
        "extra_llm_calls": sum(int(a.get("extra_llm_calls", 0)) for a in values),
        "repair_seconds": sum(float(a.get("repair_seconds", 0.0)) for a in values),
    }
