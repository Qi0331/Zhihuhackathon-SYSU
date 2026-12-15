"""本机 HTTP 入口验收：资料 CRUD 与提醒确认不能绕过服务层。"""
import base64
from contextlib import nullcontext
import secrets
import json
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen

from local_api import create_local_api
from reminders import ReminderService, ReminderStore


class FakeKnowledge:
    def __init__(self):
        self.items = {}

    def management_edit(self, owner, revision):
        return nullcontext(True)

    def list_documents(self, owner):
        return [dict(row, content=None) for row in self.items.values()]

    def ingest_bytes(self, owner, filename, data, *, title=None):
        row = {"document_id": "doc-1", "title": title or filename, "filename": filename,
               "media_type": "text/plain", "version": 1, "content": data.decode()}
        self.items[row["document_id"]] = row
        return row

    def get_document(self, owner, document_id):
        return self.items[document_id]

    def replace_bytes(self, owner, document_id, filename, data, *, title=None):
        row = self.ingest_bytes(owner, filename, data, title=title)
        row["version"] = 2
        return row

    def delete_document(self, owner, document_id):
        del self.items[document_id]

    def search(self, owner, query):
        return [{"document_id": row["document_id"], "content": row["content"],
                 "title": row["title"], "chunk_id": "doc-1:v1:0",
                 "location": {"start_line": 1, "end_line": 1}} for row in self.items.values()
                if query in row["content"]]


class FakeCandidates:
    def list_confirmed(self):
        if self.status == "busy":
            raise TimeoutError()
        if self.status != "confirmed":
            return []
        return [dict(id="memory-1", kind="preference", content="喜欢简洁回答",
                     created_at="2026-12-14T01:02:03+08:00")]

    def __init__(self):
        self.status = "pending"

    def list_candidates(self):
        return [SimpleNamespace(to_dict=lambda: {"id": "candidate-1", "content": "喜欢简洁回答",
                                                 "reason": "用户明确表达", "status": self.status})]

    def confirm_candidate(self, candidate_id):
        self.status = "confirmed"
        return SimpleNamespace(id="memory-1")

    def reject_candidate(self, candidate_id):
        self.status = "rejected"
        return SimpleNamespace(id=candidate_id)


class LocalApiTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.store = ReminderStore(Path(self.temp.name) / "reminders.db")
        self.candidates = FakeCandidates()
        self.token = secrets.token_hex(32)
        self.api = create_local_api(FakeKnowledge(), ReminderService(self.store), candidates=self.candidates,
                                    port=0, admin_token=self.token)
        self.thread = threading.Thread(target=self.api.serve_forever, daemon=True)
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.api.server_port}"

    def tearDown(self):
        self.api.shutdown()
        self.api.server_close()
        self.thread.join(timeout=2)
        self.store.close()
        self.temp.cleanup()

    def call(self, method, path, body=None, origin=None):
        headers = {"Content-Type": "application/json", "Authorization": "Bearer " + self.token, "If-Match": "0"}
        if origin:
            headers["Origin"] = origin
        req = Request(self.base + path, data=json.dumps(body).encode() if body is not None else None,
                      headers=headers, method=method)
        try:
            with urlopen(req, timeout=3) as response:
                return response.status, json.load(response)
        except HTTPError as exc:
            return exc.code, json.load(exc)

    def test_confirmed_list_is_local_and_reports_busy(self):
        self.assertEqual(self.call("GET", "/api/memories", origin="http://example.com")[0], 403)
        self.assertEqual(self.call("GET", "/api/memories"), (200, {"memories": []}))
        self.assertEqual(self.call("POST", "/api/candidates/candidate-1/confirm", {})[0], 200)
        self.assertEqual(self.call("GET", "/api/memories")[1]["memories"][0]["id"], "memory-1")
        self.candidates.status = "busy"
        self.assertEqual(self.call("GET", "/api/memories")[0], 503)

    def test_document_upload_search_replace_delete_and_source_location(self):
        def body(text):
            return {"filename": "note.txt", "data_base64": base64.b64encode(text.encode()).decode()}
        self.assertEqual(self.call("POST", "/api/knowledge", body("原始资料"))[0], 201)
        self.assertEqual(self.call("GET", "/api/knowledge/doc-1")[1]["content"], "原始资料")
        hit = self.call("GET", "/api/knowledge/search?q=" + quote("原始"))[1]["results"][0]
        self.assertEqual(hit["location"]["start_line"], 1)
        self.assertEqual(self.call("PUT", "/api/knowledge/doc-1", body("替换资料"))[1]["version"], 2)
        self.assertEqual(self.call("GET", "/api/knowledge/search?q=" + quote("原始"))[1]["results"], [])
        self.assertEqual(self.call("DELETE", "/api/knowledge/doc-1")[0], 200)
        self.assertEqual(self.call("GET", "/api/knowledge")[1]["documents"], [])

    def test_reminder_requires_confirmation_and_rejects_cross_origin(self):
        body = {"text": "开会", "due_at": "2099-12-12T09:00:00+08:00"}
        status, result = self.call("POST", "/api/reminders", body)
        self.assertEqual((status, result["status"]), (201, "needs_confirmation"))
        self.assertEqual(self.store.get(result["id"]).status, "pending_confirmation")
        self.assertEqual(self.call("POST", f"/api/reminders/{result['id']}/confirm")[1]["status"], "confirmed")
        self.assertEqual(self.store.get(result["id"]).status, "confirmed")
        self.assertEqual(self.call("POST", "/api/reminders", body, origin="https://example.com")[0], 403)

    def test_candidate_page_shows_only_pending_and_confirmation_updates_state(self):
        items = self.call("GET", "/api/candidates")[1]["candidates"]
        self.assertEqual(items[0]["reason"], "用户明确表达")
        self.assertEqual(self.call("POST", "/api/candidates/candidate-1/confirm")[1]["status"], "confirm")
        self.assertEqual(self.call("GET", "/api/candidates")[1]["candidates"], [])


if __name__ == "__main__":
    unittest.main()
