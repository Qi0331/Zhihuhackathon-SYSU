import asyncio
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock

from aiohttp import web
from aiohttp.test_utils import TestServer

from dsh_client import DshClient
from dsh_events import Outbox, Reports, Resync, decode, eligible, reporting

BOUND = dict(bound=True, session_id='B', binding_version=4)


def sample(key, **changes):
    return dict(event_id=key, type='task.completed', session_id='B', task_id='t', level=None,
                summary='结果', binding_version_at_event=4, is_current_binding_at_event=True,
                notify=False) | changes


def snapshot(key):
    return dict(event_cursor=key, binding=BOUND, binding_version=4,
                capabilities=dict(api_version='1.0', events=dict(sse=True)))


class EventTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / 'reports.sqlite'
        self.box = Outbox(self.path)
        self.addCleanup(lambda: self.box.close())

    async def test_replay_after_switching_back_uses_event_version_not_submission(self):
        tools = SimpleNamespace(binding=AsyncMock(return_value=BOUND), session=AsyncMock(return_value={}))
        service = Reports(tools, self.box)
        self.box.enqueue(sample('old', binding_version_at_submit=2, binding_version_at_event=2))
        self.assertIsNone(await service.prepare(self.box.pending(), None))
        self.box.mark('old', 'obsolete')
        self.box.enqueue(sample('new', binding_version_at_submit=2))
        self.assertEqual(await service.prepare(self.box.pending(), None), ('结果', None))

    def test_policy(self):
        for notify in (True, False):
            for kind in ('task.completed', 'task.failed', 'task.cancelled', 'task.needs_user'):
                self.assertTrue(eligible(sample('a', type=kind, notify=notify)))
                self.assertFalse(eligible(sample('a', type=kind, is_current_binding_at_event=False, notify=notify)))
            for level, expected in [('L0', False), ('L1', notify), ('L2', True)]:
                self.assertEqual(eligible(sample('a', type='task.progress', level=level, notify=notify)), expected)
        for change in (dict(event_id='wrong'), dict(notify=1), dict(binding_version_at_event=True), dict(level=2)):
            with self.assertRaises(Resync):
                decode(['event: qi.dsh.event', 'id: a', 'data: ' + json.dumps(sample('a') | change)])

    def test_atomic_enqueue_and_cursor(self):
        self.box.sync(snapshot('initial'))
        self.assertFalse(self.box.enqueue(sample('initial')))
        self.box.db.execute("""CREATE TRIGGER injected BEFORE INSERT ON checkpoint
                               BEGIN SELECT RAISE(ABORT, 'interrupted'); END""")
        with self.assertRaises(sqlite3.Error):
            self.box.enqueue(sample('one'))
        self.assertEqual(self.box.cursor(), 'initial')
        self.assertIsNone(self.box.pending())
        self.box.db.execute('DROP TRIGGER injected')
        self.assertTrue(self.box.enqueue(sample('one')))
        self.assertTrue(self.box.enqueue(sample('two', type='task.started')))
        self.assertFalse(self.box.enqueue(sample('one')))
        self.assertEqual(self.box.cursor(), 'two')
        self.assertEqual(self.box.counts(), {'pending': 1, 'filtered': 1})

    def test_process_exit_either_side_of_enqueue_commit(self):
        self.box.sync(snapshot('start'))
        self.box.close()
        script = """
import json, os, sys
from dsh_events import Outbox
box = Outbox(sys.argv[1])
if sys.argv[2] == 'before':
    box.db.create_function('crash', 0, lambda: os._exit(41))
    box.db.execute('CREATE TEMP TRIGGER crash BEFORE INSERT ON checkpoint BEGIN SELECT crash(); END')
box.enqueue(json.loads(sys.argv[3]))
os._exit(42)
"""
        for phase, code, cursor in [('before', 41, 'start'), ('after', 42, 'one')]:
            child = subprocess.run([sys.executable, '-B', '-c', script, str(self.path), phase,
                                    json.dumps(sample('one'))], cwd=Path(__file__).resolve().parents[1], timeout=10)
            self.assertEqual(child.returncode, code)
            self.box = Outbox(self.path)
            self.assertEqual(self.box.cursor(), cursor)
            self.assertEqual(self.box.counts(), {} if phase == 'before' else {'pending': 1})
            if phase == 'after':
                self.assertFalse(self.box.enqueue(sample('one')))
                self.assertEqual(self.box.counts(), {'pending': 1})
            self.box.close()

    async def test_duplicate_subscriber_and_clean_restart(self):
        tools = SimpleNamespace(client=DshClient('http://127.0.0.1:1', 'test'), allowed={'public'},
                                http=AsyncMock(return_value=snapshot('start')))
        async with reporting(tools, self.path.parent) as first:
            self.assertIsNotNone(first)
            with self.assertLogs('xiaoqi-moss', level='WARNING'):
                async with reporting(tools, self.path.parent) as second:
                    self.assertIsNone(second)
        async with reporting(tools, self.path.parent) as reopened:
            self.assertIsNotNone(reopened)

    async def test_crash_after_remote_accept_before_local_commit(self):
        self.box.enqueue(sample('one'))
        remote = []
        async def accept(text, version, key, prompt):
            remote.append(key)
            if len(remote) == 1:
                raise ConnectionResetError()
            self.box.mark(key, 'accepted')
        tools = SimpleNamespace(binding=AsyncMock(return_value=BOUND), session=AsyncMock())
        output = SimpleNamespace(idle=lambda: True, speak=accept)
        for attempt in range(2):
            service = Reports(tools, self.box)
            service.output = output
            if not attempt:
                with self.assertRaises(ConnectionResetError):
                    await service.deliver(output, self.box.pending())
            else:
                await service.deliver(output, self.box.pending())
            self.box.close()
            self.box = Outbox(self.path)
            self.box.sync(snapshot('newer'))
            self.assertEqual(self.box.cursor(), 'one')
        self.assertIsNone(self.box.pending())
        self.assertEqual(remote, ['one', 'one'])
        self.assertEqual(tuple(self.box.db.execute('SELECT attempts,stage,summary FROM reports').fetchone()),
                         (2, 'accepted', None))

    async def test_reconnect_and_resync(self):
        cursors = []
        received = asyncio.Event()
        async def stream(request):
            self.assertEqual(request.headers['Authorization'], 'Bearer test')
            cursors.append(request.headers.get('Last-Event-ID'))
            if len(cursors) == 3:
                received.set()
            events = [[sample('first')], [sample('first'), sample('reset', type='stream.resync_required')],
                      [sample('last')]][min(len(cursors), 3) - 1]
            body = ''.join(': beat\r\n\r\nid: ' + e['event_id'] + '\r\nevent: qi.dsh.event\r\ndata: '
                           + json.dumps(e) + '\r\n\r\n' for e in events)
            return web.Response(text=body, content_type='text/event-stream')
        app = web.Application()
        app.router.add_get('/api/qi/v1/dsh/events', stream)
        async with TestServer(app) as server:
            tools = SimpleNamespace(client=DshClient(str(server.make_url('/')), 'test'), allowed={'public'},
                                    http=AsyncMock(side_effect=[snapshot('start'), snapshot('fresh')]))
            async with reporting(tools, self.path.parent) as reports:
                async with asyncio.timeout(6):
                    await received.wait()
                    while reports.outbox.cursor() != 'last':
                        await asyncio.sleep(.01)
                self.assertEqual(cursors, ['start', 'first', 'fresh'])
                self.assertEqual(reports.outbox.counts(), {'pending': 2})
                self.assertEqual(tools.http.await_count, 2)

    async def test_local_report_rechecks_binding_after_synthesis(self):
        from unittest.mock import patch
        tools = SimpleNamespace(binding=AsyncMock(return_value=BOUND), session=AsyncMock(), local_prompt=True)
        service = Reports(tools, self.box)
        output = service.output = SimpleNamespace(idle=lambda: True, speak=AsyncMock(), control=None)
        with patch('desktop_voice.prompt_audio', return_value=bytes(480)):
            self.box.enqueue(sample('switched'))
            tools.binding.side_effect = [BOUND, BOUND | dict(binding_version=6)]
            await service.deliver(output, self.box.pending())
            output.speak.assert_not_awaited()
            self.box.enqueue(sample('latest'))
            tools.binding.side_effect = None
            await service.deliver(output, self.box.pending())
            output.speak.assert_awaited_once_with('结果', 4, 'latest', None, pcm=bytes(480))

    async def test_binding_change_resolved_l2_and_voice_replacement(self):
        tools = SimpleNamespace(binding=AsyncMock(return_value=BOUND), session=AsyncMock(),
                                read=AsyncMock(return_value={'status': 'completed'}))
        service = Reports(tools, self.box)
        output = service.output = SimpleNamespace(idle=Mock(return_value=True), speak=AsyncMock(), control=None)
        self.box.enqueue(sample('question', type='task.needs_user', level='L2'))
        await service.deliver(output, self.box.pending())
        self.box.enqueue(sample('old'))
        tools.binding.side_effect = [BOUND, BOUND | dict(binding_version=6)]
        await service.deliver(output, self.box.pending())
        self.box.enqueue(sample('current'))
        tools.binding.side_effect = None
        service.output = None
        await service.deliver(output, self.box.pending())
        output.speak.assert_not_awaited()
        self.assertEqual(self.box.counts(), {'obsolete': 2, 'pending': 1})
        service.output = output
        await service.deliver(output, self.box.pending())
        output.speak.assert_awaited_once_with('结果', 4, 'current', None)
