import asyncio
import json
import os
from pathlib import Path
from time import monotonic
from unittest.mock import AsyncMock

from dsh_client import DshError
from test_submit_speech import SpeechFixture, RUN, BINDING


CASES = json.loads((Path(__file__).resolve().parents[3] / 'test/phase2.json').read_text())


class PhaseTwoTests(SpeechFixture):
    policy = 'phase2-force'

    def setUp(self):
        super().setUp()
        self.reports.tools.read = AsyncMock(return_value=dict(status='waiting_user'))

    async def pcm(self, ids):
        await self.emit('response.audio.context', **ids, chunk_id='one')
        await self.bridge.on_moss(bytes(960))

    async def chat(self):
        await self.emit('input.speech.started')
        await self.emit('input.speech.stopped')
        await self.emit('input.transcript.done', text='合成问题', turn='user')
        await self.emit('input.completed', turn='user', outcome='response', run_id=RUN['run_id'])
        await self.emit('response.created', **RUN, kind='speech')
        await self.pcm(RUN)

    async def played(self, ids):
        await self.emit('response.audio.done', **ids)
        await self.wait(lambda: self.bridge.inflight)
        frame = next(iter(self.bridge.inflight.values()))
        await self.bridge.on_device(json.dumps(dict(type='playback.frame', epoch=frame.reply.epoch,
                                                    frame=frame.frame_id, samples=frame.samples)))

    async def stopped(self):
        epoch = self.bridge.replies['ack', 'turn'].epoch
        await self.bridge.on_device(json.dumps(dict(type='playback.stopped', epoch=epoch)))

    async def replay(self, row, mode):
        self.box.policy = 'phase2-' + mode
        sender = asyncio.create_task(self.bridge.sender())
        self.addAsyncCleanup(self.cancel_sender, sender)
        source = row['source']
        if source in ('progress', 'result'):
            self.enqueue('old', 'task.progress' if source == 'progress' else 'task.completed')
            await self.dispatch()
            await self.wait(lambda: self.out.active)
            await self.emit('response.created', **RUN, client_event_id=self.up[-1]['event_id'])
            await self.pcm(RUN)
        else:
            if source == 'submit':
                await self.active()
                await self.pcm(RUN)
            elif source == 'unknown':
                await self.pcm(RUN)
            else:
                await self.chat()
                if source == 'mixed':
                    await self.emit('response.done', response=dict(output=[dict(type='function_call')]))
            await self.dispatch()
        timed = os.getenv('QI_PHASE2_TIMED') == '1'
        sent = []
        def trace(stage, key):
            if stage == 'send' and key == 'new':
                sent.append(monotonic())
        self.box.trace = trace
        self.enqueue('new', row['type'], task='other' if row.get('other') else 'T')
        queued = monotonic()
        cut = mode in row['stop']
        self.assertEqual(self.out.policy.plan()[1] is not None, cut)
        if cut:
            await self.wait(lambda: self.up and self.up[-1]['action'] == 'response.cancel')
            self.assertEqual(self.up[-1], dict(action='response.cancel', run_id='ack'))
            await self.emit('response.audio.stop', **RUN)
            self.assertIsNone(self.out.policy.plan()[0])
            if timed:
                await asyncio.sleep(.05)
            await self.stopped()
        else:
            if timed:
                await asyncio.sleep(row['remaining'] / 1000)
            await self.played(RUN)
        await self.wait(lambda: self.out.active and self.out.active.key == 'new')
        self.assertFalse(self.up[-1]['response']['interrupt'])
        ids = dict(run_id='new', turn_id='next')
        await self.emit('response.created', client_event_id=self.up[-1]['event_id'], **ids)
        await self.pcm(ids)
        await self.played(ids)
        self.assertEqual(sum(e['action'] == 'response.cancel' for e in self.up), int(cut))
        self.assertIsNone(self.box.pending())
        self.assertEqual(tuple(self.box.db.execute(
            "SELECT stage,attempts FROM reports WHERE id='new'").fetchone()), ('played', 1))
        self.assertEqual(len(sent), 1)
        if timed:
            print(json.dumps(dict(mode=mode, source=source, kind=row['type'], stopped=cut,
                                  wait_ms=round((sent[0] - queued) * 1000))))
        if source == 'progress':
            self.assertEqual(self.box.db.execute("SELECT stage FROM reports WHERE id='old'").fetchone()[0],
                             'obsolete' if cut else 'played')

    async def cancel_sender(self, sender):
        sender.cancel()
        await asyncio.gather(sender, return_exceptions=True)

    async def test_expired_l2_keeps_continuation_and_session_l2_requires_evidence(self):
        await self.submit()
        self.enqueue(kind='task.needs_user')
        await self.ack()
        self.assertTrue(self.out.submit.deferred)
        self.reports.tools.read.return_value = dict(status='running')
        await self.reports.deliver(self.out, self.box.pending())
        await self.out.submit.flush()
        self.assertEqual(self.up[-1]['response'], dict(call_ids=['call']))
        self.enqueue('session', 'task.needs_user', task=None)
        self.reports.tools.session.return_value = {}
        with self.assertRaises(DshError):
            await self.reports.prepare(self.box.pending(), self.out)
        self.reports.tools.session.return_value = dict(pending_input=True)
        self.assertEqual(await self.reports.prepare(self.box.pending(), self.out), ('完成', None))

    async def test_unknown_question_does_not_block_other_results(self):
        self.enqueue('question', 'task.needs_user')
        self.enqueue('result', task='other')
        self.reports.tools.read.return_value = dict(status='unknown')
        with self.assertLogs('xiaoqi-moss', level='WARNING'):
            await self.reports.deliver(self.out, self.box.pending())
        self.assertEqual(self.box.pending()['id'], 'result')
        self.assertEqual(self.box.counts(), {'pending': 2})
        self.box.retry_at.clear()
        self.assertEqual(self.box.pending()['id'], 'question')
        self.enqueue('resolved')
        self.assertEqual(self.box.counts(), {'pending': 2, 'obsolete': 1})

    async def test_user_during_check_prevents_cancel(self):
        await self.chat()
        self.enqueue()
        item, target = self.out.policy.plan()
        async def changed():
            await self.emit('input.speech.started')
            await self.emit('input.speech.stopped')
            return BINDING
        self.reports.tools.binding.side_effect = changed
        await self.reports.deliver(self.out, item, target)
        self.assertEqual(self.up, [])
        self.assertEqual(self.box.pending()['attempts'], 0)

    async def test_only_local_stop_after_generation_and_recheck_before_speaking(self):
        await self.chat()
        await self.emit('response.audio.done', **RUN)
        self.enqueue(kind='task.needs_user')
        self.reports.tools.read.side_effect = [dict(status='waiting_user'), dict(status='running')]
        await self.dispatch()
        await self.wait(lambda: 'stop_local' in self.stages)
        self.assertIsNone(self.out.policy.plan()[0])
        await self.stopped()
        await self.wait(lambda: self.box.pending() is None)
        self.assertEqual(self.box.counts(), {'obsolete': 1})
        self.assertEqual([e['action'] for e in self.up], ['playback.stopped'])

    async def test_priority_fifo_and_old_progress(self):
        self.enqueue('p', 'task.progress', 'x')
        self.enqueue('p2', 'task.progress', 'y')
        self.enqueue('a', 'task.failed', 'y')
        self.enqueue('b', 'task.cancelled', 'z')
        self.enqueue('q', 'task.needs_user')
        for key in ('q', 'a', 'b', 'p'):
            self.assertEqual(self.box.pending()['id'], key)
            self.box.mark(key, 'played')
        self.assertEqual(self.box.counts(), {'played': 4, 'obsolete': 1})

    async def test_no_pcm_retry_cannot_resurrect_old_progress(self):
        self.box.policy = 'phase2-wait'
        self.enqueue('old', 'task.progress')
        await self.dispatch()
        await self.wait(lambda: self.out.active)
        await self.emit('response.created', **RUN, client_event_id=self.up[-1]['event_id'])
        self.enqueue()
        await self.emit('response.interrupted', **RUN)
        await self.wait(lambda: self.out.active and self.out.active.key == 'e')
        self.assertEqual(self.box.counts(), {'obsolete': 1, 'sent': 1})

    async def test_approval_and_missing_stop_receipt_keep_result_pending(self):
        await self.chat()
        self.enqueue()
        self.bridge.dsh_calls['authorization'] = object()
        self.assertIsNone(self.out.policy.plan()[0])
        self.bridge.dsh_calls.clear()
        await self.reports.deliver(self.out, *self.out.policy.plan())
        run, since = self.out.policy.stopping
        self.out.policy.stopping = run, since - 91
        with self.assertRaises(ConnectionError):
            self.out.policy.plan()
        self.assertEqual(self.box.pending()['attempts'], 0)


for policy in ('wait', 'natural', 'force'):
    for case in CASES:
        async def test_case(self, row=case, mode=policy):
            await self.replay(row, mode)
        setattr(PhaseTwoTests, f"test_{policy}_{case['source']}_{case['type'].split('.')[1]}", test_case)
