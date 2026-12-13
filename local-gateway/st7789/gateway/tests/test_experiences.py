from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from experience_console import review_loop
from experiences import ExperienceQueue
from personal_memory import PersonalMemory, memory_root
from q11 import serve_q11
from server import main, run
import test_q11

ITEM = dict(task_id="task-demo", status="completed", goal="整理星桥项目验收清单",
            result="已给出答复", user_contribution=None, agent_contribution="整理清单")


class ReviewArgumentsTests(unittest.TestCase):
    def test_review_requires_explicit_local_store_and_exclusive_terminal(self):
        review = ['--review-experiences', '--memory', 'local']
        for args in (['--q11-only'], review, ['--review-experiences', '--memory', 'governed',
                     '--memory-store', 'test.json'], [*review, '--memory-store', 'test.json', '--dsh']):
            with (self.subTest(args=args), patch('sys.argv', ['server.py', *args]),
                  patch('sys.stderr'), patch('server.run') as start, self.assertRaises(SystemExit) as error):
                main()
            self.assertEqual(error.exception.code, 2)
            start.assert_not_called()


class ExperienceTests(test_q11.Q11Fixture):
    # Use the same authenticated loopback fixture.
    def setUp(self):
        super().setUp()
        self.memory = PersonalMemory(memory_root(), self.root / "experience.json")
        self.addCleanup(self.memory.owner.close)
        self.queue = ExperienceQueue(self.memory)

    def post(self, key="k", item=ITEM, status=202, code=None):
        return self.call("/experience-candidates", item, headers={"Idempotency-Key": key}, status=status, code=code)

    def search(self, topic="星桥"):
        return self.call(body={"query": topic})["matches"]

    async def test_gateway_review_console_without_device_or_model(self):
        args = SimpleNamespace(q11_only=True, memory_store=self.root / "separate.json")
        replies = iter(["1", "1", "确认", "q"])
        visible = []

        def console(_):
            command = next(replies)
            if command == "q":
                visible.extend(self.search())
            elif not submitted:
                submitted.append(self.post())
                self.assertFalse(self.search())
            return command

        submitted = []
        with (patch.dict("os.environ", self.env, clear=True), patch("sys.stdin.isatty", return_value=True),
              patch("sys.stdout.isatty", return_value=True), patch("builtins.input", console), patch("builtins.print")):
            await run(args)
        self.assertEqual(len(visible), 1)
        self.assertIn("星桥项目验收清单", visible[0]["text"])
        with self.assertRaises(OSError):
            self.call("/capabilities")

    async def test_concurrent_acceptance_replay_and_conflict(self):
        async with serve_q11(self.memory, "", self.env, review=self.queue):
            self.assertTrue(self.call("/capabilities")["experience_submit"])
            with ThreadPoolExecutor(max_workers=5) as pool:
                replies = list(pool.map(lambda _: self.post(), range(10)))
            self.assertTrue(all(row == replies[0] for row in replies))
            self.assertEqual(replies[0]["status"], "pending_confirmation")
            self.assertEqual(len(self.queue.items()), 1)
            self.post(item={**ITEM, "status": "failed"}, status=409, code="IDEMPOTENCY_CONFLICT")
            self.assertEqual(self.search(), [])
        reopened = ExperienceQueue(self.memory)
        async with serve_q11(self.memory, "", self.env, review=reopened):
            self.assertEqual(self.post(item=dict(reversed(list(ITEM.items())))), replies[0])
            self.assertEqual(len(reopened.items()), 1)
        async with serve_q11(self.memory, "", self.env):
            self.assertFalse(self.call("/capabilities")["experience_submit"])
            self.post(status=503, code="CAPABILITY_UNAVAILABLE")

    async def test_invalid_candidate_auth_and_no_review_api(self):
        async with serve_q11(self.memory, "", self.env, review=self.queue):
            for invalid in ({**ITEM, "status": "unknown"}, {**ITEM, "status": "cancel_requested"},
                            {**ITEM, "goal": ""}, {**ITEM, "result": "log\ncommand"}, {**ITEM, "result": None},
                            {**ITEM, "agent_contribution": 2}, {**ITEM, "store": "other"}, {"goal": "a"},
                            json.dumps(ITEM).replace("{", '{"status":"failed",').encode()):
                self.post(item=invalid, status=400, code="INVALID_ARGUMENT")
            self.call("/experience-candidates", ITEM, status=400, code="INVALID_ARGUMENT")
            self.call("/experience-candidates", ITEM, headers={"Authorization": "Bearer wrong"},
                      status=401, code="AUTH_REQUIRED")
            self.call("/experience-candidates/confirm", ITEM, status=400, code="INVALID_ARGUMENT")
            self.assertFalse(self.queue.items())

    async def test_consent_rejection_and_cooldown(self):
        async with serve_q11(self.memory, "", self.env, review=self.queue):
            first = self.post()
            identifier = first["candidate_id"]
            self.queue.decide(identifier, "defer")
            self.assertEqual(self.search(), [])
            self.assertFalse(self.queue.items())
            self.assertEqual(self.queue.items("deferred")[0][0], identifier)
            self.queue.decide(identifier, "reject")
            self.assertEqual(self.post(), first)
            self.post("again", {**ITEM, "task_id": "task-2", "status": "cancelled"})
            self.assertFalse(self.queue.items())
            self.assertEqual(self.search(), [])
            with self.assertRaises(ValueError):
                self.queue.decide(identifier, "confirm")
            self.queue.decide(identifier, "unmute")
            self.post("later", {**ITEM, "status": "failed"})
            self.assertEqual(len(self.queue.items()), 1)
            self.assertIn("失败", self.queue.items()[0][1])

    async def test_console_edited_confirmation_delete_restart(self):
        async with serve_q11(self.memory, "", self.env, review=self.queue):
            initial = self.post()
            text = "星桥项目由用户确定范围，Agent 整理验收材料"
            actions = iter(["1", "1", "暂缓", "2", "1", "修改", text, "确认", "q"])
            output = []

            async def ask(_):
                return next(actions)

            await review_loop(self.queue, ask, output.append)
            self.assertIn("已保存确认版本。", output)
            self.assertEqual(self.search(), [{"text": text, "source": "用户确认的工作经历"}])
            self.assertEqual(self.search("验收清单"), [])
            self.assertEqual(self.post(), initial)
            self.assertFalse(self.queue.items())
            self.memory.execute(("forget", text))
            self.assertEqual(self.search(), [])
        self.memory.owner.close()
        other = PersonalMemory(memory_root(), self.memory.store)
        with other.owner:
            queue = ExperienceQueue(other)
            self.assertFalse(queue.items())
            self.assertEqual(queue.submit("k", ITEM), initial)
            self.assertFalse(other.search_local("星桥")["matches"])

    async def test_failure_and_crash_recovery(self):
        identifier = self.queue.submit("once", ITEM)["candidate_id"]
        with patch.object(self.memory, "save_experience_locked", side_effect=OSError):
            with self.assertRaises(OSError):
                self.queue.decide(identifier, "confirm")
        self.assertTrue(self.queue.items())
        self.assertEqual(self.memory.search_local("星桥")["matches"], [])
        with patch.object(self.queue, "finish", side_effect=OSError):
            with self.assertRaises(OSError):
                self.queue.decide(identifier, "confirm", "星桥项目已核实")
        recovered = ExperienceQueue(self.memory)
        self.assertFalse(recovered.items())
        self.assertEqual(len(self.memory.search_local("星桥")["matches"]), 1)
        with closing(recovered.connect()) as db:
            self.assertEqual(db.execute("SELECT draft FROM proposals").fetchall(), [(None,)])
