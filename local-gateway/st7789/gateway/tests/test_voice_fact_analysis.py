import json
import os
from pathlib import Path
import tempfile
import unittest

from personal_memory import PersonalMemory, MemoryDialogue
from voice_fact_analysis import VoiceFactAnalysis


class ScriptedTextModel:
    def __init__(self):
        self.stages = []
        self.bad_selection = False

    def _complete_json(self, stage, prompt, schema):
        self.stages.append(stage)
        if stage == "原子事实提取":
            return json.dumps({"facts": [{"content": text, "source_role": "user", "source_turn_index": 0,
                                          "temporal": None} for text in ("我平时喜欢喝茶", "我今晚想早点睡")]})
        if stage == "原子事实覆盖复核":
            return json.dumps({"turn_reviews": [{"source_role": "user", "source_turn_index": 0, "missing_facts": []}]})
        if stage.startswith("小七语音记忆"):
            return json.dumps({"indices": [999 if self.bad_selection else 0]})
        raise AssertionError(stage)


@unittest.skipUnless(os.getenv("QI_MEM_ROOT"), "requires installed Qi Mem")
class AnalysisRoundTrip(unittest.TestCase):
    def test_extraction_review_selection_and_reopen(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "board.json"
            root = Path(os.environ["QI_MEM_ROOT"])
            store = PersonalMemory(root, path)
            model = ScriptedTextModel()
            store.analysis = VoiceFactAnalysis(model)
            try:
                result = store.execute(("observe", "我平时喜欢喝茶，今晚想早点睡"))
                self.assertEqual(result["status"], "已保存 1 条")
                self.assertNotIn("早点睡", path.read_text(encoding="utf-8"))
                self.assertIn("原子事实覆盖复核", model.stages)
                self.assertEqual(store.execute(("recall", "给我推荐杯饮品"))["matches"][0]["text"], "我平时喜欢喝茶")
                before = path.read_bytes()
                model.bad_selection = True
                with self.assertRaises(ValueError):
                    store.execute(("observe", "我平时喜欢喝茶，今晚想早点睡"))
                self.assertEqual(path.read_bytes(), before)
                stages = list(model.stages)
                store.execute(("observe", "我爱吃甜的，这事别记"))
                self.assertEqual(stages, model.stages)
            finally:
                store.owner.close()
            again = PersonalMemory(root, path)
            try:
                self.assertEqual(len(again.execute(("recent", ""))["matches"]), 1)
            finally:
                again.owner.close()

    def test_local_mode_filters_mixed_turn(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "board.json"
            store = PersonalMemory(Path(os.environ["QI_MEM_ROOT"]), path)
            try:
                store.execute(("observe", "我平时喜欢喝茶，今晚想早点睡"))
                self.assertNotIn("早点睡", path.read_text(encoding="utf-8"))
            finally:
                store.owner.close()

    def test_unrelated_question_does_not_query_personal_store(self):
        self.assertIsNone(MemoryDialogue().interpret("帮我解释什么是编译器？", 1))
