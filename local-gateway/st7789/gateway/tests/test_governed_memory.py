"""新版候选治理适配只消费受控记忆，不触碰旧存档。"""
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from governed_memory import GovernedVoiceMemory
from personal_memory import memory_root


class FakeCandidate:
    id = "candidate-1"
    content = "用户喜欢简洁回答"
    reason = "用户明确表达偏好"
    status = "pending"

    def to_dict(self):
        return {"id": self.id, "content": self.content,
                "reason": self.reason, "status": self.status}


class FakeRuntime:
    def __init__(self):
        self.ingested = []
        self.candidate = FakeCandidate()

    def ingest_user_text(self, text, observed_at, *, explicit_consent):
        self.ingested.append((text, explicit_consent))
        return SimpleNamespace(applications=(SimpleNamespace(candidate=self.candidate, memory=None),),
                               detection_error=None)

    def retrieve(self, query):
        return [{"content": "已确认的偏好"}]

    def list_candidates(self):
        return [self.candidate]

    def confirm(self, candidate_id):
        if candidate_id != self.candidate.id:
            raise KeyError(candidate_id)
        self.candidate.status = "confirmed"
        return SimpleNamespace(id="memory-1")

    def reject(self, candidate_id):
        self.candidate.status = "rejected"
        return self.candidate


class GovernedMemoryTests(unittest.TestCase):
    def test_failed_detection_does_not_forward_raw_error(self):
        runtime = FakeRuntime()
        with tempfile.TemporaryDirectory() as directory:
            adapter = GovernedVoiceMemory(Path(directory), Path(directory) / "new", runtime=runtime)
            runtime.ingest_user_text = lambda *a, **kw: SimpleNamespace(
                applications=(), detection_error="private input")
            result = adapter.execute(("save", "测试偏好"))
            self.assertIn("分析失败", result["status"])
            self.assertNotIn("private input", str(result))

    def test_voice_turn_creates_candidate_and_search_uses_governed_results(self):
        with tempfile.TemporaryDirectory() as directory:
            runtime = FakeRuntime()
            adapter = GovernedVoiceMemory(Path(directory), Path(directory) / "new", runtime=runtime)
            self.assertFalse((Path(directory) / "board.json").exists())
            result = adapter.execute(("observe", "我喜欢简洁回答"))
            self.assertIn("待确认", result["status"])
            self.assertEqual(runtime.ingested[0][1], False)
            self.assertEqual(adapter.execute(("recall", "回答风格"))["matches"][0]["text"], "已确认的偏好")
            self.assertEqual(adapter.list_candidates()[0].reason, "用户明确表达偏好")
            adapter.confirm_candidate("candidate-1")
            self.assertEqual(runtime.candidate.status, "confirmed")


class DeepSeekGovernanceTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(sys, "path", list(sys.path)))
        env = {"QI_MEMORY_PROVIDER": "deepseek", "DEEPSEEK_API_KEY": "offline-test",
               "QI_MEMORY_BASE_URL": "https://example.invalid", "QI_MEMORY_MODEL": "test"}
        self.enterContext(patch.dict(os.environ, env))
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "new"
        self.memory = GovernedVoiceMemory(memory_root(), self.path)
        self.addCleanup(self.memory.close)
        self.enterContext(patch.object(
            self.memory.controller.client.chat.completions, "create", side_effect=self.respond))
        self.mode = "valid"
        self.request = None

    def respond(self, **request):
        prompt = request["messages"][0]["content"]
        if "本轮原子事实：" in prompt:
            self.request = request
            atom_id = re.search(r'"id":\s*"([^"]+)"', prompt).group(1)
            if self.mode == "timeout":
                raise TimeoutError("private input")
            row = dict(kind="preference", content="用户喜欢星河蓝", origin="explicit",
                       confidence=0.95, reason="用户表达颜色偏好", evidence_atom_ids=[atom_id])
            if self.mode == "bad_id":
                row["evidence_atom_ids"] = ["unknown"]
            if self.mode == "missing":
                del row["confidence"]
            data = {"candidates": [] if self.mode == "empty" else [row]}
        elif "turn_reviews" in prompt:
            data = {"turn_reviews": [{"source_role": "user", "source_turn_index": 0, "missing_facts": []}]}
        elif "facts" in prompt:
            data = {"facts": [{"content": "用户喜欢星河蓝", "source_role": "user",
                               "source_turn_index": 0, "temporal": None}]}
        else:
            data = {"keywords": ["星河蓝"], "context": "偏好", "tags": []}
        choice = SimpleNamespace(message=SimpleNamespace(content=json.dumps(data)), finish_reason="stop")
        return SimpleNamespace(choices=[choice])

    def test_explicit_save_and_reopen(self):
        result = self.memory.execute(("save", "我喜欢星河蓝"))
        self.assertIsNotNone(self.request)
        self.assertEqual(self.request["response_format"], {"type": "json_object"})
        spec = json.loads(self.request["messages"][0]["content"].splitlines()[-1])
        required = spec["properties"]["candidates"]["items"]["required"]
        self.assertIn("reason", required)
        self.assertIn("evidence_atom_ids", required)
        self.assertIn("保存 1 条", result["status"])
        reopened = GovernedVoiceMemory(memory_root(), self.path)
        self.addCleanup(reopened.close)
        with patch.object(reopened.controller.client.chat.completions, "create", side_effect=self.respond):
            self.assertIn("星河蓝", str(reopened.execute(("recall", "星河蓝"))["matches"]))

    def test_model_cannot_grant_consent(self):
        result = self.memory.execute(("observe", "我喜欢星河蓝"))
        self.assertIn("1 条待确认", result["status"])
        self.assertEqual(self.memory.execute(("recall", "星河蓝"))["matches"], [])

    def test_confirmed_view_respects_policy_and_deletion(self):
        self.memory.execute(("observe", "我喜欢星河蓝"))
        self.assertEqual(self.memory.list_confirmed(), [])
        self.memory.confirm_candidate(self.memory.list_candidates()[0].id)
        row, = self.memory.list_confirmed()
        self.assertEqual(set(row), {"id", "kind", "content", "created_at"})
        runtime = self.memory.runtime
        runtime.governance.update_policy(runtime.user_id, blocked_kinds=[row["kind"]])
        self.assertEqual(self.memory.list_confirmed(), [])
        self.assertEqual(self.memory.execute(("recent", ""))["matches"], [])
        runtime.governance.update_policy(runtime.user_id, blocked_kinds=[])
        self.assertEqual(self.memory.execute(("forget", "星河蓝"))["status"], "已删除")
        self.assertEqual(self.memory.list_confirmed(), [])

    def test_rejected_never_published(self):
        self.memory.execute(("observe", "我喜欢星河蓝"))
        self.memory.reject_candidate(self.memory.list_candidates()[0].id)
        self.assertEqual(self.memory.list_confirmed(), [])

    def test_detection_failure_is_distinct_from_empty(self):
        for self.mode in ("bad_id", "missing", "timeout", "empty"):
            with self.subTest(mode=self.mode):
                self.request = None
                result = self.memory.execute(("save", "我喜欢星河蓝"))
                self.assertIsNotNone(self.request)
                self.assertEqual(bool(result["detection_error"]), self.mode != "empty")
                self.assertNotIn("private input", str(result))
                self.assertEqual(self.memory.execute(("recent", ""))["matches"], [])


if __name__ == "__main__":
    unittest.main()
