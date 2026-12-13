import asyncio
import json
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock

from bridge import Bridge
from dsh_voice import SpeechOutput


class VoiceTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.up = AsyncMock()
        self.binding = dict(bound=True, session_id='B', binding_version=9)
        self.item = dict(interaction_id='qid', kind='approval', tool_name='qi_m4_approve', approval_scope='once',
                         action_summary='写入一行')
        self.items = dict(session_id='B', binding_version=9, items=[self.item])
        self.posts = []

        async def http(method, path, data=None, key=None):
            if method == 'GET':
                return self.items
            self.posts.append((path, data, key))
            return dict(status='submitted', interaction_id=key, binding_version=9, session_id='B')

        self.tools = SimpleNamespace(http=http, binding=AsyncMock(return_value=self.binding),
                                     read=AsyncMock(return_value={'status': 'waiting_user'}))
        self.bridge = Bridge(AsyncMock(), self.up, dsh=self.tools, voice_id='v')
        self.bridge.listening = True
        self.output = self.bridge.output = SpeechOutput(self.bridge, Mock(), lab=True)
        self.control = self.output.control
        self.prompt = dict(kind='approval', task='t', item=self.item, binding=self.binding, code='1203')
        self.addCleanup(self.output.close)

    async def emit(self, action, **data):
        await self.bridge.on_moss(json.dumps(dict(action=action, data=data)))

    async def speak(self, turn='new', text='确认一二零三'):
        await self.emit('input.speech.started')
        await self.emit('input.speech.stopped')
        await self.emit('input.transcript.done', text=text, turn=turn)
        if self.control.answer:
            await asyncio.gather(self.control.answer, return_exceptions=True)

    async def start(self):
        task = asyncio.create_task(self.output.speak('确认操作', 9, 'event', self.prompt))
        await asyncio.sleep(0)
        tag = self.output.active.event
        ids = dict(run_id='r', turn_id='t')
        await self.emit('response.created', **ids, client_event_id=tag)
        await self.emit('response.audio.started', **ids)
        return task, ids

    async def test_reminder_and_workflow_cannot_claim_the_same_playback(self):
        task = asyncio.create_task(self.output.speak('进度', 9))
        await asyncio.sleep(0)
        try:
            self.assertEqual((await self.bridge.speak_commentary('due', '开会')).reason, 'busy')
        finally:
            await self.output.interrupt()
            await task
        self.assertTrue((await self.bridge.speak_commentary('due', '开会')).sent)
        self.assertFalse(self.output.idle())
        late = dict(run_id='old', turn_id='old')
        await self.emit('response.created', **late, client_event_id='qi.dsh.expired')
        await self.emit('response.audio.started', **late)
        self.assertFalse(self.output.idle())
        self.bridge.clear_reminder_waiting('due')
        self.assertTrue(self.output.idle())

    async def test_pre_playback_input_aborts_even_after_audio_arrived(self):
        task, ids = await self.start()
        await self.emit('response.audio.context', **ids, chunk_id='1')
        await self.bridge.on_moss(b'\0\0' * 240)
        await self.emit('response.audio.done', **ids)
        await self.speak()
        await task
        self.assertFalse(self.control.waiting())
        self.assertTrue(self.bridge.replies['r', 't'].stop_requested)
        self.assertEqual([c.args[1] for c in self.output.outbox.mark.call_args_list],
                         ['accepted', 'audio', 'interrupted'])
        self.assertFalse(self.posts)

    async def test_empty_audio_no_consent(self):
        task, ids = await self.start()
        await self.emit('response.audio.done', **ids)
        await task
        await self.speak()
        self.assertFalse(self.posts)

    async def test_desktop_resolves_while_prompt_is_playing(self):
        task, _ = await self.start()
        await self.output.resolved('other')
        self.assertIsNotNone(self.output.active)
        await self.output.resolved('t')
        await task
        self.assertTrue(self.bridge.replies['r', 't'].stop_requested)
        await self.speak()
        self.assertFalse(self.posts)

    async def test_binding_switch_interrupts_playout_and_blocks_late_audio(self):
        task, ids = await self.start()
        await self.output.changed(10)
        await task
        self.assertTrue(self.bridge.replies['r', 't'].stop_requested)
        await self.emit('response.audio.started', run_id='chat', turn_id='next')
        late = dict(run_id='late', turn_id='prior')
        await self.emit('response.created', **late, client_event_id='qi.dsh.old')
        await self.emit('response.audio.started', **late)
        self.assertTrue(self.bridge.replies['late', 'prior'].stopped)
        self.assertFalse(self.bridge.replies['chat', 'next'].stop_requested)
        await self.speak()
        self.assertFalse(self.posts)

    async def test_exact_once_after_arm(self):
        self.control.arm(self.prompt)
        await self.speak()
        await self.speak('duplicate')
        self.assertEqual(self.posts, [('/interactions/qid/response',
            dict(expected_binding_version=9, kind='approval', decision='allow_once'), 'qid')])

    async def test_revision_old_turn_missing_speech_wrong_code_timeout_and_disconnect(self):
        await self.speak('old')
        self.control.arm(self.prompt)
        await self.speak('old')
        self.control.arm(self.prompt)
        await self.emit('input.transcript.done', turn='without-speech', text='确认1203')
        self.control.arm(self.prompt)
        await self.emit('input.transcript.revised', turn='old', text='确认1203')
        await self.speak('revised')
        self.control.arm(self.prompt)
        await self.speak('wrong', '好的，确认1203')
        self.control.arm(self.prompt)
        self.control.pending['expires'] = 0
        await self.speak('expired')
        self.control.arm(self.prompt)
        await self.output.changed(10)
        await self.output.changed(11)
        await self.speak('switch-back')
        self.control.arm(self.prompt)
        self.output.close()
        await self.speak('disconnected')
        self.assertFalse(self.posts)

    async def test_desktop_answer_and_switch_before_send(self):
        self.control.arm(self.prompt)
        self.items['items'] = []
        await self.speak('desktop')
        self.assertEqual(self.control.last_result, 'INTERACTION_STALE')
        self.control.arm(self.prompt)
        self.tools.binding.return_value = self.binding | dict(binding_version=11)
        await self.speak('stale')
        self.assertEqual(self.control.last_result, 'BINDING_VERSION_CONFLICT')
        self.assertFalse(self.posts)

    async def test_cancel_call_invalidation(self):
        self.control.arm(dict(kind='cancel', binding=self.binding, task='t', call='cancel', code='1203',
                              args=dict(task_id='t', expected_binding_version=9)))
        await self.emit('response.function_call.cancel_requested', call_id='cancel')
        self.assertFalse(self.control.waiting())
        await self.speak()
        self.assertFalse(self.posts)
