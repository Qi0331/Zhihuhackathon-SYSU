"""新版候选治理适配只消费受控记忆，不触碰旧存档。"""
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from governed_memory import GovernedVoiceMemory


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


if __name__ == "__main__":
    unittest.main()
