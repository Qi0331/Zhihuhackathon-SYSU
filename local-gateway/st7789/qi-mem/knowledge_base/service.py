"""个人资料的本地生命周期、原文检索与可核查引用。"""

from __future__ import annotations

from contextlib import contextmanager
import hashlib
import os
from pathlib import Path
import re
import sqlite3
import sys
import tempfile
import threading
from datetime import datetime, timezone
from typing import Any
from uuid import uuid4

# The bundled gateway also owns the ACL policy used by Q11. Standalone
# qi-mem callers may not have the gateway directory on their module path.
_gateway = str(Path(__file__).resolve().parents[2] / "gateway")
sys.path.insert(0, _gateway)
try:
    from private_storage import UnsafeStorage, private_directory, private_file, private_tree
finally:
    sys.path.remove(_gateway)

from .index import KnowledgeIndex
from .spaces import KnowledgeSpaces, Workspace, identity, invalidate
from .parsers import MAX_BYTES, ParsedDocument, parse_document


CHUNK_CHARS = 800


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _owner(value: str) -> str:
    return identity(value)


def _chunk_text(parsed: ParsedDocument, *, document_id: str, owner_id: str, version: int) -> list[dict[str, Any]]:
    """只在真实原文边界切分；字符区间可直接回查原文件。"""

    text = parsed.text
    headings: list[tuple[int, str]] = []
    if parsed.media_type == "text/markdown":
        offset = 0
        for line in text.splitlines(keepends=True):
            stripped = line.lstrip()
            if stripped.startswith("#"):
                heading = stripped.lstrip("#").strip()
                if heading:
                    headings.append((offset, heading))
            offset += len(line)
    chunks: list[dict[str, Any]] = []
    for span in parsed.spans:
        start = span.start_char
        while start < span.end_char:
            end = min(span.end_char, start + CHUNK_CHARS)
            if end < span.end_char:
                boundary = text.rfind("\n\n", start + CHUNK_CHARS // 2, end)
                if boundary < 0:
                    boundary = text.rfind("\n", start + CHUNK_CHARS // 2, end)
                if boundary >= 0:
                    end = boundary + (2 if text.startswith("\n\n", boundary) else 1)
            excerpt = text[start:end]
            if excerpt.strip():
                section = span.section or next((name for offset, name in reversed(headings) if offset <= start), None)
                ordinal = len(chunks)
                chunks.append({
                    "chunk_id": f"{document_id}:v{version}:{ordinal}",
                    "document_id": document_id, "owner_id": owner_id,
                    "version": version, "ordinal": ordinal, "text": excerpt,
                    "start_char": start, "end_char": end,
                    "start_line": text.count("\n", 0, start) + 1,
                    "end_line": text.count("\n", 0, max(start, end - 1)) + 1,
                    "section": section, "page": span.page, "paragraph": span.paragraph,
                })
            start = end
    return chunks


def _terms(text: str) -> set[str]:
    words = set(re.findall(r"[a-z0-9_]+", text.casefold()))
    for group in re.findall(r"[\u3400-\u9fff]+", text):
        words.update(group[i:i + 2] for i in range(len(group) - 1))
        if len(group) == 1:
            words.add(group)
    return words


def _query_terms(question: str) -> set[str]:
    # 仅去掉疑问语气；不改写资料内容，也不凭此推断答案。
    meaningful = question
    for phrase in ("请告诉我", "根据资料", "请问", "在哪里", "在哪儿", "什么时候", "哪一天", "哪天", "几点", "几时", "何时", "是什么", "什么", "怎么样", "如何", "请", "吗"):
        meaningful = meaningful.replace(phrase, "")
    return _terms(meaningful) or _terms(question)


class KnowledgeBase:
    """SQLite 管理 Document/Chunk/Metadata，Chroma 只作为可重建索引。"""

    def __init__(
        self, root: str | Path, *, model_name: str = r"D:\a-mem\models\all-MiniLM-L6-v2",
        index: Any | None = None,
    ) -> None:
        self.root = private_tree(root, create=True)
        self.files_dir = private_directory(self.root / "files")
        if index is None:
            private_directory(self.root / "chroma")
        self._lock = threading.RLock()
        self.db = sqlite3.connect(self.root / "knowledge.sqlite3", check_same_thread=False)
        self.index = index
        try:
            self._initialize(model_name)
        except BaseException:
            self.close()
            raise

    def _initialize(self, model_name: str) -> None:
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys = ON")
        self.db.execute("PRAGMA journal_mode = WAL")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS documents (
                document_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, title TEXT NOT NULL,
                filename TEXT NOT NULL, media_type TEXT NOT NULL, sha256 TEXT NOT NULL,
                version INTEGER NOT NULL, status TEXT NOT NULL, source_path TEXT NOT NULL,
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS chunks (
                chunk_id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(document_id) ON DELETE CASCADE,
                owner_id TEXT NOT NULL, version INTEGER NOT NULL, ordinal INTEGER NOT NULL,
                text TEXT NOT NULL, start_char INTEGER NOT NULL, end_char INTEGER NOT NULL,
                start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, section TEXT
            );
            CREATE TABLE IF NOT EXISTS chunk_locations (
                chunk_id TEXT PRIMARY KEY REFERENCES chunks(chunk_id) ON DELETE CASCADE,
                page INTEGER, paragraph INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_documents_owner ON documents(owner_id, status);
            CREATE INDEX IF NOT EXISTS idx_chunks_document ON chunks(document_id, version);
        """)
        self.spaces = KnowledgeSpaces(self.db, self._access)
        if self.index is None:
            self.index = KnowledgeIndex(self.root / "chroma", model_name)
        self.reconcile()
        private_tree(self.root)

    @contextmanager
    def _access(self):
        with self._lock:
            private_tree(self.root)
            yield

    def close(self) -> None:
        with self._lock:
            self.db.close()
            if isinstance(self.index, KnowledgeIndex):
                self.index.close()

    def _source(self, row: sqlite3.Row) -> Path:
        # SQLite metadata must never turn read/replace/delete into arbitrary file access.
        key = row["document_id"]
        if not re.fullmatch(r"[a-f0-9]{32}", key) or type(row["version"]) is not int:
            raise UnsafeStorage()
        expected = f"files/{key}-v{row['version']}.bin"
        if row["source_path"] != expected:
            raise UnsafeStorage()
        source = self.root / expected
        try:
            return private_file(source)
        except FileNotFoundError:
            # Preserve the existing missing-file recovery path.
            return source

    def _write_file(self, document_id: str, version: int, data: bytes) -> str:
        relative = f"files/{document_id}-v{version}.bin"
        target = self.root / relative
        staged: str | None = None
        try:
            with tempfile.NamedTemporaryFile(dir=self.files_dir, delete=False) as handle:
                staged = handle.name
                private_file(staged)
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(staged, target)
            private_file(target)
            return relative
        finally:
            if staged and Path(staged).exists():
                Path(staged).unlink()

    @staticmethod
    def _document(row: sqlite3.Row) -> dict[str, Any]:
        return {field: row[field] for field in (
            "document_id", "owner_id", "title", "filename", "media_type", "sha256",
            "version", "status", "created_at", "updated_at",
        )}

    def _ready(self, owner_id: str, document_id: str) -> sqlite3.Row:
        row = self.db.execute(
            "SELECT * FROM documents WHERE owner_id=? AND document_id=? AND status='ready'",
            (_owner(owner_id), document_id),
        ).fetchone()
        if row is None:
            raise KeyError("资料不存在")
        return row

    def _insert_chunks(self, chunks: list[dict[str, Any]]) -> None:
        self.db.executemany(
            """INSERT INTO chunks
            (chunk_id,document_id,owner_id,version,ordinal,text,start_char,end_char,start_line,end_line,section)
            VALUES (:chunk_id,:document_id,:owner_id,:version,:ordinal,:text,:start_char,:end_char,:start_line,:end_line,:section)""",
            chunks,
        )
        self.db.executemany(
            "INSERT INTO chunk_locations (chunk_id,page,paragraph) VALUES (:chunk_id,:page,:paragraph)",
            chunks,
        )

    def ingest_bytes(self, owner_id: str, filename: str, data: bytes, *, title: str | None = None) -> dict[str, Any]:
        owner = _owner(owner_id)
        parsed = parse_document(filename, data)
        label = str(title).strip() if title is not None else parsed.filename
        if not label:
            raise ValueError("标题不能为空")
        document_id = uuid4().hex
        chunks = _chunk_text(parsed, document_id=document_id, owner_id=owner, version=1)
        digest = hashlib.sha256(data).hexdigest()
        with self._access():
            relative = self._write_file(document_id, 1, data)
            now = _now()
            try:
                with self.db:
                    self.db.execute(
                        "INSERT INTO documents VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                        (document_id, owner, label, parsed.filename, parsed.media_type, digest, 1, "indexing", relative, now, now),
                    )
                    self._insert_chunks(chunks)
                self.index.upsert(chunks)
                with self.db:
                    self.db.execute("UPDATE documents SET status='ready' WHERE document_id=?", (document_id,))
            except Exception:
                try:
                    self.index.delete([item["chunk_id"] for item in chunks])
                except Exception:
                    pass
                with self.db:
                    self.db.execute("DELETE FROM documents WHERE document_id=?", (document_id,))
                (self.root / relative).unlink(missing_ok=True)
                raise
            return self._document(self._ready(owner, document_id))

    def ingest_file(self, owner_id: str, path: str | Path, *, title: str | None = None) -> dict[str, Any]:
        source = Path(path)
        if source.is_symlink() or not source.is_file() or source.stat().st_size > MAX_BYTES:
            raise ValueError("资料路径无效或文件超过 5 MB")
        return self.ingest_bytes(owner_id, source.name, source.read_bytes(), title=title)

    def management_snapshot(self, owner_id: str) -> dict:
        with self._access():
            return {**self.spaces.snapshot(owner_id), "documents": self.list_documents(owner_id)}

    @contextmanager
    def management_edit(self, owner_id: str, expected: int):
        with self._access():
            yield self.spaces.revision(owner_id) == expected

    def list_documents(self, owner_id: str) -> list[dict[str, Any]]:
        with self._access():
            rows = self.db.execute(
                "SELECT * FROM documents WHERE owner_id=? AND status='ready' ORDER BY created_at, document_id",
                (_owner(owner_id),),
            ).fetchall()
            return [self._document(row) for row in rows]

    def get_document(self, owner_id: str, document_id: str) -> dict[str, Any]:
        with self._access():
            row = self._ready(owner_id, document_id)
            raw = self._source(row).read_bytes()
            if hashlib.sha256(raw).hexdigest() != row["sha256"]:
                raise OSError("资料原文件校验失败")
            return {**self._document(row), "content": parse_document(row["filename"], raw).text}

    def delete_document(self, owner_id: str, document_id: str) -> None:
        with self._access():
            row = self._ready(owner_id, document_id)
            source = self._source(row)
            chunk_ids = [item[0] for item in self.db.execute(
                "SELECT chunk_id FROM chunks WHERE document_id=?", (document_id,),
            )]
            with self.db:
                self.db.execute("UPDATE documents SET status='deleting' WHERE document_id=?", (document_id,))
                invalidate(self.db, row["owner_id"])
            self.index.delete(chunk_ids)
            with self.db:
                self.db.execute("DELETE FROM documents WHERE document_id=?", (document_id,))
            source.unlink(missing_ok=True)

    def replace_bytes(self, owner_id: str, document_id: str, filename: str, data: bytes, *, title: str | None = None) -> dict[str, Any]:
        owner = _owner(owner_id)
        parsed = parse_document(filename, data)
        with self._access():
            old = self._ready(owner, document_id)
            source = self._source(old)
            version = old["version"] + 1
            label = str(title).strip() if title is not None else old["title"]
            if not label:
                raise ValueError("标题不能为空")
            chunks = _chunk_text(parsed, document_id=document_id, owner_id=owner, version=version)
            old_ids = [item[0] for item in self.db.execute(
                "SELECT chunk_id FROM chunks WHERE document_id=? AND version=?",
                (document_id, old["version"]),
            )]
            relative = self._write_file(document_id, version, data)
            try:
                with self.db:
                    self._insert_chunks(chunks)
                self.index.upsert(chunks)
                with self.db:
                    self.db.execute(
                        """UPDATE documents SET title=?,filename=?,media_type=?,sha256=?,
                           version=?,source_path=?,updated_at=? WHERE document_id=?""",
                        (label, parsed.filename, parsed.media_type, hashlib.sha256(data).hexdigest(), version, relative, _now(), document_id),
                    )
                    self.db.execute("DELETE FROM chunks WHERE document_id=? AND version<?", (document_id, version))
                    invalidate(self.db, owner)
            except Exception:
                try:
                    self.index.delete([item["chunk_id"] for item in chunks])
                except Exception:
                    pass
                with self.db:
                    self.db.execute("DELETE FROM chunks WHERE document_id=? AND version=?", (document_id, version))
                (self.root / relative).unlink(missing_ok=True)
                raise
            # 旧索引即使暂时无法清理，查询也会按 SQLite 当前版本阻断它。
            try:
                self.index.delete(old_ids)
            except Exception:
                pass
            source.unlink(missing_ok=True)
            return self._document(self._ready(owner, document_id))

    def replace_file(self, owner_id: str, document_id: str, path: str | Path, *, title: str | None = None) -> dict[str, Any]:
        source = Path(path)
        if source.is_symlink() or not source.is_file() or source.stat().st_size > MAX_BYTES:
            raise ValueError("资料路径无效或文件超过 5 MB")
        return self.replace_bytes(owner_id, document_id, source.name, source.read_bytes(), title=title)

    def search(self, owner_id: str, query: str, *, top_k: int = 5, document_id: str | None = None) -> list[dict[str, Any]]:
        owner = _owner(owner_id)
        question = str(query).strip()
        if not question or top_k < 1:
            raise ValueError("检索问题不能为空，top_k 必须大于零")
        with self._access():
            if document_id is not None:
                self._ready(owner, document_id)
            candidates = self.index.search(question, owner, document_id)
            return self._rank(owner, question, candidates, top_k, document_id=document_id)

    def search_workspace(self, owner_id: str, workspace: Workspace, query: str, *,
                         top_k: int = 5) -> list[dict[str, Any]]:
        """Internal restricted path. The trusted caller resolves the workspace, never the model."""
        owner = _owner(owner_id)
        revision, versions = self.spaces.authorized(owner, workspace)
        question = str(query).strip()
        if not question or top_k < 1:
            raise ValueError("检索问题不能为空，top_k 必须大于零")
        # Allow revocation during the expensive embedding/index call.
        candidates = self.index.search(question, owner, document_ids=frozenset(versions))
        with self._lock:
            if self.spaces.revision(owner) != revision:
                raise PermissionError("资料授权已失效")
            results = self._rank(owner, question, candidates, top_k, versions=versions)
            if self.spaces.authorized(owner, workspace) != (revision, versions):
                raise PermissionError("资料授权已失效")
            return results

    def _rank(self, owner, question, candidates, top_k, *, document_id=None, versions=None):
        terms = _query_terms(question)
        results: list[tuple[int, float, dict[str, Any]]] = []
        for candidate in candidates:
            row = self.db.execute(
                """SELECT c.*, l.page, l.paragraph, d.title, d.filename, d.media_type, d.source_path, d.sha256
                   FROM chunks c JOIN documents d ON d.document_id=c.document_id
                   LEFT JOIN chunk_locations l ON l.chunk_id=c.chunk_id
                   WHERE c.chunk_id=? AND c.owner_id=? AND d.owner_id=? AND d.status='ready'
                     AND c.version=d.version""",
                (candidate["chunk_id"], owner, owner),
            ).fetchone()
            if row is None or (document_id is not None and row["document_id"] != document_id):
                continue
            # Chroma is not authoritative, even if its metadata filter matched.
            if versions is not None and versions.get(row["document_id"]) != row["version"]:
                continue
            overlap = len(terms & _terms(row["text"]))
            # 保守阈值：只共享常见的一个词组时不把片段当成充分证据。
            if not terms or overlap * 5 < len(terms) * 3:
                continue
            try:
                raw = self._source(row).read_bytes()
            except UnsafeStorage:
                raise
            except OSError:
                continue
            if hashlib.sha256(raw).hexdigest() != row["sha256"]:
                continue
            try:
                parsed = parse_document(row["filename"], raw)
            except (ValueError, RuntimeError):
                continue
            if parsed.text[row["start_char"]:row["end_char"]] != row["text"]:
                continue
            if not any(span.start_char <= row["start_char"] and row["end_char"] <= span.end_char
                       and span.page == row["page"] and span.paragraph == row["paragraph"]
                       and (span.section is None or span.section == row["section"])
                       for span in parsed.spans):
                continue
            result = {
                "document_id": row["document_id"], "chunk_id": row["chunk_id"],
                "title": row["title"], "filename": row["filename"],
                "content": row["text"],
                "location": {
                    "start_char": row["start_char"], "end_char": row["end_char"],
                    "start_line": row["start_line"], "end_line": row["end_line"],
                    "section": row["section"], "page": row["page"],
                    "paragraph": row["paragraph"],
                },
            }
            results.append((overlap, float(candidate.get("distance") or 0), result))
        results.sort(key=lambda item: (-item[0], item[1]))
        return [item[2] for item in results[:top_k]]

    def reconcile(self) -> None:
        """启动时清理中断操作，并以 SQLite 生效 Chunk 重建缺失索引。"""

        with self._access():
            for row in self.db.execute("SELECT document_id, version, source_path FROM documents"):
                self._source(row)
            with self.db:
                self.db.execute("DELETE FROM documents WHERE status!='ready'")
                self.db.execute(
                    "DELETE FROM chunks WHERE version!=(SELECT version FROM documents WHERE document_id=chunks.document_id)"
                )
            rows = self.db.execute(
                """SELECT c.* FROM chunks c JOIN documents d ON d.document_id=c.document_id
                   WHERE d.status='ready' AND c.version=d.version"""
            ).fetchall()
            expected = {row["chunk_id"] for row in rows}
            actual = self.index.all_ids()
            if actual - expected:
                self.index.delete(sorted(actual - expected))
            missing = [dict(row) for row in rows if row["chunk_id"] not in actual]
            if missing:
                self.index.upsert(missing)
            paths = {row[0] for row in self.db.execute("SELECT source_path FROM documents")}
            for path in self.files_dir.glob("*.bin"):
                if path.relative_to(self.root).as_posix() not in paths:
                    path.unlink(missing_ok=True)
