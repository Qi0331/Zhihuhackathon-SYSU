"""Opt-in K0/K1 regression with real parsers, local embeddings and persistent Chroma."""
import asyncio
import base64
import io
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from bridge import Bridge
from local_api import create_local_api

BOARD = Path(__file__).resolve().parents[2]
MODEL = os.getenv("QI_TEST_KNOWLEDGE_MODEL")


def samples():
    from docx import Document
    from reportlab.pdfgen.canvas import Canvas

    yield "个人笔记.txt", "私人代号", "start_line", 1, lambda s: s.encode()
    for _ in range(2):
        yield "接口说明.md", "同步批次代号", "section", "同步", lambda s: ("# 同步\n" + s).encode()

    def pdf(text):
        stream = io.BytesIO()
        page = Canvas(stream)
        page.drawString(50, 700, "cover")
        page.showPage()
        page.drawString(50, 700, text)
        page.save()
        return stream.getvalue()

    def docx(text):
        stream = io.BytesIO()
        doc = Document()
        doc.add_paragraph("cover")
        doc.add_paragraph(text)
        doc.save(stream)
        return stream.getvalue()

    yield "编码规范.txt", "规则代号", "start_line", 1, lambda s: s.encode()
    yield "手册.pdf", "pdfcode", "page", 2, pdf
    yield "附录.docx", "doccode", "paragraph", 2, docx


@unittest.skipUnless(MODEL, "Set QI_TEST_KNOWLEDGE_MODEL to a local model directory")
class RealKnowledgeTests(unittest.TestCase):
    def serve(self, server):
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        return server.server_port

    def call(self, method, suffix="", upload=None, *, direct=False):
        conn = HTTPConnection("127.0.0.1", self.port if direct else self.proxy, timeout=30)
        path = ("" if direct else "/api/space") + "/api/knowledge" + suffix
        headers = {"Content-Type": "application/json", "X-Qi-Workbench": "1"}
        headers["Authorization"] = "Bearer " + self.admin
        headers["If-Match"] = str(self.kb.spaces.revision("local-user"))
        try:
            conn.request(method, path, json.dumps(upload) if upload else None, headers)
            response = conn.getresponse()
            self.assertEqual(response.status, 201 if method == "POST" else 200)
            return json.load(response)
        finally:
            conn.close()

    async def voice(self, query):
        outputs = []

        async def receive(msg):
            outputs.append(json.loads(msg))

        bridge = Bridge(receive, receive, knowledge=self.kb)
        bridge.listening = True
        await bridge.knowledge_call("sample", bridge.speech_turn, json.dumps({"query": query}))
        return json.loads(outputs[0]["item"]["output"])

    def test_real_store(self):
        # The baseline Chroma client holds file locks on Windows until process exit.
        with tempfile.TemporaryDirectory() as root:
            subprocess.run([sys.executable, "-B", str(Path(__file__).resolve()), "--worker", root],
                           cwd=BOARD / "gateway", check=True, timeout=180)

    def exercise(self, root):
        self.assertTrue(Path(MODEL).is_dir())
        sys.path.extend([str(BOARD / "qi-mem"), str(BOARD.parent)])
        from knowledge_base import KnowledgeBase, Workspace
        from workbench.server import Handler

        kb = self.kb = KnowledgeBase(root, model_name=MODEL)
        self.addCleanup(kb.close)
        self.admin = secrets.token_hex(32)
        self.port = self.serve(create_local_api(kb, None, port=0, admin_token=self.admin))
        proxy = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        proxy.space_port = self.port
        proxy.admin_token = self.admin
        self.proxy = self.serve(proxy)

        def upload(name, raw):
            return {"filename": name, "data_base64": base64.b64encode(raw).decode()}

        ids = []
        for name, term, field, expected, encode in samples():
            token = secrets.token_hex(8)
            doc = self.call("POST", upload=upload(name, encode(term + " " + token)))
            key = doc["document_id"]
            self.assertNotIn(key, ids)
            ids.append(key)
            self.assertIn(token, self.call("GET", "/" + key, direct=True)["content"])
            hits = self.call("GET", "/search?q=" + quote(token))["results"]
            self.assertEqual(hits, kb.search("local-user", token))
            self.assertEqual([row["document_id"] for row in hits], [key])
            self.assertEqual(hits[0]["location"][field], expected)
            voice = asyncio.run(self.voice(token))
            self.assertTrue(voice["has_evidence"])
            self.assertEqual(voice["sources"], [{k: v for k, v in hits[0].items() if k != "filename"}])

        self.assertEqual(len(kb.index.all_ids()), 8)
        self.assertEqual(len(self.call("GET")["documents"]), 6)
        foreign = kb.ingest_bytes("other", "接口说明.md", ("同步批次代号 " + secrets.token_hex(8)).encode())
        self.assertEqual(len(self.call("GET")["documents"]), 6)
        owner = "local-user"
        policy = kb.spaces
        a, b = Workspace("test", "a"), Workspace("test", "b")
        with self.assertRaises(PermissionError):
            kb.search_workspace(owner, a, "同步批次代号")
        first = policy.create(owner, "甲")
        second = policy.create(owner, "乙")
        shared = policy.create(owner, "公共")
        for space, key in [(first, ids[1]), (second, ids[2]), (first, ids[3]), (shared, ids[3]),
                           (first, ids[-1])]:
            policy.add_member(owner, space, key)
        policy.set_grants(owner, a, {first, shared}, expected_revision=policy.revision(owner))
        policy.set_grants(owner, b, {second}, expected_revision=policy.revision(owner))
        for workspace, key in [(a, ids[1]), (b, ids[2])]:
            hits = kb.search_workspace(owner, workspace, "同步批次代号", top_k=1)
            self.assertEqual(hits, kb.search(owner, "同步批次代号", document_id=key))
            self.assertEqual(kb.search_workspace(owner, workspace, "私人代号"), [])
        with self.assertRaises(KeyError):
            policy.add_member(owner, first, foreign["document_id"])
        with self.assertRaises(PermissionError):
            kb.search_workspace(owner, Workspace("test", "c"), "同步批次代号")
        rules = kb.search(owner, "规则代号")
        self.assertEqual([r["document_id"] for r in rules], [ids[3]])
        self.assertEqual(kb.search_workspace(owner, a, "规则代号"), rules)
        policy.set_grants(owner, a, {first}, expected_revision=policy.revision(owner))
        self.assertEqual(kb.search_workspace(owner, a, "规则代号"), rules)
        policy.remove_member(owner, first, ids[3])
        self.assertEqual(kb.search_workspace(owner, a, "规则代号"), [])
        self.assertEqual(kb.search(owner, "规则代号"), rules)
        policy.set_grants(owner, a, {first, second}, expected_revision=policy.revision(owner))
        self.assertEqual(kb.search_workspace(owner, a, "同步批次代号"), kb.search(owner, "同步批次代号"))
        path = "/" + ids[-1]
        new = secrets.token_hex(8)
        self.assertEqual(self.call("PUT", path, upload("替换.txt", new.encode()))["version"], 2)
        self.assertEqual(kb.search("local-user", token), [])
        self.assertEqual(kb.search_workspace(owner, a, token), [])
        self.assertEqual(kb.search_workspace(owner, a, new), kb.search(owner, new))
        self.assertEqual(self.call("GET", "/search?q=" + new, direct=True)["results"][0]["content"], new)
        for key in ids:
            self.call("DELETE", "/" + key)
        self.assertEqual(self.call("GET", direct=True)["documents"], [])
        with self.assertRaises(PermissionError):
            kb.search_workspace(owner, a, new)
        self.assertEqual(len(kb.list_documents("other")), 1)
        kb.delete_document("other", foreign["document_id"])
        self.assertFalse(kb.index.all_ids())
        self.assertFalse(list(kb.files_dir.iterdir()))


if __name__ == "__main__" and sys.argv[1:2] == ["--worker"]:
    case = RealKnowledgeTests()
    try:
        store = Path(sys.argv[2]) / "synthetic"
        # KnowledgeBase must create the private root, even under an ordinary parent.
        case.exercise(store)
    finally:
        case.doCleanups()
