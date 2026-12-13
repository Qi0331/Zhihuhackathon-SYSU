"""逐轮原子抽取入口，与合并分块入口并列。"""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Sequence

from .ingestion_service import EpisodeIngestionService, PreparedEpisode, turn_units


class PerTurnEpisodeIngestionService(EpisodeIngestionService):
    """创新点 1：每次模型抽取只读取一个历史轮次，不合并相邻说话者。"""

    def prepare_turns(
        self,
        turns: Sequence[Dict[str, Any]],
        observed_at: str,
        source_text: Optional[str] = None,
    ) -> PreparedEpisode:
        """创新点 1：长轮次仅按原上限拆片，仍保留原轮次编号。"""

        chunks: List[str] = turn_units(turns, self.extractor.max_chars)
        if not chunks:
            raise ValueError("历史对话不能为空")
        reference_contexts = [self._reference_context(chunks[:index]) for index in range(len(chunks))]
        return self._prepare_chunks(
            turns, chunks, observed_at, source_text, reference_contexts=reference_contexts,
        )

    @staticmethod
    def _reference_context(preceding_chunks: Sequence[str], max_turns: int = 20, max_chars: int = 6000) -> str:
        """创新点 1：只携带有限前文以消解当前轮次指代，不把前文并入抽取原文。"""

        selected: List[str] = []
        remaining = max_chars
        for chunk in reversed(preceding_chunks[-max_turns:]):
            if remaining <= 0:
                break
            if len(chunk) <= remaining:
                selected.append(chunk)
                remaining -= len(chunk) + 1
                continue
            # 单轮过长时保留开头的实体引入和结尾的最近语境。
            if remaining >= 160:
                head = min(800, remaining // 3)
                selected.append(chunk[:head] + "\n[...earlier text omitted...]\n" + chunk[-(remaining - head - 30):])
            break
        return "\n".join(reversed(selected))
