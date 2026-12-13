"""Local review queue. Only a human review can promote a proposal to Qi Mem."""
from contextlib import closing
from hashlib import sha256
import json
import os
import re
import sqlite3
import unicodedata
from uuid import uuid4

from private_storage import private_file

STATES = {"completed": "完成", "failed": "失败", "cancelled": "取消"}
FIELDS = {"task_id", "status", "goal", "result", "user_contribution", "agent_contribution"}
SOURCE = "用户确认的工作经历"


class Conflict(Exception):
    pass


def digest(text):
    return sha256(text.encode("utf-8")).hexdigest()


def check_text(value, limit):
    if (not isinstance(value, str) or not 0 < len(value) <= limit or not value.strip()
            or not value.isprintable() or re.search(r"\x60|[{}]|://|[A-Za-z]:[\\/]|密码|密钥|验证码|Bearer\s", value, re.I)):
        raise ValueError("Invalid experience")
    return value.strip()


def validate_candidate(pairs, keys):
    if (len(keys) != 1 or not re.fullmatch(r"[!-~]{1,256}", keys[0]) or not isinstance(pairs, tuple)
            or len(pairs) != len(FIELDS) or set(dict(pairs)) != FIELDS):
        raise ValueError
    item = dict(pairs)
    if (not isinstance(item["task_id"], str) or not re.fullmatch(r"[\w.:-]{1,160}", item["task_id"])
            or not isinstance(item["status"], str) or item["status"] not in STATES):
        raise ValueError
    for name in ("goal", "result", "user_contribution", "agent_contribution"):
        if name.endswith("_contribution") and item[name] is None:
            continue
        check_text(item[name], 120)
    return item


def preview(item):
    parts = [f"目标：{item['goal']}", f"状态：{STATES[item['status']]}", f"结果：{item['result']}"]
    for name, label in (("user_contribution", "用户"), ("agent_contribution", "Agent")):
        if item[name]:
            parts.append(label + "：" + item[name])
    return "。".join(parts)


class ExperienceQueue:
    """One per locked archive. The row itself is the idempotency record."""
    def __init__(self, memory):
        if memory.analysis or memory.owner.closed:
            raise ValueError("Local memory required")
        self.memory = memory
        self.path = memory.store.with_name(memory.store.name + ".experiences.sqlite3")
        private_file(self.path, required=False)
        os.close(os.open(self.path, os.O_CREAT | os.O_RDWR, 0o600))
        with closing(self.connect()) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS proposals (
                request_hash TEXT PRIMARY KEY, payload_hash TEXT NOT NULL,
                id TEXT UNIQUE NOT NULL, topic TEXT NOT NULL, state TEXT NOT NULL,
                draft TEXT, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)""")
            db.execute("CREATE INDEX IF NOT EXISTS by_topic ON proposals(topic, state)")
            # A crash between archive replacement and queue commit must not cause a second prompt.
            for (identifier,) in db.execute("SELECT id FROM proposals WHERE draft IS NOT NULL").fetchall():
                if identifier in memory.system.memories:
                    self.finish(db, identifier, "confirmed")

    def connect(self):
        private_file(self.path)
        return sqlite3.connect(self.path, timeout=1)

    def submit(self, key, item):
        fingerprint = digest(json.dumps(item, sort_keys=True, separators=(",", ":")))
        topic = digest(re.sub(r"[\W_]+", "", unicodedata.normalize("NFKC", item["goal"]).casefold()))
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT payload_hash, id FROM proposals WHERE request_hash=?", (digest(key),)).fetchone()
            if row:
                if row[0] != fingerprint:
                    raise Conflict
                identifier = row[1]
            else:
                identifier = "experience-" + uuid4().hex
                # A rejection silences this goal until the user explicitly lifts it.
                muted = db.execute("SELECT 1 FROM proposals WHERE topic=? AND state='rejected'", (topic,)).fetchone()
                db.execute("""INSERT INTO proposals(request_hash,payload_hash,id,topic,state,draft)
                              VALUES(?,?,?,?,?,?)""", (digest(key), fingerprint, identifier, topic,
                              "suppressed" if muted else "pending", None if muted else preview(item)))
        return {"candidate_id": identifier, "status": "pending_confirmation"}

    def items(self, state="pending"):
        if state not in ("pending", "deferred", "rejected"):
            raise ValueError
        with closing(self.connect()) as db:
            return db.execute("SELECT id, draft, created FROM proposals WHERE state=? ORDER BY rowid", (state,)).fetchall()

    @staticmethod
    def finish(db, identifier, state):
        db.execute("UPDATE proposals SET state=?, draft=NULL WHERE id=?", (state, identifier))

    def decide(self, identifier, action, revision=None):
        with self.memory.lock, closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT state, draft, topic FROM proposals WHERE id=?", (identifier,)).fetchone()
            if not row:
                raise ValueError
            state, draft, topic = row
            if action == "unmute" and state == "rejected":
                db.execute("UPDATE proposals SET state='expired' WHERE topic=? AND state='rejected'", (topic,))
                return
            if state not in ("pending", "deferred"):
                raise ValueError
            if identifier in self.memory.system.memories:
                self.finish(db, identifier, "confirmed")
            elif action == "defer":
                db.execute("UPDATE proposals SET state='deferred' WHERE id=?", (identifier,))
            elif action == "reject":
                self.finish(db, identifier, "rejected")
                db.execute("UPDATE proposals SET state='suppressed',draft=NULL WHERE topic=? AND state IN ('pending','deferred')",
                           (topic,))
            elif action == "confirm":
                text = check_text(revision if revision is not None else draft, 512)
                self.memory.save_experience_locked(identifier, text)
                self.finish(db, identifier, "confirmed")
            else:
                raise ValueError
