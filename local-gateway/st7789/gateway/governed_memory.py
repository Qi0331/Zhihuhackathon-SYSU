"""新版 Qi Mem 治理入口；与旧 board.json 完全分开。"""
from __future__ import annotations

import contextlib
import os
import sys
import threading
from datetime import datetime
from pathlib import Path

from personal_memory import KeywordIndex
from private_storage import private_directory


class GovernedVoiceMemory:
    """让语音会话使用候选治理层，页面可见同一运行时的待确认记忆。"""

    governed = True
    analysis = True

    def __init__(self, root: Path, storage_dir: Path, *, runtime=None):
        self.lock = threading.RLock()
        self.owner = contextlib.nullcontext()
        self.storage_dir = private_directory(storage_dir)
        self.controller = None
        if runtime is None:
            sys.path.insert(0, str(Path(root).resolve()))
            from agentic_memory.atomic_ingestion import AtomicFactExtractor
            from agentic_memory.candidate_detection import LLMCandidateDetector
            from agentic_memory.ingestion_service import EpisodeIngestionService, SemanticCoverageReviewer
            from agentic_memory.roam_memory_system import ROAMMemorySystem
            from qi_product import QiProductRuntime
            from roam_controller import ROAMController

            provider = os.environ.get("QI_MEMORY_PROVIDER", "ollama").strip().lower()
            if provider not in {"ollama", "deepseek"}:
                raise ValueError("QI_MEMORY_PROVIDER 只能是 ollama 或 deepseek")
            model = os.environ.get("QI_MEMORY_MODEL", "qwen2.5:7b" if provider == "ollama" else "deepseek-flash")
            base_url = os.environ.get("QI_MEMORY_BASE_URL", "http://127.0.0.1:11434/v1" if provider == "ollama" else "https://api.deepseek.com")
            if provider == "deepseek" and not os.environ.get("DEEPSEEK_API_KEY"):
                raise ValueError("DeepSeek 模式需要本机 DEEPSEEK_API_KEY")
            self.controller = ROAMController(model, base_url, provider=provider, timeout=20)
            core = ROAMMemorySystem(self.controller, model_name="keyword", retriever_factory=KeywordIndex)
            ingestion = EpisodeIngestionService(
                AtomicFactExtractor(self.controller),
                SemanticCoverageReviewer(self.controller, retries=1, stage="原子事实覆盖复核"),
            )
            runtime = QiProductRuntime("local-user", core, ingestion,
                                       LLMCandidateDetector(self.controller), self.storage_dir)
            runtime.load()
        self.runtime = runtime

    def execute(self, request):
        op, arg, *rest = request
        with self.lock:
            if op in {"observe", "save"}:
                text = str(arg).strip()
                if not text:
                    return {"status": "没有可处理的内容"}
                result = self.runtime.ingest_user_text(
                    ("请记住：" + text) if op == "save" else text,
                    datetime.now().astimezone().isoformat(), explicit_consent=op == "save")
                if result.detection_error is not None:
                    # 模型异常可能包含对话片段，不向设备或语音模型透传。
                    return {"status": "记忆分析失败，本次未新增长期记忆，请稍后重试",
                            "detection_error": "candidate_detection_failed"}
                pending = sum(1 for item in result.applications if item.candidate)
                stored = sum(1 for item in result.applications if item.memory)
                return {"status": f"新增 {pending} 条待确认记忆，保存 {stored} 条正式记忆",
                        "detection_error": result.detection_error}
            if op in {"recall", "find"}:
                rows = self.runtime.retrieve(str(arg))
                return {"matches": [{"text": row.get("answer_text") or row.get("read_view") or row.get("content", ""),
                                      "source": "已确认记忆"} for row in rows]}
            if op == "recent":
                rows = self._visible()
                return {"matches": [{"text": row.content, "source": "已确认记忆"} for row in rows[-3:]]}
            if op in {"forget", "correct"}:
                rows = [row for row in self.runtime.list_memories() if str(arg) in row.content]
                if len(rows) != 1:
                    return {"status": "请在页面选择要操作的具体记忆"}
                if op == "forget":
                    self.runtime.delete(rows[0].id)
                    return {"status": "已删除"}
                self.runtime.correct(rows[0].id, str(rest[0]))
                return {"status": "已纠正"}
            return {"status": "不支持的记忆操作"}

    def _visible(self):
        blocked = self.runtime.governance.get_policy(self.runtime.user_id).blocked_kinds
        return [row for row in self.runtime.list_memories() if row.kind not in blocked]

    def list_confirmed(self):
        """Read only active/reviewable facts. Never export episodes or evidence."""
        if not self.lock.acquire(timeout=0.5):
            raise TimeoutError("Memory busy")
        try:
            return [{"id": row.id, "content": row.content, "kind": row.kind.value,
                     "created_at": row.created_at} for row in reversed(self._visible())]
        finally:
            self.lock.release()

    def list_candidates(self):
        with self.lock:
            return self.runtime.list_candidates()

    def confirm_candidate(self, candidate_id):
        with self.lock:
            return self.runtime.confirm(candidate_id)

    def reject_candidate(self, candidate_id):
        with self.lock:
            return self.runtime.reject(candidate_id)

    def close(self):
        if self.controller is not None:
            self.controller.close()
