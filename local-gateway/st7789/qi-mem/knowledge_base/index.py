"""独立知识索引，复用项目已有的本地 Embedding 与 Chroma 封装。"""

from __future__ import annotations

from pathlib import Path
from typing import Any



class KnowledgeIndex:
    """知识 Chunk 使用独立 collection，SQLite 原文仍是引用的权威来源。"""

    def __init__(self, directory: str | Path, model_name: str) -> None:
        from agentic_memory.retrievers import PersistentChromaRetriever

        retriever = PersistentChromaRetriever(
            directory=str(directory), collection_name="qi_knowledge_chunks",
            model_name=model_name, extend=True,
        )
        self.collection = retriever.collection
        self._client = retriever.client

    def close(self) -> None:
        close = getattr(self._client, "close", None)
        if close:
            close()

    def all_ids(self) -> set[str]:
        return set(self.collection.get(include=[])["ids"])

    def upsert(self, chunks: list[dict[str, Any]]) -> None:
        for start in range(0, len(chunks), 100):
            batch = chunks[start:start + 100]
            if batch:
                self.collection.upsert(
                    ids=[item["chunk_id"] for item in batch],
                    documents=[item["text"] for item in batch],
                    metadatas=[{
                        "owner_id": item["owner_id"],
                        "document_id": item["document_id"],
                        "version": int(item["version"]),
                    } for item in batch],
                )

    def delete(self, chunk_ids: list[str]) -> None:
        for start in range(0, len(chunk_ids), 100):
            batch = chunk_ids[start:start + 100]
            if batch:
                self.collection.delete(ids=batch)

    def search(self, query: str, owner_id: str, document_id: str | None = None,
               *, document_ids: frozenset[str] | None = None) -> list[dict[str, Any]]:
        if document_ids is not None and (not document_ids or (document_id is not None and document_id not in document_ids)):
            return []
        count = self.collection.count()
        if count == 0:
            return []
        where: dict[str, Any] = {"owner_id": owner_id}
        if document_id is not None:
            where = {"$and": [{"owner_id": owner_id}, {"document_id": document_id}]}
        elif document_ids is not None:
            where = {"$and": [{"owner_id": owner_id}, {"document_id": {"$in": sorted(document_ids)}}]}
        # 首轮面向个人资料量，完整取回后在权威库校验状态与真实原文。
        results = self.collection.query(
            query_texts=[query], n_results=count, where=where,
            include=["distances"],
        )
        ids = results.get("ids", [[]])[0]
        distances = results.get("distances", [[]])[0]
        return [{"chunk_id": item, "distance": distance}
                for item, distance in zip(ids, distances)]
