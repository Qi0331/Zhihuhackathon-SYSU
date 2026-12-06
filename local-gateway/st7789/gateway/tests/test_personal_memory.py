import asyncio
import json
import os
from pathlib import Path
import tempfile
import unittest

from bridge import Bridge
from personal_memory import PersonalMemory, command


class MemoryCommands(unittest.TestCase):
    def test_explicit_commands(self):
        self.assertEqual(command("小七，请记住，我喜欢乌龙茶。"), ("save", "我喜欢乌龙茶"))
        self.assertEqual(command("把记忆我喜欢乌龙茶改成我喜欢红茶"), ("correct", "我喜欢乌龙茶", "我喜欢红茶"))
        for text in ("我喜欢乌龙茶", "不用记住密码", "查记忆。", ""):
            self.assertIsNone(command(text))


class VoiceMemory(unittest.IsolatedAsyncioTestCase):
    async def test_final_command_persists_without_model_tool(self):
        if not os.environ.get("QI_MEM_ROOT"):
            self.skipTest("requires installed Qi Mem")
        sent = []
        async def send(message):
            sent.append(json.loads(message))
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "board.json"
            root = Path(os.environ["QI_MEM_ROOT"])
            memory = PersonalMemory(root, path)
            try:
                bridge = Bridge(send, send, memory=memory)
                bridge.listening = True
                for action in ("input.speech.started", "input.transcript.updated", "input.transcript.done",
                               "input.transcript.done"):
                    await bridge.on_moss(json.dumps({"action": action, "data": {"text": "记住我喜欢乌龙茶"}}))
                    if action == "input.transcript.updated":
                        self.assertFalse(path.exists())
                await asyncio.gather(*bridge.memory_tasks)
                self.assertEqual(sum(item.get("text") == "本地记忆：已保存" for item in sent), 1)
            finally:
                memory.owner.close()
            reopened = PersonalMemory(root, path)
            try:
                self.assertEqual(reopened.execute(("recent", ""))["matches"][0]["text"], "我喜欢乌龙茶")
            finally:
                reopened.owner.close()

    async def test_waits_for_transcript_and_ignores_model_arguments(self):
        sent = []

        async def send(message):
            sent.append(json.loads(message))

        class Store:
            def execute(self, request):
                return {"status": "已保存"} if request == ("save", "我喜欢乌龙茶") else {"status": "错误"}

        bridge = Bridge(send, send, memory=Store())
        bridge.listening = True

        async def event(action, **data):
            await bridge.on_moss(json.dumps({"action": action, "data": data}))

        await event("input.speech.started")
        await event("input.speech.stopped")
        call = dict(name="personal_memory", arguments='{"text":"wrong"}', call_id="c1")
        await event("response.function_call_arguments.done", **call)
        await event("input.transcript.done", text="记住我喜欢乌龙茶")
        await asyncio.gather(*bridge.memory_tasks)
        await event("response.function_call_arguments.done", **call)
        outputs = [item["item"] for item in sent if item.get("action") == "conversation.item.create"]
        self.assertEqual(len(outputs), 1)
        self.assertEqual(json.loads(outputs[0]["output"]), {"status": "已保存"})
        await event("conversation.item.created", item=outputs[0])
        self.assertEqual(sent[-1]["action"], "response.create")


@unittest.skipUnless(os.environ.get("QI_MEM_ROOT"), "set QI_MEM_ROOT to exercise the installed upstream core")
class CoreRoundTrip(unittest.TestCase):
    def test_persistence_edit_forget_and_single_owner(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Path(tmp) / "board.json"
            root = Path(os.environ["QI_MEM_ROOT"])
            memory = PersonalMemory(root, store)
            try:
                memory.execute(("save", "我喜欢乌龙茶"))
                memory.execute(("save", "会议时间是下午三点"))
                with self.assertRaises(OSError):
                    PersonalMemory(root, store)
            finally:
                memory.owner.close()
            memory = PersonalMemory(root, store)
            try:
                self.assertEqual(memory.execute(("find", "乌龙茶"))["matches"][0]["text"], "我喜欢乌龙茶")
                self.assertEqual(len(memory.execute(("recent", ""))["matches"]), 2)
                self.assertEqual(memory.execute(("find", "喜欢咖啡"))["matches"], [])
                memory.execute(("correct", "我喜欢乌龙茶", "我喜欢红茶"))
                self.assertNotIn("乌龙茶", store.read_text(encoding="utf-8"))
                memory.execute(("forget", "我喜欢红茶"))
                self.assertNotIn("红茶", store.read_text(encoding="utf-8"))
                self.assertEqual(memory.execute(("find", "会议时间"))["matches"][0]["text"], "会议时间是下午三点")
            finally:
                memory.owner.close()
