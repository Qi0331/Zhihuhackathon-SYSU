"""统一日常交互与评测的证据回答流程。"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, Iterable, List

from .evidence_selection import format_memory_for_answer
from .temporal_reasoning import derive_temporal_answer


@dataclass(frozen=True)
class AnswerResult:
    """创新点 2：同时返回答案和可审计的确定性时间推导。"""

    text: str
    temporal_derivation: Dict[str, Any]
    used_model: bool


class ROAMAnswerService:
    """创新点 2：以同一证据协议完成时间计算与模型回答回退。"""

    def __init__(self, controller: Any) -> None:
        self.controller = controller

    @staticmethod
    def _context_rows(memories: List[Dict[str, Any]]) -> List[str]:
        """创新点 2：Evidence 只能通过 Primary 成员链进入回答上下文。"""

        context_rows: List[str] = []
        for row in memories:
            evidence = format_memory_for_answer(row)
            context_rows.append(f"- {evidence}")
        return context_rows

    @staticmethod
    def _calculation_facts(memories: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """创新点 2：确定性时间计算只见到最终证据包实际纳入的 Atom。"""

        facts: List[Dict[str, Any]] = []
        seen: set[str] = set()
        for row in memories:
            # 只有 Evidence 预算实际纳入 Prompt 的 Atom 才有计算资格。
            supports = row.get("selected_facts") or []
            for support in supports:
                memory_id = str(support.get("memory_id") or support.get("id") or "")
                if memory_id and memory_id in seen:
                    continue
                if memory_id:
                    seen.add(memory_id)
                fact = dict(support)
                if "memory_id" in fact:
                    fact["id"] = fact["memory_id"]
                facts.append(fact)
        return facts

    def answer(
        self,
        question: str,
        memories: Iterable[Dict[str, Any]],
        *,
        question_date: str = "",
        stage: str = "检索后回答",
        temperature: float = 0.0,
    ) -> AnswerResult:
        """创新点 2：精确时间题确定性求解，其余问题使用同一模型提示。"""

        rows = list(memories)
        derivation = derive_temporal_answer(question, question_date, self._calculation_facts(rows))
        derivation_dict = derivation.to_dict()
        if derivation.status == "resolved" and derivation.answer:
            return AnswerResult(derivation.answer, derivation_dict, False)

        context = "\n".join(self._context_rows(rows)) or "(no retrieved memory)"
        reference_time = str(question_date).strip()
        derivation_notice = ""
        if derivation.status == "non_exact":
            derivation_notice = "Deterministic temporal audit: requested unit is not exactly derivable; no verified numeric answer.\n"
        time_notice = (
            f"Question reference time: {reference_time}\n"
            if reference_time and derivation.kind != "elapsed_between" else ""
        )
        prompt = f"""Answer in the same language as the question. First determine whether it asks for a past fact or for new advice.
For a past fact, use only the supplied memories and give the shortest answer containing the decisive fact. Check that the evidence supports the question's subject, place, object, attribute, and other necessary qualifiers. A related topic or a different named entity is not enough; accept aliases or references only when the memories support their equivalence. If a necessary qualifier is unsupported, say what cannot be determined.
For new advice, use the user's stated preferences, experiences, and constraints in the memories to give concrete suggestions that fulfill the request. Stay within the requested topic; when the user asks for suggestions in the plural, offer distinct actionable options rather than an adjacent idea or a repeated past plan. Memories personalize the advice; reasonable new ideas are allowed, but do not present a proposed idea as a past user preference or action. An assistant's earlier suggestion is not a user preference unless the user accepted it.
Do not reject a useful memory merely because it contains additional compatible detail.
Primary read views summarize current readable state. A linked source fact can preserve historical detail.
For a time calculation, use dates from included source facts that describe the requested event. A read view alone or an omitted source fact cannot establish an event date.
Every displayed time is type-labelled. source_session_time is when the conversation was recorded; it is not an event time. event_time with explicit_date or relative_expression is source-derived; observed_fallback is the source-turn date assigned to a clearly completed user event, not proof of its historical occurrence date.
An older fused read view may contain a type-labelled [source_session_time=...] prefix. Never treat that prefix as event_time by itself.
For a clearly stated state change, event_time is the transition date and state_transition identifies start or stop. A year/month period or interval is not a precise point-event date.
For time questions, choose the anchors required by the question:
- For time since an event relative to the question reference time, compare that event time with the question reference time.
- For time between two historical events, identify both event dates and compare the second with the first. Do not use the question reference time for this interval.
- Prefer an explicit event time over a source session timestamp. Use the source session timestamp to resolve relative expressions such as "today" or "yesterday" in that memory.
For event-order questions, compare the relevant event dates chronologically.
{time_notice}{derivation_notice}If the memories cannot support a requested past fact, say that you do not know. For advice with limited personal context, offer useful general suggestions without inventing user preferences.

Memories:
{context}

Question: {question}
Answer:"""
        text = self.controller._complete(stage, prompt, temperature=temperature).strip()
        return AnswerResult(text, derivation_dict, True)

