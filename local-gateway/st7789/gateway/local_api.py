"""仅供本机浏览器使用的资料与提醒操作入口。"""
from __future__ import annotations

import base64
import binascii
import json
import contextlib
from knowledge_access import HostUnavailable, StaleEdit, authenticated, change, snapshot
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

MAX_REQUEST_BYTES = 7 * 1024 * 1024
PAGE = Path(__file__).parent / "pages" / "index.html"
ASSETS = {"/app.css": ("text/css; charset=utf-8", PAGE.parent / "app.css"),
          "/library.js": ("text/javascript; charset=utf-8", PAGE.parent / "library.js"),
          "/library.css": ("text/css; charset=utf-8", PAGE.parent / "library.css"),
          "/app.js": ("text/javascript; charset=utf-8", PAGE.parent / "app.js")}


def create_local_api(knowledge, reminders, *, owner_id="local-user", candidates=None,
                     port=8766, admin_token=None, host=None):
    """只绑定回环地址；调用方负责关闭知识库和提醒存储。"""

    class Handler(BaseHTTPRequestHandler):
        timeout = 10

        def log_message(self, format, *args):
            pass

        def _allowed(self):
            host = self.headers.get("Host", "")
            origin = self.headers.get("Origin")
            expected = {f"127.0.0.1:{self.server.server_port}",
                        f"localhost:{self.server.server_port}"}
            return (host in expected and len(self.headers.get_all("Host")) == 1
                    and not any(k in self.headers for k in ("Forwarded", "X-Forwarded-For", "Transfer-Encoding"))
                    and len(self.headers.get_all("Content-Length", [])) <= 1
                    and self.headers.get("Sec-Fetch-Site") != "cross-site"
                    and self.headers.get_all("Origin", []) in ([], ["http://" + host]))

        def _send(self, status, payload, content_type="application/json; charset=utf-8"):
            body = (payload if isinstance(payload, bytes) else
                    json.dumps(payload, ensure_ascii=False).encode("utf-8"))
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
            self.end_headers()
            self.wfile.write(body)

        def _body(self):
            if self.headers.get("Content-Type", "").split(";")[0] != "application/json":
                raise ValueError("请求必须是 JSON")
            try:
                size = int(self.headers.get("Content-Length", "-1"))
            except ValueError as exc:
                raise ValueError("请求长度无效") from exc
            if not 0 <= size <= MAX_REQUEST_BYTES:
                raise ValueError("请求超过 7 MB 或缺少长度")
            value = json.loads(self.rfile.read(size))
            if not isinstance(value, dict):
                raise ValueError("请求必须是 JSON 对象")
            return value

        def _file(self, body):
            name = str(body.get("filename", "")).strip()
            encoded = body.get("data_base64")
            if not name or not isinstance(encoded, str):
                raise ValueError("需要文件名和文件内容")
            try:
                data = base64.b64decode(encoded, validate=True)
            except (ValueError, binascii.Error) as exc:
                raise ValueError("文件内容编码无效") from exc
            return name, data, body.get("title")

        @contextlib.contextmanager
        def _edit(self):
            values = self.headers.get_all("If-Match", [])
            if len(values) != 1 or not values[0].isdecimal():
                raise StaleEdit
            with knowledge.management_edit(owner_id, int(values[0])) as current:
                if not current:
                    raise StaleEdit
                yield

        def _dispatch(self):
            if not self._allowed():
                self._send(403, {"error": "只允许本机页面访问"})
                return
            parsed = urlsplit(self.path)
            path = parsed.path.rstrip("/") or "/"
            params = parse_qs(parsed.query)
            if self.command == "GET" and path == "/":
                self._send(200, PAGE.read_bytes(), "text/html; charset=utf-8")
                return
            if self.command == "GET" and path in ASSETS:
                media, file = ASSETS[path]
                self._send(200, file.read_bytes(), media)
                return
            if self.command == "GET" and path == "/api/status":
                self._send(200, {"knowledge": knowledge is not None,
                                 "reminders": reminders is not None,
                                 "candidates": candidates is not None})
                return
            if self.command == "GET" and path == "/api/memories":
                if candidates is None:
                    self._send(503, {"error": "新版记忆治理未启用"})
                    return
                try:
                    rows = candidates.list_confirmed()
                except TimeoutError:
                    self._send(503, {"error": "正在处理记忆，请稍后重试"})
                    return
                self._send(200, {"memories": rows})
                return
            if path.startswith("/api/knowledge"):
                if knowledge is None:
                    self._send(503, {"error": "资料库未启用"})
                    return
                if not admin_token:
                    return self._send(503, {"error": "未配置独立的资料管理凭证"})
                if not authenticated(self.headers, admin_token):
                    return self._send(401, {"error": "请核对资料管理凭证"})
                if path == "/api/knowledge/spaces":
                    if self.command == "GET":
                        return self._send(200, snapshot(knowledge, owner_id, host))
                    if self.command == "POST":
                        return self._send(200, change(knowledge, owner_id, host, self._body()))
                    return self._send(405, {"error": "不支持此操作"})
                parts = path.split("/")
                if path == "/api/knowledge" and self.command == "GET":
                    self._send(200, {"documents": knowledge.list_documents(owner_id)})
                elif path == "/api/knowledge" and self.command == "POST":
                    name, data, title = self._file(self._body())
                    self._send(201, knowledge.ingest_bytes(owner_id, name, data, title=title))
                elif path == "/api/knowledge/search" and self.command == "GET":
                    query = params.get("q", [""])[0]
                    self._send(200, {"results": knowledge.search(owner_id, query)})
                elif len(parts) == 4 and parts[3] and self.command == "GET":
                    self._send(200, knowledge.get_document(owner_id, parts[3]))
                elif len(parts) == 4 and parts[3] and self.command == "PUT":
                    name, data, title = self._file(self._body())
                    with self._edit():
                        result = knowledge.replace_bytes(owner_id, parts[3], name, data, title=title)
                    self._send(200, result)
                elif len(parts) == 4 and parts[3] and self.command == "DELETE":
                    with self._edit():
                        knowledge.delete_document(owner_id, parts[3])
                    self._send(200, {"status": "deleted"})
                else:
                    self._send(404, {"error": "接口不存在"})
                return
            if path.startswith("/api/reminders"):
                if reminders is None:
                    self._send(503, {"error": "提醒未启用"})
                    return
                parts = path.split("/")
                if path == "/api/reminders" and self.command == "GET":
                    self._send(200, {"reminders": [reminders.view(item) for item in reminders.list()]})
                elif path == "/api/reminders" and self.command == "POST":
                    body = self._body()
                    result = reminders.handle({"intent": "create", "text": body.get("text") or "",
                                               "due_at": body.get("due_at")}, now=None)
                    self._send(201 if result.get("status") != "error" else 400, result)
                elif len(parts) == 5 and self.command == "POST" and parts[4] in {"confirm", "cancel"}:
                    intent = parts[4]
                    result = reminders.handle({"intent": intent, "reminder_id": parts[3]})
                    self._send(200 if result.get("status") != "error" else 400, result)
                else:
                    self._send(404, {"error": "接口不存在"})
                return
            if path == "/api/candidates" and self.command == "GET":
                rows = [] if candidates is None else [item.to_dict() for item in candidates.list_candidates()]
                items = [row for row in rows if row.get("status") == "pending"]
                self._send(200, {"enabled": candidates is not None, "candidates": items})
                return
            parts = path.split("/")
            if len(parts) == 5 and parts[1:3] == ["api", "candidates"] and self.command == "POST":
                if candidates is None:
                    self._send(503, {"error": "新版记忆治理尚未启用"})
                    return
                if parts[4] == "confirm":
                    result = candidates.confirm_candidate(parts[3])
                elif parts[4] == "reject":
                    result = candidates.reject_candidate(parts[3])
                else:
                    self._send(404, {"error": "接口不存在"})
                    return
                self._send(200, {"status": parts[4], "id": result.id})
                return
            self._send(404, {"error": "接口不存在"})

        def do_GET(self):
            self._handle()

        def do_POST(self):
            self._handle()

        def do_PUT(self):
            self._handle()

        def do_DELETE(self):
            self._handle()

        def _handle(self):
            try:
                self._dispatch()
            except StaleEdit:
                self._send(409, {"error": "资料或授权已变更，请刷新后重新核对"})
            except HostUnavailable:
                self._send(503, {"error": "工作区离线，未保存新增授权"})
            except (ValueError, TypeError, KeyError):
                self._send(400, {"error": "请核对文件、空间和请求参数"})
            except (PermissionError, FileNotFoundError):
                self._send(403, {"error": "无权访问或目标不可用"})
            except Exception:
                self._send(500, {"error": "本地服务处理失败，请查看网关日志"})

    class LocalServer(ThreadingHTTPServer):
        daemon_threads = False  # server_close waits for readers before KnowledgeBase.close

    return LocalServer(("127.0.0.1", port), Handler)
