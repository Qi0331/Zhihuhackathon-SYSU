"""Only synthetic knowledge stores. Never adjust ACLs on an existing user directory."""
import argparse
import asyncio
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

from private_storage import UnsafeStorage, private_directory, private_tree
from server import open_knowledge, run

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "qi-mem"))
from knowledge_base import KnowledgeBase


class KnowledgeStorageTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "knowledge"

    def test_new_store_files_and_reopen(self):
        index = MagicMock(**{"all_ids.return_value": set()})
        kb = KnowledgeBase(self.root, index=index)
        try:
            doc = kb.ingest_bytes("u", "sample.txt", b"first")
            kb.replace_bytes("u", doc["document_id"], "sample.txt", b"second")
            self.assertTrue((self.root / "knowledge.sqlite3-wal").exists())
            self.assertTrue((self.root / "knowledge.sqlite3-shm").exists())
            private_tree(self.root)
        finally:
            kb.close()
        kb = KnowledgeBase(self.root, index=index)
        self.addCleanup(kb.close)
        self.assertEqual(kb.get_document("u", doc["document_id"])["content"], "second")

    def test_untrusted_hardlink_rejected_before_open_and_during_access(self):
        kb = KnowledgeBase(self.root, index=MagicMock(**{"all_ids.return_value": set()}))
        try:
            doc = kb.ingest_bytes("u", "sample.txt", b"private")
            source = self.root / "files" / (doc["document_id"] + "-v1.bin")
            outside = self.root.parent / "other"
            os.link(source, outside)
            for operation in (lambda: kb.get_document("u", doc["document_id"]),
                              lambda: kb.search("u", "private"),
                              lambda: kb.delete_document("u", doc["document_id"]),
                              lambda: kb.spaces.create("u", "new"),
                              lambda: kb.spaces.snapshot("u")):
                with self.assertRaises(UnsafeStorage):
                    operation()
            self.assertEqual(outside.read_bytes(), b"private")
        finally:
            kb.close()
        with patch("sqlite3.connect", side_effect=AssertionError):
            with self.assertRaises(UnsafeStorage):
                KnowledgeBase(self.root, index=MagicMock(**{"all_ids.return_value": set()}))
            with self.assertLogs("xiaoqi-moss", level="WARNING") as messages:
                self.assertIsNone(open_knowledge(self.root))
            self.assertNotIn(str(self.root), str(messages.output))

    def test_modified_source_path_cannot_read_or_delete_outside_store(self):
        kb = KnowledgeBase(self.root, index=MagicMock(**{"all_ids.return_value": set()}))
        outside = self.root.parent / "outside"
        outside.write_bytes(b"unchanged")
        try:
            key = kb.ingest_bytes("u", "sample.txt", b"unchanged")["document_id"]
            with kb.db:
                kb.db.execute("UPDATE documents SET source_path=?", (str(outside),))
            with self.assertRaises(UnsafeStorage):
                kb.get_document("u", key)
            with self.assertRaises(UnsafeStorage):
                kb.delete_document("u", key)
            with self.assertRaises(UnsafeStorage):
                kb.replace_bytes("u", key, "sample.txt", b"change")
        finally:
            kb.close()
        with self.assertRaises(UnsafeStorage):
            KnowledgeBase(self.root, index=MagicMock(**{"all_ids.return_value": set()}))
        self.assertEqual(outside.read_bytes(), b"unchanged")
        self.assertTrue((self.root / "files" / (key + "-v1.bin")).exists())

    def test_linked_ancestor_and_nested_link_rejected(self):
        target = self.root.parent / "target"
        target.mkdir()
        link = self.root.parent / "link"
        if os.name == "nt":
            # Creating a junction in this test folder does not require developer mode.
            import _winapi
            _winapi.CreateJunction(str(target), str(link))
        else:
            link.symlink_to(target, target_is_directory=True)
        with self.assertRaises(UnsafeStorage):
            KnowledgeBase(link / "store", index=MagicMock(**{"all_ids.return_value": set()}))
        self.assertFalse((target / "store").exists())
        private_directory(self.root)
        link.rename(self.root / "chroma")
        with self.assertRaises(UnsafeStorage):
            KnowledgeBase(self.root, index=MagicMock(**{"all_ids.return_value": set()}))

    def test_unsafe_entries_rejected_without_repair_or_migration(self):
        for name in (".", "files", "files/source.bin", "knowledge.sqlite3",
                     "knowledge.sqlite3-wal", "knowledge.sqlite3-shm", "knowledge.sqlite3.bak",
                     "chroma/chroma.sqlite3", "chroma/vectors/data_level0.bin", "files/temporary.tmp"):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as temp:
                root = private_directory(Path(temp) / "store")
                target = root / name
                if target != root:
                    private_directory(target.parent)
                    if name == "files":
                        private_directory(target)
                    else:
                        target.write_bytes(b"synthetic")
                if os.name == "nt":
                    subprocess.run(["icacls", str(target), "/grant", "*S-1-5-32-545:(R)"],
                                   check=True, stdout=subprocess.DEVNULL)
                elif target.is_dir():
                    target.chmod(0o777)
                else:
                    os.link(target, root.parent / "other")
                with patch("sqlite3.connect", side_effect=AssertionError), self.assertRaises(UnsafeStorage):
                    KnowledgeBase(root, index=MagicMock(**{"all_ids.return_value": set()}))
                with self.assertRaises(UnsafeStorage):
                    private_tree(root)
                if target.is_file():
                    self.assertEqual(target.read_bytes(), b"synthetic")


class UnsafeStoreServerTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_knowledge_is_disabled(self):
        import local_api

        def status(port):
            conn = HTTPConnection("127.0.0.1", port, timeout=3)
            try:
                conn.request("GET", "/api/status")
                return json.load(conn.getresponse())
            finally:
                conn.close()

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            invalid = root / "not-a-directory"
            invalid.write_bytes(b"must-not-change")
            args = argparse.Namespace(token_file=root / "device-token", mock=True, instructions="",
                                      host="127.0.0.1", port=0, local_api_port=0, knowledge=True,
                                      knowledge_store=invalid, reminders=True, reminder_store=root / "reminders.db")
            api = local_api.create_local_api
            ready = asyncio.get_running_loop().create_future()

            def capture(*args, **kwargs):
                server = api(*args, **kwargs)
                ready.set_result(server.server_port)
                return server

            with patch.object(local_api, "create_local_api", capture), self.assertLogs("xiaoqi-moss", "WARNING"):
                task = asyncio.create_task(run(args))
                try:
                    port = await asyncio.wait_for(ready, 4)
                    result = await asyncio.to_thread(status, port)
                    self.assertFalse(result["knowledge"])
                    self.assertTrue(result["reminders"])
                    self.assertFalse(task.done())
                    self.assertEqual(invalid.read_bytes(), b"must-not-change")
                finally:
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
