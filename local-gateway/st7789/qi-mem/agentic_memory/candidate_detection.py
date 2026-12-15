"""使用 LLM 从对话与原子证据中发现小七候选记忆。"""

from __future__ import annotations

import ast
import json
from dataclasses import dataclass
from typing import Any, Dict, List, Mapping, Optional, Protocol, Sequence

from .qi_memory_governance import (
    CandidateProposal,
    MemoryKind,
    MemoryOrigin,
    PersonalMemory,
    QiMemoryService,
)


class CandidateModel(Protocol):
    def _complete(self, stage: str, prompt: str, temperature: float = 0.0) -> str:
        ...


CANDIDATE_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "candidates": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "content": {"type": "string"},
                    "kind": {"type": "string", "enum": [item.value for item in MemoryKind]},
                    "origin": {"type": "string", "enum": [item.value for item in MemoryOrigin]},
                    "confidence": {"type": "number", "minimum": 0, "maximum": 1},
                    "reason": {"type": "string"},
                    "evidence_atom_ids": {"type": "array", "items": {"type": "string"}},
                },
                "required": [
                    "content", "kind", "origin", "confidence", "reason", "evidence_atom_ids",
                ],
            },
        },
    },
    "required": ["candidates"],
}


@dataclass(frozen=True)
class DetectedCandidate:
    """经来源 ID 校验后的模型发现结果（创新点 1、2）。"""

    content: str
    kind: MemoryKind
    origin: MemoryOrigin
    confidence: float
    reason: str
    evidence_atom_ids: tuple[str, ...]


@dataclass(frozen=True)
class DetectionApplication:
    """一次发现写入治理层后的结果。"""

    outcome: str
    candidate: Optional[CandidateProposal] = None
    memory: Optional[PersonalMemory] = None


def _json_object(raw: str) -> Dict[str, Any]:
    text = str(raw or "").strip()
    if text.startswith("```"):
        lines = text.splitlines()
        if lines and lines[0].lstrip().startswith("```"):
            lines = lines[1:]
        if lines and lines[-1].strip() == "```":
            lines = lines[:-1]
        text = "\n".join(lines).strip()
    try:
        value = json.loads(text)
    except json.JSONDecodeError:
        # 本地模型偶尔返回 Python 风格 True/False；literal_eval 只接受字面量。
        value = ast.literal_eval(text)
    if not isinstance(value, dict):
        raise ValueError("候选记忆模型输出必须是 JSON 对象")
    return value


class LLMCandidateDetector:
    """基于原子事实发现偏好、目标、项目、决定和待跟进事项。"""

    def __init__(self, controller: CandidateModel, stage: str = "小七候选记忆发现") -> None:
        self.controller = controller
        self.stage = stage

    def detect(
        self,
        source_text: str,
        atoms: Sequence[Mapping[str, Any]],
        *,
        recent_confirmed_memories: Sequence[Mapping[str, Any]] = (),
        explicit_consent_atom_ids: Sequence[str] = (),
    ) -> List[DetectedCandidate]:
        """创新点 2：问题、助手建议和未确认推断不得冒充用户事实。"""

        source = str(source_text or "").strip()
        if not source:
            return []
        atom_rows: List[Dict[str, str]] = []
        allowed_ids: set[str] = set()
        for row in atoms:
            atom_id = str(row.get("id") or row.get("memory_id") or "").strip()
            content = str(row.get("content") or row.get("fact") or "").strip()
            role = str(row.get("source_turn_role") or row.get("role") or "unknown").strip().casefold()
            if not atom_id or not content:
                continue
            if atom_id in allowed_ids:
                raise ValueError("输入 Atom ID 重复，无法确定来源")
            allowed_ids.add(atom_id)
            atom_rows.append({"id": atom_id, "content": content, "source_turn_role": role})
        if not atom_rows:
            return []
        memories = [
            {
                "content": str(row.get("content") or "").strip(),
                "kind": str(row.get("kind") or ""),
                "status": str(row.get("status") or ""),
            }
            for row in recent_confirmed_memories
            if str(row.get("content") or "").strip()
        ]
        prompt = f"""你是小七的个人长期记忆审核器。只发现对未来交流持续有帮助的信息。

允许的类型：
- background：相对稳定的个人背景
- preference：交流或行为偏好、明确禁忌
- goal：长期目标
- project：持续推进的项目或当前进展
- decision：已经形成的重要决定及原因
- follow_up：之后需要跟进的明确事项

必须遵守：
1. 用户明确说“记住/请记住/以后要记得”时 origin=explicit；普通陈述即使很明确也仍是 inferred，必须等待确认。
2. 用户提出的问题不代表用户自身情况；助手建议、假设、系统内容和工具输出不能成为用户事实。
3. inferred 必须引用至少一个 user 来源 Atom；证据不足就不要输出。
4. 不保存一次性闲聊、普通知识、敏感猜测或仅对当前回答有用的上下文。
5. content 写成简短、可独立理解的陈述，不添加原文没有的细节。
6. evidence_atom_ids 只能从给定 Atom ID 中选择。
7. 如果没有值得保存或询问的内容，返回 {{"candidates": []}}。

原始对话：
{source}

本轮原子事实：
{json.dumps(atom_rows, ensure_ascii=False, indent=2)}

近期已确认记忆（用于避免重复）：
{json.dumps(memories, ensure_ascii=False, indent=2)}

只返回符合 schema 的 JSON。"""
        structured = getattr(self.controller, "_complete_json", None)
        try:
            raw = (structured(self.stage, prompt, CANDIDATE_SCHEMA)
                   if callable(structured) else self.controller._complete(
                       self.stage, prompt, temperature=0.0,
                   ))
        except Exception as exc:
            # 由产品层标记本轮失败，避免把服务异常当成有效的空列表。
            raise ValueError("候选记忆服务调用失败") from exc
        try:
            payload = _json_object(raw)
        except (SyntaxError, ValueError) as exc:
            raise ValueError("候选记忆 JSON 无效") from exc
        rows = payload.get("candidates")
        if not isinstance(rows, list):
            raise ValueError("候选记忆输出缺少 candidates 数组")
        detected: List[DetectedCandidate] = []
        seen: set[tuple[str, str]] = set()
        for row in rows:
            if not isinstance(row, dict):
                raise ValueError("候选记忆数组成员必须是对象")
            content = row.get("content")
            reason = row.get("reason")
            if not isinstance(content, str) or not isinstance(reason, str) or not content.strip() or not reason.strip():
                raise ValueError("候选记忆缺少 content 或 reason")
            content, reason = content.strip(), reason.strip()
            kind = MemoryKind(str(row.get("kind")))
            origin = MemoryOrigin(str(row.get("origin")))
            confidence = row.get("confidence")
            if type(confidence) not in (int, float) or not 0.0 <= confidence <= 1.0:
                raise ValueError("候选记忆 confidence 必须是 0 到 1 之间的数值")
            raw_evidence = row.get("evidence_atom_ids")
            if not isinstance(raw_evidence, list) or not all(isinstance(item, str) for item in raw_evidence):
                raise ValueError("evidence_atom_ids 必须是字符串数组")
            evidence_ids = tuple(dict.fromkeys(str(item).strip() for item in raw_evidence
                                                if str(item).strip()))
            if not evidence_ids or not set(evidence_ids).issubset(allowed_ids):
                raise ValueError("候选记忆引用了不存在的 Atom 或缺少证据")
            user_evidence = {
                item["id"] for item in atom_rows if item["source_turn_role"] == "user"
            }
            if not set(evidence_ids).issubset(user_evidence):
                raise ValueError("个人记忆只能引用用户来源 Atom")
            # 创新点 2：模型标签不是用户授权。只有可信交互层传入的授权 ID 才允许直存。
            if origin == MemoryOrigin.EXPLICIT and not set(evidence_ids).issubset(set(explicit_consent_atom_ids)):
                origin = MemoryOrigin.INFERRED
            key = (kind.value, " ".join(content.casefold().split()))
            if key in seen:
                continue
            seen.add(key)
            detected.append(DetectedCandidate(
                content=content, kind=kind, origin=origin, confidence=confidence,
                reason=reason, evidence_atom_ids=evidence_ids,
            ))
        return detected

    @staticmethod
    def apply(
        service: QiMemoryService,
        user_id: str,
        detections: Sequence[DetectedCandidate],
        *,
        source_episode_id: Optional[str] = None,
    ) -> List[DetectionApplication]:
        """explicit 直接保存；inferred 只创建候选，不触碰 SZ-Mem 检索。"""

        source_ids = [source_episode_id] if source_episode_id else []
        results: List[DetectionApplication] = []
        for item in detections:
            if item.origin == MemoryOrigin.EXPLICIT:
                memory = service.remember_explicit(
                    user_id, item.content, item.kind,
                    evidence_atom_ids=item.evidence_atom_ids,
                    source_episode_ids=source_ids,
                )
                results.append(DetectionApplication("remembered_explicitly", memory=memory))
            else:
                proposal = service.propose_candidate(
                    user_id, item.content, item.kind, confidence=item.confidence,
                    reason=item.reason, evidence_atom_ids=item.evidence_atom_ids,
                    source_episode_ids=source_ids, origin=item.origin,
                )
                results.append(DetectionApplication(proposal.outcome, candidate=proposal))
        return results
