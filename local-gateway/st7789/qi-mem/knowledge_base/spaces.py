"""Owner-scoped knowledge spaces. Only trusted local code supplies identities."""

from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
import sqlite3
from uuid import uuid4


def identity(value: str) -> str:
    if not isinstance(value, str) or not value.strip() or value != value.strip() or "\0" in value:
        raise ValueError("无效的身份标识")
    return value


def _label(name: str) -> str:
    if not isinstance(name, str) or not name.strip() or "\0" in name:
        raise ValueError("空间名称无效")
    return name.strip()


@dataclass(frozen=True)
class Workspace:
    host_id: str
    workspace_id: str

    def __post_init__(self):
        identity(self.host_id)
        identity(self.workspace_id)


class RevisionConflict(RuntimeError):
    """A management edit was based on outdated state."""


def migrate(db: sqlite3.Connection) -> None:
    # executescript does not wrap DDL in a transaction by itself.
    with db:
        db.executescript("""
            BEGIN IMMEDIATE;
            CREATE UNIQUE INDEX IF NOT EXISTS idx_documents_owner_id
                ON documents(owner_id, document_id);
            CREATE TABLE IF NOT EXISTS knowledge_spaces (
                owner_id TEXT NOT NULL, space_id TEXT NOT NULL, name TEXT NOT NULL,
                PRIMARY KEY(owner_id, space_id)
            );
            CREATE TABLE IF NOT EXISTS space_members (
                owner_id TEXT NOT NULL, space_id TEXT NOT NULL, document_id TEXT NOT NULL,
                PRIMARY KEY(owner_id, space_id, document_id),
                FOREIGN KEY(owner_id, space_id) REFERENCES knowledge_spaces ON DELETE CASCADE,
                FOREIGN KEY(owner_id, document_id) REFERENCES documents(owner_id, document_id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_space_document ON space_members(owner_id, document_id);
            CREATE TABLE IF NOT EXISTS workspace_grants (
                owner_id TEXT NOT NULL, host_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
                space_id TEXT NOT NULL,
                PRIMARY KEY(owner_id, host_id, workspace_id, space_id),
                FOREIGN KEY(owner_id, space_id) REFERENCES knowledge_spaces ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS knowledge_revisions (
                owner_id TEXT PRIMARY KEY, revision INTEGER NOT NULL
            );
        """)


def invalidate(db: sqlite3.Connection, owner: str) -> None:
    db.execute("""
        INSERT INTO knowledge_revisions VALUES (?, 1)
        ON CONFLICT(owner_id) DO UPDATE SET revision=revision+1
    """, (owner,))


class KnowledgeSpaces:
    """Management and authorization share the document store's lock and transactions."""

    def __init__(self, db: sqlite3.Connection, access):
        migrate(db)
        self._db = db
        self._access = access

    def revision(self, owner: str) -> int:
        with self._access():
            return self._revision(owner)

    def _revision(self, owner: str) -> int:
        row = self._db.execute("SELECT revision FROM knowledge_revisions WHERE owner_id=?",
                               (identity(owner),)).fetchone()
        return row[0] if row else 0

    @contextmanager
    def _edit(self, owner, expected):
        with self._access(), self._db:
            self._db.execute("BEGIN IMMEDIATE")
            current = self._revision(owner)
            if expected is not None and (type(expected) is not int or expected != current):
                raise RevisionConflict("资料授权已变更，请重新核对")
            before = self._db.total_changes
            yield
            if self._db.total_changes != before:
                invalidate(self._db, owner)

    def _require_space(self, owner, space_id):
        if not self._db.execute("SELECT 1 FROM knowledge_spaces WHERE owner_id=? AND space_id=?",
                                (owner, identity(space_id))).fetchone():
            raise KeyError("空间不存在")

    def snapshot(self, owner: str) -> dict:
        """Owner-only management view, including all paths to shared documents."""
        with self._access(), self._db:
            self._db.execute("BEGIN")
            revision = self._revision(owner)
            spaces = [dict(row) for row in self._db.execute(
                "SELECT space_id, name FROM knowledge_spaces WHERE owner_id=? ORDER BY name, space_id", (owner,))]
            members = [dict(row) for row in self._db.execute("""
                SELECT m.space_id, m.document_id FROM space_members m
                JOIN documents d USING(owner_id, document_id)
                WHERE m.owner_id=? AND d.status='ready' ORDER BY m.space_id, m.document_id
            """, (owner,))]
            grants = [dict(row) for row in self._db.execute("""
                SELECT host_id, workspace_id, space_id FROM workspace_grants
                WHERE owner_id=? ORDER BY host_id, workspace_id, space_id
            """, (owner,))]
            return dict(revision=revision, spaces=spaces, members=members, grants=grants)

    def create(self, owner: str, name: str, *, expected_revision=None) -> str:
        space_id = uuid4().hex
        with self._edit(owner, expected_revision):
            self._db.execute("INSERT INTO knowledge_spaces VALUES (?,?,?)",
                             (owner, space_id, _label(name)))
        return space_id

    def rename(self, owner: str, space_id: str, name: str, *, expected_revision=None) -> None:
        with self._edit(owner, expected_revision):
            self._require_space(owner, space_id)
            label = _label(name)
            self._db.execute("UPDATE knowledge_spaces SET name=? WHERE owner_id=? AND space_id=? AND name<>?",
                             (label, owner, space_id, label))

    def delete(self, owner: str, space_id: str, *, expected_revision=None) -> None:
        with self._edit(owner, expected_revision):
            self._require_space(owner, space_id)
            self._db.execute("DELETE FROM knowledge_spaces WHERE owner_id=? AND space_id=?", (owner, space_id))

    def add_member(self, owner: str, space_id: str, document_id: str, *, expected_revision=None) -> None:
        with self._edit(owner, expected_revision):
            self._require_space(owner, space_id)
            if not self._db.execute("SELECT 1 FROM documents WHERE owner_id=? AND document_id=? AND status='ready'",
                                    (owner, identity(document_id))).fetchone():
                raise KeyError("资料不存在")
            self._db.execute("INSERT INTO space_members VALUES (?,?,?) ON CONFLICT DO NOTHING",
                             (owner, space_id, document_id))

    def remove_member(self, owner: str, space_id: str, document_id: str, *, expected_revision=None) -> None:
        with self._edit(owner, expected_revision):
            self._require_space(owner, space_id)
            self._db.execute("DELETE FROM space_members WHERE owner_id=? AND space_id=? AND document_id=?",
                             (owner, space_id, identity(document_id)))

    def set_grants(self, owner: str, workspace: Workspace, space_ids: set[str], *, expected_revision: int) -> None:
        """Replace a single verified workspace's grants. Empty means revoke all."""
        if not isinstance(workspace, Workspace) or not isinstance(space_ids, (set, frozenset)):
            raise ValueError("需要工作区和明确的授权集合")
        if type(expected_revision) is not int:
            raise ValueError("需要授权修订号")
        target = set(space_ids)
        key = (owner, workspace.host_id, workspace.workspace_id)
        with self._edit(owner, expected_revision):
            previous = {row[0] for row in self._db.execute("""
                SELECT space_id FROM workspace_grants WHERE owner_id=? AND host_id=? AND workspace_id=?
            """, key)}
            for space_id in target - previous:
                self._require_space(owner, space_id)
                self._db.execute("INSERT INTO workspace_grants VALUES (?,?,?,?)", (*key, space_id))
            for space_id in previous - target:
                self._db.execute("""
                    DELETE FROM workspace_grants WHERE owner_id=? AND host_id=? AND workspace_id=? AND space_id=?
                """, (*key, space_id))

    def authorized(self, owner: str, workspace: Workspace) -> tuple[int, dict[str, int]]:
        """Resolve only live, current versions. Never infer owner access from missing context."""
        if not isinstance(workspace, Workspace):
            raise PermissionError("无资料访问权限")
        with self._access(), self._db:
            self._db.execute("BEGIN")
            revision = self._revision(owner)
            versions = dict(self._db.execute("""
                SELECT DISTINCT d.document_id, d.version
                FROM workspace_grants g JOIN knowledge_spaces s USING(owner_id, space_id)
                JOIN space_members m USING(owner_id, space_id)
                JOIN documents d USING(owner_id, document_id)
                WHERE g.owner_id=? AND g.host_id=? AND g.workspace_id=? AND d.status='ready'
            """, (owner, workspace.host_id, workspace.workspace_id)))
            if not versions:
                raise PermissionError("无资料访问权限")
            return revision, versions
