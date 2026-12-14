"""Experimental workspace envelope. Never accept a model-selected identity."""
import base64
import hmac
import json
import re
import secrets
import threading
import time

OWNER = "local-user"
PREVIEW = "workspace-preview"
_PATH = re.compile(r"[a-z]:[\\/]|\\|file:|(?:^|[^\w]|[\u3400-\u9fff])/(?:[\w.-]+/|[\w.-]+\.\w+)", re.I)


def label(value, limit=256):
    if (not isinstance(value, str) or not value.strip() or len(value) > limit
            or re.search(r"[\\/\x00-\x1f]|file:", value, re.I)):
        raise ValueError
    return value


def safe_source(row):
    text = row["content"]
    if not isinstance(text, str) or not text.strip() or len(text) > 2000 or _PATH.search(text):
        raise ValueError
    loc = row.get("location") or {}
    if loc.get("section") is not None:
        label(loc["section"])
    return label(row["title"]), text, loc


def excerpt(row):
    title, text, loc = safe_source(row)
    value = {"document_id": label(row["document_id"], 512), "title": title, "text": text}
    parts = [loc["section"]] if loc.get("section") else []
    for key, unit in (("page", "页"), ("paragraph", "段"), ("start_line", "行")):
        n = loc.get(key)
        if type(n) is int and n > 0:
            end = loc.get("end_line")
            span = f"{n}–{end}" if unit == "行" and type(end) is int and end > n else str(n)
            parts.append(f"第 {span} {unit}")
            break
    if parts:
        value["location"] = label(" · ".join(parts))
    return value


class Scope:
    def __init__(self, knowledge, host):
        self.kb = knowledge
        self.host = host
        self.boot = secrets.token_bytes(32)
        self.seen = {}
        self.lock = threading.Lock()

    def verify(self, headers, path, raw):
        from knowledge_base import Workspace
        try:
            (header,) = headers.get_all("X-Qi-Scope", [])
            encoded, mac = header.split(".")
            if len(encoded) > 4096 or not re.fullmatch("[a-f0-9]{64}", mac):
                raise ValueError
            signed = (path + "\n" + encoded + "\n").encode("ascii") + raw
            if not hmac.compare_digest(mac, hmac.digest(self.host.key, signed, "sha256").hex()):
                raise ValueError
            data = json.loads(base64.b64decode(encoded, validate=True))
            workspace, session, version, stamp, nonce, ts = data
            now = time.time()
            if (not isinstance(data, list) or not isinstance(session, str) or not session.strip()
                    or type(version) is not int or version < 0 or type(ts) is not int or abs(now-ts) > 30
                    or not isinstance(nonce, str) or not re.fullmatch("[a-f0-9]{32}", nonce)
                    or not isinstance(stamp, str)):
                raise ValueError
            with self.lock:
                self.seen = {k: v for k, v in self.seen.items() if v >= now}
                if nonce in self.seen or len(self.seen) >= 4096:
                    raise ValueError
                self.seen[nonce] = ts + 30
            return Workspace(self.host.id, workspace), session, version, stamp
        except (ValueError, TypeError, RecursionError):
            raise PermissionError from None

    def read(self, headers, path, raw, query):
        workspace, session, version, stamp = self.verify(headers, path, raw)
        policy = self.kb.spaces
        revision, versions = policy.authorized(OWNER, workspace)
        key = json.dumps([workspace.workspace_id, session, version, revision]).encode()
        current = hmac.digest(self.boot, key, "sha256").hex()
        if query is None:
            return {"stamp": current}
        if not stamp.isascii() or not hmac.compare_digest(current, stamp):
            raise PermissionError
        hits = self.kb.search_workspace(OWNER, workspace, query)
        result = {"matches": [excerpt(row) for row in hits], "stamp": current}
        if policy.authorized(OWNER, workspace) != (revision, versions):
            raise PermissionError
        return result
