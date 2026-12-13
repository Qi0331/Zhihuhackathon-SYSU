"""在 A-MEM 数据结构之上实现最小、纯粹的 ROAM 管理流程。"""

from __future__ import annotations

import copy
import os
import tempfile
import time as clock
import json
import math
import warnings
from collections import defaultdict
from datetime import datetime
from enum import Enum
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple
from uuid import uuid4

from .memory_system import AgenticMemorySystem, MemoryNote
from .atomic_ingestion import source_turn_text_for
from .evidence_selection import DEFAULT_MEMORY_TOKEN_BUDGET, _terms
from .retrievers import ChromaRetriever
from .performance_timing import timing_enabled, write_timing
from .read_view_language import (
    dominant_read_view_language, fusion_language_status, fusion_target_language,
)
from .temporal_index import (
    DEFAULT_TIME_ZONE,
    legacy_unresolved_record,
    rebuild_temporal_index,
    parse_observed_at,
    validate_structured_record,
    validate_temporal_ingestion_audit,
)
from .temporal_repair import summarize_temporal_repairs, validate_and_repair_temporal


class Relation(str, Enum):
    IND = "IND"
    EQV = "EQV"
    OSN = "OSN"
    NSO = "NSO"
    CON = "CON"


class Role(str, Enum):
    PRIMARY = "Primary"
    EVIDENCE = "Evidence"


RELATION_PRIORITY = {
    Relation.IND: 0,
    Relation.NSO: 1,
    Relation.EQV: 2,
    Relation.OSN: 3,
    Relation.CON: 4,
}


class ROAMMemoryNote(MemoryNote):
    """保留 A-MEM 字段，同时增加角色与可演化读取视图。"""

    def __init__(
        self,
        content: str,
        role: str = Role.PRIMARY.value,
        read_view: Optional[str] = None,
        observed_at: Optional[str] = None,
        relation_history: Optional[List[Dict[str, Any]]] = None,
        fused_member_ids: Optional[List[str]] = None,
        source_episode_id: Optional[str] = None,
        source_fact_index: Optional[int] = None,
        source_chunk_index: Optional[int] = None,
        source_turn_role: str = "unknown",
        source_turn_index: Optional[int] = None,
        **kwargs: Any,
    ) -> None:
        self._content_locked = False
        super().__init__(content=content, **kwargs)
        self.role = role
        self.read_view = read_view or content
        self.observed_at = observed_at or datetime.now().isoformat(timespec="microseconds")
        self.relation_history = relation_history or []
        self.fused_member_ids = fused_member_ids or [self.id]
        # 创新点 1：来源 Episode 不参与角色判断；只负责让不可变 Atom 回溯到完整原话。
        self.source_episode_id = source_episode_id
        self.source_fact_index = source_fact_index
        self.source_chunk_index = source_chunk_index
        self.source_turn_role = source_turn_role if source_turn_role in {"user", "assistant", "system", "tool"} else "unknown"
        self.source_turn_index = source_turn_index
        self._content_locked = True

    def __setattr__(self, name: str, value: Any) -> None:
        if name == "content" and getattr(self, "_content_locked", False):
            raise AttributeError("ROAM 的 MemoryNote.content 是不可变的原子事实")
        super().__setattr__(name, value)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "content": self.content,
            "keywords": self.keywords,
            "links": self.links,
            "retrieval_count": self.retrieval_count,
            "timestamp": self.timestamp,
            "last_accessed": self.last_accessed,
            "context": self.context,
            "evolution_history": self.evolution_history,
            "category": self.category,
            "tags": self.tags,
            "role": self.role,
            "read_view": self.read_view,
            "observed_at": self.observed_at,
            "relation_history": self.relation_history,
            "fused_member_ids": self.fused_member_ids,
            "source_episode_id": self.source_episode_id,
            "source_fact_index": self.source_fact_index,
            "source_chunk_index": self.source_chunk_index,
            "source_turn_role": self.source_turn_role,
            "source_turn_index": self.source_turn_index,
        }

    @classmethod
    def from_dict(cls, value: Dict[str, Any]) -> "ROAMMemoryNote":
        return cls(**value)


class ROAMMemorySystem(AgenticMemorySystem):
    """复用 A-MEM 的 MemoryNote/向量检索，以 ROAM Algorithm 1 替代自由演化。"""

    def __init__(
        self,
        controller: Any,
        model_name: str = r"D:\a-mem\models\all-MiniLM-L6-v2",
        logger: Optional[Any] = None,
        candidate_k: int = 5,
        retriever_factory: Optional[Callable[[str, str], Any]] = None,
        temporal_time_zone: str = DEFAULT_TIME_ZONE,
        relation_protocol: str = "sequential_v1",
    ) -> None:
        # 不调用 A-MEM.__init__，避免它清空共享 collection 或创建云端控制器。
        self.memories: Dict[str, ROAMMemoryNote] = {}
        # 原始输入独立于 Memory：一个 Episode 可映射到多个不可变 Atom。
        self.episodes: Dict[str, Dict[str, Any]] = {}
        # 阶段 B：时间索引与 ROAM 角色/关系/读取视图相互独立。
        self.temporal_index: Dict[str, Dict[str, Any]] = {}
        # 独立于正式时间索引；审计字典不进入向量索引、融合或回答证据。
        self.temporal_ingestion_audit: Dict[str, Dict[str, Any]] = {}
        # 创新点 3：仅记录本次进程的语言检查，不改变 Memory、关系或时间索引。
        self.read_view_language_diagnostics: List[Dict[str, Any]] = []
        self.temporal_validation_seconds = 0.0
        self._perf_enabled = timing_enabled()
        self._atom_timing: Optional[Dict[str, Any]] = None
        self.temporal_time_zone = temporal_time_zone
        self.model_name = model_name
        self.controller = controller
        self.llm_controller = controller
        self.logger = logger
        # 日志属于可观测性旁路，绝不能成为原子事实写入、角色更新或事务回滚的原因。
        self.logging_warnings: List[str] = []
        if candidate_k < 1:
            raise ValueError("candidate_k 必须大于零")
        if relation_protocol not in {"sequential_v1", "batched_v1"}:
            raise ValueError("relation_protocol 只能是 sequential_v1 或 batched_v1")
        self.candidate_k = candidate_k
        # sequential_v1 完全复现历史调用；batched_v1 保持候选集合不变，
        # 仅将同一轮的多个关系标签合并到一次模型请求。
        self.relation_protocol = relation_protocol
        self._indexes_dirty = False
        if retriever_factory is None and not Path(model_name).is_dir():
            raise FileNotFoundError("本地 embedding 目录不存在；禁止自动下载：" + model_name)
        factory = retriever_factory or (lambda name, model: ChromaRetriever(name, model))
        stamp = datetime.now().strftime("%H%M%S%f")
        self.management_retriever = factory(f"roam_atomic_{stamp}", model_name)
        self.answer_retriever = factory(f"roam_view_{stamp}", model_name)
        self.retriever = self.answer_retriever  # 保留 A-MEM 公开属性
        self._management_ids: set[str] = set()
        self._answer_ids: set[str] = set()
        # 创新点 2：仅索引有问答资格的 Primary Read View；与向量索引同次重建。
        self._answer_lexical_index: Dict[str, set[str]] = {}

    def analyze_content(self, content: str) -> Dict[str, Any]:
        return self.controller.analyze(content)

    def _log_safely(self, method_name: str, *args: Any, **kwargs: Any) -> None:
        """创新点 4：将研究日志与记忆事务隔离，日志故障不能改变 Memory 状态。

        记录缺失方法、旧版本 Logger 或日志磁盘异常，但不在此处抛出异常。原子事实、
        Episode、角色与时间索引仍由各自的正式事务保证一致性。
        """

        if self.logger is None:
            return
        method = getattr(self.logger, method_name, None)
        if not callable(method):
            message = f"ROAM 日志接口缺失：{method_name}；记忆写入继续执行"
        else:
            try:
                method(*args, **kwargs)
                return
            except Exception as exc:
                message = f"ROAM 日志写入失败：{method_name} · {type(exc).__name__}: {exc}；记忆写入继续执行"
        self.logging_warnings.append(message)
        warnings.warn(message, RuntimeWarning, stacklevel=2)

    @staticmethod
    def _metadata(note: ROAMMemoryNote) -> Dict[str, Any]:
        return note.to_dict()

    def _replace_index(self, retriever: Any, indexed: set[str], document_field: str) -> None:
        profile = self._atom_timing
        prefix = f"index_{document_field}"
        delete_started = clock.perf_counter() if profile is not None else 0.0
        delete_calls = 0
        try:
            for memory_id in list(indexed):
                delete_calls += 1
                retriever.delete_document(memory_id)
        finally:
            if profile is not None:
                profile[f"{prefix}_delete_seconds"] = clock.perf_counter() - delete_started
                profile[f"{prefix}_delete_calls"] = delete_calls
        indexed.clear()
        embedding = getattr(retriever, "embedding_function", None)
        embed_before = float(getattr(embedding, "timing_seconds", 0.0))
        calls_before = int(getattr(embedding, "timing_calls", 0))
        add_started = clock.perf_counter() if profile is not None else 0.0
        add_calls = 0
        try:
            for note in self.memories.values():
                if note.role != Role.PRIMARY.value:
                    continue
                add_calls += 1
                indexed.add(note.id)
                # 创新点 4：即使后端写入成功后才报错，回滚也能清理本次尝试的 ID。
                retriever.add_document(getattr(note, document_field), self._metadata(note), note.id)
        finally:
            if profile is not None:
                add_seconds = clock.perf_counter() - add_started
                embed_seconds = float(getattr(embedding, "timing_seconds", 0.0)) - embed_before
                profile[f"{prefix}_add_seconds"] = add_seconds
                profile[f"{prefix}_embedding_seconds"] = embed_seconds
                profile[f"{prefix}_add_other_seconds"] = max(0.0, add_seconds - embed_seconds)
                profile[f"{prefix}_add_calls"] = add_calls
                profile[f"{prefix}_embedding_calls"] = int(getattr(embedding, "timing_calls", 0)) - calls_before

    def _sync_indexes(self) -> None:
        """管理索引用原子文本；问答索引用 Primary 的 read_view。"""
        profile = self._atom_timing
        sync_started = clock.perf_counter() if profile is not None else 0.0
        self._indexes_dirty = True
        try:
            self._replace_index(self.management_retriever, self._management_ids, "content")
            self._replace_index(self.answer_retriever, self._answer_ids, "read_view")
            lexical_started = clock.perf_counter() if profile is not None else 0.0
            lexical: Dict[str, set[str]] = defaultdict(set)
            for memory_id in self._answer_ids:
                for term in _terms(self.memories[memory_id].read_view):
                    lexical[term].add(memory_id)
            self._answer_lexical_index = dict(lexical)
            self._indexes_dirty = False
            if profile is not None:
                profile["index_lexical_seconds"] = clock.perf_counter() - lexical_started
        finally:
            if profile is not None:
                profile["index_sync_seconds"] = clock.perf_counter() - sync_started

    @staticmethod
    def _unpack_search(results: Dict[str, Any]) -> Iterable[Tuple[str, float]]:
        ids = (results.get("ids") or [[]])[0]
        distances = (results.get("distances") or [[]])[0]
        for index, memory_id in enumerate(ids):
            yield memory_id, float(distances[index]) if index < len(distances) else 0.0

    def _search_retriever(self, retriever: Any, query: str, k: int) -> Dict[str, Any]:
        if k <= 0:
            return {"ids": [[]], "distances": [[]]}
        if self._indexes_dirty:
            self._sync_indexes()
        count = len(self._management_ids) if retriever is self.management_retriever else len(self._answer_ids)
        if count == 0:
            return {"ids": [[]], "distances": [[]], "metadatas": [[]], "documents": [[]]}
        return retriever.search(query, min(k, count))

    def _retrieve_primary_atomic(self, content: str, k: int) -> List[Dict[str, Any]]:
        profile = self._atom_timing
        started = clock.perf_counter() if profile is not None else 0.0
        embedding = getattr(self.management_retriever, "embedding_function", None)
        embed_before = float(getattr(embedding, "timing_seconds", 0.0))
        try:
            results = self._search_retriever(self.management_retriever, content, k)
        finally:
            if profile is not None:
                profile["relation_search_seconds"] = clock.perf_counter() - started
                profile["relation_search_embedding_seconds"] = (
                    float(getattr(embedding, "timing_seconds", 0.0)) - embed_before
                )
        rows = []
        for memory_id, distance in self._unpack_search(results):
            note = self.memories.get(memory_id)
            if note and note.role == Role.PRIMARY.value:
                rows.append({"id": memory_id, "content": note.content, "distance": distance})
        return rows

    def add_note(
        self,
        content: str,
        time: str = None,
        analyze_metadata: bool = True,
        **kwargs: Any,
    ) -> str:
        """写入原子事实并执行 ROAM；benchmark 可跳过不参与管理决策的元数据生成。"""
        if not isinstance(content, str) or not content.strip():
            raise ValueError("记忆文本不能为空")
        if kwargs.get("id") in self.memories:
            raise ValueError("记忆 ID 已存在")
        profile: Optional[Dict[str, Any]] = ({
            "event": "atom_write", "status": "ok", "memory_count_before": len(self.memories),
            "primary_count_before": len(self._management_ids),
        } if self._perf_enabled else None)
        write_started = clock.perf_counter() if profile is not None else 0.0
        temporal_input = kwargs.pop("temporal", None)
        source_temporal_before_repair = kwargs.pop("source_temporal_before_repair", None)
        source_repair_applied = bool(kwargs.pop("source_repair_applied", False))
        source_before_repair = kwargs.pop("source_before_repair", None)
        source_turn_text = kwargs.pop("source_turn_text", None)
        source_time_provenance = kwargs.pop("source_time_provenance", "unknown")
        source_observed_at = kwargs.pop("temporal_observed_at", kwargs.get("observed_at"))
        self._log_safely("begin", content)
        metadata = self.analyze_content(content) if analyze_metadata else {
            "keywords": [],
            "context": content,
            "tags": [],
        }
        note = ROAMMemoryNote(
            content=content,
            timestamp=time,
            keywords=kwargs.pop("keywords", metadata.get("keywords", [])),
            context=kwargs.pop("context", metadata.get("context", content)),
            tags=kwargs.pop("tags", metadata.get("tags", [])),
            **kwargs,
        )
        if profile is not None:
            profile["prepare_seconds"] = clock.perf_counter() - write_started
        snapshot_started = clock.perf_counter() if profile is not None else 0.0
        memories_before = copy.deepcopy(self.memories)
        if profile is not None:
            profile["snapshot_memories_seconds"] = clock.perf_counter() - snapshot_started
            snapshot_started = clock.perf_counter()
        temporal_before = copy.deepcopy(self.temporal_index)
        if profile is not None:
            profile["snapshot_temporal_seconds"] = clock.perf_counter() - snapshot_started
            snapshot_started = clock.perf_counter()
        # 审计值写入后不再内部修改；浅拷贝映射即可支持事务回滚。
        audit_before = self.temporal_ingestion_audit.copy()
        if profile is not None:
            profile["snapshot_ingestion_audit_seconds"] = clock.perf_counter() - snapshot_started
        self._atom_timing = profile
        try:
            # 时间由同轮抽取结构生成；旧正则不再参与生产写入。
            temporal_record, ingestion_audit, temporal_metrics = validate_and_repair_temporal(
                note.id, note.content, note.source_turn_role, note.source_turn_index,
                source_observed_at, source_turn_text, temporal_input, self.controller,
                time_zone=self.temporal_time_zone,
                source_time_provenance=source_time_provenance,
                source_repair_applied=source_repair_applied,
                source_temporal_before_repair=source_temporal_before_repair,
                source_before_repair=source_before_repair,
            )
            self.temporal_validation_seconds += temporal_metrics["temporal_validation_seconds"]
            if profile is not None:
                profile.update(temporal_metrics)
                profile["temporal_extra_llm_calls"] = ingestion_audit["extra_llm_calls"]
            process_started = clock.perf_counter() if profile is not None else 0.0
            try:
                self.process_memory(note)
            finally:
                if profile is not None:
                    profile["process_memory_seconds"] = clock.perf_counter() - process_started
                    profile["process_memory_other_seconds"] = max(
                        0.0, profile["process_memory_seconds"] - sum(float(profile.get(key, 0.0)) for key in (
                            "relation_search_seconds", "relation_classification_seconds",
                            "conflict_audit_seconds", "fusion_seconds",
                        )),
                    )
            self.memories[note.id] = note
            self.temporal_index[note.id] = temporal_record
            self.temporal_ingestion_audit[note.id] = ingestion_audit
            self._sync_indexes()
        except Exception as exc:
            self.memories = memories_before
            self.temporal_index = temporal_before
            self.temporal_ingestion_audit = audit_before
            self._indexes_dirty = True
            if profile is not None:
                profile["status"] = "error"
                profile["error_type"] = type(exc).__name__
            raise
        finally:
            self._atom_timing = None
            if profile is not None:
                profile.update({
                    "memory_id": note.id,
                    "episode_id": note.source_episode_id,
                    "fact_index": note.source_fact_index,
                    "memory_count_after": len(self.memories),
                    "primary_count_after": len(self._management_ids),
                    "atom_write_seconds": clock.perf_counter() - write_started,
                })
                write_timing(profile)
        self._log_safely("temporal", note.id, self.temporal_index[note.id])
        self._log_safely("finish", note.id, note.role, note.read_view)
        return note.id

    def add_episode(
        self,
        source_text: str,
        atomic_facts: Iterable[Any],
        time: str = None,
        observed_at: Optional[str] = None,
        episode_id: Optional[str] = None,
        analyze_metadata: bool = True,
        on_atom_written: Optional[Callable[[int, str, str], None]] = None,
    ) -> tuple[str, List[str]]:
        """创新点 1：原文与其多个原子事实以一次事务写入 ROAM。

        `source_text` 永远保留为 Episode；其本身不参加 Role、Relation 或 Fusion。
        任一 Atom 关系管理或索引失败时，所有本轮 Atom 和 Episode 一并回滚。
        """

        if not isinstance(source_text, str) or not source_text.strip():
            raise ValueError("原始输入不能为空")
        identifier = str(episode_id or uuid4())
        if identifier in self.episodes:
            raise ValueError("Episode ID 已存在")
        recorded_at = observed_at or datetime.now().isoformat(timespec="microseconds")
        normalized: List[Tuple[str, Optional[int], Optional[str], str, Optional[int], Any, Any, str, Any, Any, bool, Any]] = []
        seen: set[Tuple[str, str, Optional[int]]] = set()
        used_ids: set[str] = set()
        for item in atomic_facts:
            content = getattr(item, "content", None)
            chunk_index = getattr(item, "source_chunk_index", None)
            supplied_id = getattr(item, "id", None)
            source_turn_role = getattr(item, "source_turn_role", "unknown")
            source_turn_index = getattr(item, "source_turn_index", None)
            temporal = getattr(item, "temporal", None)
            source_temporal_before_repair = getattr(item, "source_temporal_before_repair", None)
            source_repair_applied = bool(getattr(item, "source_repair_applied", False))
            source_before_repair = getattr(item, "source_before_repair", None)
            source_observed_at = getattr(item, "source_observed_at", observed_at)
            source_time_provenance = getattr(item, "source_time_provenance", "unknown")
            source_turn_text = getattr(item, "source_turn_text", None)
            if isinstance(item, dict):
                content = item.get("content") or item.get("fact") or item.get("text")
                chunk_index = item.get("source_chunk_index", chunk_index)
                supplied_id = item.get("id", supplied_id)
                source_turn_role = item.get("source_turn_role", source_turn_role)
                source_turn_index = item.get("source_turn_index", source_turn_index)
                temporal = item.get("temporal", temporal)
                source_temporal_before_repair = item.get("source_temporal_before_repair", source_temporal_before_repair)
                source_repair_applied = bool(item.get("source_repair_applied", source_repair_applied))
                source_before_repair = item.get("source_before_repair", source_before_repair)
                source_observed_at = item.get("source_observed_at", source_observed_at)
                source_time_provenance = item.get("source_time_provenance", source_time_provenance)
                source_turn_text = item.get("source_turn_text", source_turn_text)
            if content is None:
                content = item
            fact = str(content).strip()
            note_id = str(supplied_id).strip() if supplied_id is not None else None
            normalized_role = str(source_turn_role) if source_turn_role in {"user", "assistant", "system", "tool"} else "unknown"
            normalized_turn = (source_turn_index if type(source_turn_index) is int
                               and source_turn_index >= 0 else None)
            if normalized_turn is not None:
                original_turn = source_turn_text_for(
                    source_text, normalized_turn, normalized_role,
                )
                if original_turn is not None:
                    if source_turn_text is not None and str(source_turn_text).strip() != original_turn:
                        raise ValueError("原子事实附带的来源轮次原文与 Episode 不一致")
                    source_turn_text = original_turn
            key = (fact, normalized_role, normalized_turn)
            if not fact or key in seen:
                continue
            if note_id and (note_id in self.memories or note_id in used_ids):
                raise ValueError("原子事实 ID 已存在或重复")
            seen.add(key)
            if note_id:
                used_ids.add(note_id)
            normalized.append((
                fact,
                int(chunk_index) if chunk_index is not None else None,
                note_id,
                normalized_role,
                normalized_turn,
                temporal,
                source_observed_at,
                str(source_time_provenance),
                source_turn_text,
                source_temporal_before_repair,
                source_repair_applied,
                source_before_repair,
            ))
        if not normalized:
            raise ValueError("原子事实不能为空；本轮未写入原始输入")

        episode_snapshot_started = clock.perf_counter() if self._perf_enabled else 0.0
        memories_before = copy.deepcopy(self.memories)
        episodes_before = copy.deepcopy(self.episodes)
        temporal_before = copy.deepcopy(self.temporal_index)
        audit_before = self.temporal_ingestion_audit.copy()
        if self._perf_enabled:
            write_timing({
                "event": "episode_snapshot", "episode_id": identifier,
                "memory_count": len(self.memories), "fact_count": len(normalized),
                "seconds": clock.perf_counter() - episode_snapshot_started,
            })
        note_ids: List[str] = []
        try:
            self.episodes[identifier] = {
                "id": identifier,
                "content": source_text,
                "timestamp": time,
                "observed_at": recorded_at,
                "atomic_memory_ids": note_ids,
            }
            self._log_safely("episode", identifier, source_text, len(normalized))
            for fact_index, (fact, chunk_index, supplied_id, source_turn_role, source_turn_index,
                             temporal, source_observed_at, source_time_provenance,
                             source_turn_text, source_temporal_before_repair,
                             source_repair_applied, source_before_repair) in enumerate(normalized):
                note_kwargs: Dict[str, Any] = {
                    "analyze_metadata": analyze_metadata,
                    "source_episode_id": identifier,
                    "source_fact_index": fact_index,
                    "source_chunk_index": chunk_index,
                    "source_turn_role": source_turn_role,
                    "source_turn_index": source_turn_index,
                    "observed_at": source_observed_at if source_observed_at is not None else recorded_at,
                    "temporal_observed_at": source_observed_at,
                    "temporal": temporal,
                    "source_time_provenance": source_time_provenance,
                    "source_turn_text": source_turn_text,
                    "source_temporal_before_repair": source_temporal_before_repair,
                    "source_repair_applied": source_repair_applied,
                    "source_before_repair": source_before_repair,
                }
                if supplied_id:
                    note_kwargs["id"] = supplied_id
                note_id = self.add_note(fact, time=time, **note_kwargs)
                note_ids.append(note_id)
                if on_atom_written is not None:
                    callback_started = clock.perf_counter() if self._perf_enabled else 0.0
                    try:
                        on_atom_written(fact_index, fact, note_id)
                    except Exception:
                        # 诊断回调失败不得改变正式 Memory 写入事务。
                        pass
                    finally:
                        if self._perf_enabled:
                            write_timing({
                                "event": "atom_callback", "episode_id": identifier,
                                "fact_index": fact_index, "memory_id": note_id,
                                "seconds": clock.perf_counter() - callback_started,
                            })
            self.episodes[identifier]["atomic_memory_ids"] = list(note_ids)
        except Exception as exc:
            self.memories = memories_before
            self.episodes = episodes_before
            self.temporal_index = temporal_before
            self.temporal_ingestion_audit = audit_before
            self._indexes_dirty = True
            rollback_started = clock.perf_counter() if self._perf_enabled else 0.0
            self._sync_indexes()
            if self._perf_enabled:
                write_timing({"event": "episode_rollback_sync", "episode_id": identifier,
                              "seconds": clock.perf_counter() - rollback_started,
                              "memory_count": len(self.memories)})
            self._log_safely("episode_rollback", identifier, str(exc))
            raise
        return identifier, note_ids

    def process_memory(self, note: ROAMMemoryNote) -> Tuple[bool, ROAMMemoryNote]:
        """实现 ROAM Algorithm 1：检索、分类、选优先关系、定角色、融合。"""
        candidates = [row for row in self._retrieve_primary_atomic(note.content, self.candidate_k)
                      if row["id"] != note.id]
        self._log_safely("candidates", candidates)
        if not candidates:
            self._log_safely("relations", [], Relation.IND.value)
            self._log_safely("roles", {}, {note.id: note.role}, note.id)
            return False, note

        profile = self._atom_timing
        classify_started = clock.perf_counter() if profile is not None else 0.0
        try:
            if self.relation_protocol == "batched_v1" and callable(getattr(self.controller, "classify_relations", None)):
                relation_texts = self.controller.classify_relations(
                    [candidate["content"] for candidate in candidates], note.content
                )
                # 控制器异常时的保守语义是 IND；此处不偷换成逐条模型调用，
                # 以免快速模式在失败时变回不可预测的高耗时模式。
                if len(relation_texts) != len(candidates):
                    relation_texts = [Relation.IND.value] * len(candidates)
            else:
                relation_texts = [
                    self.controller.classify_relation(candidate["content"], note.content)
                    for candidate in candidates
                ]
        finally:
            if profile is not None:
                profile["relation_classification_seconds"] = clock.perf_counter() - classify_started

        decisions = []
        for candidate, relation_text in zip(candidates, relation_texts):
            relation = Relation(relation_text) if relation_text in Relation._value2member_map_ else Relation.IND
            decisions.append({**candidate, "relation": relation.value})

        selected = max((Relation(row["relation"]) for row in decisions), key=lambda item: RELATION_PRIORITY[item])
        # CON 会降级旧 Primary 并改写 read_view。为避免小模型把两个可共存的
        # 偏好/物品错误当作状态替代，仅对已被选为最高优先级的 CON 做一次审计。
        # 复核不可用时宁可保留两个 Primary，也不制造不可逆的伪冲突。
        if selected == Relation.CON and callable(getattr(self.controller, "verify_conflict", None)):
            audit_started = clock.perf_counter() if profile is not None else 0.0
            for row in decisions:
                if row["relation"] != Relation.CON.value:
                    continue
                confirmed = bool(self.controller.verify_conflict(row["content"], note.content))
                row["conflict_audit"] = "confirmed" if confirmed else "rejected"
                if not confirmed:
                    row["relation"] = Relation.IND.value
            selected = max((Relation(row["relation"]) for row in decisions), key=lambda item: RELATION_PRIORITY[item])
            if profile is not None:
                profile["conflict_audit_seconds"] = clock.perf_counter() - audit_started
        self._log_safely("relations", decisions, selected.value)
        if selected == Relation.IND:
            # 审计拒绝 CON 后没有 Fusion，但该决定仍是可复核的关系管理事件。
            # 写入 relation_history 只记录审计结论，不修改角色、原子文本或 read_view。
            rejected_conflicts = [row for row in decisions if row.get("conflict_audit") == "rejected"]
            if rejected_conflicts:
                audit_members = [self.memories[row["id"]] for row in rejected_conflicts]
                audit_event = {
                    "at": datetime.now().isoformat(timespec="seconds"),
                    "relation": Relation.IND.value,
                    "survivor": None,
                    "members": [item.id for item in [*audit_members, note]],
                    "conflict_audits": [
                        {"memory_id": row["id"], "status": "rejected"} for row in rejected_conflicts
                    ],
                }
                for item in [*audit_members, note]:
                    item.relation_history.append(audit_event)
            self._log_safely("roles", {}, {note.id: note.role}, note.id)
            return False, note

        matched = [self.memories[row["id"]] for row in decisions if row["relation"] == selected.value]
        before = {item.id: item.role for item in [*matched, note]}
        survivor: ROAMMemoryNote
        write_order = {memory_id: index for index, memory_id in enumerate([*self.memories, note.id])}

        if selected in {Relation.OSN, Relation.CON}:
            survivor = note
            for old in matched:
                old.role = Role.EVIDENCE.value
        else:  # 表 1：NSO 仅新事实降级；EQV 还合并其他等价候选。
            survivor = min(matched, key=lambda item: (item.observed_at, write_order[item.id]))
            note.role = Role.EVIDENCE.value
            if selected == Relation.EQV:
                for old in matched:
                    old.role = Role.PRIMARY.value if old.id == survivor.id else Role.EVIDENCE.value
            else:
                matched = [survivor]

        members: Dict[str, ROAMMemoryNote] = {item.id: item for item in [*matched, note, survivor]}
        ordered_notes = sorted(members.values(), key=lambda item: (item.observed_at, write_order[item.id]))
        language_check_started = clock.perf_counter()
        target_language, source_diagnostic = fusion_target_language(
            ordered_notes, self.memories, self.episodes,
        )
        language_check_seconds = clock.perf_counter() - language_check_started
        ordered_views = [
            {"id": item.id, "timestamp": item.observed_at, "view": item.read_view,
             "target_language": target_language} for item in ordered_notes
        ]
        language_diagnostic: Dict[str, Any] = {
            "path": "fusion", "relation": selected.value, "target_language": target_language,
            **source_diagnostic, "initial_status": "controller_error", "status": "controller_error",
            "extra_model_calls": 0, "retry_seconds": 0.0,
        }
        fusion_started = clock.perf_counter() if profile is not None else 0.0
        try:
            merged = self.controller.fuse(ordered_views, selected.value)
            language_check_started = clock.perf_counter()
            status = fusion_language_status(merged, target_language) if isinstance(merged, str) else "unverifiable"
            language_check_seconds += clock.perf_counter() - language_check_started
            language_diagnostic["initial_status"] = status
            language_diagnostic["initial_output_language"] = (
                dominant_read_view_language(merged) if isinstance(merged, str) else "mixed_or_unknown"
            )
            language_diagnostic["status"] = status
            if status == "mismatch":
                # 创新点 3：仅对明确的语言反转重试一次；失败则由 add_note/Episode 事务回滚。
                recovery_views = [{**item, "language_recovery": True} for item in ordered_views]
                retry_started = clock.perf_counter()
                language_diagnostic["extra_model_calls"] = 1
                try:
                    recovered = self.controller.fuse(recovery_views, selected.value)
                finally:
                    language_diagnostic["retry_seconds"] = clock.perf_counter() - retry_started
                language_check_started = clock.perf_counter()
                recovered_status = (fusion_language_status(recovered, target_language)
                                    if isinstance(recovered, str) else "unverifiable")
                language_check_seconds += clock.perf_counter() - language_check_started
                language_diagnostic["recovery_status"] = recovered_status
                language_diagnostic["recovery_output_language"] = (
                    dominant_read_view_language(recovered)
                    if isinstance(recovered, str) else "mixed_or_unknown"
                )
                if recovered_status != "matched":
                    language_diagnostic["status"] = "recovery_failed"
                    raise ValueError("融合结果语言与历史用户来源不一致；取消本次写入")
                merged = recovered
                language_diagnostic["status"] = "recovered"
        finally:
            language_diagnostic["check_seconds"] = language_check_seconds
            self.read_view_language_diagnostics.append(language_diagnostic)
            if profile is not None:
                profile["fusion_seconds"] = clock.perf_counter() - fusion_started
                profile["fusion_language_check_seconds"] = language_check_seconds
                profile["fusion_language_target"] = target_language
                profile["fusion_language_status"] = language_diagnostic["status"]
                profile["fusion_language_retry_calls"] = language_diagnostic["extra_model_calls"]
                profile["fusion_language_retry_seconds"] = language_diagnostic["retry_seconds"]
        if not isinstance(merged, str) or not merged.strip():
            raise ValueError("融合结果为空，取消本次写入")
        survivor.read_view = merged
        survivor.fused_member_ids = list(dict.fromkeys(
            member_id for item in ordered_notes for member_id in item.fused_member_ids
        ))
        event = {
            "at": datetime.now().isoformat(timespec="seconds"),
            "relation": selected.value,
            "survivor": survivor.id,
            "members": [item.id for item in ordered_notes],
        }
        conflict_audits = [
            {"memory_id": row["id"], "status": row["conflict_audit"]}
            for row in decisions if "conflict_audit" in row
        ]
        if conflict_audits:
            event["conflict_audits"] = conflict_audits
        for item in ordered_notes:
            item.relation_history.append(event)

        after = {item.id: item.role for item in ordered_notes}
        self._log_safely("roles", before, after, survivor.id)
        self._log_safely("fusion", ordered_views, survivor.read_view)
        return True, note

    def search_agentic(self, query: str, k: int = 5) -> List[Dict[str, Any]]:
        """问答检索只返回 Primary，并以 read_view 作为可见内容。"""
        results = self._search_retriever(self.answer_retriever, query, k)
        rows = []
        for memory_id, distance in self._unpack_search(results):
            note = self.memories.get(memory_id)
            if not note or note.role != Role.PRIMARY.value:
                continue
            note.retrieval_count += 1
            note.last_accessed = datetime.now().strftime("%Y%m%d%H%M")
            rows.append({
                "id": note.id,
                "content": note.content,
                "read_view": note.read_view,
                "role": note.role,
                "context": note.context,
                "keywords": note.keywords,
                "tags": note.tags,
                "timestamp": note.timestamp,
                "score": distance,
            })
        self._log_safely("retrieval", query, rows)
        return rows

    def retrieve(self, query: str, k: int = 5) -> List[Dict[str, Any]]:
        return self.search_agentic(query, k)

    def retrieve_hybrid(self, query: str, k: int = 30, lexical_k: Optional[int] = 20) -> List[Dict[str, Any]]:
        """创新点 2：向量与全体 Primary 视图的倒排关键词候选取并集。"""

        if k <= 0:
            return []
        vector_rows = self.search_agentic(query, k)
        lexical_limit = k if lexical_k is None else max(0, lexical_k)
        query_terms = _terms(query)
        lexical_scores: Dict[str, float] = {}
        if lexical_limit and query_terms:
            weights = {
                term: math.log((len(self._answer_ids) + 1) /
                               (len(self._answer_lexical_index.get(term, ())) + 1)) + 1.0
                for term in query_terms
            }
            denominator = sum(weights.values())
            for term in query_terms:
                for memory_id in self._answer_lexical_index.get(term, ()):
                    lexical_scores[memory_id] = lexical_scores.get(memory_id, 0.0) + weights[term]
            lexical_scores = {memory_id: value / denominator for memory_id, value in lexical_scores.items()}
        lexical_ids = sorted(lexical_scores, key=lambda memory_id: (-lexical_scores[memory_id], memory_id))[:lexical_limit]
        by_id: Dict[str, Dict[str, Any]] = {}
        for rank, row in enumerate(vector_rows, start=1):
            item = dict(row)
            item["vector_distance"] = item.get("score")
            item["vector_rank"] = rank
            item["lexical_score"] = lexical_scores.get(str(item["id"]))
            item["retrieval_sources"] = ["vector"]
            by_id[str(item["id"])] = item
        for memory_id in lexical_ids:
            if memory_id in by_id:
                by_id[memory_id]["retrieval_sources"].append("keyword")
                continue
            note = self.memories.get(memory_id)
            if note is None or note.role != Role.PRIMARY.value:
                continue
            note.retrieval_count += 1
            note.last_accessed = datetime.now().strftime("%Y%m%d%H%M")
            by_id[memory_id] = {
                "id": memory_id, "content": note.content, "read_view": note.read_view,
                "role": note.role, "context": note.context, "keywords": note.keywords,
                "tags": note.tags, "timestamp": note.timestamp, "score": None,
                "vector_distance": None, "vector_rank": None,
                "lexical_score": lexical_scores[memory_id], "retrieval_sources": ["keyword"],
            }
        return list(by_id.values())

    def retrieve_evidence(
        self, query: str, k: int = 30, include_temporal: bool = True,
        lexical_k: Optional[int] = 20, primary_expand_k: Optional[int] = None,
        token_budget: Optional[int] = DEFAULT_MEMORY_TOKEN_BUDGET,
    ) -> List[Dict[str, Any]]:
        """创新点 2：日常问答与评测共用混合召回、全局证据选择和预算。"""

        from .evidence_selection import apply_evidence_budget, rerank_evidence_packets

        packets = rerank_evidence_packets(
            self, query, self.retrieve_hybrid(query, k=k, lexical_k=lexical_k),
            include_temporal=include_temporal, primary_expand_k=primary_expand_k,
        )
        return apply_evidence_budget(packets, token_budget)[0]

    def temporal_for(self, memory_id: str) -> Optional[Dict[str, Any]]:
        """基础设施：按原子事实 ID 读取时间旁路；不改变检索或角色。"""

        record = self.temporal_index.get(memory_id)
        return copy.deepcopy(record) if record is not None else None

    def temporal_audit_for(self, memory_id: str) -> Dict[str, Any]:
        """创新点 4：只审计结构化索引的来源与写入，不再正则重释 Atom。"""

        note = self.memories.get(memory_id)
        if note is None:
            return {"status": "memory_missing", "memory_id": memory_id}
        stored = self.temporal_for(memory_id)
        status = "temporal_write_missing" if stored is None else stored.get("validation_status", "invalid")
        return {
            "status": status,
            "memory_id": memory_id,
            "expected": None,
            "stored": stored,
        }

    def temporal_ingestion_audit_for(self, memory_id: str) -> Dict[str, Any]:
        """创新点 4：单独读取写入阶段审计；旧档明确标记缺失，不伪造 LLM 输出。"""

        if memory_id not in self.memories:
            return {"status": "memory_missing", "atom_id": memory_id}
        audit = self.temporal_ingestion_audit.get(memory_id)
        return copy.deepcopy(audit) if audit is not None else {"status": "audit_missing", "atom_id": memory_id}

    def temporal_repair_summary(self) -> Dict[str, Any]:
        """创新点 4：汇总局部时间恢复次数与耗时，不改变索引或回答。"""

        return summarize_temporal_repairs(self.temporal_ingestion_audit)

    def temporal_for_primary(self, memory_id: str) -> List[Dict[str, Any]]:
        """基础设施：为未来时间题提供 Primary 及其融合成员的时间记录。"""

        note = self.memories.get(memory_id)
        if not note or note.role != Role.PRIMARY.value:
            return []
        return [
            copy.deepcopy(self.temporal_index[member_id])
            for member_id in note.fused_member_ids
            if member_id in self.temporal_index
        ]

    def read(self, memory_id: str) -> Optional[ROAMMemoryNote]:
        return self.memories.get(memory_id)

    def read_view_language_summary(self) -> Dict[str, Any]:
        """创新点 3：汇总本进程融合语言检查的成本、异常比例及恢复调用。"""
        checks = [row for row in self.read_view_language_diagnostics if row["path"] == "fusion"]
        known = [row for row in checks if row["target_language"] in {"english", "chinese"}]
        mismatches = sum(row.get("initial_status") == "mismatch" for row in known)
        return {
            "fusion_checks": len(checks), "known_target_checks": len(known),
            "unknown_target_checks": len(checks) - len(known),
            "initial_mismatches": mismatches,
            "initial_mismatch_rate": mismatches / len(known) if known else 0.0,
            "recovered": sum(row.get("status") == "recovered" for row in checks),
            "recovery_failed": sum(row.get("status") == "recovery_failed" for row in checks),
            "extra_model_calls": sum(row.get("extra_model_calls", 0) for row in checks),
            "check_seconds": sum(row.get("check_seconds", 0.0) for row in checks),
            "retry_seconds": sum(row.get("retry_seconds", 0.0) for row in checks),
        }

    def update(self, memory_id: str, **kwargs: Any) -> bool:
        """创新点 3：显式更新视图也须通过可核验的来源语言检查。"""
        note = self.memories.get(memory_id)
        if not note or "content" in kwargs:
            return False
        allowed = {"read_view", "context", "keywords", "tags", "category"}
        if not kwargs or not set(kwargs).issubset(allowed):
            return False
        if "read_view" in kwargs and (not isinstance(kwargs["read_view"], str) or not kwargs["read_view"].strip()):
            return False
        if "read_view" in kwargs:
            started = clock.perf_counter()
            target, source_diagnostic = fusion_target_language([note], self.memories, self.episodes)
            status = fusion_language_status(kwargs["read_view"], target)
            self.read_view_language_diagnostics.append({
                "path": "manual_update", "target_language": target, **source_diagnostic,
                "status": status, "check_seconds": clock.perf_counter() - started,
                "extra_model_calls": 0, "retry_seconds": 0.0,
            })
            if status == "mismatch":
                return False
        snapshot = copy.deepcopy(self.memories)
        try:
            for key, value in kwargs.items():
                setattr(note, key, value)
            self._sync_indexes()
        except Exception:
            self.memories = snapshot
            self._indexes_dirty = True
            raise
        return True

    def rebuild_read_views(
        self, eligible_ids: Iterable[str], *, purge_ids: Iterable[str] = (),
    ) -> Dict[str, Any]:
        """创新点 2、3、4：按有效 Atom 重建融合组，事务同步索引并清理删除成员。

        只使用不可变 content，不重用包含失效事实的旧 read_view，也不重新猜测关系。
        同组有效事实按写入顺序逐条组成视图；历史 Atom 保持 Evidence 且不改写 content。
        """

        eligible, purged = set(eligible_ids), set(purge_ids)
        if eligible & purged or not eligible.issubset(self.memories):
            raise ValueError("生效事实必须存在，且不能同时被删除")
        purged &= set(self.memories)
        snapshot = copy.deepcopy((self.memories, self.episodes, self.temporal_index,
                                  self.temporal_ingestion_audit))
        # 创新点 1：复用已有融合成员映射形成连通组，不把普通关系边当作融合边。
        parents = {identifier: identifier for identifier in self.memories}

        def root(identifier: str) -> str:
            while parents[identifier] != identifier:
                parents[identifier] = parents[parents[identifier]]
                identifier = parents[identifier]
            return identifier

        for note in self.memories.values():
            for identifier in note.fused_member_ids:
                if identifier in parents:
                    parents[root(identifier)] = root(note.id)
        groups: Dict[str, List[str]] = defaultdict(list)
        for identifier in self.memories:
            if identifier in eligible:
                groups[root(identifier)].append(identifier)
        old_primaries = {identifier for identifier, note in self.memories.items()
                         if note.role == Role.PRIMARY.value}
        try:
            for identifier in purged:
                del self.memories[identifier]
                self.temporal_index.pop(identifier, None)
                self.temporal_ingestion_audit.pop(identifier, None)
            for episode in self.episodes.values():
                episode["atomic_memory_ids"] = [identifier for identifier in episode["atomic_memory_ids"]
                                                 if identifier not in purged]
            for note in self.memories.values():
                note.role = Role.EVIDENCE.value
                note.read_view = note.content
                note.fused_member_ids = [note.id]
                if isinstance(note.links, dict):
                    note.links = {key: value for key, value in note.links.items() if key not in purged}
                elif isinstance(note.links, list):
                    note.links = [key for key in note.links if key not in purged]
            survivors = []
            for identifiers in groups.values():
                survivor_id = next((identifier for identifier in identifiers if identifier in old_primaries), identifiers[0])
                survivor = self.memories[survivor_id]
                survivor.role = Role.PRIMARY.value
                survivor.fused_member_ids = list(identifiers)
                survivor.read_view = "\n".join(self.memories[identifier].content for identifier in identifiers)
                survivors.append(survivor_id)
            self._sync_indexes()
        except Exception:
            (self.memories, self.episodes, self.temporal_index,
             self.temporal_ingestion_audit) = snapshot
            self._indexes_dirty = True
            # 创新点 4：保留原始异常；后端持续失效时禁止搜索脏索引，留待后续重试。
            try:
                self._sync_indexes()
            except Exception:
                self._indexes_dirty = True
            raise
        return {"primary_ids": survivors, "purged_ids": sorted(purged),
                "eligible_count": len(eligible)}

    def delete(self, memory_id: str) -> bool:
        if memory_id not in self.memories:
            return False
        # 删除融合成员需要重放融合；不能只删原文而仍在视图中回答该事实。
        if any(memory_id in note.fused_member_ids and len(note.fused_member_ids) > 1
               for note in self.memories.values()):
            raise ValueError("该事实已参与融合；需重建相关视图后才能删除，当前操作未执行")
        snapshot = copy.deepcopy(self.memories)
        try:
            del self.memories[memory_id]
            self._sync_indexes()
        except Exception:
            self.memories = snapshot
            self._indexes_dirty = True
            raise
        return True

    def search(self, query: str, k: int = 5) -> List[Dict[str, Any]]:
        """所有问答入口统一使用 Primary 的读取视图。"""
        return self.retrieve(query, k)

    _search = search

    def save(self, path: str | Path) -> None:
        """同目录临时文件写入成功后原子替换，保护旧存档。"""
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        payload = json.dumps({
            "format_version": 4,
            "memories": [note.to_dict() for note in self.memories.values()],
            "episodes": list(self.episodes.values()),
            "temporal_time_zone": self.temporal_time_zone,
            "temporal_index": self.temporal_index,
            "temporal_ingestion_audit": self.temporal_ingestion_audit,
        }, ensure_ascii=False, indent=2)
        name = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=target.parent, delete=False) as handle:
                name = handle.name
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(name, target)
        finally:
            if name and Path(name).exists():
                Path(name).unlink()

    def load(self, path: str | Path) -> int:
        """先校验完整存档，再替换内存；失败不清空当前数据。"""
        target = Path(path)
        if not target.exists():
            return 0
        payload = json.loads(target.read_text(encoding="utf-8"))
        stored_temporal_index: Optional[Dict[str, Dict[str, Any]]] = None
        stored_ingestion_audit: Dict[str, Dict[str, Any]] = {}
        stored_time_zone = self.temporal_time_zone
        if isinstance(payload, list):
            # 兼容旧版 roam_store.json：旧记录没有 Episode 和时间来源映射。
            values, episodes = payload, []
        elif isinstance(payload, dict) and payload.get("format_version") == 2:
            values = payload.get("memories")
            episodes = payload.get("episodes", [])
            if not isinstance(values, list) or not isinstance(episodes, list):
                raise ValueError("v2 存档的 memories 和 episodes 必须是数组")
        elif isinstance(payload, dict) and payload.get("format_version") in {3, 4}:
            values = payload.get("memories")
            episodes = payload.get("episodes", [])
            stored_temporal_index = payload.get("temporal_index")
            stored_ingestion_audit = payload.get("temporal_ingestion_audit", {})
            stored_time_zone = payload.get("temporal_time_zone", DEFAULT_TIME_ZONE)
            if not isinstance(values, list) or not isinstance(episodes, list) or not isinstance(stored_temporal_index, dict):
                raise ValueError("时间索引存档的 memories、episodes 和 temporal_index 必须有效")
            if not isinstance(stored_ingestion_audit, dict):
                raise ValueError("时间写入审计必须是对象")
        else:
            raise ValueError("存档必须是旧版记忆数组、v2、v3 或 v4 存档对象")
        restored = {}
        for value in values:
            note = ROAMMemoryNote.from_dict(value)
            if note.id in restored or note.role not in {role.value for role in Role}:
                raise ValueError("存档存在重复 ID 或非法角色")
            restored[note.id] = note
        restored_episodes: Dict[str, Dict[str, Any]] = {}
        for episode in episodes:
            if not isinstance(episode, dict):
                raise ValueError("Episode 必须是对象")
            episode_id = str(episode.get("id") or "")
            source_text = episode.get("content")
            memory_ids = episode.get("atomic_memory_ids")
            if not episode_id or not isinstance(source_text, str) or not isinstance(memory_ids, list):
                raise ValueError("Episode 缺少必要字段")
            if episode_id in restored_episodes:
                raise ValueError("存档存在重复 Episode ID")
            if any(str(memory_id) not in restored for memory_id in memory_ids):
                raise ValueError("Episode 引用了不存在的原子事实")
            restored_episodes[episode_id] = dict(episode)
        # 先验证存档声明的默认时区，避免下一次写入时才暴露配置错误。
        parse_observed_at("2000-01-01T00:00:00", str(stored_time_zone))
        if stored_temporal_index is None:
            # 旧档缺少可核验的 LLM 事件语义，统一记为未解析。
            restored_temporal = rebuild_temporal_index(restored.values(), str(stored_time_zone))
        else:
            if set(stored_temporal_index) != set(restored):
                raise ValueError("时间索引必须与原子记忆一一对应")
            if payload.get("format_version") == 4:
                def archived_source_turn(memory_id: str) -> Optional[str]:
                    note = restored[memory_id]
                    episode = restored_episodes.get(note.source_episode_id or "")
                    if episode is None:
                        # 直接 add_note 没有 Episode；其输入文本就是可用的本地来源。
                        return note.content
                    if note.source_turn_index is None:
                        return None
                    return source_turn_text_for(
                        episode["content"], note.source_turn_index, note.source_turn_role,
                    )

                restored_temporal = {
                    memory_id: validate_structured_record(
                        value, memory_id, restored[memory_id].content,
                        source_turn_text=archived_source_turn(memory_id),
                    )
                    for memory_id, value in stored_temporal_index.items()
                }
            else:
                restored_temporal = {
                    memory_id: legacy_unresolved_record(
                        memory_id, restored[memory_id].observed_at,
                        restored[memory_id].source_turn_role,
                        restored[memory_id].source_turn_index,
                        value,
                    )
                    for memory_id, value in stored_temporal_index.items()
                }
        if not set(stored_ingestion_audit).issubset(restored):
            raise ValueError("时间写入审计引用了不存在的原子事实")
        restored_ingestion_audit = {
            memory_id: validate_temporal_ingestion_audit(value, memory_id)
            for memory_id, value in stored_ingestion_audit.items()
        }
        previous, previous_episodes, previous_temporal = self.memories, self.episodes, self.temporal_index
        previous_ingestion_audit = self.temporal_ingestion_audit
        previous_time_zone = self.temporal_time_zone
        try:
            self.memories = restored
            self.episodes = restored_episodes
            self.temporal_index = restored_temporal
            self.temporal_ingestion_audit = restored_ingestion_audit
            self.temporal_time_zone = str(stored_time_zone)
            self._sync_indexes()
        except Exception:
            self.memories = previous
            self.episodes = previous_episodes
            self.temporal_index = previous_temporal
            self.temporal_ingestion_audit = previous_ingestion_audit
            self.temporal_time_zone = previous_time_zone
            self._indexes_dirty = True
            raise
        return len(self.memories)
