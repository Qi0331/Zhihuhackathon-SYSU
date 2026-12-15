"""Opt-in Q11 loopback listener. Only the gateway owns the memory archive."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from datetime import datetime
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import ip_address
import json
import logging
import os
from pathlib import Path
import re
import socket
import threading
from urllib.parse import urlsplit

from experiences import Conflict, SOURCE, validate_candidate
from private_storage import UnsafeStorage, private_file
from knowledge_access import configured_host
from knowledge_scope import Scope, PREVIEW

BASE = "/api/qi/v1/personal"
LOG = logging.getLogger("xiaoqi-moss")
ERRORS = {
    "IDEMPOTENCY_CONFLICT": (409, "幂等键冲突"),
    "INVALID_ARGUMENT": (400, "参数无效"),
    "WORKSPACE_DENIED": (409, "工作区未授权或授权已失效"),
    "AUTH_REQUIRED": (401, "需要有效凭证"),
    "ACCESS_DENIED": (403, "拒绝访问"),
    "CAPABILITY_UNAVAILABLE": (503, "该操作未启用"),
    "SERVICE_UNAVAILABLE": (503, "服务暂不可用"),
}


def configuration(origin, file, reserved):
    url = urlsplit(origin)
    if (not re.fullmatch(r"http://(?:[0-9.]+|\[::1\]):[0-9]{1,5}/?", origin)
            or not url.port or not ip_address(url.hostname).is_loopback):
        raise ValueError("Invalid Q11 origin")
    path = Path(file)
    if not path.is_absolute() or path.is_symlink() or not path.is_file():
        raise ValueError("Invalid Q11 token file")
    if os.name != "nt" and path.stat().st_mode & 0o077:
        raise ValueError("Insecure Q11 token file")
    private_file(path)
    token = path.read_text(encoding="ascii").strip()
    if not re.fullmatch(r"[A-Za-z0-9._~+/-]+=*", token) or token in reserved:
        raise ValueError("Invalid or reused Q11 token")
    return (url.hostname, url.port), token


def matches(result):
    rows = result["matches"]
    if not isinstance(rows, list):
        raise ValueError
    items = []
    for row in rows[:3]:
        text = row["text"].strip()
        if not text:
            raise ValueError
        item = {"text": text[:512], "source": row["source"] if row.get("source") in ("小七语音保存", SOURCE) else "Qi Mem"}
        try:
            stamp = datetime.fromisoformat(row.get("time"))
            if stamp.utcoffset() is not None:
                item["time"] = stamp.isoformat()
        except (TypeError, ValueError):
            pass  # Older archives have local timestamps with no reliable UTC offset.
        items.append(item)
    return {"matches": items}


class Listener(ThreadingHTTPServer):
    daemon_threads = False  # Drain readers before releasing the gateway's archive lock.
    allow_reuse_address = os.name != "nt"

    def __init__(self, address, token, memory, review=None, scope=None):
        self.scope = scope
        self.review = review
        self.address_family = socket.AF_INET6 if ":" in address[0] else socket.AF_INET
        self.authorization = ("Bearer " + token).encode("ascii")
        self.memory = memory
        super().__init__(address, Handler)

    def handle_error(self, request, client_address):
        # A disconnected client must never cause an authenticated traceback.
        pass


class Handler(BaseHTTPRequestHandler):
    timeout = 4

    def log_message(self, *args):
        pass  # The request line can contain private data even on malformed requests.

    def reply(self, status, value):
        body = json.dumps(value, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def fail(self, code):
        status, message = ERRORS[code]
        self.reply(status, {"error": {"code": code, "message": message, "retryable": code == "SERVICE_UNAVAILABLE"}})

    def send_error(self, *args, **kwargs):
        self.fail("INVALID_ARGUMENT")

    def dispatch(self):
        if not ip_address(self.client_address[0]).is_loopback or any(
                key in self.headers for key in ("Forwarded", "X-Forwarded-For", "X-Real-IP", "Origin")):
            return self.fail("ACCESS_DENIED")
        auth = self.headers.get_all("Authorization", [])
        if len(auth) != 1 or not hmac.compare_digest(auth[0].encode("latin-1"), self.server.authorization):
            return self.fail("AUTH_REQUIRED")
        if "Transfer-Encoding" in self.headers or len(self.headers.get_all("Content-Length", [])) > 1:
            return self.fail("INVALID_ARGUMENT")
        scope = self.server.scope
        memory = self.server.memory
        review = self.server.review
        if self.command == "GET" and self.path == BASE + "/capabilities" and self.headers.get("Content-Length", "0") == "0":
            return self.reply(200, {"version": "1.0", "memory_search": memory is not None,
                                    "knowledge_search": False, "experience_submit": review is not None,
                                    **({"knowledge_scope": PREVIEW} if scope else {})})
        if self.command != "POST":
            return self.fail("INVALID_ARGUMENT")
        candidate = self.path == BASE + "/experience-candidates"
        access = self.path == BASE + "/knowledge/access"
        knowledge = access or self.path == BASE + "/knowledge/search"
        if (knowledge and not scope) or (candidate and review is None):
            return self.fail("CAPABILITY_UNAVAILABLE")
        if not knowledge and not candidate and self.path != BASE + "/memory/search":
            return self.fail("INVALID_ARGUMENT")
        try:
            length = self.headers.get("Content-Length", "")
            if not re.fullmatch(r"[0-9]{1,5}", length) or len(self.headers.get_all("Content-Type", [])) != 1:
                raise ValueError
            size = int(length)
            if self.headers.get_content_type() != "application/json" or not 0 < size <= 32768:
                raise ValueError
            raw = self.rfile.read(size)
            # Preserve duplicate fields so a second query or forged identity is rejected.
            body = json.loads(raw.decode("utf-8"), object_pairs_hook=tuple)
            if len(raw) != size:
                raise ValueError
            if access:
                if body != ():
                    raise ValueError
                return self.scoped(scope, raw, None)
            if candidate:
                keys = self.headers.get_all("Idempotency-Key", [])
                item = validate_candidate(body, keys)
                try:
                    receipt = review.submit(keys[0], item)
                except Conflict:
                    return self.fail("IDEMPOTENCY_CONFLICT")
                except Exception:
                    return self.fail("SERVICE_UNAVAILABLE")
                return self.reply(202, receipt)
            if not isinstance(body, tuple) or len(body) != 1 or body[0][0] != "query":
                raise ValueError
            query = body[0][1]
            if not isinstance(query, str) or not 0 < len(query.strip()) <= 2000:
                raise ValueError
            query.encode("utf-8")
        except (ValueError, RecursionError, TimeoutError):
            return self.fail("INVALID_ARGUMENT")
        if knowledge:
            return self.scoped(scope, raw, query.strip())
        if memory is None:
            return self.fail("CAPABILITY_UNAVAILABLE")
        try:
            result = matches(memory.search_local(query.strip()))
        except Exception:
            return self.fail("SERVICE_UNAVAILABLE")
        self.reply(200, result)

    def scoped(self, scope, raw, query):
        try:
            result = scope.read(self.headers, self.path, raw, query)
        except UnsafeStorage:
            return self.fail("SERVICE_UNAVAILABLE")
        except PermissionError:
            return self.fail("WORKSPACE_DENIED")
        except Exception:
            return self.fail("SERVICE_UNAVAILABLE")
        self.reply(200, result)

    do_GET = do_POST = dispatch


@asynccontextmanager
async def serve_q11(memory, device_token, env=os.environ, *, review=None, knowledge=None):
    origin, file = env.get("QI_Q11_ORIGIN"), env.get("QI_Q11_TOKEN_FILE")
    if review is not None and (memory is None or review.memory is not memory or not origin or not file):
        raise ValueError("Review requires a configured Q11 listener for the same archive")
    if not origin and not file:
        yield
        return
    try:
        reserved = [device_token, *(env.get(key, "").strip() for key in
                                   ("QI_DSH_API_TOKEN", "MOSS_API_KEY", "DEEPSEEK_API_KEY"))]
        address, token = configuration(origin or "", file or "", reserved)
        host = configured_host(env, device_token) if knowledge is not None else None
        scope = Scope(knowledge, host) if host and getattr(knowledge, "spaces", None) else None
        listener = Listener(address, token, memory, review, scope)
    except (OSError, ValueError):
        if review is not None:
            raise ValueError("Review requires an available Q11 listener") from None
        LOG.warning("Q11 disabled: check loopback address, port and the private directory and ACL of the independent token file")
        yield
        return
    with listener:
        worker = threading.Thread(target=listener.serve_forever, args=(0.1,), name="qi-q11")
        worker.start()
        try:
            LOG.info("Q11 loopback listener ready")
            yield
        finally:
            await asyncio.to_thread(listener.shutdown)
            worker.join()
