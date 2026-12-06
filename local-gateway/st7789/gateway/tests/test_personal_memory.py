import asyncio
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest

from bridge import Bridge
from personal_memory import PersonalMemory, MemoryDialogue, command


class MemoryCommands(unittest.TestCase):
    def test_explicit_commands(self):
        self.assertEqual(command("小七，请记住，我喜欢乌龙茶。"), ("save", "我喜欢乌龙茶"))
        self.assertEqual(command("把记忆我喜欢乌龙茶改成我喜欢红茶"), ("correct", "我喜欢乌龙茶", "我喜欢红茶"))
        for text in ("我喜欢乌龙茶", "不用记住密码", "查记忆。", ""):
            self.assertIsNone(command(text))


class NaturalConversation(unittest.TestCase):
    def test_stated_preferences_saved_without_confirmation(self):
        dialogue = MemoryDialogue()
        fact = "我平时喜欢喝乌龙茶"
        self.assertEqual(dialogue.interpret(fact, 1), ("observe", fact))
        self.assertIsNone(dialogue.interpret("好的", 2))
        self.assertIsNone(dialogue.interpret("我喜欢红茶，这件事别记", 3))
        self.assertIsNone(dialogue.interpret("如果我喜欢咖啡", 4))

    def test_save_previous_utterance_only_when_available(self):
        dialogue = MemoryDialogue()
        self.assertIsNone(dialogue.interpret("我周五要去广州", 1))
        self.assertEqual(dialogue.interpret("把刚才那句记下来", 2), ("save", "我周五要去广州"))
        self.assertEqual(dialogue.interpret("记住这个", 3), ("clarify", ""))

    def test_natural_requests(self):
        dialogue = MemoryDialogue()
        for phrase, expected in [
            ("我喜欢喝什么茶？", ("recall", "我喜欢喝什么茶")),
            ("以后都叫我小林。", ("save", "以后都叫我小林")),
            ("我喝茶不加糖，你帮我记一下。", ("save", "我喝茶不加糖")),
            ("不用记，我喜欢红茶", None), ("记下来了吗？", None),
        ]:
            self.assertEqual(dialogue.interpret(phrase, 1), expected)


class VoiceMemory(unittest.IsolatedAsyncioTestCase):
    async def test_next_speech_event_while_analysis_is_running(self):
        entered, release = threading.Event(), threading.Event()
        class Store:
            analysis = True
            def execute(self, request):
                entered.set()
                release.wait(3)
                return {"status": "已保存"}
        sent = []
        async def send(message):
            sent.append(json.loads(message))
        bridge = Bridge(send, send, memory=Store())
        bridge.listening = True
        try:
            await bridge.on_moss(json.dumps({"action": "input.transcript.done", "data": {"text": "我以前喝咖啡，现在改喝茶"}}))
            self.assertTrue(await asyncio.to_thread(entered.wait, 2))
            await bridge.on_moss(json.dumps({"action": "input.speech.started"}))
            self.assertTrue(bridge.user_speaking)
        finally:
            release.set()
            await asyncio.gather(*bridge.memory_tasks)
        self.assertFalse(any(item.get("text") == "本地记忆：已保存" for item in sent))

    async def test_semantic_save_uses_utterance_and_respects_opt_out(self):
        calls = []
        class Store:
            def execute(self, request):
                calls.append(request)
                return {"status": "已保存"}
        async def send(message):
            pass
        bridge = Bridge(send, send, memory=Store())
        bridge.listening = True
        async def event(action, **data):
            await bridge.on_moss(json.dumps({"action": action, "data": data}))
        for i, phrase in enumerate(("对我来说，喝茶向来不加糖", "喝茶我会加奶，但不要记录", "我的茶要不要加奶？")):
            await event("input.speech.started")
            await event("input.transcript.done", text=phrase)
            await event("response.function_call_arguments.done", name="personal_memory", call_id=str(i),
                        arguments=json.dumps({"intent": "remember", "text": "替换文本"}))
            await asyncio.gather(*bridge.memory_tasks)
        self.assertEqual(calls, [("observe", "对我来说，喝茶向来不加糖"), ("recall", "我的茶要不要加奶")])

    async def test_semantic_lookup_uses_tool_output_for_spoken_reply(self):
        sent = []
        calls = []
        async def send(message):
            sent.append(json.loads(message))
        class Store:
            def execute(self, request):
                calls.append(request)
                return {"matches": [{"text": "平时喝乌龙茶"}]}
        bridge = Bridge(send, send, memory=Store())
        bridge.listening = True
        await bridge.on_moss(json.dumps({"action": "input.transcript.done", "data": {"text": "照老样子挑杯饮品吧"}}))
        await bridge.on_moss(json.dumps({"action": "response.function_call_arguments.done", "data": {
            "name": "personal_memory", "call_id": "tea", "arguments": json.dumps({"intent": "recall", "keyword": "茶"})}}))
        await asyncio.gather(*bridge.memory_tasks)
        self.assertEqual(calls, [("recall", "茶")])
        output = next(item["item"] for item in sent if item.get("action") == "conversation.item.create")
        self.assertIn("乌龙茶", json.loads(output["output"])["matches"][0]["text"])
        await bridge.on_moss(json.dumps({"action": "conversation.item.created", "data": {"item": output}}))
        self.assertEqual(sent[-1]["action"], "response.create")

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
                    await bridge.on_moss(json.dumps({"action": action, "data": {"text": "我平时喜欢喝乌龙茶"}}))
                    if action == "input.transcript.updated":
                        self.assertFalse(path.exists())
                await asyncio.gather(*bridge.memory_tasks)
                self.assertEqual(sum(item.get("text") == "本地记忆：已保存" for item in sent), 1)
            finally:
                memory.owner.close()
            reopened = PersonalMemory(root, path)
            try:
                self.assertEqual(reopened.execute(("recall", "我喜欢喝什么茶"))["matches"][0]["text"], "我平时喜欢喝乌龙茶")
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
                self.assertEqual(memory.execute(("recall", "我喜欢喝什么茶"))["matches"][0]["text"], "我喜欢乌龙茶")
                self.assertEqual(memory.execute(("recall", "我喜欢喝什么咖啡"))["matches"], [])
                self.assertEqual(len(memory.execute(("recent", ""))["matches"]), 2)
                self.assertEqual(memory.execute(("find", "喜欢咖啡"))["matches"], [])
                memory.execute(("correct", "我喜欢乌龙茶", "我喜欢红茶"))
                self.assertNotIn("乌龙茶", store.read_text(encoding="utf-8"))
                memory.execute(("forget", "我喜欢红茶"))
                self.assertNotIn("红茶", store.read_text(encoding="utf-8"))
                self.assertEqual(memory.execute(("find", "会议时间"))["matches"][0]["text"], "会议时间是下午三点")
            finally:
                memory.owner.close()
