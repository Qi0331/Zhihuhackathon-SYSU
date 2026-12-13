"""问答证据包构建与轻量重排，不依赖外部服务。"""

from __future__ import annotations

from collections import Counter
import math
import re
from typing import Any, Dict, Iterable, List, Mapping, Sequence


_WORD = re.compile(r"[A-Za-z0-9_]+|[\u3400-\u9fff]")
_STOPWORDS = {
    "a", "an", "and", "are", "as", "at", "be", "by", "did", "do", "does", "for",
    "from", "had", "has", "have", "how", "i", "in", "is", "it", "last", "me", "my",
    "of", "on", "or", "the", "this", "that", "to", "was", "were", "what", "when",
    "which", "who", "with", "you", "your", "ago", "day", "days", "week", "weeks", "many",
    "month", "months", "year", "years",
}
_TOKEN_PATTERN = re.compile(r"[\u3400-\u9fff]|[A-Za-z0-9_]+|[^\s]")

# 创新点 2：统一回答证据包的默认硬预算；256 Ki tokens = 262,144 tokens。
DEFAULT_MEMORY_TOKEN_BUDGET = 256 * 1024


def _terms(text: str) -> set[str]:
    """提取可解释查询词，并处理常见英文屈折形式。

    不依赖词典或题目特例；例如 receive 与 received 共享 `receive` 这一候选形式。
    """

    result: set[str] = set()
    for raw in _WORD.findall(str(text)):
        token = raw.casefold()
        if not (len(token) > 1 or "\u3400" <= token <= "\u9fff") or token in _STOPWORDS:
            continue
        result.add(token)
        if token.isascii() and token.isalpha() and len(token) > 4:
            if token.endswith("ies"):
                result.add(token[:-3] + "y")
            elif token.endswith("ed"):
                result.add(token[:-2])
                result.add(token[:-1])
            elif token.endswith("s") and not token.endswith("ss"):
                result.add(token[:-1])
    return result


def _asks_for_new_advice(question: str) -> bool:
    """创新点 2：只识别明确的新建议请求；历史建议问答继续走事实证据排序。"""

    text = str(question).casefold()
    return bool(re.search(
        r"\b(?:can|could|would)\s+you\s+(?:suggest|recommend|propose)\b"
        r"|\b(?:any|some)\s+(?:suggestions?|recommendations?|ideas?)\s+(?:for|on|about)\b"
        r"|\bwhat\s+(?:should|could)\s+i\s+(?:make|cook|try|do)\b"
        r"|(?:请|能否|可以).{0,8}(?:推荐|建议)|有什么.{0,8}(?:推荐|建议)",
        text,
    ))


def _idf_weights(query_terms: set[str], documents: Iterable[str]) -> Dict[str, float]:
    docs = [set(_terms(text)) for text in documents]
    total = max(1, len(docs))
    return {
        term: math.log((total + 1) / (1 + sum(term in doc for doc in docs))) + 1.0
        for term in query_terms
    }


def _coverage_score(query_terms: set[str], weights: Mapping[str, float], text: str) -> float:
    if not query_terms:
        return 0.0
    matched = query_terms.intersection(_terms(text))
    numerator = sum(weights.get(term, 1.0) for term in matched)
    denominator = sum(weights.get(term, 1.0) for term in query_terms)
    return numerator / denominator if denominator else 0.0


def estimate_tokens(text: str) -> int:
    """以稳定轻量规则估算本地模型上下文 token，用于跨入口一致裁剪。"""

    total = 0
    for part in _TOKEN_PATTERN.findall(str(text)):
        if part.isascii() and part.replace("_", "").isalnum():
            total += max(1, math.ceil(len(part) / 4))
        else:
            total += 1
    return total


def _token_cost(part: str) -> int:
    if part.isascii() and part.replace("_", "").isalnum():
        return max(1, math.ceil(len(part) / 4))
    return 1


def _truncate_to_budget(text: str, budget: int) -> tuple[str, int]:
    """按原字符位置截断，保留英文空格、换行和标点。"""

    if budget <= 0:
        return "", 0
    kept_end = 0
    used = 0
    for match in _TOKEN_PATTERN.finditer(text):
        cost = _token_cost(match.group(0))
        if used + cost > budget:
            break
        used += cost
        kept_end = match.end()
    return text[:kept_end].rstrip(), used


def _temporal_fields(system: Any, memory_id: str, include_temporal: bool) -> Dict[str, Any]:
    """读取旁路时间索引；索引缺失不能影响既有检索或证据选择。"""

    if not include_temporal:
        return {}
    reader = getattr(system, "temporal_for", None)
    if not callable(reader):
        return {}
    try:
        record = reader(memory_id)
    except Exception:
        # 时间注释是可选旁路；诊断能力不能令原有问答路径失效。
        return {}
    if not isinstance(record, dict):
        return {}
    if record.get("schema_version") == 2:
        return {"temporal_record": record, "observed_at": record.get("observed_at")}
    return {
        "event_start": record.get("event_start"),
        "event_end": record.get("event_end"),
        "event_precision": record.get("precision"),
        "event_time_resolution": record.get("resolution_status"),
        "event_time_basis": record.get("event_time_basis"),
        "event_time_expressions": list(record.get("source_expressions") or []),
        "vague_time_expressions": list(record.get("vague_time_expressions") or []),
        "observed_at": record.get("observed_at"),
        "state_transition": record.get("state_transition"),
        "state_started_at": record.get("state_started_at"),
        "state_ended_at": record.get("state_ended_at"),
        "state_time_basis": record.get("state_time_basis"),
    }


def _support_rows(
    system: Any,
    primary_id: str,
    fallback: Mapping[str, Any],
    include_temporal: bool = False,
) -> List[Dict[str, Any]]:
    """沿 Primary 的融合成员映射读取原子事实。

    创新点 2：问答仍以 Primary 为入口；Evidence 仅能作为该 Primary 的关联证据出现。
    """

    primary = system.read(primary_id)
    if primary is None:
        return [{
            "primary_id": primary_id,
            "memory_id": primary_id,
            "content": str(fallback.get("read_view") or fallback.get("content") or ""),
            "timestamp": str(fallback.get("timestamp") or ""),
            "role": str(fallback.get("role") or "Primary"),
            "source_turn_role": str(fallback.get("source_turn_role") or "unknown"),
            "source_turn_index": fallback.get("source_turn_index"),
            **_temporal_fields(system, primary_id, include_temporal),
        }]
    supports: List[Dict[str, Any]] = []
    # 创新点 3：旧存档若未列入 Primary 自身，查询时补读而不修改融合结构。
    for member_id in dict.fromkeys([*primary.fused_member_ids, primary.id]):
        member = system.read(member_id)
        if member is None:
            continue
        supports.append({
            "primary_id": primary_id,
            "memory_id": member.id,
            "content": member.content,
            "timestamp": member.timestamp,
            "role": member.role,
            "source_turn_role": getattr(member, "source_turn_role", "unknown"),
            "source_turn_index": getattr(member, "source_turn_index", None),
            **_temporal_fields(system, member.id, include_temporal),
        })
    if not supports:
        supports.append({
            "primary_id": primary_id,
            "memory_id": primary.id,
            "content": primary.content,
            "timestamp": primary.timestamp,
            "role": primary.role,
            "source_turn_role": getattr(primary, "source_turn_role", "unknown"),
            "source_turn_index": getattr(primary, "source_turn_index", None),
            **_temporal_fields(system, primary.id, include_temporal),
        })
    return supports


def rerank_evidence_packets(
    system: Any,
    question: str,
    rows: Sequence[Dict[str, Any]],
    include_temporal: bool = False,
    primary_expand_k: int | None = None,
) -> List[Dict[str, Any]]:
    """创新点 2：先比较 Primary Read View，再展开入围者的来源事实。"""

    raw = [dict(row) for row in rows]
    if not raw:
        return []
    query_terms = _terms(question)
    advice_query = _asks_for_new_advice(question)
    weights = _idf_weights(
        query_terms, (str(row.get("read_view") or row.get("content") or "") for row in raw),
    )

    packets: List[Dict[str, Any]] = []
    for original_rank, row in enumerate(raw, start=1):
        view = str(row.get("read_view") or row.get("content") or "")
        coverage = _coverage_score(query_terms, weights, view)
        raw_distance = row.get("vector_distance", row.get("score"))
        distance = float(raw_distance) if raw_distance is not None else None
        dense_relevance = 1.0 / (1.0 + max(0.0, distance)) if distance is not None else None
        rerank_score = coverage if dense_relevance is None else 0.80 * coverage + 0.20 * dense_relevance
        packet = dict(row)
        packet.update({
            "original_rank": original_rank,
            "semantic_distance": distance,
            "view_coverage": round(coverage, 6),
            "query_terms": sorted(query_terms),
            "rerank_score": round(rerank_score, 6),
            "_advice_query": advice_query,
        })
        packets.append(packet)

    packets.sort(key=lambda item: (
        -float(item["rerank_score"]),
        float(item["semantic_distance"]) if item["semantic_distance"] is not None else float("inf"),
        str(item["id"]),
    ))
    expand_limit = len(packets) if primary_expand_k is None else max(0, primary_expand_k)
    selected_packets = packets[:expand_limit]
    support_map = {
        str(packet["id"]): _support_rows(system, str(packet["id"]), packet, include_temporal)
        for packet in selected_packets
    }
    all_supports = [support for supports in support_map.values() for support in supports]
    fact_weights = _idf_weights(query_terms, (str(support["content"]) for support in all_supports))
    for packet in selected_packets:
        supports = support_map[str(packet["id"])]
        for support in supports:
            support["evidence_score"] = round(
                _coverage_score(query_terms, fact_weights, str(support["content"])), 6)
        supports.sort(key=lambda item: (-item["evidence_score"], str(item["memory_id"])))
        packet["supporting_facts"] = supports
        packet["expanded"] = True
        # 仅供旧诊断展示；最终选择在全局预算阶段完成。
        representative = supports[0]
        packet["selected_support_id"] = representative["memory_id"]
        packet["selected_support_role"] = representative["role"]
        packet["selected_support_source_turn_role"] = representative.get("source_turn_role", "unknown")
        packet["selected_support_coverage"] = representative["evidence_score"]
        packet["evidence_text"] = representative["content"]
        packet["evidence_timestamp"] = representative["timestamp"]
        for field in ("event_start", "event_end", "event_precision", "event_time_resolution",
                      "event_time_basis", "event_time_expressions", "observed_at", "state_transition",
                      "state_started_at", "state_ended_at", "state_time_basis", "vague_time_expressions"):
            packet[f"evidence_{field}"] = representative.get(field)
    for reranked_rank, packet in enumerate(packets, start=1):
        packet["reranked_rank"] = reranked_rank
    return packets


def _answer_prefix(row: Mapping[str, Any]) -> str:
    """创新点 2：统一格式化来源时间、事件时间和历史说话者。"""

    record = row.get("evidence_temporal_record")
    timestamp = str((record.get("observed_at") if isinstance(record, dict) else None)
                    or row.get("evidence_timestamp") or row.get("timestamp") or "").strip()
    event_start = str(row.get("evidence_event_start") or "").strip()
    event_end = str(row.get("evidence_event_end") or "").strip()
    event_basis = str(row.get("evidence_event_time_basis") or "").strip()
    source_role = str(row.get("selected_support_source_turn_role") or row.get("source_turn_role") or "").strip()
    fields: List[str] = []
    if timestamp:
        fields.append(f"source_session_time={timestamp}")
    if isinstance(record, dict) and record.get("schema_version") == 2:
        event = record.get("event") or {}
        event_time = record.get("time") or {}
        if record.get("validation_status") == "valid":
            if event_time.get("event_time"):
                fields.append(f"event_time={event_time['event_time']} ({event_time.get('basis')}; {event_time.get('precision')})")
            elif event_time.get("period"):
                fields.append(f"event_period={event_time['period']} ({event_time.get('precision')})")
            if event_time.get("interval"):
                span = event_time["interval"]
                fields.append(f"event_interval={span['start']}..{span['end']} ({span['basis']})")
            if event.get("assertion"):
                fields.append(f"assertion={event['assertion']}")
            if event.get("state_transition") not in {None, "none"}:
                fields.append(f"state_transition={event['state_transition']}")
        source_role = str(row.get("selected_support_source_turn_role") or row.get("source_turn_role") or "").strip()
        if source_role and source_role != "unknown":
            fields.append(f"speaker={source_role}")
        return f"[{'; '.join(fields)}] " if fields else ""
    if event_start:
        event = event_start if not event_end or event_end == event_start else f"{event_start}..{event_end}"
        basis = f" ({event_basis})" if event_basis else ""
        fields.append(f"event_time={event}{basis}")
    state_date = str(row.get("evidence_state_started_at") or row.get("evidence_state_ended_at") or "").strip()
    if state_date:
        transition = str(row.get("evidence_state_transition") or "").strip()
        basis = str(row.get("evidence_state_time_basis") or "").strip()
        fields.append(f"state_{transition}={state_date} ({basis})")
    vague = row.get("evidence_vague_time_expressions") or []
    if vague and not event_start and not state_date:
        fields.append("vague_time=" + ",".join(str(item) for item in vague) + " (date unknown)")
    if source_role and source_role != "unknown":
        fields.append(f"speaker={source_role}")
    return f"[{'; '.join(fields)}] " if fields else ""


_LEADING_VIEW_TIME = re.compile(
    r"^(?:Time|时间)\s+"
    r"(\d{4}/\d{1,2}/\d{1,2}\s+\([^)]*\)\s+\d{1,2}:\d{2}(?:#[^:\s]+)?):\s*",
    re.IGNORECASE,
)


def _label_read_view_time_context(view: str) -> str:
    """创新点 3：只在回答展示层类型化旧 Read View 的会话时间前缀。"""

    return _LEADING_VIEW_TIME.sub(r"[source_session_time=\1] ", view, count=1)


def format_memory_for_answer(row: Mapping[str, Any]) -> str:
    """创新点 2：把关联原子事实及其来源时间格式化为回答证据。"""

    prepared = str(row.get("answer_text") or "").strip()
    if prepared:
        return prepared
    if row.get("supporting_facts"):
        return "\n".join(_packet_lines(row))
    view = str(row.get("evidence_text") or row.get("read_view") or row.get("content") or "").strip()
    return f"{_answer_prefix(row)}{view}" if view else ""


def _packet_lines(row: Mapping[str, Any]) -> List[str]:
    """创新点 2：Primary 视图与融合成员原文分别展示，不以单条 Evidence 替换视图。"""

    view = _label_read_view_time_context(
        str(row.get("read_view") or row.get("content") or "").strip()
    )
    lines = [f"Primary 读取视图（融合文本）：{view}"] if view else []
    for support in _answer_supports(row):
        source = {
            "evidence_timestamp": support.get("timestamp"),
            "evidence_event_start": support.get("event_start"),
            "evidence_event_end": support.get("event_end"),
            "evidence_event_time_basis": support.get("event_time_basis"),
            "evidence_state_transition": support.get("state_transition"),
            "evidence_state_started_at": support.get("state_started_at"),
            "evidence_state_ended_at": support.get("state_ended_at"),
            "evidence_state_time_basis": support.get("state_time_basis"),
            "evidence_vague_time_expressions": support.get("vague_time_expressions", []),
            "selected_support_source_turn_role": support.get("source_turn_role"),
            "evidence_temporal_record": support.get("temporal_record"),
        }
        content = str(support.get("content") or "").strip()
        if content:
            lines.append(f"关联来源事实 {_answer_prefix(source)}{content}")
    return lines


def _answer_supports(row: Mapping[str, Any]) -> List[Mapping[str, Any]]:
    """创新点 2：保留全部 Evidence，以及 Read View 无法表达的来源时间。"""

    return [
        item for item in row.get("supporting_facts") or []
        if item.get("role") == "Evidence"
        or item.get("event_start")
        or item.get("state_started_at")
        or item.get("state_ended_at")
        or (item.get("temporal_record") or {}).get("validation_status") == "valid"
    ]


def _fact_line(support: Mapping[str, Any]) -> str:
    """创新点 2：来源 Atom 的身份、角色和时间依据与原文一起展示。"""

    source = {
        "evidence_timestamp": support.get("timestamp"),
        "evidence_event_start": support.get("event_start"),
        "evidence_event_end": support.get("event_end"),
        "evidence_event_time_basis": support.get("event_time_basis"),
        "evidence_state_transition": support.get("state_transition"),
        "evidence_state_started_at": support.get("state_started_at"),
        "evidence_state_ended_at": support.get("state_ended_at"),
        "evidence_state_time_basis": support.get("state_time_basis"),
        "evidence_vague_time_expressions": support.get("vague_time_expressions", []),
        "selected_support_source_turn_role": support.get("source_turn_role"),
        "evidence_temporal_record": support.get("temporal_record"),
    }
    identity = (f"primary_id={support.get('primary_id', '')}; "
                f"atom_id={support.get('memory_id', '')}; role={support.get('role', '')}; "
                f"source_turn_index={support.get('source_turn_index', '')}")
    return f"关联来源事实 [{identity}] {_answer_prefix(source)}{str(support.get('content') or '').strip()}"


def _global_evidence_budget(
    rows: Sequence[Dict[str, Any]], budget: int | None,
) -> tuple[List[Dict[str, Any]], int]:
    """创新点 2：跨 Primary 选完整来源事实，再用剩余预算提供融合视图。"""

    expanded = [dict(row) for row in rows if row.get("expanded")]
    if not expanded or budget is not None and budget <= 0:
        return [], 0
    query_terms = set(expanded[0].get("query_terms") or [])
    advice_query = bool(expanded[0].get("_advice_query"))
    pool: List[Dict[str, Any]] = []
    seen_ids: set[str] = set()
    all_ids: set[str] = set()
    for packet in expanded:
        for support in packet.get("supporting_facts") or []:
            memory_id = str(support.get("memory_id") or "")
            if not memory_id:
                continue
            all_ids.add(memory_id)
            # 仅按 Atom ID 去重；相同文本的不同来源轮次可能是不同历史事件。
            if memory_id in seen_ids:
                continue
            seen_ids.add(memory_id)
            fact = dict(support)
            fact["primary_id"] = str(packet["id"])
            pool.append(fact)

    limit = float("inf") if budget is None else budget
    reserve = 0 if budget is None else min(128, budget // 4)
    fact_limit = limit - reserve
    selected_facts: List[Dict[str, Any]] = []
    selected_ids: set[str] = set()
    covered_terms: set[str] = set()
    represented_primaries: set[str] = set()
    used = 0
    while pool:
        def priority(fact: Mapping[str, Any]) -> tuple[float, float, str]:
            content_terms = _terms(str(fact.get("content") or ""))
            matched = query_terms & content_terms
            novelty = len(matched - covered_terms) / max(1, len(query_terms))
            diversity = 0.08 if str(fact["primary_id"]) not in represented_primaries else 0.0
            advice_bonus = 0.0
            if advice_query:
                source_role = str(fact.get("source_turn_role") or "").casefold()
                detail = min(1.0, len(content_terms - query_terms) / 8)
                if source_role == "user":
                    advice_bonus = 0.12 + 0.15 * detail
                elif source_role == "assistant" and detail < 0.5:
                    advice_bonus = -0.08
            return (float(fact.get("evidence_score") or 0.0) + 0.30 * novelty + diversity + advice_bonus,
                    -len(str(fact.get("content") or "")), str(fact["memory_id"]))

        best = max(pool, key=priority)
        pool.remove(best)
        line = _fact_line(best)
        cost = estimate_tokens("- " + line)
        allowed = fact_limit if selected_facts or cost <= fact_limit else limit
        if used + cost > allowed:
            continue
        selected_facts.append(best)
        selected_ids.add(str(best["memory_id"]))
        covered_terms.update(query_terms & _terms(str(best.get("content") or "")))
        represented_primaries.add(str(best["primary_id"]))
        used += cost

    by_primary: Dict[str, List[Dict[str, Any]]] = {str(row["id"]): [] for row in expanded}
    for fact in selected_facts:
        by_primary[str(fact["primary_id"])].append(fact)
    lines_by_primary: Dict[str, List[str]] = {
        primary_id: [_fact_line(fact) for fact in facts]
        for primary_id, facts in by_primary.items()
    }
    # 先为有选中事实的 Primary 补融合上下文；之后才考虑其他相关视图。
    view_order = sorted(expanded, key=lambda row: (not bool(by_primary[str(row["id"])]), -float(row["rerank_score"])))
    clipped_views: set[str] = set()
    for packet in view_order:
        primary_id = str(packet["id"])
        view = _label_read_view_time_context(str(packet.get("read_view") or packet.get("content") or "").strip())
        if not view:
            continue
        prefix = f"Primary 读取视图 [primary_id={primary_id}]："
        line = prefix + view
        previous = lines_by_primary[primary_id]
        overhead = estimate_tokens("\n  " if previous else "- ")
        remaining = limit - used - overhead
        if remaining <= estimate_tokens(prefix):
            continue
        if estimate_tokens(line) > remaining:
            clipped, _ = _truncate_to_budget(line, int(remaining))
            line = clipped
            clipped_views.add(primary_id)
        if not line:
            continue
        previous.append(line)
        used += overhead + estimate_tokens(line)

    selected: List[Dict[str, Any]] = []
    for packet in expanded:
        primary_id = str(packet["id"])
        lines = lines_by_primary[primary_id]
        if not lines:
            continue
        copied = dict(packet)
        copied.pop("_advice_query", None)
        facts = by_primary[primary_id]
        included = [str(fact["memory_id"]) for fact in facts]
        omitted = [str(fact["memory_id"]) for fact in packet.get("supporting_facts") or []
                   if str(fact.get("memory_id")) not in selected_ids]
        copied.update({
            "answer_text": "\n  ".join(lines), "selected_facts": facts,
            "included_support_ids": included, "omitted_support_ids": omitted,
            "selected_read_view": any(line.startswith("Primary 读取视图") for line in lines),
            "truncated": bool(omitted or primary_id in clipped_views),
        })
        # 旧单事实诊断字段也只能指向确实进入最终 Prompt 的来源事实。
        chosen = facts[0] if facts else None
        copied["selected_support_id"] = chosen.get("memory_id") if chosen else None
        copied["selected_support_role"] = chosen.get("role") if chosen else None
        copied["selected_support_source_turn_role"] = chosen.get("source_turn_role") if chosen else None
        copied["evidence_text"] = chosen.get("content") if chosen else None
        for field in ("event_start", "event_end", "event_precision", "event_time_resolution",
                      "event_time_basis", "event_time_expressions", "observed_at", "state_transition",
                      "state_started_at", "state_ended_at", "state_time_basis", "vague_time_expressions"):
            copied[f"evidence_{field}"] = chosen.get(field) if chosen else None
        selected.append(copied)
    if selected:
        selected[0]["global_selected_support_ids"] = sorted(selected_ids)
        selected[0]["global_omitted_support_ids"] = sorted(all_ids - selected_ids)
        selected[0]["unexpanded_primary_ids"] = [str(row["id"]) for row in rows if not row.get("expanded")]
    actual = sum(estimate_tokens("- " + format_memory_for_answer(row)) for row in selected)
    if budget is not None and actual > budget:
        raise AssertionError("最终证据超过 token 预算")
    return selected, actual


def apply_evidence_budget(
    rows: Sequence[Dict[str, Any]],
    budget: int | None,
) -> tuple[List[Dict[str, Any]], int]:
    """创新点 2：按统一证据格式裁剪，并保留事件时间和说话者来源。"""

    if any(row.get("expanded") for row in rows):
        return _global_evidence_budget(rows, budget)
    if budget is None:
        copied = [dict(row) for row in rows]
        return copied, sum(estimate_tokens(f"- {format_memory_for_answer(row)}") for row in copied)
    if budget <= 0:
        return [], 0
    selected: List[Dict[str, Any]] = []
    used = 0
    for row in rows:
        if row.get("supporting_facts"):
            lines = _packet_lines(row)
            evidence_supports = _answer_supports(row)
            if not lines:
                continue
            copied = dict(row)
            included: List[str] = []
            included_ids: List[str] = []
            omitted_ids: List[str] = []
            for index, line in enumerate(lines):
                remaining = budget - used - estimate_tokens("- ") if not included else budget - used
                if included:
                    remaining -= estimate_tokens("\n  ")
                cost = estimate_tokens(line)
                if cost > remaining:
                    if not included and remaining > 0:
                        clipped, clipped_cost = _truncate_to_budget(line, remaining)
                        if clipped:
                            included.append(clipped)
                            used += estimate_tokens("- ") + clipped_cost
                    omitted_ids = [
                        str(item.get("memory_id"))
                        for item in evidence_supports[max(0, index - 1):]
                    ]
                    break
                included.append(line)
                if index > 0:
                    included_ids.append(str(evidence_supports[index - 1].get("memory_id")))
                used += cost + (estimate_tokens("- ") if index == 0 else estimate_tokens("\n  "))
            if included:
                copied["answer_text"] = "\n  ".join(included)
                copied["truncated"] = bool(omitted_ids or len(included) < len(lines))
                copied["included_support_ids"] = included_ids
                copied["omitted_support_ids"] = omitted_ids
                selected.append(copied)
            continue
        view = str(row.get("evidence_text") or row.get("read_view") or row.get("content") or "").strip()
        if not view:
            continue
        prefix = _answer_prefix(row)
        prefix_cost = estimate_tokens(f"- {prefix}")
        remaining = budget - used - prefix_cost
        if remaining <= 0:
            break
        clipped, view_tokens = _truncate_to_budget(view, remaining)
        if not clipped:
            break
        copied = dict(row)
        copied["answer_text"] = f"{prefix}{clipped}"
        copied["truncated"] = clipped != view
        selected.append(copied)
        used += prefix_cost + view_tokens
        if clipped != view:
            break
    return selected, used
