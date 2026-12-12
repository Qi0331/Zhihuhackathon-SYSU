import argparse
import asyncio
from contextlib import suppress
from http.client import HTTPConnection
import json
from pathlib import Path
import secrets
import socket
import tempfile
import unittest
from unittest.mock import patch

from personal_memory import PersonalMemory, memory_root
from q11 import BASE, configuration, matches, serve_q11
from server import run


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class Q11Fixture(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.file = self.root / "token"
        self.token = secrets.token_urlsafe(32)
        self.file.write_text(self.token, encoding="ascii")
        self.file.chmod(0o600)
        self.port = free_port()
        self.env = {"QI_Q11_ORIGIN": f"http://127.0.0.1:{self.port}", "QI_Q11_TOKEN_FILE": str(self.file)}

    def call(self, path="/memory/search", body=None, *, headers=None, status=200, code=None):
        conn = HTTPConnection("127.0.0.1", self.port, timeout=3)
        try:
            auth = {"Authorization": "Bearer " + self.token, "Content-Type": "application/json"}
            if not isinstance(body, bytes) and body is not None:
                body = json.dumps(body).encode()
            conn.request("POST" if body is not None else "GET", BASE + path, body, {**auth, **(headers or {})})
            response = conn.getresponse()
            self.assertEqual(response.status, status)
            self.assertEqual(response.getheader("Cache-Control"), "no-store")
            value = json.loads(response.read())
            if code:
                self.assertEqual(value["error"]["code"], code)
                self.assertEqual(value["error"]["retryable"], code == "SERVICE_UNAVAILABLE")
            return value
        finally:
            conn.close()


class Q11Tests(Q11Fixture):
    def test_config_and_minimal_response(self):
        for origin in ("http://0.0.0.0:80", "http://localhost:81", "http://[::]:81",
                       "http://127.0.0.1:0", "http://127.0.0.1:80/path"):
            with self.assertRaises(ValueError):
                configuration(origin, self.file, [])
        with self.assertRaises(ValueError):
            configuration(self.env["QI_Q11_ORIGIN"], self.file, [self.token])
        self.assertEqual(configuration("http://[::1]:8123", self.file, [])[0], ("::1", 8123))
        self.assertEqual(matches({"matches": [{"text": "测试", "time": "202612120800", "private": 42},
                                               {"text": "测试2", "time": "2026-12-12T08:00:00Z"}]}),
                         {"matches": [{"text": "测试", "source": "Qi Mem"},
                                      {"text": "测试2", "source": "Qi Mem", "time": "2026-12-12T08:00:00+00:00"}]})

    async def test_auth_input_and_disabled_operations(self):
        async with serve_q11(None, "device", self.env):
            self.call("/capabilities", headers={"Authorization": "Bearer wrong"}, status=401, code="AUTH_REQUIRED")
            self.call("/capabilities", headers={"Forwarded": "for=127.0.0.1"}, status=403, code="ACCESS_DENIED")
            self.assertEqual(self.call("/capabilities"), {"version": "1.0", "memory_search": False,
                                                          "knowledge_search": False, "experience_submit": False})
            for body in ({"query": "茶", "session_id": "a"}, {"query": "茶", "store": "other"}, {"query": 1},
                         {"query": " "}, {"query": "x" * 2001}, b'{"query":"a","query":"b"}', b"\xff", []):
                self.call(body=body, status=400, code="INVALID_ARGUMENT")
            for path in ("/memory/search", "/knowledge/search", "/experience-candidates"):
                self.call(path, {"query": "茶"}, status=503, code="CAPABILITY_UNAVAILABLE")

    async def test_archive_isolation_correction_delete_restart_and_no_external_analysis(self):
        store = self.root / "a.json"
        memory = PersonalMemory(memory_root(), store)
        with memory.owner:
            memory.execute(("save", "我喜欢乌龙茶"))
            with self.assertRaises(OSError):
                PersonalMemory(memory_root(), store)
            async with serve_q11(memory, "device", self.env):
                self.assertTrue(self.call("/capabilities")["memory_search"])
                with memory.lock:
                    self.call(body={"query": "茶"}, status=503, code="SERVICE_UNAVAILABLE")
                with patch.object(memory, "analysis", object()):
                    result = self.call(body={"query": " 茶 "})
                self.assertEqual(result, {"matches": [{"text": "我喜欢乌龙茶", "source": "小七语音保存"}]})
                memory.execute(("correct", "我喜欢乌龙茶", "我喜欢红茶"))
                self.assertEqual(self.call(body={"query": "乌龙茶"}), {"matches": []})
        other = PersonalMemory(memory_root(), self.root / "b.json")
        with other.owner:
            other.execute(("save", "我喜欢绿茶"))
            async with serve_q11(other, "device", self.env):
                self.assertEqual(self.call(body={"query": "茶"})["matches"][0]["text"], "我喜欢绿茶")
        reopened = PersonalMemory(memory_root(), store)
        with reopened.owner:
            async with serve_q11(reopened, "device", self.env):
                self.assertEqual(self.call(body={"query": "茶"})["matches"][0]["text"], "我喜欢红茶")
                reopened.execute(("forget", "我喜欢红茶"))
                self.assertEqual(self.call(body={"query": "茶"}), {"matches": []})

    async def test_gateway_lifetime_is_independent_of_device(self):
        args = argparse.Namespace(token_file=self.root / "device", mock=False, host="127.0.0.1", port=free_port(),
                                  memory="local", memory_store=self.root / "gateway.json")
        with patch.dict("os.environ", {**self.env, "MOSS_API_KEY": "offline-fixture", "QIMOSS_DEVICE_TOKEN": ""}):
            task = asyncio.create_task(run(args))
            try:
                async with asyncio.timeout(5):
                    while not task.done():
                        try:
                            reader, writer = await asyncio.open_connection(args.host, args.port)
                            break
                        except OSError:
                            await asyncio.sleep(0.03)
                    if task.done():
                        await task
                    writer.write(f"GET {BASE}/capabilities HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n".encode())
                    await writer.drain()
                    self.assertIn(b"404 Not Found", await reader.read())
                    writer.close()
                    await writer.wait_closed()
                self.assertTrue(self.call("/capabilities")["memory_search"])
            finally:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task
        with self.assertRaises(OSError):
            self.call("/capabilities")
