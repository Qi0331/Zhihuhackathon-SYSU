"""小七产品的原话与待确认 Atom 暂存；不参与 ROAM 关系或问答索引。"""

from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from uuid import uuid4


class SourceAtomStore:
    """实现 EpisodeIngestionService.write_prepared 所需的最小写入接口。"""

    def __init__(self) -> None:
        self.atoms: dict[str, dict[str, Any]] = {}
        self.episodes: dict[str, dict[str, Any]] = {}

    def add_episode(
        self, source_text: str, items: list[dict[str, Any]], *,
        time: str | None = None, observed_at: str | None = None,
        episode_id: str | None = None, analyze_metadata: bool = True,
        on_atom_written: Any = None,
    ) -> tuple[str, list[str]]:
        """保留原文、来源和抽取时间，不执行关系分类（创新点 2）。"""

        identifier = episode_id or uuid4().hex
        if identifier in self.episodes:
            raise ValueError("Episode ID 已存在")
        atom_ids: list[str] = []
        records: list[dict[str, Any]] = []
        for index, item in enumerate(items):
            content = str(item.get("content", "")).strip()
            if not content:
                raise ValueError("原子事实不能为空")
            atom_id = str(item.get("id") or uuid4().hex)
            if atom_id in self.atoms or atom_id in atom_ids:
                raise ValueError("Atom ID 已存在")
            records.append({
                "id": atom_id, "content": content, "source_turn_role": item.get("source_turn_role"),
                "source_turn_index": item.get("source_turn_index"), "temporal": item.get("temporal"),
                "source_observed_at": item.get("source_observed_at"), "episode_id": identifier,
            })
            atom_ids.append(atom_id)
        self.atoms.update((row["id"], row) for row in records)
        self.episodes[identifier] = {
            "id": identifier, "source_text": source_text, "observed_at": observed_at or time,
            "atomic_memory_ids": atom_ids,
        }
        if on_atom_written is not None:
            for index, atom_id in enumerate(atom_ids):
                on_atom_written(index, atom_id, records[index]["content"])
        return identifier, atom_ids

    def read(self, atom_id: str) -> SimpleNamespace | None:
        row = self.atoms.get(atom_id)
        return SimpleNamespace(**row) if row is not None else None

    def import_legacy(self, core: Any, atom_ids: set[str]) -> None:
        """将首轮存档里未确认的来源 Atom 迁到隔离存档（创新点 2）。"""

        for atom_id in atom_ids:
            if atom_id in self.atoms:
                continue
            note = core.read(atom_id)
            if note is None:
                continue
            self.atoms[atom_id] = {
                "id": atom_id, "content": note.content,
                "source_turn_role": note.source_turn_role,
                "source_turn_index": getattr(note, "source_turn_index", None),
                "temporal": getattr(core, "temporal_index", {}).get(atom_id),
                "source_observed_at": getattr(note, "observed_at", None),
                "episode_id": getattr(note, "source_episode_id", None),
            }
        for episode_id, episode in getattr(core, "episodes", {}).items():
            selected = [atom_id for atom_id in episode.get("atomic_memory_ids", []) if atom_id in atom_ids]
            if selected and episode_id not in self.episodes:
                self.episodes[episode_id] = {
                    "id": episode_id, "source_text": episode.get("source_text", ""),
                    "observed_at": episode.get("observed_at"), "atomic_memory_ids": selected,
                }

    def save(self, path: str | Path) -> None:
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        staged: str | None = None
        try:
            with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=target.parent, delete=False) as handle:
                staged = handle.name
                json.dump({"version": 1, "atoms": self.atoms, "episodes": self.episodes}, handle, ensure_ascii=False)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(staged, target)
        finally:
            if staged and Path(staged).exists():
                Path(staged).unlink()

    def load(self, path: str | Path) -> int:
        target = Path(path)
        if not target.exists():
            return 0
        payload = json.loads(target.read_text(encoding="utf-8"))
        atoms, episodes = payload.get("atoms"), payload.get("episodes")
        if payload.get("version") != 1 or not isinstance(atoms, dict) or not isinstance(episodes, dict):
            raise ValueError("原始 Atom 存档格式无效")
        if any(not isinstance(row, dict) or row.get("id") != key or not isinstance(row.get("content"), str)
               for key, row in atoms.items()):
            raise ValueError("原始 Atom 存档内容无效")
        self.atoms, self.episodes = atoms, episodes
        return len(atoms)
