"""Local Qi workbench with an authenticated document management proxy."""
import argparse
import http.client
import json
import os
import uuid
import sys
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit, urlencode

WEB = Path(__file__).parent / "web"
GATEWAY = WEB.parents[1] / "st7789" / "gateway"
sys.path.insert(0, str(GATEWAY))
from knowledge_access import authenticated, management_token
DEFAULT_STORE = Path(os.getenv("LOCALAPPDATA", Path.home())) / "XiaoQi/memory/board.json"
ASSETS = {"/": ("index.html", "text/html"), "/app.js": ("app.js", "text/javascript"),
          "/style.css": ("style.css", "text/css"), "/kanshan.gif": ("kanshan.gif", "image/gif"),
          "/library.js": (GATEWAY / "pages/library.js", "text/javascript"),
          "/library.css": (GATEWAY / "pages/library.css", "text/css"),
          "/graph.js": ("graph.js", "text/javascript")}


def memories(path):
    try:
        doc = json.loads(path.read_text(encoding="utf-8-sig"))
        if isinstance(doc, list):
            doc = {"format_version": 1, "memories": doc}
        if doc["format_version"] not in (1, 2, 3, 4) or not isinstance(doc["memories"], list):
            raise ValueError()
        episodes = {e["id"]: e.get("content", "") for e in doc.get("episodes", [])}
        notes = []
        for n in doc["memories"]:
            if not isinstance(n["id"], str) or not isinstance(n["content"], str):
                raise ValueError()
            notes.append(dict(id=n["id"], title=n.get("read_view") or n["content"], atom=n["content"],
                              category=n.get("category"), role=n.get("role", "Primary"), time=n.get("observed_at") or n.get("timestamp", ""),
                              source=episodes.get(n.get("source_episode_id"), ""),
                              history=[{"at": h.get("at"), "relation": h.get("relation")} for h in n.get("relation_history", [])],
                              links=[k for k in [*n.get("links", []), *n.get("fused_member_ids", [])]
                                     if isinstance(k, str) and k != n["id"]]))
        return {"status": "ok", "notes": sorted(notes, key=lambda n: n["time"] or "", reverse=True)}
    except FileNotFoundError:
        return {"status": "empty", "notes": []}
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return {"status": "error", "notes": []}


def read_local(origin, path, headers=None):
    u = urlsplit(origin)
    if (u.scheme not in ("https", "http") or u.hostname not in ("127.0.0.1", "::1", "localhost")
            or u.username is not None or u.password is not None or u.path not in ("", "/") or u.query or u.fragment):
        raise ValueError("Invalid local origin")
    client = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
    conn = client(u.hostname, u.port, timeout=1.5)
    try:
        conn.request("GET", path, headers=headers or {})
        resp = conn.getresponse()
        if resp.status != 200:
            raise ValueError("Service unavailable")
        return json.loads(resp.read(2_000_001))
    finally:
        conn.close()


def request_local(origin, method, path, body=b"", headers=None):
    """Call a loopback-only service and return its status, type and payload."""
    u = urlsplit(origin)
    if (u.scheme not in ("https", "http") or u.hostname not in ("127.0.0.1", "::1", "localhost")
            or u.username is not None or u.password is not None or u.path not in ("", "/")
            or u.fragment):
        raise ValueError("Invalid local origin")
    client = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
    conn = client(u.hostname, u.port, timeout=30)
    try:
        request_headers = {"Content-Type": "application/json", **(headers or {})}
        conn.request(method, path, body=body, headers=request_headers)
        response = conn.getresponse()
        data = response.read(7_000_001)
        return response.status, response.getheader("Content-Type", "application/json"), data
    finally:
        conn.close()


def gateway(port):
    try:
        h = read_local(f"http://127.0.0.1:{port}", "/health")
        if h.get("ok") is not True or h.get("protocol") != 1:
            raise ValueError()
        return {k: h.get(k) for k in ("ok", "mode", "device", "voice", "memory")}
    except (OSError, ValueError, AttributeError, http.client.HTTPException):
        return {"ok": False}


def current_memories(server):
    mode = gateway(server.gateway_port).get("memory")
    if mode in ("local", "deepseek") or (mode is None and server.store is not None):
        return memories(server.store or DEFAULT_STORE)
    if mode == "off":
        return {"status": "off", "notes": []}
    try:
        rows = read_local(f"http://127.0.0.1:{server.space_port}", "/api/memories")["memories"]
        notes = [dict(id=r["id"], title=r["content"], atom=r["content"], category=r["kind"],
                      role="Primary", time=r["created_at"], source="", history=[], links=[])
                 for r in rows]
        if not all(isinstance(n[k], str) for n in notes for k in ("id", "title", "time", "category")):
            raise ValueError()
        return {"status": "ok", "notes": notes}
    except (OSError, ValueError, KeyError, TypeError, http.client.HTTPException):
        # A missing/busy governance service must never expose unrelated old archives.
        return {"status": "unavailable", "notes": []}


def sessions():
    origin = os.getenv("QI_DSH_ORIGIN")
    token = os.getenv("QI_DSH_API_TOKEN")
    allowed = {v.strip() for v in os.getenv('QI_WORKSPACE_IDS', '').split(',') if v.strip()}
    if not origin or not token or not allowed:
        return {"status": "unconfigured"}
    def get(route):
        return read_local(origin, "/api/qi/v1/dsh/" + route,
                          {"Authorization": "Bearer " + token, "X-Request-ID": str(uuid.uuid4())})["data"]
    try:
        binding = get("binding")
        rows = [row for wid in sorted(allowed)
                for row in get('sessions?' + urlencode({'workspace_id': wid}))['items']
                if row.get('workspace_id') == wid and row.get('session_id')]
        if binding.get('bound') and binding.get('session_id') not in {r['session_id'] for r in rows}:
            return {'status': 'restricted'}
        tasks = get("tasks")["items"] if binding["bound"] else []
        if binding != get("binding"):
            return {"status": "changing"}
        return {"status": "ok", "bound": binding.get("session_id"),
                "items": [{k: r.get(k) for k in ("session_id", "title", "updated_at", "running")} for r in rows],
                "tasks": [{k: t.get(k) for k in ("task_id", "status", "result_summary", "updated_at")}
                          for t in tasks if t.get("session_id") == binding.get("session_id")]}
    except (OSError, ValueError, KeyError, TypeError, AttributeError, http.client.HTTPException):
        return {"status": "unavailable"}


class Handler(BaseHTTPRequestHandler):
    timeout = 10

    def log_message(self, *args):
        pass

    def do_GET(self):
        port = self.server.server_port
        if self.headers.get("Host") not in (f"127.0.0.1:{port}", f"localhost:{port}"):
            return self.send_error(403)
        if self.path.startswith("/api/"):
            if self.headers.get("X-Qi-Workbench") != "1" or self.headers.get("Sec-Fetch-Site") == "cross-site":
                return self.send_error(403)
            if self.path.startswith("/api/space"):
                return self.proxy_space()
            if self.path == "/api/memory":
                data = current_memories(self.server)
            elif self.path == "/api/gateway":
                data = gateway(self.server.gateway_port)
            elif self.path == "/api/sessions":
                data = sessions()
            else:
                return self.send_error(404)
            mime, body = "application/json", json.dumps(data, ensure_ascii=False).encode()
        elif self.path in ASSETS:
            name, mime = ASSETS[self.path]
            body = (WEB / name).read_bytes()
        else:
            return self.send_error(404)
        self.send_response(200)
        self.send_header("Content-Type", mime + ("; charset=utf-8" if mime != "image/gif" else ""))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def proxy_space(self):
        """Proxy the local personal-space API without exposing its storage to JS."""
        if self.headers.get("X-Qi-Workbench") != "1" or self.headers.get("Sec-Fetch-Site") == "cross-site":
            return self.send_error(403)
        host = self.headers.get("Host")
        port = self.server.server_port
        if (host not in (f"127.0.0.1:{port}", f"localhost:{port}")
                or len(self.headers.get_all("Host")) != 1
                or self.headers.get_all("Origin", []) not in ([], ["http://" + host])
                or any(k in self.headers for k in ("Forwarded", "X-Forwarded-For", "Transfer-Encoding"))
                or len(self.headers.get_all("Content-Length", [])) > 1):
            return self.send_error(403)
        parsed = urlsplit(self.path)
        if not parsed.path.startswith("/api/space/api/"):
            return self.send_error(404)
        target = parsed.path[len("/api/space"):]
        headers = {"Content-Type": self.headers.get("Content-Type", "application/json")}
        if target.startswith("/api/knowledge"):
            if len(self.headers.get_all("If-Match", [])) > 1:
                return self.send_error(400)
            token = getattr(self.server, "admin_token", None)
            if not authenticated(self.headers, token):
                return self.send_error(401 if token else 503)
            headers["Authorization"] = self.headers["Authorization"]
            if "If-Match" in self.headers:
                headers["If-Match"] = self.headers["If-Match"]
        elif target.split("/")[2] not in ("status", "reminders", "candidates"):
            return self.send_error(404)
        if parsed.query:
            target += "?" + parsed.query
        value = self.headers.get("Content-Length", "0")
        if not value.isdecimal() or len(value) > 8:
            return self.send_error(400)
        length = int(value)
        if length > 7 * 1024 * 1024:
            return self.send_error(413)
        body = self.rfile.read(length) if length else b""
        try:
            status, content_type, payload = request_local(
                f"http://127.0.0.1:{self.server.space_port}", self.command, target, body,
                headers,
            )
        except (OSError, ValueError, http.client.HTTPException):
            status, content_type, payload = 503, "application/json; charset=utf-8", json.dumps(
                {"error": "本机个人空间未启动，请先启动板端网关的资料服务"}, ensure_ascii=False
            ).encode()
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_POST(self):
        if self.path.startswith("/api/space"):
            return self.proxy_space()
        return self.send_error(404)

    def do_PUT(self):
        if self.path.startswith("/api/space"):
            return self.proxy_space()
        return self.send_error(404)

    def do_DELETE(self):
        if self.path.startswith("/api/space"):
            return self.proxy_space()
        return self.send_error(404)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--gateway-port", type=int, default=8765)
    parser.add_argument("--memory-store", type=Path, help="Explicit legacy archive for local or offline use")
    parser.add_argument("--space-port", type=int, default=8766)
    parser.add_argument("--open", action="store_true")
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", args.port), Handler) as server:
        server.admin_token = management_token()
        server.store, server.gateway_port, server.space_port = args.memory_store, args.gateway_port, args.space_port
        url = f"http://127.0.0.1:{server.server_port}/"
        print(url, flush=True)
        if args.open:
            webbrowser.open(url)
        server.serve_forever()

