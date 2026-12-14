import asyncio
import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from bridge import Bridge, HEADER
from mock_moss import MockMoss
from reminders import (
    ReminderStore, ReminderService, ReminderScheduler,
    STATUS_RETRY, STATUS_SENT, STATUS_DELIVERED,
)

NOW = datetime(2026, 12, 10, 12, 0, tzinfo=timezone(timedelta(hours=8)))


class ReminderDeliveryTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = ReminderStore(Path(self.tmp.name) / "reminders.db")
        self.service = ReminderService(self.store, now_fn=lambda: NOW)
        self.device, self.cloud = [], []

        async def device(message):
            self.device.append(message)

        async def cloud(message):
            self.cloud.append(message)
            await self.mock.send(message)

        self.mock = MockMoss(auto_tone=False)
        self.bridge = Bridge(device, cloud, reminders=self.service)
        self.bridge.listening = True
        self.scheduler = ReminderScheduler(self.store, self.service, now_fn=lambda: NOW)
        self.scheduler.attach_bridge(self.bridge)
        self.sender = asyncio.create_task(self.bridge.sender())

    async def asyncTearDown(self):
        self.sender.cancel()
        await asyncio.gather(self.sender, return_exceptions=True)
        await self.mock.close()
        self.bridge.set_reminder_callback(None)
        self.store.close()
        self.tmp.cleanup()

    async def drain_moss(self):
        for _ in range(40):
            try:
                message = await asyncio.wait_for(self.mock.queue.get(), 0.1)
            except asyncio.TimeoutError:
                break
            await self.bridge.on_moss(message)
            await asyncio.sleep(0)

    async def test_commentary_reaches_moss_device_and_playback(self):
        reminder = self.service.create(
            "开会", (NOW + timedelta(minutes=1)).isoformat(), confirmed=True)
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        self.assertEqual(self.store.get(reminder.id).status, STATUS_SENT)
        self.assertEqual(len(self.mock.commentary_receipts), 1)
        request = self.mock.commentary_receipts[0]
        self.assertNotEqual(request["event_id"], reminder.event_id)
        self.assertEqual(request["action"], "response.create")
        self.assertIn("开会", request["response"]["speech"])
        self.assertFalse(request["response"]["interrupt"])

        await self.drain_moss()
        # The bridge deliberately sends at most `credits` frames before receipts;
        # acknowledge in waves until every QPCM frame has a device receipt.
        seen = set()
        for _ in range(60):
            pending = [m for m in self.device if isinstance(m, bytes)
                       and HEADER.unpack_from(m)[2] not in seen]
            if not pending:
                await asyncio.sleep(0.02)
                pending = [m for m in self.device if isinstance(m, bytes)
                           and HEADER.unpack_from(m)[2] not in seen]
                if not pending:
                    break
            for raw in pending:
                _, epoch, frame = HEADER.unpack_from(raw)
                seen.add(frame)
                samples = (len(raw) - HEADER.size) // 2
                await self.bridge.on_device(json.dumps({
                    "type": "playback.frame", "epoch": epoch, "frame": frame, "samples": samples}))
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.05)
        self.assertEqual(self.store.get(reminder.id).status, STATUS_DELIVERED)
        self.assertIsNotNone(self.store.get(reminder.id).delivered_at)

    async def test_unrelated_audio_and_late_attempt_cannot_confirm_retry(self):
        async def emit(action, run, **kwargs):
            await self.bridge.on_moss(json.dumps({"action": action, "data": {
                "run_id": run, "turn_id": run, **kwargs}}))

        reminder = self.service.create("开会", (NOW + timedelta(minutes=1)).isoformat(), confirmed=True)
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        first = self.bridge._reminder_attempt
        await self.scheduler.tick(NOW + timedelta(minutes=4))
        await self.scheduler.tick(NOW + timedelta(minutes=5))
        second = self.bridge._reminder_attempt
        self.assertTrue(second)
        self.assertNotEqual(first, second)
        for run, tag in (("chat", "ordinary"), ("old", first)):
            await emit("response.created", run, client_event_id=tag)
            await emit("response.audio.started", run)
            self.assertEqual(self.bridge._reminder_epochs, {})
            await emit("response.audio.done", run)
            self.assertEqual(self.store.get(reminder.id).status, STATUS_SENT)
        await emit("response.created", "new", client_event_id=second)
        await emit("response.audio.started", "new")
        await emit("response.audio.done", "new")
        self.assertEqual(self.store.get(reminder.id).status, STATUS_RETRY)

    async def test_empty_pcm_cannot_deliver(self):
        reminder = self.service.create("开会", (NOW + timedelta(minutes=1)).isoformat(), confirmed=True)
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        ids = {"run_id": "r", "turn_id": "t"}
        for action, data in [
            ("response.created", dict(ids, client_event_id=self.bridge._reminder_attempt)),
            ("response.audio.context", dict(ids, chunk_id="empty")),
        ]:
            await self.bridge.on_moss(json.dumps({"action": action, "data": data}))
        await self.bridge.on_moss(b"")
        await self.bridge.on_moss(json.dumps({"action": "response.audio.done", "data": ids}))
        await asyncio.sleep(0.01)
        frame, = self.bridge.inflight.values()
        await self.bridge.on_device(json.dumps(dict(type="playback.frame", epoch=frame.reply.epoch,
                                                    frame=frame.frame_id, samples=0)))
        self.assertEqual(self.store.get(reminder.id).status, STATUS_RETRY)

    async def test_reminder_tool_creates_pending_confirmation(self):
        due = (datetime.now().astimezone() + timedelta(minutes=1)).isoformat()
        await self.bridge.reminder_call(
            "call-1", 0, json.dumps({"intent": "create", "text": "开会", "due_at": due}))
        self.assertTrue(self.cloud)
        event = json.loads(self.cloud[-1])
        self.assertEqual(event["action"], "conversation.item.create")
        result = json.loads(event["item"]["output"])
        self.assertEqual(result["status"], "needs_confirmation")
        self.assertTrue(result["display"])
        self.assertTrue(self.service.confirm(result["id"]))
        self.assertEqual(self.store.get(result["id"]).status, "confirmed")

    async def test_user_speaking_keeps_reminder_pending(self):
        self.bridge.user_speaking = True
        reminder = self.service.create(
            "开会", (NOW + timedelta(minutes=1)).isoformat(), confirmed=True)
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        self.assertEqual(self.store.get(reminder.id).status, STATUS_RETRY)
        self.assertEqual(self.mock.commentary_receipts, [])

    async def test_device_playing_keeps_reminder_pending(self):
        self.bridge._reminder_waiting = "qi.reminder.inflight"
        reminder = self.service.create(
            "开会", (NOW + timedelta(minutes=1)).isoformat(), confirmed=True)
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        self.assertEqual(self.store.get(reminder.id).status, STATUS_RETRY)
        self.assertEqual(self.mock.commentary_receipts, [])

    async def test_device_offline_keeps_reminder_pending(self):
        self.scheduler.detach_bridge(self.bridge)
        self.scheduler.notifier = None
        reminder = self.service.create(
            "开会", (NOW + timedelta(minutes=1)).isoformat(), confirmed=True)
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        self.assertEqual(self.store.get(reminder.id).status, STATUS_RETRY)
        self.assertEqual(self.mock.commentary_receipts, [])

    async def test_interrupted_playback_retries(self):
        reminder = self.service.create(
            "开会", (NOW + timedelta(minutes=1)).isoformat(), confirmed=True)
        await self.scheduler.tick(NOW + timedelta(minutes=2))
        await self.drain_moss()
        # Interrupt before acknowledging the device frame.
        if self.bridge.replies:
            reply = next(iter(self.bridge.replies.values()))
            await self.bridge.on_moss(json.dumps({
                "action": "response.interrupted",
                "data": {"run_id": reply.run_id, "turn_id": reply.turn_id}}))
        await asyncio.sleep(0.05)
        self.assertEqual(self.store.get(reminder.id).status, STATUS_RETRY)


if __name__ == "__main__":
    unittest.main()
