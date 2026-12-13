"""小七本地产品入口：串起原子摄取、候选治理和受控检索。"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

from agentic_memory.candidate_detection import DetectionApplication, LLMCandidateDetector
from agentic_memory.ingestion_service import EpisodeIngestionService
from agentic_memory.qi_memory_governance import QiMemoryService
from qi_source_atoms import SourceAtomStore


@dataclass(frozen=True)
class IngestResult:
    """一次用户发言的写入结果（创新点 1、2）。"""

    episode_id: str | None
    atom_ids: tuple[str, ...]
    applications: tuple[DetectionApplication, ...]
    detection_error: str | None = None


class QiProductRuntime:
    """只接受用户发言；科研入口和 ROAM 核心保持独立（创新点 1、2、3）。"""

    def __init__(
        self,
        user_id: str,
        core: Any,
        ingestion: EpisodeIngestionService,
        detector: LLMCandidateDetector,
        storage_dir: str | Path,
        governance: QiMemoryService | None = None,
    ) -> None:
        self.user_id = str(user_id).strip()
        if not self.user_id:
            raise ValueError("user_id 不能为空")
        self.core = core
        self.source_atoms = SourceAtomStore()
        self.ingestion = ingestion
        self.detector = detector
        self.governance = governance or QiMemoryService()
        self.governance.attach_core(self.user_id, core)
        self.storage_dir = Path(storage_dir)
        self.core_path = self.storage_dir / "memory_core.json"
        self.governance_path = self.storage_dir / "memory_governance.json"
        self.source_path = self.storage_dir / "source_atoms.json"

    def load(self) -> tuple[int, int, int]:
        """恢复正式记忆、治理状态与隔离的来源 Atom（创新点 2、4）。"""

        counts = (self.core.load(self.core_path), self.governance.load(self.governance_path),
                  self.source_atoms.load(self.source_path))
        # 兼容首轮存档：旧产品入口把待确认 Atom 放在主核心。迁出后清除其角色、视图与时间旁路。
        existing = getattr(self.core, "memories", None)
        if isinstance(existing, dict):
            known = self.governance.list_memories(self.user_id, include_inactive=True)
            active = {item.core_memory_id for item in known if item.status.value in {"active", "review_due"}}
            governed = {item.core_memory_id for item in known}
            legacy = set(existing) - active
            if legacy:
                self.source_atoms.import_legacy(self.core, legacy - governed)
                self.source_atoms.save(self.source_path)
                self.core.rebuild_read_views(active, purge_ids=legacy)
                self.core.save(self.core_path)
        self.governance.rebuild_views(self.user_id)
        return counts

    def save(self) -> None:
        """先写核心，再写治理；治理读取仍以有效 ID 过滤（创新点 4）。"""

        self.storage_dir.mkdir(parents=True, exist_ok=True)
        self.source_atoms.save(self.source_path)
        self.core.save(self.core_path)
        self.governance.save(self.governance_path)

    def ingest_user_text(
        self, text: str, observed_at: str, *, explicit_consent: bool = False,
    ) -> IngestResult:
        """用户原话入 Episode；仅通过治理层确认的记忆参与回答（创新点 1、2）。"""

        source = str(text).strip()
        if not source:
            raise ValueError("用户发言不能为空")
        prepared = self.ingestion.prepare_text(source, observed_at)
        if not prepared.candidates:
            return IngestResult(None, (), ())
        written = self.ingestion.write_prepared(self.source_atoms, prepared, time=observed_at)
        self.source_atoms.save(self.source_path)
        atoms = []
        for atom_id in written.memory_ids:
            note = self.source_atoms.read(atom_id)
            if note is None:
                raise RuntimeError("写入后的 Atom 无法读取")
            atoms.append({
                "id": atom_id,
                "content": note.content,
                "source_turn_role": note.source_turn_role,
            })
        recent = [item.to_dict() for item in self.governance.list_memories(self.user_id)]
        consent_ids = [row["id"] for row in atoms if row["source_turn_role"] == "user"] if explicit_consent else []
        try:
            detections = self.detector.detect(
                source, atoms, recent_confirmed_memories=recent,
                explicit_consent_atom_ids=consent_ids,
            )
        except ValueError as exc:
            # 模型输出格式异常不能使已保存的原话伪装成已确认的个人记忆。
            detections = []
            detection_error = str(exc)
        else:
            detection_error = None
        applications = self.detector.apply(
            self.governance, self.user_id, detections,
            source_episode_id=written.episode_id,
        )
        self.save()
        return IngestResult(
            written.episode_id, tuple(written.memory_ids), tuple(applications), detection_error,
        )

    def retrieve(self, query: str, *, k: int = 5) -> list[dict[str, Any]]:
        """产品检索只走治理层，不直查未确认 Atom（创新点 2）。"""

        return self.governance.retrieve_for_context(self.user_id, query, k=k)

    def confirm(self, candidate_id: str):
        memory = self.governance.confirm_candidate(self.user_id, candidate_id)
        self.save()
        return memory

    def reject(self, candidate_id: str):
        candidate = self.governance.reject_candidate(self.user_id, candidate_id)
        self.save()
        return candidate

    def correct(self, memory_id: str, new_content: str):
        memory = self.governance.correct_memory(self.user_id, memory_id, new_content)
        self.save()
        return memory

    def delete(self, memory_id: str):
        memory = self.governance.delete_memory(self.user_id, memory_id)
        self.save()
        return memory

    def list_candidates(self):
        return self.governance.list_candidates(self.user_id)

    def list_memories(self):
        return self.governance.list_memories(self.user_id)
