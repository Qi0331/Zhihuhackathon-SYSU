"""K1 uses real SQLite and files. This deliberately unfiltered index tests distrust of candidates."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import secrets
import shutil
import sqlite3
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "qi-mem"))
from knowledge_base import KnowledgeBase, RevisionConflict, Workspace
from knowledge_base.spaces import migrate


class UnfilteredIndex:
    def __init__(self):
        self.ids = {}
        self.upserts = 0

    def upsert(self, chunks):
        self.upserts += 1
        self.ids.update((chunk["chunk_id"], None) for chunk in chunks)

    def all_ids(self):
        return set(self.ids)

    def delete(self, keys):
        for key in keys:
            self.ids.pop(key, None)

    def search(self, query, owner, document_id=None, *, document_ids=None):
        return [{"chunk_id": key, "distance": i} for i, key in enumerate(self.ids)]


class SpaceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "store"
        self.index = UnfilteredIndex()
        self.a, self.b = Workspace("host", "a"), Workspace("host", "b")
        self.open_store()
        self.addCleanup(lambda: self.kb.close())

    def open_store(self):
        self.kb = KnowledgeBase(self.root, index=self.index)
        self.spaces = self.kb.spaces

    def doc(self, owner="u", term="sync"):
        data = (term + " " + secrets.token_hex(8)).encode()
        return self.kb.ingest_bytes(owner, "接口说明.md", data)["document_id"]

    def grant(self, *spaces, workspace=None, owner="u"):
        self.spaces.set_grants(owner, workspace or self.a, set(spaces),
                               expected_revision=self.spaces.revision(owner))

    def share(self, doc):
        space = self.spaces.create("u", "甲")
        self.spaces.add_member("u", space, doc)
        self.grant(space)
        return space

    def search(self, query="sync", **kwargs):
        return self.kb.search_workspace("u", self.a, query, **kwargs)

    def test_empty_and_old_store_migrate_twice_without_reindex(self):
        self.assertEqual(self.spaces.snapshot("u"), dict(spaces=[], grants=[], members=[], revision=0))
        key = self.doc()
        old = self.kb.replace_bytes("u", key, "接口说明.md", b"sync changed")
        before = self.kb.search("u", "sync")
        writes = self.index.upserts
        # Remove only the additive schema in this private fixture, leaving v2 data.
        self.kb.db.executescript("""
            DROP TABLE workspace_grants;
            DROP TABLE space_members;
            DROP TABLE knowledge_spaces;
            DROP TABLE knowledge_revisions;
            DROP INDEX idx_documents_owner_id;
        """)
        self.kb.close()
        backup = shutil.copytree(self.root, self.root.parent / "backup")
        db = sqlite3.connect(self.root / "knowledge.sqlite3")
        try:
            def interrupt(action, table, *args):
                if action == sqlite3.SQLITE_CREATE_TABLE and table == "workspace_grants":
                    return sqlite3.SQLITE_DENY
                return sqlite3.SQLITE_OK

            db.set_authorizer(interrupt)
            with self.assertRaises(sqlite3.DatabaseError):
                migrate(db)
            self.assertIsNone(db.execute("SELECT 1 FROM sqlite_master WHERE name='knowledge_spaces'").fetchone())
        finally:
            db.close()
        self.assertEqual((backup / source_path(key, 2)).read_bytes(), b"sync changed")
        for _ in range(2):
            self.open_store()
            self.assertEqual(self.kb.list_documents("u"), [old])
            self.assertEqual(self.kb.search("u", "sync"), before)
            self.assertEqual(self.index.upserts, writes)
            with self.assertRaises(PermissionError):
                self.search()
            self.kb.close()

    def test_no_context_empty_grants_and_cross_owner(self):
        own, other = self.doc(), self.doc("v")
        space = self.share(own)
        foreign = self.spaces.create("v", "甲")
        self.spaces.add_member("v", foreign, other)
        self.grant(foreign, owner="v")
        self.assertEqual([hit["document_id"] for hit in self.search()], [own])
        self.assertEqual(self.kb.search_workspace("v", self.a, "sync")[0]["document_id"], other)
        before = self.spaces.snapshot("u")
        for op in (lambda: self.spaces.add_member("u", space, other),
                   lambda: self.spaces.delete("u", foreign),
                   lambda: self.grant(foreign),
                   lambda: self.spaces.rename("v", space, "new")):
            with self.assertRaises(KeyError):
                op()
        with self.assertRaises(sqlite3.IntegrityError), self.kb.db:
            self.kb.db.execute("INSERT INTO space_members VALUES (?,?,?)", ("u", space, other))
        self.assertEqual(before, self.spaces.snapshot("u"))
        empty = self.spaces.create("u", "空")
        self.grant(empty, workspace=self.b)
        with patch.object(self.index, "search", side_effect=AssertionError):
            for ws in (None, "a", self.b, Workspace("other", "a"), Workspace("host", "new")):
                with self.assertRaises(PermissionError):
                    self.kb.search_workspace("u", ws, "sync")
            self.grant()
            with self.assertRaises(PermissionError):
                self.search()
        for key in ("", " ", None, " a"):
            with self.assertRaises(ValueError):
                Workspace("host", key)

    def test_filter_before_top_k_and_source_verification(self):
        private = [self.doc() for _ in range(8)]
        self.doc(term="hidden")
        allowed = [self.doc(), self.doc()]
        space = self.share(allowed[0])
        self.spaces.add_member("u", space, allowed[1])
        expected = [r for r in self.kb.search("u", "sync", top_k=20) if r["document_id"] in allowed]
        self.assertEqual(self.kb.search("u", "sync")[0]["document_id"], private[0])
        real_read = Path.read_bytes

        def guard(path):
            self.assertIn(path.name.split("-")[0], allowed)
            return real_read(path)

        with patch.object(Path, "read_bytes", guard):
            self.assertEqual(self.search(top_k=1), expected[:1])
            self.assertEqual(self.search(), expected)
            self.assertEqual(self.search("hidden"), [])
        (self.root / source_path(allowed[0], 1)).write_bytes(b"tampered")
        self.assertEqual(self.search(), expected[1:])

    def test_paths_rename_recreate_and_revision_conflict(self):
        key = self.doc()
        first = self.share(key)
        second = self.spaces.create("u", "公共")
        self.grant(first, second)
        self.spaces.add_member("u", second, key)
        rev = self.spaces.revision("u")
        self.spaces.add_member("u", second, key)
        self.grant(first, second)
        self.assertEqual(self.spaces.revision("u"), rev)
        self.assertEqual(len(self.search()), 1)
        self.grant(first)
        with self.assertRaises(RevisionConflict):
            self.spaces.set_grants("u", self.a, set(), expected_revision=rev)
        self.assertEqual(len(self.search()), 1)
        self.spaces.remove_member("u", first, key)
        with self.assertRaises(PermissionError):
            self.search()
        self.assertEqual(len(self.kb.search("u", "sync")), 1)
        self.spaces.add_member("u", first, key)
        self.spaces.rename("u", first, "新名")
        self.kb.close()
        self.open_store()
        self.assertEqual(len(self.search()), 1)
        self.spaces.delete("u", first)
        new = self.spaces.create("u", "新名")
        self.assertNotEqual(first, new)
        self.spaces.add_member("u", new, key)
        self.assertEqual(self.spaces.snapshot("u")["grants"], [])
        with self.assertRaises(PermissionError):
            self.search()

    def test_failed_edit_rolls_back_relationship_and_revision(self):
        key = self.doc()
        space = self.share(key)
        before = self.spaces.snapshot("u")
        with patch("knowledge_base.spaces.invalidate", side_effect=sqlite3.OperationalError):
            with self.assertRaises(sqlite3.OperationalError):
                self.spaces.delete("u", space)
        self.assertEqual(self.spaces.snapshot("u"), before)
        self.assertEqual(len(self.search()), 1)

    def test_replace_rollback_delete_interruption_restart(self):
        key = self.doc()
        self.share(key)
        old = self.search()
        rev = self.spaces.revision("u")
        with patch.object(self.index, "upsert", side_effect=OSError):
            with self.assertRaises(OSError):
                self.kb.replace_bytes("u", key, "note.txt", b"updated")
        self.assertEqual(self.search(), old)
        self.assertEqual(rev, self.spaces.revision("u"))
        self.assertFalse((self.root / source_path(key, 2)).exists())
        with patch.object(self.index, "delete", side_effect=OSError):
            self.kb.replace_bytes("u", key, "note.txt", b"updated")
            self.assertGreater(self.spaces.revision("u"), rev)
            self.assertEqual(self.search(), [])
            self.assertEqual(self.search("updated")[0]["chunk_id"], key + ":v2:0")
            with self.assertRaises(OSError):
                self.kb.delete_document("u", key)
            with self.assertRaises(PermissionError):
                self.search("updated")
        self.kb.close()
        self.open_store()
        self.assertFalse(self.index.all_ids())
        self.assertFalse(self.spaces.snapshot("u")["members"])
        self.assertFalse(list(self.kb.files_dir.iterdir()))
        self.assertFalse(self.kb.list_documents("u"))

    def test_revision_rechecked_after_source_verification(self):
        key = self.doc()
        space = self.share(key)
        read = Path.read_bytes

        def revoke(path):
            data = read(path)
            self.grant()
            self.grant(space)
            return data

        with patch.object(Path, "read_bytes", revoke), self.assertRaises(PermissionError):
            self.search()
        self.assertEqual(len(self.search()), 1)

    def test_inflight_revoke_regrant_replace_delete(self):
        key = self.doc()
        space = self.share(key)
        original = self.index.search
        for change in ("regrant", "membership", "replace", "delete"):
            started, resume = threading.Event(), threading.Event()

            def paused(*args, **kwargs):
                results = original(*args, **kwargs)
                started.set()
                self.assertTrue(resume.wait(5))
                return results

            with patch.object(self.index, "search", paused), ThreadPoolExecutor(1) as pool:
                future = pool.submit(self.search)
                self.assertTrue(started.wait(5))
                try:
                    if change == "regrant":
                        self.grant()
                        self.grant(space)
                    elif change == "membership":
                        self.spaces.remove_member("u", space, key)
                        self.spaces.add_member("u", space, key)
                    elif change == "replace":
                        self.kb.replace_bytes("u", key, "changed.txt", b"sync changed")
                    else:
                        self.kb.delete_document("u", key)
                finally:
                    resume.set()
                with self.assertRaises(PermissionError):
                    future.result(timeout=5)


def source_path(key, version):
    return Path("files") / f"{key}-v{version}.bin"
