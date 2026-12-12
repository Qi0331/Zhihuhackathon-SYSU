"""小七个人记忆的候选、确认、拒绝、纠正与审计治理层。"""

from __future__ import annotations

import copy
import hashlib
import json
import os
import tempfile
import threading
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta, timezone
from enum import Enum
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Mapping, Optional, Protocol, Sequence
from uuid import uuid4


class MemoryKind(str, Enum):
    """小七第一版允许长期保存的个人信息类型（创新点 2：角色分层）。"""

    BACKGROUND = "background"
    PREFERENCE = "preference"
    GOAL = "goal"
    PROJECT = "project"
    DECISION = "decision"
    FOLLOW_UP = "follow_up"


class MemoryOrigin(str, Enum):
    """区分用户明确要求保存和系统根据证据推断的内容。"""

    EXPLICIT = "explicit"
    INFERRED = "inferred"


class CandidateStatus(str, Enum):
    PENDING = "pending"
    CONFIRMED = "confirmed"
    REJECTED = "rejected"
    SNOOZED = "snoozed"
    EXPIRED = "expired"


class PersonalMemoryStatus(str, Enum):
    ACTIVE = "active"
    REVIEW_DUE = "review_due"
    SUPERSEDED = "superseded"
    DELETED = "deleted"


class ProactivityLevel(str, Enum):
    OFF = "off"
    LOW = "low"
    STANDARD = "standard"
    HIGH = "high"


class MemoryEventType(str, Enum):
    CANDIDATE_DETECTED = "candidate_detected"
    CANDIDATE_REOPENED = "candidate_reopened"
    CANDIDATE_CONFIRMED = "candidate_confirmed"
    CANDIDATE_REJECTED = "candidate_rejected"
    CANDIDATE_SNOOZED = "candidate_snoozed"
    MEMORY_REMEMBERED = "memory_remembered"
    MEMORY_CORRECTED = "memory_corrected"
    MEMORY_DELETED = "memory_deleted"
    MEMORY_REVIEW_DUE = "memory_review_due"
    POLICY_UPDATED = "policy_updated"
    VIEWS_REBUILT = "views_rebuilt"
    VIEW_REBUILD_DEFERRED = "view_rebuild_deferred"


class MemoryCorePort(Protocol):
    """SZ-Mem 核心的最小端口；治理层不依赖具体向量库。"""

    def add_note(self, content: str, **kwargs: Any) -> str:
        ...

    def retrieve_evidence(self, query: str, **kwargs: Any) -> List[Dict[str, Any]]:
        ...

    def delete(self, memory_id: str) -> bool:
        ...

    def read(self, memory_id: str) -> Any:
        ...


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value: datetime) -> str:
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()


def _parse_time(value: Optional[str]) -> Optional[datetime]:
    if not value:
        return None
    parsed = datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _text(value: Any, field_name: str) -> str:
    normalized = str(value or "").strip()
    if not normalized:
        raise ValueError(f"{field_name}不能为空")
    return normalized


def _user_id(value: Any) -> str:
    normalized = _text(value, "user_id")
    if len(normalized) > 200:
        raise ValueError("user_id 过长")
    return normalized


def _kind(value: MemoryKind | str) -> MemoryKind:
    return value if isinstance(value, MemoryKind) else MemoryKind(str(value))


def _signature(content: str, kind: MemoryKind) -> str:
    normalized = " ".join(content.casefold().split())
    return hashlib.sha256(f"{kind.value}\n{normalized}".encode("utf-8")).hexdigest()


def _unique_strings(values: Iterable[Any]) -> tuple[str, ...]:
    return tuple(dict.fromkeys(str(item).strip() for item in values if str(item).strip()))


@dataclass
class MemoryCandidate:
    """系统观察到但尚未获得用户确认的候选记忆（创新点 2）。"""

    id: str
    user_id: str
    content: str
    kind: MemoryKind
    origin: MemoryOrigin
    status: CandidateStatus
    confidence: float
    reason: str
    evidence_atom_ids: tuple[str, ...]
    source_episode_ids: tuple[str, ...]
    signature: str
    created_at: str
    updated_at: str
    next_prompt_after: Optional[str] = None
    cooldown_until: Optional[str] = None
    rejection_reason: Optional[str] = None
    asked_count: int = 0
    confirmed_memory_id: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        row = asdict(self)
        row.update({
            "kind": self.kind.value,
            "origin": self.origin.value,
            "status": self.status.value,
            "evidence_atom_ids": list(self.evidence_atom_ids),
            "source_episode_ids": list(self.source_episode_ids),
        })
        return row

    @classmethod
    def from_dict(cls, row: Mapping[str, Any]) -> "MemoryCandidate":
        return cls(
            id=str(row["id"]), user_id=_user_id(row["user_id"]),
            content=_text(row["content"], "candidate.content"),
            kind=_kind(str(row["kind"])), origin=MemoryOrigin(str(row["origin"])),
            status=CandidateStatus(str(row["status"])), confidence=float(row["confidence"]),
            reason=_text(row["reason"], "candidate.reason"),
            evidence_atom_ids=_unique_strings(row.get("evidence_atom_ids", [])),
            source_episode_ids=_unique_strings(row.get("source_episode_ids", [])),
            signature=str(row["signature"]), created_at=str(row["created_at"]),
            updated_at=str(row["updated_at"]), next_prompt_after=row.get("next_prompt_after"),
            cooldown_until=row.get("cooldown_until"), rejection_reason=row.get("rejection_reason"),
            asked_count=int(row.get("asked_count", 0)),
            confirmed_memory_id=row.get("confirmed_memory_id"),
        )


@dataclass
class PersonalMemory:
    """用户已确认、可进入检索上下文的正式个人记忆（创新点 2、3）。"""

    id: str
    user_id: str
    content: str
    kind: MemoryKind
    origin: MemoryOrigin
    status: PersonalMemoryStatus
    confidence: float
    core_memory_id: str
    evidence_atom_ids: tuple[str, ...]
    source_episode_ids: tuple[str, ...]
    created_at: str
    updated_at: str
    source_candidate_id: Optional[str] = None
    review_after: Optional[str] = None
    valid_from: Optional[str] = None
    valid_to: Optional[str] = None
    supersedes_id: Optional[str] = None
    deleted_at: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        row = asdict(self)
        row.update({
            "kind": self.kind.value,
            "origin": self.origin.value,
            "status": self.status.value,
            "evidence_atom_ids": list(self.evidence_atom_ids),
            "source_episode_ids": list(self.source_episode_ids),
        })
        return row

    @classmethod
    def from_dict(cls, row: Mapping[str, Any]) -> "PersonalMemory":
        return cls(
            id=str(row["id"]), user_id=_user_id(row["user_id"]),
            content=_text(row["content"], "memory.content"), kind=_kind(str(row["kind"])),
            origin=MemoryOrigin(str(row["origin"])),
            status=PersonalMemoryStatus(str(row["status"])), confidence=float(row["confidence"]),
            core_memory_id=_text(row["core_memory_id"], "memory.core_memory_id"),
            evidence_atom_ids=_unique_strings(row.get("evidence_atom_ids", [])),
            source_episode_ids=_unique_strings(row.get("source_episode_ids", [])),
            created_at=str(row["created_at"]), updated_at=str(row["updated_at"]),
            source_candidate_id=row.get("source_candidate_id"), review_after=row.get("review_after"),
            valid_from=row.get("valid_from"), valid_to=row.get("valid_to"),
            supersedes_id=row.get("supersedes_id"), deleted_at=row.get("deleted_at"),
        )


@dataclass(frozen=True)
class MemoryEvent:
    """追加式治理事件，回答“谁在何时为什么改变了记忆”（创新点 4）。"""

    id: str
    user_id: str
    event_type: MemoryEventType
    subject_type: str
    subject_id: str
    occurred_at: str
    payload: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        row = asdict(self)
        row["event_type"] = self.event_type.value
        return row

    @classmethod
    def from_dict(cls, row: Mapping[str, Any]) -> "MemoryEvent":
        return cls(
            id=str(row["id"]), user_id=_user_id(row["user_id"]),
            event_type=MemoryEventType(str(row["event_type"])),
            subject_type=str(row["subject_type"]), subject_id=str(row["subject_id"]),
            occurred_at=str(row["occurred_at"]), payload=dict(row.get("payload", {})),
        )


@dataclass
class MemoryPolicy:
    """用户可控制的主动程度、冷却时间与禁止记忆类型。"""

    user_id: str
    proactivity: ProactivityLevel = ProactivityLevel.STANDARD
    blocked_kinds: tuple[MemoryKind, ...] = ()
    rejection_cooldown_days: int = 30
    prompt_confidence: float = 0.70

    def to_dict(self) -> Dict[str, Any]:
        return {
            "user_id": self.user_id,
            "proactivity": self.proactivity.value,
            "blocked_kinds": [item.value for item in self.blocked_kinds],
            "rejection_cooldown_days": self.rejection_cooldown_days,
            "prompt_confidence": self.prompt_confidence,
        }

    @classmethod
    def from_dict(cls, row: Mapping[str, Any]) -> "MemoryPolicy":
        return cls(
            user_id=_user_id(row["user_id"]),
            proactivity=ProactivityLevel(str(row.get("proactivity", "standard"))),
            blocked_kinds=tuple(_kind(item) for item in row.get("blocked_kinds", [])),
            rejection_cooldown_days=int(row.get("rejection_cooldown_days", 30)),
            prompt_confidence=float(row.get("prompt_confidence", 0.70)),
        )


@dataclass(frozen=True)
class CandidateProposal:
    """候选提交结果；被策略或冷却抑制时 candidate 可以为空。"""

    outcome: str
    candidate: Optional[MemoryCandidate]
    should_prompt: bool


class QiMemoryService:
    """在 SZ-Mem 之上提供小七所需的个人记忆治理闭环。"""

    FORMAT_VERSION = 1

    def __init__(self, now_provider: Callable[[], datetime] = _utc_now) -> None:
        self._now_provider = now_provider
        self._cores: Dict[str, MemoryCorePort] = {}
        self._candidates: Dict[str, Dict[str, MemoryCandidate]] = {}
        self._candidate_signatures: Dict[str, Dict[str, str]] = {}
        self._memories: Dict[str, Dict[str, PersonalMemory]] = {}
        self._events: Dict[str, List[MemoryEvent]] = {}
        self._policies: Dict[str, MemoryPolicy] = {}
        self._lock = threading.RLock()
        self._persistence_lock = threading.RLock()
        self._rebuild_pending: set[str] = set()

    def attach_core(self, user_id: str, core: MemoryCorePort) -> None:
        """创新点 2：每个用户绑定独立核心，禁止跨用户复用同一检索入口。"""

        owner = _user_id(user_id)
        if core is None:
            raise ValueError("core 不能为空")
        with self._lock:
            if any(other != owner and bound is core for other, bound in self._cores.items()):
                raise ValueError("不同用户不能绑定同一个核心实例")
            if owner in self._cores and self._cores[owner] is not core and self._memories.get(owner):
                raise ValueError("已有正式记忆的用户不能直接替换核心，请通过存档恢复")
            self._cores[owner] = core
            self._ensure_user(owner)

    def _ensure_user(self, user_id: str) -> None:
        self._candidates.setdefault(user_id, {})
        self._candidate_signatures.setdefault(user_id, {})
        self._memories.setdefault(user_id, {})
        self._events.setdefault(user_id, [])
        self._policies.setdefault(user_id, MemoryPolicy(user_id=user_id))

    def _now(self) -> datetime:
        value = self._now_provider()
        return value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)

    def _core(self, user_id: str) -> MemoryCorePort:
        try:
            return self._cores[user_id]
        except KeyError as exc:
            raise RuntimeError(f"用户 {user_id} 尚未绑定 SZ-Mem 核心") from exc

    def _event(
        self, user_id: str, event_type: MemoryEventType,
        subject_type: str, subject_id: str, **payload: Any,
    ) -> MemoryEvent:
        event = MemoryEvent(
            id=str(uuid4()), user_id=user_id, event_type=event_type,
            subject_type=subject_type, subject_id=subject_id,
            occurred_at=_iso(self._now()), payload=copy.deepcopy(payload),
        )
        self._events[user_id].append(event)
        return event

    def get_policy(self, user_id: str) -> MemoryPolicy:
        owner = _user_id(user_id)
        with self._lock:
            self._ensure_user(owner)
            return copy.deepcopy(self._policies[owner])

    def update_policy(
        self, user_id: str, *,
        proactivity: ProactivityLevel | str | None = None,
        blocked_kinds: Optional[Iterable[MemoryKind | str]] = None,
        rejection_cooldown_days: Optional[int] = None,
        prompt_confidence: Optional[float] = None,
    ) -> MemoryPolicy:
        owner = _user_id(user_id)
        with self._lock:
            self._ensure_user(owner)
            policy = copy.deepcopy(self._policies[owner])
            if proactivity is not None:
                policy.proactivity = (proactivity if isinstance(proactivity, ProactivityLevel)
                                      else ProactivityLevel(str(proactivity)))
            if blocked_kinds is not None:
                policy.blocked_kinds = tuple(dict.fromkeys(_kind(item) for item in blocked_kinds))
            if rejection_cooldown_days is not None:
                if isinstance(rejection_cooldown_days, bool) or not isinstance(rejection_cooldown_days, int) or rejection_cooldown_days < 1:
                    raise ValueError("拒绝冷却天数必须大于零")
                policy.rejection_cooldown_days = int(rejection_cooldown_days)
            if prompt_confidence is not None:
                if not 0.0 <= prompt_confidence <= 1.0:
                    raise ValueError("主动询问阈值必须在 0 到 1 之间")
                policy.prompt_confidence = float(prompt_confidence)
            self._policies[owner] = policy
            self._event(owner, MemoryEventType.POLICY_UPDATED, "policy", owner,
                        policy=policy.to_dict())
            if self._memories[owner] and owner in self._cores:
                self._rebuild_views(owner)
            return copy.deepcopy(policy)

    def propose_candidate(
        self, user_id: str, content: str, kind: MemoryKind | str, *,
        confidence: float, reason: str,
        evidence_atom_ids: Sequence[str] = (), source_episode_ids: Sequence[str] = (),
        origin: MemoryOrigin | str = MemoryOrigin.INFERRED,
        allow_reopen: bool = False,
    ) -> CandidateProposal:
        """创新点 1、2：推断先进入候选区，确认前绝不写入 SZ-Mem。"""

        owner = _user_id(user_id)
        statement = _text(content, "candidate.content")
        memory_kind = _kind(kind)
        candidate_origin = origin if isinstance(origin, MemoryOrigin) else MemoryOrigin(str(origin))
        why = _text(reason, "candidate.reason")
        if not 0.0 <= confidence <= 1.0:
            raise ValueError("候选置信度必须在 0 到 1 之间")
        evidence = _unique_strings(evidence_atom_ids)
        episodes = _unique_strings(source_episode_ids)
        if candidate_origin == MemoryOrigin.INFERRED and not evidence and not episodes:
            raise ValueError("系统推断候选必须保留至少一项证据")
        fingerprint = _signature(statement, memory_kind)
        with self._lock:
            self._ensure_user(owner)
            policy = self._policies[owner]
            if memory_kind in policy.blocked_kinds:
                return CandidateProposal("blocked_by_policy", None, False)
            if policy.proactivity == ProactivityLevel.OFF and candidate_origin == MemoryOrigin.INFERRED:
                return CandidateProposal("proactivity_off", None, False)

            for memory in self._memories[owner].values():
                if memory.status in {PersonalMemoryStatus.ACTIVE, PersonalMemoryStatus.REVIEW_DUE} and _signature(memory.content, memory.kind) == fingerprint:
                    return CandidateProposal("already_remembered", None, False)
                if memory.status in {PersonalMemoryStatus.DELETED, PersonalMemoryStatus.SUPERSEDED} and _signature(memory.content, memory.kind) == fingerprint:
                    return CandidateProposal("suppressed_by_history", None, False)

            existing_id = self._candidate_signatures[owner].get(fingerprint)
            existing = self._candidates[owner].get(existing_id or "")
            now = self._now()
            if existing is not None:
                if existing.status == CandidateStatus.CONFIRMED:
                    return CandidateProposal("already_confirmed", copy.deepcopy(existing), False)
                if existing.status == CandidateStatus.REJECTED:
                    cooldown = _parse_time(existing.cooldown_until)
                    new_evidence = set(evidence) - set(existing.evidence_atom_ids)
                    if cooldown is not None and now < cooldown:
                        return CandidateProposal("suppressed_by_cooldown", copy.deepcopy(existing), False)
                    if not allow_reopen or (not new_evidence and confidence <= existing.confidence):
                        return CandidateProposal("reopen_requires_new_evidence", copy.deepcopy(existing), False)
                    existing.status = CandidateStatus.PENDING
                    existing.cooldown_until = None
                    existing.rejection_reason = None
                    existing.evidence_atom_ids = _unique_strings((*existing.evidence_atom_ids, *evidence))
                    existing.source_episode_ids = _unique_strings((*existing.source_episode_ids, *episodes))
                    existing.confidence = max(existing.confidence, float(confidence))
                    existing.updated_at = _iso(now)
                    self._event(owner, MemoryEventType.CANDIDATE_REOPENED, "candidate", existing.id,
                                new_evidence_atom_ids=sorted(new_evidence))
                    return CandidateProposal("reopened", copy.deepcopy(existing), self.should_prompt(owner, existing.id))
                if existing.status == CandidateStatus.SNOOZED:
                    next_prompt = _parse_time(existing.next_prompt_after)
                    if next_prompt is not None and now >= next_prompt:
                        existing.status = CandidateStatus.PENDING
                        existing.next_prompt_after = None
                existing.evidence_atom_ids = _unique_strings((*existing.evidence_atom_ids, *evidence))
                existing.source_episode_ids = _unique_strings((*existing.source_episode_ids, *episodes))
                existing.confidence = max(existing.confidence, float(confidence))
                existing.updated_at = _iso(now)
                return CandidateProposal("existing", copy.deepcopy(existing), self.should_prompt(owner, existing.id))

            now_text = _iso(now)
            candidate = MemoryCandidate(
                id=str(uuid4()), user_id=owner, content=statement, kind=memory_kind,
                origin=candidate_origin, status=CandidateStatus.PENDING,
                confidence=float(confidence), reason=why, evidence_atom_ids=evidence,
                source_episode_ids=episodes, signature=fingerprint,
                created_at=now_text, updated_at=now_text,
            )
            self._candidates[owner][candidate.id] = candidate
            self._candidate_signatures[owner][fingerprint] = candidate.id
            self._event(owner, MemoryEventType.CANDIDATE_DETECTED, "candidate", candidate.id,
                        reason=why, confidence=confidence, evidence_atom_ids=list(evidence))
            return CandidateProposal("created", copy.deepcopy(candidate), self.should_prompt(owner, candidate.id))

    def should_prompt(self, user_id: str, candidate_id: str) -> bool:
        owner = _user_id(user_id)
        with self._lock:
            self._ensure_user(owner)
            candidate = self._candidates[owner].get(str(candidate_id))
            if candidate is None:
                return False
            if candidate.status == CandidateStatus.SNOOZED:
                wake_at = _parse_time(candidate.next_prompt_after)
                if wake_at is not None and self._now() >= wake_at:
                    candidate.status = CandidateStatus.PENDING
                    candidate.next_prompt_after = None
                    candidate.updated_at = _iso(self._now())
            if candidate.status != CandidateStatus.PENDING:
                return False
            policy = self._policies[owner]
            if policy.proactivity == ProactivityLevel.OFF or candidate.kind in policy.blocked_kinds:
                return False
            if candidate.confidence < policy.prompt_confidence:
                return False
            next_prompt = _parse_time(candidate.next_prompt_after)
            cooldown = _parse_time(candidate.cooldown_until)
            now = self._now()
            return not ((next_prompt is not None and now < next_prompt) or
                        (cooldown is not None and now < cooldown))

    def confirm_candidate(self, user_id: str, candidate_id: str) -> PersonalMemory:
        """创新点 2：只有确认动作才把推断内容提升为正式 Primary 候选。"""

        owner = _user_id(user_id)
        with self._lock:
            self._ensure_user(owner)
            candidate = self._candidates[owner].get(str(candidate_id))
            if candidate is None:
                raise KeyError("候选记忆不存在")
            if candidate.kind in self._policies[owner].blocked_kinds:
                raise ValueError("该用户已禁止保存此类记忆")
            if candidate.status == CandidateStatus.CONFIRMED and candidate.confirmed_memory_id:
                existing = self._memories[owner][candidate.confirmed_memory_id]
                if existing.status not in {PersonalMemoryStatus.ACTIVE, PersonalMemoryStatus.REVIEW_DUE}:
                    raise ValueError("对应记忆已删除或被纠正，不能通过旧确认请求恢复")
                return copy.deepcopy(existing)
            if candidate.status not in {CandidateStatus.PENDING, CandidateStatus.SNOOZED}:
                raise ValueError("只有待确认或稍后处理的候选可以确认")
            now = self._now()
            memory = next((item for item in self._memories[owner].values()
                           if item.status in {PersonalMemoryStatus.ACTIVE, PersonalMemoryStatus.REVIEW_DUE}
                           and _signature(item.content, item.kind) == candidate.signature), None)
            if memory is None:
                core_memory_id = self._core(owner).add_note(
                    candidate.content, observed_at=_iso(now), source_turn_role="user",
                    context=f"小七确认记忆：{candidate.reason}",
                    tags=["qi-confirmed", candidate.kind.value, candidate.origin.value],
                )
                memory = self._new_memory(
                    owner, candidate.content, candidate.kind, candidate.origin,
                    candidate.confidence, str(core_memory_id), candidate.evidence_atom_ids,
                    candidate.source_episode_ids, source_candidate_id=candidate.id,
                )
            candidate.status = CandidateStatus.CONFIRMED
            candidate.confirmed_memory_id = memory.id
            candidate.updated_at = _iso(now)
            self._event(owner, MemoryEventType.CANDIDATE_CONFIRMED, "candidate", candidate.id,
                        memory_id=memory.id, core_memory_id=memory.core_memory_id)
            self._rebuild_views(owner)
            return copy.deepcopy(memory)

    def reject_candidate(self, user_id: str, candidate_id: str, reason: str = "user_rejected") -> MemoryCandidate:
        owner = _user_id(user_id)
        with self._lock:
            self._ensure_user(owner)
            candidate = self._candidates[owner].get(str(candidate_id))
            if candidate is None:
                raise KeyError("候选记忆不存在")
            if candidate.status == CandidateStatus.CONFIRMED:
                raise ValueError("已确认候选不能再拒绝，请删除对应正式记忆")
            rejection_reason = _text(reason, "rejection_reason")
            now = self._now()
            candidate.status = CandidateStatus.REJECTED
            candidate.rejection_reason = rejection_reason
            candidate.cooldown_until = _iso(
                now + timedelta(days=self._policies[owner].rejection_cooldown_days)
            )
            candidate.next_prompt_after = None
            candidate.asked_count += 1
            candidate.updated_at = _iso(now)
            self._event(owner, MemoryEventType.CANDIDATE_REJECTED, "candidate", candidate.id,
                        reason=candidate.rejection_reason, cooldown_until=candidate.cooldown_until)
            return copy.deepcopy(candidate)

    def snooze_candidate(self, user_id: str, candidate_id: str, until: datetime) -> MemoryCandidate:
        owner = _user_id(user_id)
        with self._lock:
            self._ensure_user(owner)
            candidate = self._candidates[owner].get(str(candidate_id))
            if candidate is None:
                raise KeyError("候选记忆不存在")
            if candidate.status != CandidateStatus.PENDING:
                raise ValueError("只有待确认候选可以稍后处理")
            wake_at = until if until.tzinfo is not None else until.replace(tzinfo=timezone.utc)
            if wake_at <= self._now():
                raise ValueError("稍后询问时间必须晚于当前时间")
            candidate.status = CandidateStatus.SNOOZED
            candidate.next_prompt_after = _iso(wake_at)
            candidate.asked_count += 1
            candidate.updated_at = _iso(self._now())
            self._event(owner, MemoryEventType.CANDIDATE_SNOOZED, "candidate", candidate.id,
                        next_prompt_after=candidate.next_prompt_after)
            return copy.deepcopy(candidate)

    def remember_explicit(
        self, user_id: str, content: str, kind: MemoryKind | str, *,
        evidence_atom_ids: Sequence[str] = (), source_episode_ids: Sequence[str] = (),
        review_after: Optional[datetime] = None,
    ) -> PersonalMemory:
        """用户明确要求记住时直接写入，但仍保留来源和治理事件。"""

        owner = _user_id(user_id)
        statement = _text(content, "memory.content")
        memory_kind = _kind(kind)
        with self._lock:
            self._ensure_user(owner)
            if memory_kind in self._policies[owner].blocked_kinds:
                raise ValueError("该用户已禁止保存此类记忆")
            for existing in self._memories[owner].values():
                if existing.status in {PersonalMemoryStatus.ACTIVE, PersonalMemoryStatus.REVIEW_DUE} and _signature(existing.content, existing.kind) == _signature(statement, memory_kind):
                    return copy.deepcopy(existing)
            now = self._now()
            core_memory_id = self._core(owner).add_note(
                statement, observed_at=_iso(now), source_turn_role="user", context="用户明确要求记住",
                tags=["qi-confirmed", memory_kind.value, MemoryOrigin.EXPLICIT.value],
            )
            memory = self._new_memory(
                owner, statement, memory_kind, MemoryOrigin.EXPLICIT, 1.0,
                str(core_memory_id), _unique_strings(evidence_atom_ids),
                _unique_strings(source_episode_ids),
                review_after=_iso(review_after) if review_after is not None else None,
            )
            self._event(owner, MemoryEventType.MEMORY_REMEMBERED, "memory", memory.id,
                        core_memory_id=memory.core_memory_id, origin=memory.origin.value)
            self._rebuild_views(owner)
            return copy.deepcopy(memory)

    def _new_memory(
        self, user_id: str, content: str, kind: MemoryKind, origin: MemoryOrigin,
        confidence: float, core_memory_id: str, evidence_atom_ids: tuple[str, ...],
        source_episode_ids: tuple[str, ...], *, source_candidate_id: Optional[str] = None,
        review_after: Optional[str] = None, supersedes_id: Optional[str] = None,
    ) -> PersonalMemory:
        now = _iso(self._now())
        memory = PersonalMemory(
            id=str(uuid4()), user_id=user_id, content=content, kind=kind,
            origin=origin, status=PersonalMemoryStatus.ACTIVE, confidence=confidence,
            core_memory_id=core_memory_id, evidence_atom_ids=evidence_atom_ids,
            source_episode_ids=source_episode_ids, source_candidate_id=source_candidate_id,
            created_at=now, updated_at=now, valid_from=now,
            review_after=review_after, supersedes_id=supersedes_id,
        )
        self._memories[user_id][memory.id] = memory
        return memory

    def correct_memory(
        self, user_id: str, memory_id: str, new_content: str, *,
        evidence_atom_ids: Sequence[str] = (), source_episode_ids: Sequence[str] = (),
    ) -> PersonalMemory:
        """创新点 3：纠正会创建新 Atom，旧 content 永不原地修改。"""

        owner = _user_id(user_id)
        replacement = _text(new_content, "new_content")
        with self._lock:
            self._ensure_user(owner)
            old = self._memories[owner].get(str(memory_id))
            if old is None:
                raise KeyError("正式记忆不存在")
            if old.status not in {PersonalMemoryStatus.ACTIVE, PersonalMemoryStatus.REVIEW_DUE}:
                raise ValueError("只有生效中的记忆可以纠正")
            if old.kind in self._policies[owner].blocked_kinds:
                raise ValueError("该用户已禁止保存此类记忆")
            now = self._now()
            core_memory_id = self._core(owner).add_note(
                replacement, observed_at=_iso(now), source_turn_role="user", context=f"用户纠正记忆 {old.id}",
                tags=["qi-confirmed", old.kind.value, MemoryOrigin.EXPLICIT.value, "correction"],
            )
            old.status = PersonalMemoryStatus.SUPERSEDED
            old.valid_to = _iso(now)
            old.updated_at = _iso(now)
            new_memory = self._new_memory(
                owner, replacement, old.kind, MemoryOrigin.EXPLICIT, 1.0,
                str(core_memory_id), _unique_strings(evidence_atom_ids),
                _unique_strings(source_episode_ids), supersedes_id=old.id,
            )
            self._event(owner, MemoryEventType.MEMORY_CORRECTED, "memory", new_memory.id,
                        previous_memory_id=old.id, previous_core_memory_id=old.core_memory_id,
                        core_memory_id=new_memory.core_memory_id)
            self._rebuild_views(owner)
            return copy.deepcopy(new_memory)

    def delete_memory(self, user_id: str, memory_id: str) -> PersonalMemory:
        """用户删除立即阻断治理层检索；融合视图无法硬删时记录延迟清理。"""

        owner = _user_id(user_id)
        with self._lock:
            self._ensure_user(owner)
            memory = self._memories[owner].get(str(memory_id))
            if memory is None:
                raise KeyError("正式记忆不存在")
            if memory.status == PersonalMemoryStatus.DELETED:
                return copy.deepcopy(memory)
            core_deleted = False
            core_delete_error: Optional[str] = None
            can_rebuild = callable(getattr(self._core(owner), "rebuild_read_views", None))
            if not can_rebuild:
                try:
                    core_deleted = bool(self._core(owner).delete(memory.core_memory_id))
                except ValueError as exc:
                    core_delete_error = str(exc)
            now = _iso(self._now())
            memory.status = PersonalMemoryStatus.DELETED
            memory.deleted_at = now
            memory.valid_to = now
            memory.updated_at = now
            if can_rebuild:
                rebuilt = self._rebuild_views(owner)
                core_deleted = rebuilt["status"] == "rebuilt"
                core_delete_error = None if core_deleted else "视图重建失败，等待重试"
            self._event(owner, MemoryEventType.MEMORY_DELETED, "memory", memory.id,
                        core_deleted=core_deleted, core_delete_deferred=bool(core_delete_error),
                        core_delete_error=core_delete_error)
            return copy.deepcopy(memory)

    def rebuild_views(self, user_id: str) -> Dict[str, Any]:
        """创新点 3、4：显式重试延迟重建；不改变用户已经确认的治理状态。"""

        owner = _user_id(user_id)
        with self._lock:
            self._ensure_user(owner)
            return self._rebuild_views(owner)

    def _rebuild_views(self, owner: str) -> Dict[str, Any]:
        """创新点 2、3、4：重建失败保持治理屏蔽，并记录可恢复任务。"""

        rebuild = getattr(self._core(owner), "rebuild_read_views", None)
        if not callable(rebuild):
            return {"status": "unsupported"}
        eligible = {item.core_memory_id for item in self._memories[owner].values()
                    if item.status in {PersonalMemoryStatus.ACTIVE, PersonalMemoryStatus.REVIEW_DUE}
                    and item.kind not in self._policies[owner].blocked_kinds}
        purged = {item.core_memory_id for item in self._memories[owner].values()
                  if item.status == PersonalMemoryStatus.DELETED}
        try:
            result = rebuild(eligible, purge_ids=purged)
        except Exception as exc:
            self._rebuild_pending.add(owner)
            self._event(owner, MemoryEventType.VIEW_REBUILD_DEFERRED, "core", owner,
                        error_type=type(exc).__name__)
            return {"status": "deferred", "error_type": type(exc).__name__}
        self._rebuild_pending.discard(owner)
        self._event(owner, MemoryEventType.VIEWS_REBUILT, "core", owner, result=result)
        return {"status": "rebuilt", **result}

    def mark_reviews_due(self, user_id: str) -> List[PersonalMemory]:
        owner = _user_id(user_id)
        due: List[PersonalMemory] = []
        with self._lock:
            self._ensure_user(owner)
            now = self._now()
            for memory in self._memories[owner].values():
                review_at = _parse_time(memory.review_after)
                if (memory.status == PersonalMemoryStatus.ACTIVE and review_at is not None
                        and review_at <= now):
                    memory.status = PersonalMemoryStatus.REVIEW_DUE
                    memory.updated_at = _iso(now)
                    self._event(owner, MemoryEventType.MEMORY_REVIEW_DUE, "memory", memory.id,
                                review_after=memory.review_after)
                    due.append(copy.deepcopy(memory))
        return due

    def retrieve_for_context(self, user_id: str, query: str, **kwargs: Any) -> List[Dict[str, Any]]:
        """只返回该用户已确认且未删除的记忆证据包。"""

        owner = _user_id(user_id)
        question = _text(query, "query")
        with self._lock:
            self._ensure_user(owner)
            core = self._core(owner)
            if owner in self._rebuild_pending:
                if self._rebuild_views(owner)["status"] == "deferred":
                    return []
            rows = core.retrieve_evidence(question, **kwargs)
            allowed = {
                item.core_memory_id for item in self._memories[owner].values()
                if item.status in {PersonalMemoryStatus.ACTIVE, PersonalMemoryStatus.REVIEW_DUE}
                and item.kind not in self._policies[owner].blocked_kinds
            }
            filtered: List[Dict[str, Any]] = []
            for row in rows:
                row_ids = self._row_memory_ids(row, core)
                # 创新点 2：融合视图不可按字符串裁切；包含任何未授权成员时整包拒绝。
                if row_ids and row_ids.issubset(allowed):
                    packet = copy.deepcopy(row)
                    for field_name in ("global_selected_support_ids", "global_omitted_support_ids", "unexpanded_primary_ids"):
                        packet.pop(field_name, None)
                    filtered.append(packet)
            return filtered

    @staticmethod
    def _row_memory_ids(row: Mapping[str, Any], core: MemoryCorePort) -> set[str]:
        """创新点 2：只读取当前用户绑定的核心，禁止跨用户探测同名 ID。"""

        ids = {str(value) for value in (row.get("id"), row.get("memory_id")) if value}
        for field_name in ("selected_facts", "supporting_facts"):
            for fact in row.get(field_name, []) or []:
                if isinstance(fact, Mapping):
                    value = fact.get("memory_id") or fact.get("id")
                    if value:
                        ids.add(str(value))
        for field_name in ("included_support_ids", "omitted_support_ids"):
            ids.update(str(value) for value in row.get(field_name, []) or [] if value)
        if row.get("selected_support_id"):
            ids.add(str(row["selected_support_id"]))
        primary_id = str(row.get("id") or "")
        if primary_id:
            try:
                note = core.read(primary_id)
            except (KeyError, ValueError):
                note = None
            ids.update(str(item) for item in getattr(note, "fused_member_ids", []) if item)
        return ids

    def list_candidates(self, user_id: str, status: CandidateStatus | str | None = None) -> List[MemoryCandidate]:
        owner = _user_id(user_id)
        with self._lock:
            self._ensure_user(owner)
            expected = status if isinstance(status, CandidateStatus) else CandidateStatus(str(status)) if status else None
            rows = [item for item in self._candidates[owner].values()
                    if expected is None or item.status == expected]
            return copy.deepcopy(sorted(rows, key=lambda item: (item.created_at, item.id)))

    def list_memories(self, user_id: str, include_inactive: bool = False) -> List[PersonalMemory]:
        owner = _user_id(user_id)
        with self._lock:
            self._ensure_user(owner)
            rows = list(self._memories[owner].values())
            if not include_inactive:
                rows = [item for item in rows if item.status in {
                    PersonalMemoryStatus.ACTIVE, PersonalMemoryStatus.REVIEW_DUE,
                }]
            return copy.deepcopy(sorted(rows, key=lambda item: (item.created_at, item.id)))

    def list_events(self, user_id: str) -> List[MemoryEvent]:
        owner = _user_id(user_id)
        with self._lock:
            self._ensure_user(owner)
            return copy.deepcopy(self._events[owner])

    def save(self, path: str | Path) -> None:
        """创新点 4：串行化存档发布，防止旧快照晚完成而覆盖新快照。"""

        with self._persistence_lock:
            self._save_snapshot(path)

    def _save_snapshot(self, path: str | Path) -> None:
        """创新点 4：治理数据原子落盘；SZ-Mem 核心存档仍由核心自身负责。"""

        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        with self._lock:
            payload = {
                "format_version": self.FORMAT_VERSION,
                "candidates": [item.to_dict() for owner in self._candidates.values() for item in owner.values()],
                "memories": [item.to_dict() for owner in self._memories.values() for item in owner.values()],
                "events": [item.to_dict() for owner in self._events.values() for item in owner],
                "policies": [item.to_dict() for item in self._policies.values()],
            }
            text = json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True)
        name: Optional[str] = None
        try:
            with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=target.parent, delete=False) as handle:
                name = handle.name
                handle.write(text)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(name, target)
        finally:
            if name and Path(name).exists():
                Path(name).unlink()

    def load(self, path: str | Path) -> int:
        """创新点 4：恢复与写操作互斥，校验失败不改动现有治理数据。"""

        with self._persistence_lock, self._lock:
            return self._load_snapshot(path)

    def _load_snapshot(self, path: str | Path) -> int:
        """创新点 4：完整校验后替换治理数据；保留已绑定的用户核心。"""

        target = Path(path)
        if not target.exists():
            return 0
        payload = json.loads(target.read_text(encoding="utf-8"))
        if not isinstance(payload, dict) or payload.get("format_version") != self.FORMAT_VERSION:
            raise ValueError("不支持的小七记忆治理存档格式")
        candidates = [MemoryCandidate.from_dict(row) for row in payload.get("candidates", [])]
        memories = [PersonalMemory.from_dict(row) for row in payload.get("memories", [])]
        events = [MemoryEvent.from_dict(row) for row in payload.get("events", [])]
        policies = [MemoryPolicy.from_dict(row) for row in payload.get("policies", [])]
        for item in [*candidates, *memories]:
            if not 0.0 <= item.confidence <= 1.0:
                raise ValueError("存档置信度必须在 0 到 1 之间")
            for field_name in ("created_at", "updated_at", "next_prompt_after", "cooldown_until", "review_after", "valid_from", "valid_to", "deleted_at"):
                value = getattr(item, field_name, None)
                if value is not None:
                    _parse_time(value)
        for item in candidates:
            if item.signature != _signature(item.content, item.kind):
                raise ValueError("存档候选签名与内容不一致")
        for item in policies:
            if item.rejection_cooldown_days < 1 or not 0.0 <= item.prompt_confidence <= 1.0:
                raise ValueError("存档策略参数无效")
        new_candidates: Dict[str, Dict[str, MemoryCandidate]] = {}
        new_signatures: Dict[str, Dict[str, str]] = {}
        new_memories: Dict[str, Dict[str, PersonalMemory]] = {}
        new_events: Dict[str, List[MemoryEvent]] = {}
        new_policies: Dict[str, MemoryPolicy] = {}
        for item in candidates:
            if item.id in new_candidates.setdefault(item.user_id, {}):
                raise ValueError("候选记忆 ID 重复")
            if item.signature in new_signatures.setdefault(item.user_id, {}):
                raise ValueError("候选记忆签名重复")
            new_candidates[item.user_id][item.id] = item
            new_signatures[item.user_id][item.signature] = item.id
        for item in memories:
            if item.id in new_memories.setdefault(item.user_id, {}):
                raise ValueError("正式记忆 ID 重复")
            new_memories[item.user_id][item.id] = item
        for item in events:
            new_events.setdefault(item.user_id, []).append(item)
        for item in policies:
            if item.user_id in new_policies:
                raise ValueError("用户策略重复")
            new_policies[item.user_id] = item
        for item in candidates:
            if item.status == CandidateStatus.CONFIRMED:
                memory = new_memories.get(item.user_id, {}).get(item.confirmed_memory_id or "")
                if memory is None:
                    raise ValueError("已确认候选缺少同用户正式记忆")
        users = set(new_candidates) | set(new_memories) | set(new_events) | set(new_policies)
        for owner in users:
            new_candidates.setdefault(owner, {})
            new_signatures.setdefault(owner, {})
            new_memories.setdefault(owner, {})
            new_events.setdefault(owner, [])
            new_policies.setdefault(owner, MemoryPolicy(user_id=owner))
        with self._lock:
            self._candidates = new_candidates
            self._candidate_signatures = new_signatures
            self._memories = new_memories
            self._events = new_events
            self._policies = new_policies
            # 创新点 4：存档之间可能存在进程崩溃的时间差；首次读取重新核对核心。
            self._rebuild_pending = set(users)
        return len(candidates) + len(memories)
