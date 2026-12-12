"""小七个人记忆与资料的统一证据入口；会话身份由可信上层解析。"""

from __future__ import annotations

from typing import Any, Literal, Protocol

from knowledge_base import KnowledgeBase
from qi_product import QiProductRuntime


SearchScope = Literal["memory", "knowledge", "combined"]


class SessionIdentityResolver(Protocol):
    """MOSS-Live/DSH 适配层须提供；本模块不定义其授权协议。"""

    def resolve_user(self, session: object, capability: str) -> str:
        """经真实会话鉴权后返回用户 ID；失败须拒绝或抛错。"""


class QiContextService:
    """只读联合检索；不会把 DSH 工具输出或日志自动写入长期存储。"""

    def __init__(self, memory: QiProductRuntime, knowledge: KnowledgeBase) -> None:
        self.memory = memory
        self.knowledge = knowledge

    def search(self, user_id: str, query: str, *, scope: SearchScope = "combined",
               memory_k: int = 5, knowledge_k: int = 5) -> list[dict[str, Any]]:
        """统一返回 source_type、content、reference；不调用回答模型。"""

        owner = str(user_id).strip()
        question = str(query).strip()
        if not owner or not question:
            raise ValueError("用户与问题不能为空")
        if owner != self.memory.user_id:
            raise PermissionError("当前记忆实例不属于该用户")
        if scope not in {"memory", "knowledge", "combined"}:
            raise ValueError("scope 必须是 memory、knowledge 或 combined")
        rows: list[dict[str, Any]] = []
        if scope in {"memory", "combined"}:
            for packet in self.memory.retrieve(question, k=memory_k):
                atom_id = packet.get("id") or packet.get("memory_id")
                content = packet.get("answer_text") or packet.get("read_view") or packet.get("content")
                if atom_id and content:
                    rows.append({
                        "source_type": "memory", "user_id": owner, "content": content,
                        "reference": {"memory_atom_id": str(atom_id)},
                    })
        if scope in {"knowledge", "combined"}:
            for chunk in self.knowledge.search(owner, question, top_k=knowledge_k):
                rows.append({
                    "source_type": "document", "user_id": owner, "content": chunk["content"],
                    "reference": {
                        "document_id": chunk["document_id"], "chunk_id": chunk["chunk_id"],
                        "title": chunk["title"], "location": chunk["location"],
                    },
                })
        return rows

    def search_session(self, session: object, resolver: SessionIdentityResolver, query: str, *,
                       scope: SearchScope = "combined", memory_k: int = 5,
                       knowledge_k: int = 5) -> list[dict[str, Any]]:
        """真实上层提供会话授权；未授权时绝不由会话字段自报身份。"""

        owner = resolver.resolve_user(session, "context.read")
        if not owner:
            raise PermissionError("会话未获授权")
        return self.search(owner, query, scope=scope, memory_k=memory_k, knowledge_k=knowledge_k)
