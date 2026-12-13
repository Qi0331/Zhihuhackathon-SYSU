import argparse
import asyncio
from contextlib import closing
import json
import logging
import socket
import sqlite3
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path

from websockets.asyncio.client import connect

from reminders import ReminderService, ReminderStore
from server import run
from bridge import HEADER

logging.getLogger("websockets").setLevel(logging.CRITICAL)


class ReminderServerTests(unittest.IsolatedAsyncioTestCase):
    async def test_mock_server_speaks_due_reminder_without_user_speech(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as directory:
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            token_file = Path(directory) / "device-token.txt"
            db_path = Path(directory) / "reminders.db"
            args = argparse.Namespace(
                token_file=token_file, mock=True, instructions="测试", host="127.0.0.1",
                port=port, echo_control="auto", reminders=True, reminder_store=db_path)
            task = asyncio.create_task(run(args))
            try:
                async with asyncio.timeout(5):
                    while True:
                        try:
                            reader, writer = await asyncio.open_connection("127.0.0.1", port)
                            writer.close()
                            await writer.wait_closed()
                            break
                        except OSError:
                            await asyncio.sleep(0.03)
                token = token_file.read_text(encoding="ascii")
                async with connect(f"ws://127.0.0.1:{port}/device",
                                   additional_headers={"Authorization": "Bearer " + token},
                                   compression=None) as device:
                    await device.send(json.dumps({
                        "type": "hello", "version": 1, "input_rate": 16000,
                        "output_rate": 24000, "aec": False}))
                    hello = json.loads(await asyncio.wait_for(device.recv(), 2))
                    self.assertEqual(hello["type"], "hello")
                    await device.send(json.dumps({"type": "listen", "enabled": True}))

                    service = ReminderService(ReminderStore(db_path))
                    due = (datetime.now().astimezone() + timedelta(seconds=1)).isoformat()
                    reminder = service.create("开会", due, confirmed=True)
                    service.store.close()

                    seen_audio = False
                    seen_end = False
                    async with asyncio.timeout(8):
                        while not seen_end:
                            message = await device.recv()
                            if isinstance(message, bytes):
                                seen_audio = True
                                _, epoch, frame = HEADER.unpack_from(message)
                                samples = (len(message) - HEADER.size) // 2
                                await device.send(json.dumps({
                                    "type": "playback.frame", "epoch": epoch,
                                    "frame": frame, "samples": samples}))
                                continue
                            event = json.loads(message)
                            if event.get("type") == "audio.end":
                                seen_end = True
                    self.assertTrue(seen_audio, "device should receive reminder audio")
                    for _ in range(50):
                        with closing(sqlite3.connect(db_path)) as db:
                            status = db.execute(
                                "SELECT status FROM reminders WHERE id=?", (reminder.id,)).fetchone()[0]
                        if status == "delivered":
                            break
                        await asyncio.sleep(0.1)
                    self.assertEqual(status, "delivered")
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)


if __name__ == "__main__":
    unittest.main()
