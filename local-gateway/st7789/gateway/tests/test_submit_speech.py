import asyncio
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from bridge import Bridge
from dsh_events import Outbox, Reports
from dsh_voice import SpeechOutput

BINDING = dict(bound=True, session_id='B', binding_version=4)
RUN = dict(run_id='ack', turn_id='turn')


class SpeechFixture(unittest.IsolatedAsyncioTestCase):
    policy = 'targeted'

    def setUp(self):
        env = patch.dict(os.environ, QI_VOICE_SCHEDULING='targeted', QI_SUBMIT_GRACE_MS='500')
        env.start()
        self.addCleanup(env.stop)
        self.up = []
        self.stages = []
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / 'outbox.sqlite'
        self.box = Outbox(self.path, policy=self.policy)
        self.addCleanup(lambda: self.box.close())
        self.box.trace = lambda stage, key: self.stages.append(stage)
        tools = SimpleNamespace(binding=AsyncMock(return_value=BINDING), session=AsyncMock(),
                                invoke=AsyncMock(return_value=dict(ok=True, data=dict(
                                    task_id='T', status='accepted', session_id='B', binding_version=4))))

        async def send(raw):
            self.up.append(json.loads(raw))

        self.bridge = Bridge(AsyncMock(), send, dsh=tools, voice_id='v')
        self.bridge.listening = True
        self.out = self.bridge.output = SpeechOutput(self.bridge, self.box)
        self.reports = Reports(tools, self.box)
        self.reports.ready.set()
        self.reports.output = self.out

    async def emit(self, action, **data):
        await self.bridge.on_moss(json.dumps(dict(action=action, data=data)))

    async def submit(self):
        await self.emit('input.speech.started')
        await self.emit('input.speech.stopped')
        await self.emit('input.transcript.done', text='提交任务')
        await self.emit('response.function_call_arguments.done', call_id='call', name='qi_submit_task',
                        arguments=dict(instruction='测试', expected_binding_version=4))
        await asyncio.gather(*self.bridge.dsh_calls.values())
        self.assertEqual(self.up[-1]['item']['type'], 'function_call_output')

    async def ack(self):
        await self.emit('conversation.item.created', item=dict(type='function_call_output', call_id='call'))

    def enqueue(self, key='e', kind='task.completed', task='T', version=4):
        self.box.enqueue(dict(event_id=key, session_id='B', binding_version_at_event=version,
                              task_id=task, type=kind, summary='完成', notify=True,
                              is_current_binding_at_event=True, level='L1' if kind == 'task.progress' else None))
        self.reports.wake.set()

    async def active(self):
        await self.submit()
        await self.ack()
        await self.emit('response.created', client_event_id=self.up[-1]['event_id'], **RUN)
        await self.emit('response.audio.started', **RUN)
        return self.bridge.replies['ack', 'turn'].epoch

    async def wait(self, check):
        async with asyncio.timeout(2):
            while not check():
                await asyncio.sleep(.001)

    async def dispatch(self):
        job = asyncio.create_task(self.reports.dispatch(self.out))

        async def close():
            job.cancel()
            await asyncio.gather(job, return_exceptions=True)
        self.addAsyncCleanup(close)


class SubmissionTests(SpeechFixture):
    async def test_terminal_before_tool_ack_skips_once(self):
        await self.submit()
        self.enqueue()
        await self.ack()
        await self.ack()
        self.assertEqual(self.stages.count('skip_confirm'), 1)
        self.assertEqual(len(self.up), 1)
        self.bridge.dsh.invoke.assert_awaited_once()

    async def test_busy_replay_both_sides_of_playback_end(self):
        # Relative times from X4SsD8 and I7oSdM. No sleep or service calls.
        for gap in (-3799, 295):
            with self.subTest(gap=gap):
                self.box.db.execute('DELETE FROM reports')
                self.box.db.execute('DELETE FROM checkpoint')
                self.bridge.replies.clear()
                self.bridge.dsh_seen.clear()
                await self.emit('response.audio.started', **RUN)
                await self.submit()
                await self.ack()
                if gap < 0:
                    self.enqueue()
                with patch('submit_speech.monotonic', return_value=0):
                    await self.emit('response.audio.done', **RUN)
                    await self.out.submit.flush()
                if gap > 0:
                    self.enqueue()
                with patch('submit_speech.monotonic', return_value=max(0, gap / 1000)):
                    await self.out.submit.flush()
                self.assertFalse(self.out.submit.deferred)
                self.assertFalse(any(x.get('response', {}).get('call_ids') for x in self.up))
        self.assertEqual(self.stages.count('skip_confirm'), 2)

    async def test_long_task_gets_one_continuation_after_grace(self):
        await self.emit('response.audio.started', **RUN)
        await self.submit()
        await self.ack()
        await self.emit('response.audio.done', **RUN)
        with patch('submit_speech.monotonic', return_value=0):
            await self.out.submit.flush()
        with patch('submit_speech.monotonic', return_value=.51):
            await self.out.submit.flush()
            await self.out.submit.flush()
        self.assertEqual(self.up[-1]['response'], {'call_ids': ['call']})

    async def test_targeted_stop_requires_physical_receipt_before_report(self):
        epoch = await self.active()
        self.enqueue('p', 'task.progress')
        self.enqueue()
        self.enqueue()
        await self.dispatch()
        await self.wait(lambda: self.up[-1]['action'] == 'response.cancel')
        self.assertEqual(self.up[-1], dict(action='response.cancel', run_id='ack'))
        await self.emit('response.audio.stop', **RUN)
        await self.emit('response.interrupted', **RUN)
        self.assertFalse(self.out.idle())
        await self.bridge.on_device(json.dumps(dict(type='playback.stopped', epoch=epoch)))
        await self.wait(lambda: 'speech' in self.up[-1].get('response', {}))
        self.assertFalse(self.up[-1]['response']['interrupt'])
        ids = dict(run_id='result', turn_id='turn2')
        await self.emit('response.created', client_event_id=self.up[-1]['event_id'], **ids)
        await self.emit('response.audio.context', **RUN, chunk_id='late')
        await self.bridge.on_moss(bytes(20))
        self.assertFalse(self.bridge.pending)
        await self.emit('response.audio.context', **ids, chunk_id='new')
        await self.bridge.on_moss(bytes(20))
        await self.emit('response.audio.done', **ids)
        self.assertEqual(self.box.counts(), {'obsolete': 1, 'audio': 1})
        sender = asyncio.create_task(self.bridge.sender())
        try:
            await self.wait(lambda: self.bridge.inflight)
            frame = next(iter(self.bridge.inflight.values()))
            await self.bridge.on_device(json.dumps(dict(type='playback.frame', epoch=frame.reply.epoch,
                                                        frame=frame.frame_id, samples=frame.samples)))
            self.assertEqual(self.box.counts(), {'obsolete': 1, 'played': 1})
            self.assertEqual(sum(e['action'] == 'response.cancel' for e in self.up), 1)
        finally:
            sender.cancel()
            await asyncio.gather(sender, return_exceptions=True)

    async def test_different_task_binding_mixed_turn_and_user_are_protected(self):
        await self.active()
        self.enqueue('other', task='other')
        self.enqueue('old', version=2)
        entry = self.out.submit.candidate()
        self.assertIsNone(self.box.terminal(entry.owner))
        await self.emit('input.speech.started')
        self.assertIsNone(self.out.submit.candidate())
        await self.emit('input.speech.stopped')
        self.assertIsNone(self.out.submit.candidate())
        await self.out.submit.cancel(entry)
        self.assertFalse(any(e['action'] == 'response.cancel' for e in self.up))

    async def test_unlinked_reply_never_targeted(self):
        await self.submit()
        await self.ack()
        self.enqueue()
        self.assertIsNone(self.out.submit.candidate())
        await self.emit('response.created', **RUN)
        await self.emit('response.audio.started', **RUN)
        self.assertIsNone(self.out.submit.candidate())
        await self.emit('response.audio.done', **RUN)
        self.assertTrue(self.out.idle())

    async def test_stalled_cancellation_leaves_result_pending_for_recovery(self):
        await self.active()
        self.enqueue()
        entry = self.out.submit.candidate()
        await self.out.submit.cancel(entry)
        with patch('submit_speech.monotonic', return_value=entry.created + 91):
            with self.assertRaises(ConnectionError):
                self.out.submit.candidate()
        self.assertEqual(self.box.pending()['id'], 'e')
        self.assertEqual(self.box.pending()['attempts'], 0)

    async def test_natural_end_wins_cancel_race(self):
        await self.active()
        entry = self.out.submit.candidate()
        self.enqueue(kind='task.failed')
        await self.emit('response.audio.done', **RUN)
        await self.out.submit.cancel(entry)
        self.assertTrue(self.out.idle())
        self.assertFalse(any(e['action'] == 'response.cancel' for e in self.up))

    async def test_interrupt_only_correlated_cancelled_task(self):
        self.box.policy = 'interrupt'
        await self.active()
        self.enqueue(kind='task.cancelled')
        await self.dispatch()
        await self.wait(lambda: self.out.active)
        self.assertTrue(self.up[-1]['response']['interrupt'])
        self.assertFalse(any(e['action'] == 'response.cancel' for e in self.up))

    async def test_binding_change_discards_queued_confirmation(self):
        await self.submit()
        await self.ack()
        tag = self.up[-1]['event_id']
        await self.out.changed(5)
        await self.emit('response.created', client_event_id=tag, **RUN)
        await self.emit('response.audio.started', **RUN)
        self.assertTrue(self.bridge.replies['ack', 'turn'].stopped)

    async def test_restart_keeps_unconfirmed_audio_without_replay(self):
        self.enqueue()
        self.box.mark('e', 'sent')
        self.box.mark('e', 'accepted')
        self.box.mark('e', 'audio')
        self.box.close()
        self.box = Outbox(self.path, policy='targeted')
        self.assertEqual(self.box.counts(), {'uncertain': 1})
        self.assertIsNone(self.box.pending())
        self.assertEqual(self.box.terminal(('B', 4, 'T'))['summary'], '完成')
        self.box.mark('e', 'played')
        self.assertIsNone(self.box.terminal(('B', 4, 'T'))['summary'])

    async def test_no_audio_retries_once_then_warns(self):
        self.enqueue()
        await self.dispatch()
        for i in (1, 2):
            await self.wait(lambda: len(self.up) == i)
            ids = dict(run_id=str(i), turn_id='t')
            await self.emit('response.created', client_event_id=self.up[-1]['event_id'], **ids)
            await self.emit('response.ended', **ids, status='completed')
        self.assertEqual(self.box.counts(), {'uncertain': 1})
        self.assertNotEqual(self.up[0]['event_id'], self.up[1]['event_id'])

    async def test_rebind_during_check_keeps_other_speech(self):
        await self.active()
        self.enqueue()
        self.reports.tools.binding.side_effect = [BINDING, BINDING | dict(binding_version=5)]
        await self.reports.deliver(self.out, self.box.pending(), self.out.submit.candidate())
        self.assertEqual(self.box.counts(), {'obsolete': 1})
        self.assertFalse(any(e['action'] == 'response.cancel' for e in self.up))
