"""Single-user active reminders for Qi.

This module is deliberately independent from Qi Mem's ROAM core and from the
DSH event stream. Reminders live in their own SQLite database; they are never
written into board.json and are not treated as long-term memories. A reminder
may query Qi Mem at delivery time only to add related context; the query result
never decides whether the reminder exists or when it fires.
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
import threading
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path
from typing import Callable, Optional, Protocol

REMINDER_TOOL = {
    "type": "function", "name": "personal_reminder",
    "description": (
        "创建、确认、查看或取消用户明确提出的个人提醒。创建前必须把解析后的日期、"
        "时间和时区复述给用户确认；首次创建不要带 confirmed，收到 needs_confirmation 且"
        "用户确认后，再调用 intent=confirm 带上返回的 reminder_id（或 create 且 confirmed=true，"
        "事项和时间必须与待确认记录完全一致）。提醒是独立业务数据，不写入长期记忆，"
        "也不能把自动识别的个人事实升级为提醒。"
    ),
    "parameters": {"type": "object", "properties": {
        "intent": {"type": "string", "enum": ["create", "confirm", "list", "cancel"]},
        "text": {"type": "string", "description": "提醒事项原文"},
        "due_at": {"type": "string", "description": "ISO 8601 日期时间，必须带时区偏移，例如 2026-12-11T09:00:00+08:00"},
        "timezone": {"type": "string", "description": "可选，仅用于展示的时区名称或偏移"},
        "reminder_id": {"type": "string", "description": "确认或取消时的提醒 ID"},
        "confirmed": {"type": "boolean",
                      "description": "仅当已存在同事项同时间的待确认提醒、且用户已明确确认日期时间事项时置 true"},
    }, "required": ["intent"], "additionalProperties": False},
}

STATUS_PENDING = "pending_confirmation"
STATUS_CONFIRMED = "confirmed"
STATUS_RETRY = "retry"
STATUS_SENDING = "sending"
STATUS_SENT = "sent"
STATUS_DELIVERED = "delivered"
STATUS_CANCELLED = "cancelled"
STATUS_FAILED = "failed"
ACTIVE_STATUSES = (STATUS_PENDING, STATUS_CONFIRMED, STATUS_RETRY, STATUS_SENDING, STATUS_SENT)
MAX_TEXT = 500
MAX_ATTEMPTS = 3
BUSY_RETRY_SECONDS = 5
OFFLINE_RETRY_SECONDS = 30


def local_now() -> datetime:
    return datetime.now().astimezone()


def normalize_due_at(value: str) -> datetime:
    if not isinstance(value, str) or not value.strip():
        raise ValueError("需要具体日期和时间")
    try:
        due = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError("日期时间格式应为 ISO 8601") from exc
    if due.tzinfo is None or due.utcoffset() is None:
        raise ValueError("日期时间必须包含时区偏移")
    return due


def format_offset(due: datetime) -> str:
    offset = due.utcoffset() or timedelta(0)
    total = int(offset.total_seconds())
    sign = "+" if total >= 0 else "-"
    total = abs(total)
    return f"UTC{sign}{total // 3600:02d}:{total % 3600 // 60:02d}"


def format_confirmation(due: datetime) -> str:
    return f"{due.year}年{due.month}月{due.day}日 {due.hour:02d}:{due.minute:02d}（{format_offset(due)}）"


def _iso(value: datetime) -> str:
    return value.isoformat()


@dataclass
class Reminder:
    id: str
    text: str
    due_at: str
    timezone: str
    status: str
    created_at: str
    confirmed_at: Optional[str]
    attempt_count: int
    next_attempt_at: Optional[str]
    last_error: Optional[str]
    memory_context: Optional[str]
    event_id: str
    delivered_at: Optional[str]


def _row(row: sqlite3.Row) -> Reminder:
    return Reminder(
        id=row["id"], text=row["text"], due_at=row["due_at"], timezone=row["timezone"],
        status=row["status"], created_at=row["created_at"], confirmed_at=row["confirmed_at"],
        attempt_count=row["attempt_count"], next_attempt_at=row["next_attempt_at"],
        last_error=row["last_error"], memory_context=row["memory_context"],
        event_id=row["event_id"], delivered_at=row["delivered_at"])


class ReminderStore:
    """SQLite-backed single-user reminder store (separate from board.json)."""

    def __init__(self, path: Path | str):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._db = sqlite3.connect(str(self.path), check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.execute("""CREATE TABLE IF NOT EXISTS reminders(
            id TEXT PRIMARY KEY,
            text TEXT NOT NULL,
            due_at TEXT NOT NULL,
            due_epoch REAL NOT NULL,
            timezone TEXT NOT NULL,
            status TEXT NOT NULL,
            created_at TEXT NOT NULL,
            confirmed_at TEXT,
            attempt_count INTEGER NOT NULL DEFAULT 0,
            next_attempt_at TEXT,
            next_attempt_epoch REAL,
            last_error TEXT,
            memory_context TEXT,
            event_id TEXT NOT NULL UNIQUE,
            sent_at TEXT,
            sent_epoch REAL,
            delivered_at TEXT)""")
        self._db.execute("CREATE INDEX IF NOT EXISTS reminders_due ON reminders(status, due_epoch)")
        self._db.commit()
        self.recover()

    def close(self) -> None:
        with self._lock:
            self._db.close()

    def recover(self) -> None:
        """A crash while sending is retried; sent reminders wait for their receipt."""
        now = local_now().timestamp()
        with self._lock, self._db:
            self._db.execute(
                "UPDATE reminders SET status=?, last_error=?, next_attempt_epoch=? WHERE status=?",
                (STATUS_RETRY, "网关重启，等待重试", now, STATUS_SENDING))

    def create(self, text: str, due_at: str, *, confirmed: bool,
               now: datetime | None = None, timezone_name: str = "") -> Reminder:
        now = now or local_now()
        due = normalize_due_at(due_at)
        text = (text or "").strip()
        if not text:
            raise ValueError("提醒事项不能为空")
        if len(text) > MAX_TEXT:
            raise ValueError("提醒事项过长")
        if due <= now:
            raise ValueError("提醒时间必须晚于当前时间")
        rid = uuid.uuid4().hex[:12]
        event_id = "qi.reminder." + rid
        tz = timezone_name.strip() or format_offset(due)
        status = STATUS_CONFIRMED if confirmed else STATUS_PENDING
        with self._lock, self._db:
            self._db.execute(
                """INSERT INTO reminders(id,text,due_at,due_epoch,timezone,status,created_at,
                   confirmed_at,event_id) VALUES(?,?,?,?,?,?,?,?,?)""",
                (rid, text, _iso(due), due.timestamp(), tz, status, _iso(now),
                 _iso(now) if confirmed else None, event_id))
        return self.get(rid)  # type: ignore[return-value]

    def get(self, reminder_id: str) -> Optional[Reminder]:
        with self._lock:
            row = self._db.execute("SELECT * FROM reminders WHERE id=?", (reminder_id,)).fetchone()
        return _row(row) if row else None

    def by_event(self, event_id: str) -> Optional[Reminder]:
        with self._lock:
            row = self._db.execute("SELECT * FROM reminders WHERE event_id=?", (event_id,)).fetchone()
        return _row(row) if row else None

    def find_pending(self, text: str, due_at: str) -> Optional[Reminder]:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM reminders WHERE status=? AND text=? AND due_at=? ORDER BY created_at DESC LIMIT 1",
                (STATUS_PENDING, text, due_at)).fetchone()
        return _row(row) if row else None

    def list(self, statuses: tuple[str, ...] | None = None) -> list[Reminder]:
        with self._lock:
            if statuses:
                marks = ",".join("?" for _ in statuses)
                rows = self._db.execute(
                    f"SELECT * FROM reminders WHERE status IN ({marks}) ORDER BY due_epoch", statuses).fetchall()
            else:
                rows = self._db.execute("SELECT * FROM reminders ORDER BY due_epoch").fetchall()
        return [_row(row) for row in rows]

    def claim_due(self, now: datetime) -> Optional[Reminder]:
        with self._lock, self._db:
            row = self._db.execute(
                """SELECT * FROM reminders WHERE status IN (?,?)
                   AND due_epoch<=? AND (next_attempt_epoch IS NULL OR next_attempt_epoch<=?)
                   ORDER BY due_epoch LIMIT 1""",
                (STATUS_CONFIRMED, STATUS_RETRY, now.timestamp(), now.timestamp())).fetchone()
            if not row:
                return None
            changed = self._db.execute(
                "UPDATE reminders SET status=? WHERE id=? AND status IN (?,?)",
                (STATUS_SENDING, row["id"], STATUS_CONFIRMED, STATUS_RETRY))
            if changed.rowcount != 1:
                return None
            row = self._db.execute("SELECT * FROM reminders WHERE id=?", (row["id"],)).fetchone()
        return _row(row)

    def claim_sent_timeout(self, now: datetime, grace_seconds: int) -> Optional[Reminder]:
        cutoff = now.timestamp() - grace_seconds
        with self._lock, self._db:
            row = self._db.execute(
                "SELECT * FROM reminders WHERE status=? AND sent_epoch IS NOT NULL AND sent_epoch<=? ORDER BY sent_epoch LIMIT 1",
                (STATUS_SENT, cutoff)).fetchone()
            if not row:
                return None
            self._db.execute(
                "UPDATE reminders SET status=?, next_attempt_epoch=?, last_error=? WHERE id=? AND status=?",
                (STATUS_RETRY, now.timestamp(), "播放回执超时", row["id"], STATUS_SENT))
            row = self._db.execute("SELECT * FROM reminders WHERE id=?", (row["id"],)).fetchone()
        return _row(row)

    def mark_confirmed(self, reminder_id: str, now: datetime | None = None) -> bool:
        now = now or local_now()
        with self._lock, self._db:
            result = self._db.execute(
                "UPDATE reminders SET status=?, confirmed_at=? WHERE id=? AND status=?",
                (STATUS_CONFIRMED, _iso(now), reminder_id, STATUS_PENDING))
        return result.rowcount == 1

    def mark_cancelled(self, reminder_id: str) -> bool:
        with self._lock, self._db:
            marks = ",".join("?" for _ in (STATUS_PENDING, STATUS_CONFIRMED, STATUS_RETRY))
            result = self._db.execute(
                f"UPDATE reminders SET status=? WHERE id=? AND status IN ({marks})",
                (STATUS_CANCELLED, reminder_id, STATUS_PENDING, STATUS_CONFIRMED, STATUS_RETRY))
        return result.rowcount == 1

    def mark_sent(self, reminder_id: str, context: list[str], now: datetime) -> None:
        """Record that MOSS accepted the commentary append.

        If the device playback receipt landed first, retain delivered while
        still recording the MOSS send timestamp and memory context.
        """
        with self._lock, self._db:
            self._db.execute(
                "UPDATE reminders SET status=CASE WHEN status=? THEN ? ELSE status END, "
                "sent_at=?, sent_epoch=?, memory_context=? "
                "WHERE id=? AND status IN (?,?)",
                (STATUS_SENDING, STATUS_SENT, _iso(now), now.timestamp(),
                 json.dumps(context, ensure_ascii=False) if context else None,
                  reminder_id, STATUS_SENDING, STATUS_DELIVERED))

    def mark_delivered(self, reminder_id: str, now: datetime) -> bool:
        with self._lock, self._db:
            changed = self._db.execute(
                "UPDATE reminders SET status=?, delivered_at=? WHERE id=? AND status IN (?,?)",
                (STATUS_DELIVERED, _iso(now), reminder_id, STATUS_SENT, STATUS_SENDING))
        return changed.rowcount == 1

    def mark_delivered_by_event(self, event_id: str, now: datetime | None = None) -> bool:
        now = now or local_now()
        reminder = self.by_event(event_id)
        if not reminder:
            return False
        return self.mark_delivered(reminder.id, now)

    def mark_waiting(self, reminder_id: str, reason: str, delay_seconds: int,
                     now: datetime) -> None:
        """Keep a due reminder pending while device/voice is unavailable.

        Offline/busy waits do not consume the bounded send retry budget.
        """
        with self._lock, self._db:
            self._db.execute(
                """UPDATE reminders SET status=?, last_error=?, next_attempt_at=?,
                   next_attempt_epoch=? WHERE id=? AND status=?""",
                (STATUS_RETRY, reason[:300], _iso(now + timedelta(seconds=delay_seconds)),
                 (now + timedelta(seconds=delay_seconds)).timestamp(), reminder_id, STATUS_SENDING))

    def mark_retry(self, reminder_id: str, reason: str, delay_seconds: int, now: datetime,
                   max_attempts: int = MAX_ATTEMPTS) -> None:
        with self._lock, self._db:
            reminder = self.get(reminder_id)
            if not reminder or reminder.status not in (STATUS_SENDING, STATUS_SENT):
                return
            attempts = reminder.attempt_count + 1
            status = STATUS_FAILED if attempts >= max_attempts else STATUS_RETRY
            self._db.execute(
                """UPDATE reminders SET status=?, attempt_count=?, last_error=?,
                   next_attempt_at=?, next_attempt_epoch=? WHERE id=? AND status IN (?,?)""",
                (status, attempts, reason[:300], _iso(now + timedelta(seconds=delay_seconds)),
                 (now + timedelta(seconds=delay_seconds)).timestamp(), reminder_id,
                 STATUS_SENDING, STATUS_SENT))

    def mark_retry_by_event(self, event_id: str, reason: str, delay_seconds: int,
                            now: datetime | None = None) -> bool:
        now = now or local_now()
        reminder = self.by_event(event_id)
        if not reminder:
            return False
        self.mark_retry(reminder.id, reason, delay_seconds, now)
        return True


class NotifierResult:
    def __init__(self, sent: bool, reason: str = ""):
        self.sent = sent
        self.reason = reason


class ReminderNotifier(Protocol):
    async def send(self, event_id: str, text: str) -> NotifierResult: ...


class MemoryLookup(Protocol):
    def lookup(self, text: str) -> list[str]: ...


class PersonalMemoryLookup:
    """Small adapter over the existing PersonalMemory query path (no ROAM edits)."""

    def __init__(self, memory):
        self.memory = memory

    def lookup(self, text: str) -> list[str]:
        try:
            from personal_memory import recall_terms
            topics = recall_terms(text)
            matches: list[str] = []
            for topic in topics[:3]:
                result = self.memory.execute(("recall", topic))
                for item in result.get("matches", []):
                    value = str(item.get("text", "")).strip()
                    if value and value not in matches:
                        matches.append(value)
            return matches[:3]
        except Exception:
            # Memory is optional enrichment. A failed lookup must never block delivery.
            return []


class ReminderService:
    def __init__(self, store: ReminderStore, now_fn: Callable[[], datetime] = local_now):
        self.store = store
        self.now_fn = now_fn

    def create(self, text: str, due_at: str, *, confirmed: bool = False,
               timezone_name: str = "") -> Reminder:
        return self.store.create(text, due_at, confirmed=confirmed,
                                 now=self.now_fn(), timezone_name=timezone_name)

    def confirm(self, reminder_id: str) -> bool:
        return self.store.mark_confirmed(reminder_id, self.now_fn())

    def cancel(self, reminder_id: str) -> bool:
        return self.store.mark_cancelled(reminder_id)

    def list(self) -> list[Reminder]:
        return self.store.list(ACTIVE_STATUSES)

    @staticmethod
    def view(reminder: Reminder) -> dict:
        due = datetime.fromisoformat(reminder.due_at)
        return {"id": reminder.id, "text": reminder.text, "due_at": reminder.due_at,
                "timezone": reminder.timezone, "display": format_confirmation(due),
                "status": reminder.status, "attempt_count": reminder.attempt_count}

    def handle(self, args: dict, now: datetime | None = None) -> dict:
        intent = args.get("intent")
        if intent == "create":
            due_raw = args.get("due_at")
            text = str(args.get("text", "")).strip()
            if not due_raw:
                return {"status": "error", "message": "需要具体日期和时间，例如 2026-12-11T09:00:00+08:00"}
            try:
                due = normalize_due_at(str(due_raw))
            except ValueError as exc:
                return {"status": "error", "message": str(exc)}
            current = now or self.now_fn()
            if due <= current:
                return {"status": "error", "message": "提醒时间必须晚于当前时间"}
            if not text:
                return {"status": "error", "message": "需要提醒事项"}
            confirmed = bool(args.get("confirmed"))
            pending = self.store.find_pending(text, due.isoformat())
            if not confirmed:
                reminder = pending or self.store.create(
                    text, due.isoformat(), confirmed=False, now=current,
                    timezone_name=str(args.get("timezone", "")))
                return {**self.view(reminder), "status": "needs_confirmation",
                        "message": "请先向用户复述日期、时间和时区，确认后再调用 create(confirmed=true) 或 confirm"}
            # confirmed=true 只能确认一条已存在的待确认记录，绝不允许绕过
            # needs_confirmation 环节直接创建并进入调度。
            if not pending:
                return {"status": "error",
                        "message": "没有匹配的待确认提醒；请先以 create(confirmed=false) 创建并把日期、"
                                   "时间和时区复述给用户，确认后再用 confirm(reminder_id) 或 create(confirmed=true)"}
            self.store.mark_confirmed(pending.id, current)
            reminder = self.store.get(pending.id)
            return {**self.view(reminder), "status": "created"}
        if intent == "confirm":
            reminder_id = str(args.get("reminder_id", "")).strip()
            if not reminder_id:
                return {"status": "error", "message": "需要 reminder_id"}
            if not self.confirm(reminder_id):
                return {"status": "error", "message": "没有待确认的提醒"}
            return {"status": "confirmed", "id": reminder_id}
        if intent == "cancel":
            reminder_id = str(args.get("reminder_id", "")).strip()
            if not reminder_id:
                return {"status": "error", "message": "需要 reminder_id"}
            if not self.cancel(reminder_id):
                return {"status": "error", "message": "提醒不存在或已开始播报，无法取消"}
            return {"status": "cancelled", "id": reminder_id}
        if intent == "list":
            return {"status": "ok", "items": [self.view(item) for item in self.list()]}
        return {"status": "error", "message": "未知提醒操作"}


class BridgeNotifier:
    def __init__(self, bridge_getter: Callable[[], object | None]):
        self._get = bridge_getter

    async def send(self, event_id: str, text: str) -> NotifierResult:
        bridge = self._get()
        if bridge is None:
            return NotifierResult(False, "offline")
        return await bridge.speak_commentary(event_id, text)


class ReminderScheduler:
    def __init__(self, store: ReminderStore, service: ReminderService,
                 notifier: ReminderNotifier | None = None,
                 memory: MemoryLookup | None = None,
                 now_fn: Callable[[], datetime] = local_now,
                 sent_grace_seconds: int = 60):
        self.store = store
        self.service = service
        self.notifier = notifier
        self.memory = memory
        self.now_fn = now_fn
        self.sent_grace_seconds = sent_grace_seconds
        self._bridge = None

    def attach_bridge(self, bridge) -> None:
        self._bridge = bridge
        bridge.set_reminder_callback(self._on_reminder_event)
        if self.notifier is None:
            self.notifier = BridgeNotifier(lambda: self._bridge)

    def detach_bridge(self, bridge) -> None:
        if self._bridge is bridge:
            self._bridge = None
        if hasattr(bridge, "clear_reminder_waiting"):
            bridge.clear_reminder_waiting()
        bridge.set_reminder_callback(None)

    async def tick(self, now: datetime | None = None) -> str | None:
        now = now or self.now_fn()
        timed_out = self.store.claim_sent_timeout(now, self.sent_grace_seconds)
        if timed_out:
            bridge = self._bridge
            if bridge is not None and hasattr(bridge, "clear_reminder_waiting"):
                bridge.clear_reminder_waiting(timed_out.event_id)
            return timed_out.id
        reminder = self.store.claim_due(now)
        if not reminder:
            return None
        context: list[str] = []
        if self.memory is not None:
            try:
                context = await asyncio.to_thread(self.memory.lookup, reminder.text)
            except Exception:
                context = []
        text = reminder.text
        if context:
            text = text + "。相关记忆：" + "；".join(context[:3])
        if self.notifier is None:
            self.store.mark_waiting(reminder.id, "设备或语音未连接", OFFLINE_RETRY_SECONDS, now)
            return reminder.id
        try:
            result = await self.notifier.send(reminder.event_id, text)
        except Exception:
            result = NotifierResult(False, "error")
        if result.sent:
            self.store.mark_sent(reminder.id, context, now)
        elif result.reason in ("offline", "busy"):
            delay = BUSY_RETRY_SECONDS if result.reason == "busy" else OFFLINE_RETRY_SECONDS
            self.store.mark_waiting(reminder.id, result.reason, delay, now)
        else:
            self.store.mark_retry(reminder.id, result.reason or "发送失败", OFFLINE_RETRY_SECONDS, now)
        return reminder.id

    async def _on_reminder_event(self, event_id: str, status: str) -> None:
        if status == "delivered":
            self.store.mark_delivered_by_event(event_id, self.now_fn())
        elif status == "failed":
            self.store.mark_retry_by_event(event_id, "播报被中断", BUSY_RETRY_SECONDS, self.now_fn())

    async def run(self, interval: float = 1.0) -> None:
        while True:
            try:
                await self.tick()
            except Exception:
                pass
            await asyncio.sleep(interval)
