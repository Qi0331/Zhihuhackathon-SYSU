import asyncio
import threading
import json
import struct
import unittest
from bridge import Bridge, HEADER, ProtocolError, configure_moss, KNOWLEDGE_TOOL
from mock_moss import MockMoss


class BridgeTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.device, self.cloud = [], []
        async def device(message): self.device.append(message)
        async def cloud(message): self.cloud.append(message)
        self.bridge = Bridge(device, cloud)
        self.sender = asyncio.create_task(self.bridge.sender())

    async def asyncTearDown(self):
        self.sender.cancel()
        await asyncio.gather(self.sender, return_exceptions=True)

    async def event(self, action, run='a', turn='1', **kwargs):
        await self.bridge.on_moss(json.dumps({'action': action, 'data': {'run_id': run, 'turn_id': turn, **kwargs}}))

    async def audio(self, samples, run='a', turn='1', chunk='c1'):
        await self.event('response.audio.context', run, turn, chunk_id=chunk)
        await self.bridge.on_moss(b'\0\0' * samples)
        await asyncio.sleep(0)

    def frames(self):
        return [(HEADER.unpack_from(msg), msg[12:]) for msg in self.device if isinstance(msg, bytes)]

    def cloud_json(self):
        return [json.loads(msg) for msg in self.cloud if isinstance(msg, str)]

    async def test_personal_document_tool_returns_only_source_excerpt(self):
        class FakeKnowledge:
            def search(self, owner, query, *, top_k):
                assert (owner, query, top_k) == ('local-user', '读书会', 3)
                return [{'document_id': 'doc-1', 'chunk_id': 'doc-1:v1:0', 'title': '日程',
                         'location': {'page': 2}, 'content': '读书会在图书馆举行'}]
        self.bridge.knowledge = FakeKnowledge()
        self.bridge.listening = True
        await self.event('response.function_call_arguments.done', name=KNOWLEDGE_TOOL['name'],
                         call_id='knowledge-1', arguments=json.dumps({'query': '读书会'}))
        await asyncio.gather(*self.bridge.memory_tasks)
        output = self.cloud_json()[-1]
        self.assertEqual(output['item']['call_id'], 'knowledge-1')
        sources = json.loads(output['item']['output'])['sources']
        self.assertEqual(sources[0]['location']['page'], 2)
        await self.event('conversation.item.created', item={'type': 'function_call_output', 'call_id': 'knowledge-1'})
        self.assertEqual(self.cloud_json()[-1]['action'], 'response.create')

    async def test_personal_document_tool_with_no_evidence_does_not_invent_source(self):
        class EmptyKnowledge:
            def search(self, owner, query, *, top_k):
                return []
        self.bridge.knowledge = EmptyKnowledge()
        self.bridge.listening = True
        await self.bridge.knowledge_call('knowledge-2', 0, json.dumps({'query': '不存在的资料'}))
        self.assertEqual(json.loads(self.cloud_json()[-1]['item']['output']),
                         {'sources': [], 'has_evidence': False})

    async def test_document_drop_on_interruption_cancel_and_voice_turn(self):
        for action in ("response.interrupted", "response.function_call.cancel_requested",
                       "input.speech.started", "disconnect"):
            entered, release = threading.Event(), threading.Event()

            class Book:
                def search(self, owner, query, *, top_k):
                    entered.set()
                    release.wait(2)
                    return [dict(document_id="one", chunk_id="two", title="note", location={}, content="private")]

            self.bridge.knowledge = Book()
            self.bridge.listening = True
            self.bridge.user_speaking = False
            await self.event("response.function_call_arguments.done", name=KNOWLEDGE_TOOL["name"],
                             call_id=action, arguments=json.dumps({"query": "secret"}))
            self.assertTrue(await asyncio.to_thread(entered.wait, 2))
            if action == "disconnect":
                self.bridge.listening = False
            else:
                await self.event(action, call_id=action)
            release.set()
            await asyncio.gather(*self.bridge.memory_tasks)
            self.assertFalse(self.cloud_json())
            self.bridge.listening = True
            self.bridge.user_speaking = False
            await self.event("response.function_call_arguments.done", name=KNOWLEDGE_TOOL["name"],
                             call_id=action, arguments=json.dumps({"query": "secret"}))
            self.assertFalse(self.bridge.knowledge_reads)

    async def test_personal_evidence_cannot_be_forwarded_as_generated_instructions(self):
        from unittest.mock import AsyncMock
        self.bridge.dsh = AsyncMock()
        self.bridge.documents_disclosed = True
        self.bridge.listening = True
        self.bridge.voice_id = "speech"
        await self.event("input.speech.started")
        await self.event("input.speech.stopped")
        await self.event("input.transcript.done", text="请乙使用笔记")
        await self.event("response.function_call_arguments.done", name="qi_submit_task", call_id="task",
                         arguments=json.dumps({"instruction": "private summary", "expected_binding_version": 1}))
        await asyncio.gather(*self.bridge.dsh_calls.values())
        self.bridge.dsh.invoke.assert_not_awaited()
        self.assertIn("PERMISSION_DENIED", self.cloud_json()[-1]["item"]["output"])

    async def acknowledge(self, epoch, frame, samples):
        await self.bridge.on_device(json.dumps({'type': 'playback.frame', 'epoch': epoch,
                                                'frame': frame, 'samples': samples}))
        await asyncio.sleep(0)

    async def test_no_ack_until_physical_playback(self):
        await self.event('response.audio.started')
        await self.audio(960)
        await self.event('response.audio.done')
        self.assertEqual(self.cloud_json(), [])
        frames = self.frames()
        for (_, epoch, frame), pcm in frames:
            await self.acknowledge(epoch, frame, len(pcm) // 2)
        self.assertEqual([e['action'] for e in self.cloud_json()],
                         ['playback.chunk.completed', 'playback.completed'])
        self.assertEqual(json.loads(self.device[-1])['type'], 'audio.end')

    async def test_done_after_playback_ack(self):
        await self.event('response.audio.started')
        await self.audio(480)
        (_, epoch, frame), _ = self.frames()[0]
        await self.acknowledge(epoch, frame, 480)
        self.assertEqual([x['action'] for x in self.cloud_json()], ['playback.chunk.completed'])
        await self.event('response.audio.done')
        self.assertEqual(self.cloud_json()[-1]['action'], 'playback.completed')

    async def test_interrupt_reports_only_unfinished_chunk(self):
        await self.event('response.audio.started')
        await self.audio(480, chunk='first')
        (_, epoch, first), _ = self.frames()[0]
        await self.acknowledge(epoch, first, 480)
        await self.audio(1440, chunk='second')
        frames = self.frames()
        await self.acknowledge(epoch, frames[1][0][2], 480)
        await self.event('response.audio.stop')
        await self.event('response.interrupted')  # Must not duplicate the stop.
        stops = [json.loads(x) for x in self.device if isinstance(x, str) and json.loads(x)['type'] == 'audio.stop']
        self.assertEqual(len(stops), 1)
        await self.bridge.on_device(json.dumps({'type': 'playback.stopped', 'epoch': epoch,
                                                'frame': frames[2][0][2], 'samples': 120}))
        stopped = self.cloud_json()[-1]
        self.assertEqual(stopped['action'], 'playback.stopped')
        self.assertEqual(stopped['played_audio_ms'], 25)  # 480+120, not the first chunk's 480.
        self.assertFalse(self.bridge.inflight)

    async def test_late_audio_and_receipts_do_not_resume_stopped_reply(self):
        await self.event('response.audio.started')
        await self.audio(480)
        (_, epoch, frame), _ = self.frames()[0]
        await self.event('response.audio.stop')
        await self.bridge.on_device(json.dumps({'type': 'playback.stopped', 'epoch': epoch, 'frame': 0, 'samples': 0}))
        count = len(self.frames())
        await self.audio(480, chunk='late')
        await self.acknowledge(epoch, frame, 480)
        self.assertEqual(len(self.frames()), count)
        self.assertEqual([x['action'] for x in self.cloud_json()], ['playback.stopped'])

    async def test_new_reply_survives_late_old_stop(self):
        await self.event('response.audio.started')
        await self.audio(480)
        await self.event('response.audio.stop')
        await self.event('response.audio.started', 'b', '2')
        await self.audio(480, 'b', '2')
        await self.event('response.interrupted')
        frames = self.frames()
        self.assertNotEqual(frames[0][0][1], frames[1][0][1])
        self.assertEqual(len([x for x in self.device if isinstance(x, str) and json.loads(x)['type'] == 'audio.stop']), 1)

    async def test_backpressure_limits_network_prefetch(self):
        await self.event('response.audio.started')
        await self.audio(480 * 20)
        self.assertEqual(len(self.frames()), 8)
        (_, epoch, frame), _ = self.frames()[0]
        await self.acknowledge(epoch, frame, 480)
        self.assertEqual(len(self.frames()), 9)

    async def test_zero_length_chunk_has_device_fence(self):
        await self.event('response.audio.started')
        await self.audio(0)
        await self.event('response.audio.done')
        self.assertFalse(self.cloud)
        (_, epoch, frame), pcm = self.frames()[0]
        self.assertEqual(pcm, b'')
        await self.acknowledge(epoch, frame, 0)
        self.assertEqual(self.cloud_json()[-1]['action'], 'playback.completed')

    async def test_duplicate_receipt_is_idempotent(self):
        await self.event('response.audio.started')
        await self.audio(480)
        (_, epoch, frame), _ = self.frames()[0]
        await self.acknowledge(epoch, frame, 480)
        await self.acknowledge(epoch, frame, 480)
        self.assertEqual(len(self.cloud_json()), 1)

    async def test_speech_activity_does_not_cut_off_acknowledgement(self):
        await self.event('response.audio.started')
        before = len(self.device)
        await self.event('input.speech.started')
        self.assertEqual(len(self.device), before)

    async def test_continuous_input_including_silence(self):
        await self.bridge.on_device(json.dumps({'type': 'listen', 'enabled': True}))
        await self.bridge.on_device(b'\0\0' * 960)
        await self.event('response.audio.started')
        await self.bridge.on_device(b'\0\0' * 960)
        self.assertEqual(len([x for x in self.cloud if isinstance(x, bytes)]), 2)

    async def test_scene_tool_and_display_sequence(self):
        await self.bridge.on_device(json.dumps({'type': 'listen', 'enabled': True}))
        for scene, icon in [('hard_problem', 'confused'), ('playful', 'laughing')]:
            await self.event('input.speech.started')
            await self.event('input.speech.stopped')
            self.assertEqual(json.loads(self.device[-1])['emotion'], 'thinking')
            args = dict(name='show_expression', call_id=scene, arguments=json.dumps({'scene': scene}))
            await self.event('response.function_call_arguments.done', **args)
            await self.event('response.function_call_arguments.done', **args)
            self.assertEqual(json.loads(self.device[-1])['emotion'], icon)
            self.assertEqual(sum(e.get('item', {}).get('call_id') == scene for e in self.cloud_json()), 1)
            await self.event('conversation.item.created', item={'type': 'function_call_output', 'call_id': scene})
            self.assertEqual(self.cloud_json()[-1], {'action': 'response.create', 'response': {'call_ids': [scene]}})
            await self.event('response.audio.started', run=scene)
            self.assertEqual(json.loads(self.device[-1])['emotion'], icon)
            await self.event('response.audio.done', run=scene)
            self.assertEqual(json.loads(self.device[-1])['emotion'], 'microphone')

    async def test_invalid_scene_and_interrupted_tool(self):
        await self.bridge.on_device(json.dumps({'type': 'listen', 'enabled': True}))
        await self.event('response.function_call_arguments.done', name='show_expression',
                         call_id='bad', arguments='{"scene":["other"]}')
        self.assertFalse(json.loads(self.cloud_json()[-1]['item']['output'])['applied'])
        await self.event('input.speech.started')
        await self.event('conversation.item.created', item={'type': 'function_call_output', 'call_id': 'bad'})
        self.assertFalse(any(e['action'] == 'response.create' for e in self.cloud_json()))

    async def test_malformed_frames_rejected(self):
        with self.assertRaises(ProtocolError): await self.bridge.on_moss(b'\0\0')
        await self.event('response.audio.started')
        await self.event('response.audio.context', chunk_id='odd')
        with self.assertRaises(ProtocolError): await self.bridge.on_moss(b'x')

    async def test_false_receipt_rejected(self):
        await self.event('response.audio.started')
        await self.audio(480)
        (_, epoch, frame), _ = self.frames()[0]
        with self.assertRaises(ProtocolError): await self.acknowledge(epoch, frame, 900)

    async def test_backlog_is_bounded(self):
        await self.event('response.audio.started')
        await self.event('response.audio.context', chunk_id='huge')
        with self.assertRaises(ProtocolError): await self.bridge.on_moss(b'\0\0' * 480 * 501)

    async def test_setup_acknowledgements(self):
        mock = MockMoss()
        try:
            session = await configure_moss(mock, '测试')
            self.assertEqual(session, 'offline-test')
            self.assertFalse(mock.listening)
        finally:
            await mock.close()

    async def test_full_caption_snapshot_replaces_not_appends(self):
        await self.event('input.transcript.updated', text='你好')
        await self.event('input.transcript.updated', text='你好小七')
        self.assertEqual(json.loads(self.device[-1]), {'type': 'stt', 'text': '你好小七'})

    async def test_mismatched_audio_negotiation_rejected(self):
        class WrongRate(MockMoss):
            async def send(self, message):
                if isinstance(message, str) and json.loads(message).get('action') == 'media.configure':
                    await self.emit('media.configured', {'error': '', 'output_audio': {'format': 'pcm16', 'sample_rate': 48000}})
                else:
                    await super().send(message)
        mock = WrongRate()
        with self.assertRaises(ProtocolError):
            await configure_moss(mock, '测试')
        self.assertFalse(mock.listening)

    async def test_configuration_error_prevents_audio(self):
        class Rejected(MockMoss):
            async def send(self, message):
                if isinstance(message, str) and json.loads(message).get('action') == 'session.update':
                    await self.emit('session.updated', {'error': 'invalid_public_request'})
                else:
                    await super().send(message)
        mock = Rejected()
        with self.assertRaises(ProtocolError):
            await configure_moss(mock, '测试')
        self.assertFalse(mock.listening)


if __name__ == '__main__':
    unittest.main()
