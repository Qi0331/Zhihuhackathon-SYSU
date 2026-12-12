import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from reminders import (
    ReminderStore, ReminderService, ReminderScheduler, NotifierResult,
    STATUS_PENDING, STATUS_CONFIRMED, STATUS_SENT, STATUS_DELIVERED,
    STATUS_RETRY, STATUS_FAILED, STATUS_SENDING,
)

NOW = datetime(2026, 12, 10, 12, 0, tzinfo=timezone(timedelta(hours=8)))


class FakeNotifier:
    def __init__(self, results=None):
        self.results = list(results or [])
        self.sent = []

    async def send(self, event_id, text):
        self.sent.append((event_id, text))
        if self.results:
            return self.results.pop(0)
        return NotifierResult(True, "sent")


class RacingNotifier:
    """Device playback receipt lands before the send call returns (sending -> delivered -> sent)."""

    def __init__(self, store):
        self.store = store
        self.sent = []

    async def send(self, event_id, text):
        self.sent.append((event_id, text))
        self.store.mark_delivered_by_event(event_id)
        return NotifierResult(True, "sent")


class FakeMemory:
    def __init__(self, values=None):
        self.values = list(values or [])
        self.calls = []

    def lookup(self, text):
        self.calls.append(text)
        return self.values


class ReminderTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "reminders.db"
        self.store = ReminderStore(self.path)
        self.service = ReminderService(self.store, now_fn=lambda: NOW)
        self.notifier = FakeNotifier()
        self.memory = FakeMemory()
        self.scheduler = ReminderScheduler(self.store, self.service, self.notifier,
                                           self.memory, now_fn=lambda: NOW)

    def tearDown(self):
        self.store.close()
        self.tmp.cleanup()

    def due(self, minutes=1):
        return (NOW + timedelta(minutes=minutes)).isoformat()

    async def test_create_requires_confirmation(self):
        reminder = self.service.create("开会", self.due(), confirmed=False)
        self.assertEqual(reminder.status, STATUS_PENDING)
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        self.assertEqual(self.notifier.sent, [])
        self.assertEqual(self.store.get(reminder.id).status, STATUS_PENDING)

    async def test_needs_confirmation_response_contains_time_and_zone(self):
        result = self.service.handle({"intent": "create", "text": "开会", "due_at": self.due()},
                                     now=NOW)
        self.assertEqual(result["status"], "needs_confirmation")
        self.assertIn("2026年12月10日 12:01", result["display"])
        self.assertEqual(result["timezone"], "UTC+08:00")
        self.assertTrue(result["id"])
        self.assertEqual(self.store.get(result["id"]).status, STATUS_PENDING)

    async def test_handle_confirm_enables_existing_pending(self):
        created = self.service.handle({"intent": "create", "text": "开会", "due_at": self.due()},
                                      now=NOW)
        confirmed = self.service.handle({"intent": "confirm", "reminder_id": created["id"]}, now=NOW)
        self.assertEqual(confirmed["status"], "confirmed")
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        self.assertEqual(len(self.notifier.sent), 1)
        self.assertEqual(self.store.get(created["id"]).status, STATUS_SENT)

    async def test_confirmed_create_without_pending_is_rejected(self):
        result = self.service.handle({"intent": "create", "text": "开会", "due_at": self.due(),
                                      "confirmed": True}, now=NOW)
        self.assertEqual(result["status"], "error")
        self.assertEqual(self.store.list(), [])
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        self.assertEqual(self.notifier.sent, [])

    async def test_confirmed_create_must_match_pending_record(self):
        pending = self.service.handle({"intent": "create", "text": "开会", "due_at": self.due()},
                                      now=NOW)
        result = self.service.handle({"intent": "create", "text": "买咖啡", "due_at": self.due(),
                                      "confirmed": True}, now=NOW)
        self.assertEqual(result["status"], "error")
        self.assertEqual(self.store.get(pending["id"]).status, STATUS_PENDING)
        self.assertEqual(len(self.store.list()), 1)

    async def test_confirmed_create_returns_created_status(self):
        created = self.service.handle({"intent": "create", "text": "开会", "due_at": self.due()},
                                      now=NOW)
        self.assertEqual(created["status"], "needs_confirmation")
        result = self.service.handle({"intent": "create", "text": "开会", "due_at": self.due(),
                                      "confirmed": True}, now=NOW)
        self.assertEqual(result["status"], "created")
        self.assertEqual(result["id"], created["id"])
        self.assertEqual(self.store.get(created["id"]).status, STATUS_CONFIRMED)
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        self.assertEqual(len(self.notifier.sent), 1)
        self.assertEqual(self.store.get(created["id"]).status, STATUS_SENT)

    async def test_mark_sent_does_not_downgrade_delivered(self):
        reminder = self.service.create("开会", self.due(), confirmed=True)
        claimed = self.store.claim_due(NOW + timedelta(minutes=2))
        self.assertIsNotNone(claimed)
        self.assertEqual(claimed.status, STATUS_SENDING)
        # 设备播放回执先到，发送调用随后才返回
        self.store.mark_delivered(reminder.id, NOW + timedelta(minutes=2))
        self.store.mark_sent(reminder.id, ["相关记忆"], NOW + timedelta(minutes=2))
        current = self.store.get(reminder.id)
        self.assertEqual(current.status, STATUS_DELIVERED)
        self.assertIsNotNone(current.delivered_at)
        # 宽限期检查不得把已播放的提醒拉回重试
        await self.scheduler.tick(NOW + timedelta(minutes=4))
        self.assertEqual(self.notifier.sent, [])
        self.assertEqual(self.store.get(reminder.id).status, STATUS_DELIVERED)

    async def test_late_error_does_not_retry_delivered_reminder(self):
        reminder = self.service.create("开会", self.due(), confirmed=True)
        self.store.claim_due(NOW + timedelta(minutes=2))
        self.assertTrue(self.store.mark_delivered_by_event(reminder.event_id, NOW + timedelta(minutes=2)))
        self.store.mark_waiting(reminder.id, "busy", 5, NOW + timedelta(minutes=2))
        self.store.mark_retry(reminder.id, "late error", 30, NOW + timedelta(minutes=2))
        current = self.store.get(reminder.id)
        self.assertEqual(current.status, STATUS_DELIVERED)
        self.assertEqual(current.attempt_count, 0)

    async def test_receipt_before_send_return_is_not_downgraded(self):
        self.scheduler.notifier = RacingNotifier(self.store)
        reminder = self.service.create("开会", self.due(), confirmed=True)
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        current = self.store.get(reminder.id)
        self.assertEqual(current.status, STATUS_DELIVERED)
        self.assertIsNotNone(current.delivered_at)
        self.assertEqual(len(self.scheduler.notifier.sent), 1)
        await self.scheduler.tick(NOW + timedelta(minutes=3))
        await self.scheduler.tick(NOW + timedelta(minutes=4, seconds=30))
        self.assertEqual(len(self.scheduler.notifier.sent), 1)
        self.assertEqual(self.store.get(reminder.id).status, STATUS_DELIVERED)

    async def test_confirm_and_fire_only_once(self):
        reminder = self.service.create("开会", self.due(), confirmed=False)
        self.assertTrue(self.service.confirm(reminder.id))
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        self.assertEqual(len(self.notifier.sent), 1)
        self.assertEqual(self.store.get(reminder.id).status, STATUS_SENT)
        await self.scheduler.tick(NOW + timedelta(minutes=3))
        self.assertEqual(len(self.notifier.sent), 1)

    async def test_cancel_prevents_delivery(self):
        reminder = self.service.create("开会", self.due(), confirmed=True)
        self.assertTrue(self.service.cancel(reminder.id))
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        self.assertEqual(self.notifier.sent, [])
        self.assertEqual(self.store.get(reminder.id).status, "cancelled")

    async def test_cancel_rejects_started_reminder(self):
        reminder = self.service.create("开会", self.due(), confirmed=True)
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        self.assertFalse(self.service.cancel(reminder.id))

    async def test_restart_does_not_redeliver(self):
        reminder = self.service.create("开会", self.due(), confirmed=True)
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        self.store.mark_delivered(reminder.id, NOW + timedelta(minutes=2))
        self.store.close()
        self.store = ReminderStore(self.path)
        service = ReminderService(self.store, now_fn=lambda: NOW + timedelta(minutes=3))
        notifier = FakeNotifier()
        scheduler = ReminderScheduler(self.store, service, notifier, now_fn=lambda: NOW + timedelta(minutes=3))
        await scheduler.tick(NOW + timedelta(minutes=3))
        self.assertEqual(notifier.sent, [])
        self.assertEqual(self.store.get(reminder.id).status, STATUS_DELIVERED)

    async def test_restart_recovers_unsent_confirmed(self):
        reminder = self.service.create("开会", self.due(), confirmed=True)
        self.store.close()
        self.store = ReminderStore(self.path)
        service = ReminderService(self.store, now_fn=lambda: NOW + timedelta(minutes=2))
        notifier = FakeNotifier()
        scheduler = ReminderScheduler(self.store, service, notifier, now_fn=lambda: NOW + timedelta(minutes=2))
        await scheduler.tick(NOW + timedelta(minutes=2))
        self.assertEqual(len(notifier.sent), 1)
        self.assertEqual(self.store.get(reminder.id).status, STATUS_SENT)

    async def test_busy_retries_without_duplicate(self):
        self.notifier = FakeNotifier([NotifierResult(False, "busy"), NotifierResult(True, "sent")])
        self.scheduler.notifier = self.notifier
        reminder = self.service.create("开会", self.due(), confirmed=True)
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        self.assertEqual(self.store.get(reminder.id).status, STATUS_RETRY)
        self.assertEqual(len(self.notifier.sent), 1)
        await self.scheduler.tick(NOW + timedelta(minutes=2, seconds=2))
        self.assertEqual(len(self.notifier.sent), 1)
        await self.scheduler.tick(NOW + timedelta(minutes=2, seconds=6))
        self.assertEqual(len(self.notifier.sent), 2)
        self.assertEqual(self.store.get(reminder.id).status, STATUS_SENT)

    async def test_offline_waits_and_keeps_pending(self):
        self.scheduler.notifier = None
        reminder = self.service.create("开会", self.due(), confirmed=True)
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        self.assertEqual(self.store.get(reminder.id).status, STATUS_RETRY)
        self.assertIsNone(self.store.get(reminder.id).delivered_at)

    async def test_offline_wait_does_not_exhaust_attempts(self):
        self.scheduler.notifier = None
        reminder = self.service.create("开会", self.due(), confirmed=True)
        for minutes in (2, 32, 62, 92):
            await self.scheduler.tick(NOW + timedelta(minutes=minutes))
        current = self.store.get(reminder.id)
        self.assertEqual(current.status, STATUS_RETRY)
        self.assertEqual(current.attempt_count, 0)

    async def test_memory_empty_still_delivers_original_text(self):
        self.memory.values = []
        reminder = self.service.create("开会", self.due(), confirmed=True)
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        self.assertEqual(len(self.notifier.sent), 1)
        self.assertEqual(self.notifier.sent[0][1], "开会")
        self.assertEqual(self.store.get(reminder.id).memory_context, None)

    async def test_memory_context_is_only_enrichment(self):
        self.memory.values = ["喜欢乌龙茶"]
        reminder = self.service.create("开会", self.due(), confirmed=True)
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        text = self.notifier.sent[0][1]
        self.assertTrue(text.startswith("开会"))
        self.assertIn("喜欢乌龙茶", text)
        self.assertEqual(self.store.get(reminder.id).memory_context, '["喜欢乌龙茶"]')

    async def test_sent_timeout_retries(self):
        reminder = self.service.create("开会", self.due(), confirmed=True)
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        self.assertEqual(self.store.get(reminder.id).status, STATUS_SENT)
        await self.scheduler.tick(NOW + timedelta(minutes=3, seconds=3))
        self.assertEqual(self.store.get(reminder.id).status, STATUS_RETRY)
        await self.scheduler.tick(NOW + timedelta(minutes=3, seconds=4))
        self.assertEqual(len(self.notifier.sent), 2)

    async def test_failure_after_max_attempts(self):
        self.notifier = FakeNotifier([NotifierResult(False, "error")] * 3)
        self.scheduler.notifier = self.notifier
        reminder = self.service.create("开会", self.due(), confirmed=True)
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        await self.scheduler.tick(NOW + timedelta(minutes=32))
        await self.scheduler.tick(NOW + timedelta(minutes=62))
        self.assertEqual(self.store.get(reminder.id).status, STATUS_FAILED)
        self.assertEqual(self.store.get(reminder.id).attempt_count, 3)

    async def test_list_active_reminders(self):
        first = self.service.create("开会", self.due(1), confirmed=True)
        second = self.service.create("拿快递", self.due(2), confirmed=False)
        items = self.service.handle({"intent": "list"}, now=NOW)["items"]
        self.assertEqual({item["id"] for item in items}, {first.id, second.id})
        self.assertEqual({item["status"] for item in items}, {STATUS_CONFIRMED, STATUS_PENDING})


if __name__ == "__main__":
    unittest.main()
