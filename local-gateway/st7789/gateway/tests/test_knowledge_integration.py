"""Opt-in K0 regression with real parsers, local embeddings and persistent Chroma."""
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
        from knowledge_base import KnowledgeBase
        from workbench.server import Handler

        kb = self.kb = KnowledgeBase(root, model_name=MODEL)
        self.addCleanup(kb.close)
        self.port = self.serve(create_local_api(kb, None, port=0))
        proxy = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        proxy.space_port = self.port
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

        self.assertEqual(len(kb.index.all_ids()), 7)
        self.assertEqual(len(self.call("GET")["documents"]), 5)
        path = "/" + ids[-1]
        new = secrets.token_hex(8)
        self.assertEqual(self.call("PUT", path, upload("替换.txt", new.encode()))["version"], 2)
        self.assertEqual(kb.search("local-user", token), [])
        self.assertEqual(self.call("GET", "/search?q=" + new, direct=True)["results"][0]["content"], new)
        for key in ids:
            self.call("DELETE", "/" + key)
        self.assertEqual(self.call("GET", direct=True)["documents"], [])
        self.assertFalse(kb.index.all_ids())
        self.assertFalse(list(kb.files_dir.iterdir()))


if __name__ == "__main__" and sys.argv[1:2] == ["--worker"]:
    case = RealKnowledgeTests()
    try:
        store = Path(sys.argv[2]) / "synthetic"
        store.mkdir()
        case.exercise(store)
    finally:
        case.doCleanups()
