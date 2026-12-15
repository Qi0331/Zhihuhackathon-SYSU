import asyncio
import json
import unittest
from unittest.mock import AsyncMock, Mock

from bridge import Bridge, configure_moss
from dsh_client import DshClient, DshError
from dsh_tools import DshTools, TOOLS, validate
from mock_moss import MockMoss
from personal_memory import MEMORY_TOOL

SUBMIT = {'instruction': 'synthetic', 'expected_binding_version': 1}
BOUND = {'bound': True, 'session_id': 'B', 'binding_version': 1}


class Plugin:
    def __init__(self):
        self.binding = BOUND.copy()
        self.allowed = 'public'
        self.sent = []
        self.caps = {'api_version': '1.0', 'sessions': {'list': True, 'workspaces': True,
                     'bind': True, 'create': True}, 'tasks': {'submit': True, 'status': True}}
        self.response = {'task_id': 't', 'session_id': 'B', 'status': 'accepted', 'binding_version': 1}

    async def request(self, method, path, body=None, key=None):
        self.sent.append((method, path, body, key))
        if key:
            if isinstance(self.response, Exception):
                raise self.response
            return self.response
        if path == '/capabilities':
            return self.caps
        if path == '/binding':
            return self.binding.copy()
        if path == '/sessions/B':
            return {'session_id': 'B', 'workspace_id': self.allowed, 'cwd': 'private'}
        if path.startswith('/sessions?'):
            return {'items': [await self.request('GET', '/sessions/B'),
                              {'session_id': 'A', 'workspace_id': 'hidden', 'title': 'private'}]}
        if path == '/tasks':
            return {'items': []}
        if path == '/tasks/t':
            self.binding['binding_version'] += 2
            return {'session_id': 'B', 'task_id': 't', 'status': 'completed', 'result_summary': 'private'}
        raise AssertionError(path)


class WorkflowTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.plugin = Plugin()
        self.confirm = AsyncMock(return_value=True)
        self.tools = DshTools(self.plugin, {'public'}, self.confirm)
        self.upstream, self.device = [], []

        async def up(raw):
            self.upstream.append(json.loads(raw))

        async def down(raw):
            self.device.append(json.loads(raw))

        self.bridge = Bridge(down, up, dsh=self.tools, voice_id='voice')
        self.bridge.listening = True

    async def event(self, action, **data):
        await self.bridge.on_moss(json.dumps({'action': action, 'data': data}))

    async def invoke(self, name='qi_submit_task', args=SUBMIT):
        return await self.tools.invoke('voice', 'call', name, args, lambda: True)

    async def test_opt_in_preserves_expression_and_memory(self):
        for enabled in [False, True]:
            mock = MockMoss()
            capture = AsyncMock(wraps=mock.send)
            mock.send = capture
            await configure_moss(mock, 'test', memory=True, dsh=enabled)
            update = json.loads(capture.await_args_list[1].args[0])
            names = [tool['name'] for tool in update['session']['tools']]
            self.assertEqual(names, ['show_expression', MEMORY_TOOL['name']] + (list(TOOLS) if enabled else []))

    async def test_personal_tools_and_dsh_share_configuration_and_acknowledgements(self):
        mock = MockMoss()
        mock.send = AsyncMock(wraps=mock.send)
        await configure_moss(mock, 'test', memory=True, reminders=True, knowledge=True, dsh=True)
        session = json.loads(mock.send.await_args_list[1].args[0])['session']
        names = [tool['name'] for tool in session['tools']]
        self.assertCountEqual(names, ['show_expression', MEMORY_TOOL['name'], 'personal_reminder',
                                      'search_personal_documents', *TOOLS])
        self.bridge.reminders = Mock()
        self.bridge.reminders.handle.return_value = {'ok': True}
        self.bridge.knowledge = Mock()
        self.bridge.knowledge.search.return_value = []
        for name in ('personal_reminder', 'search_personal_documents'):
            await self.event('response.function_call_arguments.done', name=name, call_id=name,
                             arguments='{"query":"test"}')
            await asyncio.gather(*self.bridge.memory_tasks)
            item = self.upstream[-1]['item']
            self.assertEqual(item['call_id'], name)
            for _ in range(2):
                await self.event('conversation.item.created', item=item)
        self.assertEqual([event['response']['call_ids'] for event in self.upstream
                          if event['action'] == 'response.create'],
                         [['personal_reminder'], ['search_personal_documents']])
        self.assertFalse(self.bridge.dsh_seen)

    async def test_scope_capability_and_schema_before_effect(self):
        for args in [dict(SUBMIT, cwd='x'), dict(SUBMIT, expected_binding_version=True), {},
                     dict(SUBMIT, instruction='  '), dict(SUBMIT, instruction='x' * 16001)]:
            with self.assertRaises(DshError):
                validate('qi_submit_task', args)
        result = await self.invoke('qi_list_sessions', {})
        self.assertEqual(result['data']['items'], [{'workspace_id': 'public', 'session_id': 'B'}])
        self.plugin.allowed = 'hidden'
        self.assertEqual((await self.invoke())['code'], 'PERMISSION_DENIED')
        self.assertNotIn('session_id', (await self.invoke('qi_get_binding', {}))['data'])
        self.plugin.caps['sessions'].pop('workspaces')
        self.assertEqual((await self.invoke('qi_list_workspaces', {}))['code'], 'CAPABILITY_UNAVAILABLE')
        self.plugin.caps['api_version'] = '2.0'
        self.assertEqual((await self.invoke())['code'], 'CAPABILITY_UNAVAILABLE')
        self.confirm.assert_not_called()
        self.assertFalse(any(entry[3] for entry in self.plugin.sent))

    def test_explicit_delegation_only(self):
        from desktop_voice import submission
        self.assertEqual(submission('小七，请给当前工作会话提交任务，计算二加三。'), '计算二加三')
        for text in ('二加三', '不要给当前工作会话提交任务，计算二加三',
                     '如果给当前工作会话提交任务，算二加三', '给当前工作会话提交任务，',
                     '给当前工作会话提交任务可以吗？', '给当前工作会话提交任务，取消'):
            self.assertIsNone(submission(text))

    async def test_direct_submit_ignores_competing_model_and_requires_approval(self):
        task = await self.voice_request(direct=True)
        self.assertFalse(any(r[3] for r in self.plugin.sent))
        await self.event('response.audio.started', run_id='guess', turn_id='t')
        self.assertTrue(self.bridge.replies['guess', 't'].stopped)
        self.assertEqual(await self.voice_reply(task), 1)
        writes = [r for r in self.plugin.sent if r[3]]
        self.assertEqual(writes[0][2]['instruction'], '计算二加三')
        self.assertFalse(any(r.get('item', {}).get('call_id') == 'local-1' for r in self.upstream))

    async def test_delegation_split_at_pauses(self):
        from desktop_voice import DesktopVoiceApproval
        from dsh_voice import SpeechOutput
        b = self.bridge
        b.approval = DesktopVoiceApproval(b)
        b.output = SpeechOutput(b, Mock())
        b.start_dsh = Mock()

        async def utter(index, words):
            await self.event('input.speech.started', turn=str(index))
            await self.event('input.speech.stopped')
            await self.event('input.transcript.done', turn=str(index), text=words)

        await utter(1, '请给当前工作会话提交任务。')
        await utter(2, '计算六乘九。')
        await utter(3, '只回复中文结果。')
        b.start_dsh.assert_not_called()
        await asyncio.sleep(1.3)
        b.start_dsh.assert_called_once()
        self.assertEqual(b.start_dsh.call_args.args[0]['arguments']['instruction'], '计算六乘九，只回复中文结果')
        await utter(4, '给当前工作会话提交任务')
        await utter(5, '下一项')
        await b.output.changed(2)
        self.assertIsNone(b.approval.command)
        self.assertIsNone(b.approval.timer)
        await utter(6, '给当前工作会话提交任务')
        b.approval.fragments_until = 1
        await utter(7, '这是普通闲聊')
        self.assertFalse(b.approval.owns_turn())
        b.start_dsh.assert_called_once()

    async def test_direct_deny(self):
        task = await self.voice_request(direct=True)
        self.assertEqual(await self.voice_reply(task, '不要'), 0)

    async def test_direct_switch(self):
        task = await self.voice_request(direct=True)
        self.plugin.binding['binding_version'] += 1
        self.assertEqual(await self.voice_reply(task), 0)

    async def voice_request(self, played=True, name='qi_submit_task', args=SUBMIT, direct=False):
        from desktop_voice import DesktopVoiceApproval
        from dsh_voice import SpeechOutput
        b = self.bridge
        b.output = SpeechOutput(b, Mock())
        b.approval = DesktopVoiceApproval(b)
        self.tools.confirm = b.approval.confirm
        await self.event('input.speech.started', turn='a')
        if direct:
            await self.event('input.transcript.done', turn='a', text='请给当前工作会话提交任务，计算二加三')
            self.assertFalse(b.dsh_calls)
            await self.event('input.speech.stopped')
            task = b.dsh_calls[f'local-{b.speech_turn}']
            b.start_dsh(dict(call_id='race', name=name, arguments=args))
        else:
            await self.event('input.speech.stopped')
            await self.event('input.transcript.done', turn='a', text='提交合成任务')
            b.start_dsh(dict(call_id='submit', name=name, arguments=args))
            task = b.dsh_calls['submit']
        for _ in range(100):
            await asyncio.sleep(.005)
            if b.output.active:
                break
        self.assertTrue(b.output.active)
        if played:
            ids = dict(run_id='r', turn_id='t')
            await self.event('response.created', **ids, client_event_id=b.output.active.event)
            await self.event('response.audio.started', **ids)
            await self.event('response.audio.context', **ids, chunk_id='c')
            await b.on_moss(bytes(480))
            await self.event('response.audio.done', **ids)
            sender = asyncio.create_task(b.sender())
            try:
                await asyncio.sleep(.01)
                frame = next(iter(b.inflight.values()))
                await b.on_device(json.dumps(dict(type='playback.frame', epoch=frame.reply.epoch,
                                                  frame=frame.frame_id, samples=frame.samples)))
            finally:
                sender.cancel()
                await asyncio.gather(sender, return_exceptions=True)
            self.assertTrue(b.approval.expires)
        return task

    async def voice_reply(self, task, text='确认执行。', turn='b'):
        await self.event('input.speech.started', turn=turn)
        await self.event('input.speech.stopped')
        await self.event('input.transcript.done', turn=turn, text=text)
        await asyncio.wait_for(asyncio.gather(task, return_exceptions=True), 1)
        self.confirm.assert_not_called()
        return len([r for r in self.plugin.sent if r[3]])

    async def test_board_voice_approval_once(self):
        task = await self.voice_request()
        self.assertEqual(await self.voice_reply(task), 1)
        self.assertEqual(await self.voice_reply(task), 1)

    async def test_board_voice_no_receipt(self):
        self.assertEqual(await self.voice_reply(await self.voice_request(False)), 0)

    async def test_board_voice_decline(self):
        self.assertEqual(await self.voice_reply(await self.voice_request(), '不要确认执行'), 0)

    async def test_board_voice_replayed_turn(self):
        self.assertEqual(await self.voice_reply(await self.voice_request(), turn='a'), 0)

    async def test_board_voice_switched(self):
        task = await self.voice_request()
        self.plugin.binding['binding_version'] += 2
        self.assertEqual(await self.voice_reply(task), 0)

    async def test_local_prompt_uses_board_ack_without_cloud_audio(self):
        await self.local_prompt('qi_create_session', {'workspace_id': 'public', 'expected_binding_version': 1})

    async def test_submit_uses_the_exact_local_prompt(self):
        await self.local_prompt('qi_submit_task', SUBMIT)

    async def local_prompt(self, name, args):
        from unittest.mock import patch
        from desktop_voice import describe
        self.tools.local_prompt = True
        if name == 'qi_create_session':
            self.plugin.response = dict(created=True, bound=True, binding_version=2, session_id='new')
        with patch('desktop_voice.prompt_audio', return_value=bytes(480)) as synth:
            task = await self.voice_request(False, name=name, args=args)
            synth.assert_called_once_with(describe(name, args))
            b = self.bridge
            sender = asyncio.create_task(b.sender())
            try:
                for _ in range(100):
                    if b.inflight:
                        break
                    await asyncio.sleep(.01)
                self.assertFalse(b.approval.expires)
                frame = next(iter(b.inflight.values()))
                self.assertTrue(frame.reply.local)
                await b.on_device(json.dumps(dict(type='playback.frame', epoch=frame.reply.epoch,
                                                  frame=frame.frame_id, samples=frame.samples)))
                self.assertTrue(b.approval.expires)
                self.assertEqual(await self.voice_reply(task), 1)
                self.assertFalse(any(r['action'].startswith('playback.') for r in self.upstream))
            finally:
                sender.cancel()
                await asyncio.gather(sender, return_exceptions=True)

    async def test_creation_waits_for_one_explicit_answer(self):
        global_args = {'workspace_id': 'public', 'expected_binding_version': 1}
        self.plugin.response = dict(created=True, bound=True, binding_version=2, session_id='new')
        task = await self.voice_request(name='qi_create_session', args=global_args)
        self.assertFalse(any(row[3] for row in self.plugin.sent))
        self.assertEqual(await self.voice_reply(task), 1)
        posts = [row for row in self.plugin.sent if row[3]]
        self.assertEqual(posts[0][1], '/sessions')
        self.assertTrue(posts[0][2]['bind_after_create'])
        self.assertTrue(json.loads(self.upstream[-1]['item']['output'])['data']['bound'])

    async def test_noise_then_approval_without_extending_deadline(self):
        task = await self.voice_request()
        deadline = self.bridge.approval.expires
        for index, text in enumerate(['', '嗯。', '是否执行？', '嗯嗯', '确认执']):
            await self.event('input.speech.started')
            await self.event('input.speech.stopped')
            await self.event('input.transcript.done', turn=f'noise{index}', text=text)
            self.assertEqual(self.bridge.approval.expires, deadline)
            self.assertFalse(self.bridge.approval.answer.done())
        self.assertEqual(await self.voice_reply(task, '确认，执行。'), 1)

    async def test_transcript_before_end_waits_for_stop(self):
        task = await self.voice_request()
        await self.event('input.speech.started', turn_id='next')
        await self.event('input.transcript.done', turn_id='next', text='确认执行')
        self.assertFalse(self.bridge.approval.answer.done())
        await self.event('input.speech.stopped')
        await asyncio.wait_for(task, 1)
        self.assertEqual(len([r for r in self.plugin.sent if r[3]]), 1)

    async def test_partial_veto_cannot_be_overridden_by_final_yes(self):
        task = await self.voice_request()
        await self.event('input.speech.started', turn='b')
        await self.event('input.transcript.updated', turn='b', text='取消')
        await self.event('input.speech.stopped')
        await self.event('input.transcript.done', turn='b', text='确认执行')
        await task
        self.assertFalse(any(r[3] for r in self.plugin.sent))

    async def test_new_speech_can_revoke_provisional_yes(self):
        task = await self.voice_request()
        await self.event('input.speech.started', turn='b')
        await self.event('input.speech.stopped')
        await self.event('input.transcript.done', turn='b', text='确认执行')
        await asyncio.sleep(.1)
        await self.event('input.speech.started', turn='c')
        await asyncio.gather(task, return_exceptions=True)
        self.assertFalse(any(r[3] for r in self.plugin.sent))

    async def test_board_voice_expired(self):
        task = await self.voice_request()
        self.bridge.approval.expires = 1
        self.assertEqual(await self.voice_reply(task), 0)

    async def test_empty_task_list_can_have_manual_desktop_work(self):
        self.tools.session = AsyncMock(return_value={'blank': False, 'running': True,
                                      'pending_input': True, 'title': 'secret'})
        result = await self.tools.read('qi_list_tasks', {})
        self.assertEqual(result, {'items': [], 'session_state': {
            'running': True, 'blank': False, 'pending_input': True}})

    async def test_decline_or_switch_back_during_confirmation(self):
        self.confirm.return_value = False
        self.assertEqual((await self.invoke())['code'], 'PERMISSION_DENIED')

        async def switch(*_):
            self.plugin.binding['binding_version'] += 2
            return True

        self.confirm.side_effect = switch
        self.assertEqual((await self.invoke())['code'], 'BINDING_VERSION_CONFLICT')
        self.assertFalse(any(entry[3] for entry in self.plugin.sent))

    async def test_late_task_result_removed_even_after_switch_back(self):
        answer = await self.invoke('qi_get_task', {'task_id': 't'})
        self.assertEqual(answer, {'ok': False, 'code': 'BINDING_VERSION_CONFLICT'})

    async def test_uncertain_receipt_rechecks_tasks_without_resubmitting(self):
        for problem in (DshError('OUTCOME_UNKNOWN'), {'status': 'accepted', 'session_id': 'other'}):
            self.plugin.sent.clear()
            self.plugin.response = problem
            result = await self.invoke()
            self.assertEqual(result['code'], 'OUTCOME_UNKNOWN')
            self.assertEqual(result['observed']['visible_tasks'], 0)
            writes = [entry for entry in self.plugin.sent if entry[3]]
            self.assertEqual(len(writes), 1)
            self.assertEqual(writes[0][:3], ('POST', '/tasks', SUBMIT))
            self.assertEqual(len(writes[0][3]), 64)

    async def test_partial_creation_not_promoted(self):
        self.plugin.response = {'created': True, 'bound': False, 'session_id': 'new', 'private': 'hidden'}
        answer = await self.invoke('qi_create_session', {'workspace_id': 'public', 'expected_binding_version': 1})
        self.assertEqual(answer['data'], {'created': True, 'bound': False, 'session_id': 'new'})

    async def test_no_effect_after_interruption_or_cancellation(self):
        for action in ('input.speech.started', 'response.function_call.cancel_requested', 'listen-off'):
            self.bridge.listening = True
            await self.event('input.speech.started')
            await self.event('input.speech.stopped')
            await self.event('input.transcript.done', text='合成任务')
            entered, release = asyncio.Event(), asyncio.Event()

            async def pending(*_):
                entered.set()
                await release.wait()
                return True

            self.confirm.side_effect = pending
            await self.event('response.function_call_arguments.done', call_id=action,
                             name='qi_submit_task', arguments=json.dumps(SUBMIT))
            await asyncio.wait_for(entered.wait(), 1)
            if action == 'listen-off':
                await self.bridge.on_device('{"type":"listen","enabled":false}')
            else:
                await self.event(action, call_id=action)
            release.set()
            await asyncio.gather(*self.bridge.dsh_calls.values(), return_exceptions=True)
        self.assertFalse(any(entry[3] for entry in self.plugin.sent))
        self.assertFalse(any(item['action'] == 'conversation.item.create' for item in self.upstream))

    async def test_disconnect_during_confirmation_never_dispatches(self):
        started = asyncio.Event()

        async def disconnect(*_):
            started.set()
            await asyncio.Future()

        self.confirm.side_effect = disconnect
        await self.event('input.speech.started')
        await self.event('input.speech.stopped')
        await self.event('input.transcript.done', text='合成任务')
        await self.event('response.function_call_arguments.done', call_id='offline',
                         name='qi_submit_task', arguments=SUBMIT)
        await asyncio.wait_for(started.wait(), 1)
        self.bridge.listening = False
        self.bridge.invalidate_calls()
        await asyncio.gather(*self.bridge.dsh_calls.values(), return_exceptions=True)
        self.assertFalse(self.tools.lock.locked())
        self.assertFalse(any(row[3] for row in self.plugin.sent))
        self.assertEqual(self.upstream, [])

    async def test_duplicate_and_ack_execute_and_continue_once(self):
        await self.event('input.speech.started')
        await self.event('input.speech.stopped')
        call = dict(type='function_call', call_id='x', name='qi_submit_task', arguments=SUBMIT)
        await self.event('response.done', response={'output': [call, call]})
        await self.event('input.transcript.done', text='合成任务')
        await asyncio.gather(*self.bridge.dsh_calls.values())
        await self.event('response.function_call_arguments.done', **call)
        self.assertEqual(len(self.upstream), 1)
        self.assertEqual(len([row for row in self.plugin.sent if row[3]]), 1)
        for _ in range(2):
            await self.event('conversation.item.created', item=self.upstream[0]['item'])
        self.assertEqual([row['action'] for row in self.upstream], ['conversation.item.create', 'response.create'])
        self.assertEqual(self.upstream[-1]['response'], {'call_ids': ['x']})

    async def test_accepted_only_suppresses_followup_queries_until_next_speech(self):
        async def call(name, args):
            await self.event('response.function_call_arguments.done', call_id=str(len(self.upstream)),
                             name=name, arguments=args)
            await asyncio.gather(*self.bridge.dsh_calls.values())
            return json.loads(self.upstream[-1]['item']['output'])

        async def speak(text):
            await self.event('input.speech.started')
            await self.event('input.speech.stopped')
            await self.event('input.transcript.done', text=text)

        await speak('提交任务')
        self.confirm.return_value = False
        self.assertNotIn('reply', await call('qi_submit_task', SUBMIT))
        self.assertTrue((await call('qi_list_tasks', {}))['ok'])
        self.confirm.return_value = True
        self.assertEqual((await call('qi_submit_task', SUBMIT))['code'], 'DUPLICATE_SUBMISSION')
        await speak('请重新提交一次')
        receipt = await call('qi_submit_task', SUBMIT)
        self.assertEqual(receipt['data']['status'], 'accepted')
        before = len(self.plugin.sent)
        self.assertTrue((await call('qi_get_task', {'task_id': 't'}))['skipped'])
        self.assertTrue((await call('qi_list_tasks', {}))['skipped'])
        self.assertEqual(len(self.plugin.sent), before)
        skipped = self.upstream[-2:]
        before_ack = len(self.upstream)
        for output in skipped:
            await self.event('conversation.item.created', item=output['item'])
        self.assertEqual(len(self.upstream), before_ack)
        await speak('刚才那个任务怎么样了？')
        self.assertTrue((await call('qi_list_tasks', {}))['ok'])

    async def test_second_submit_with_new_id_same_turn_is_blocked(self):
        await self.event('input.speech.started')
        await self.event('input.speech.stopped')
        await self.event('input.transcript.done', text='合成任务')
        for call in ('first', 'second'):
            await self.event('response.function_call_arguments.done', call_id=call,
                             name='qi_submit_task', arguments=SUBMIT)
            await asyncio.gather(*self.bridge.dsh_calls.values())
        self.assertEqual(self.confirm.await_count, 1)
        self.assertEqual(len([row for row in self.plugin.sent if row[3]]), 1)
        self.assertIn('DUPLICATE_SUBMISSION', self.upstream[-1]['item']['output'])

    async def test_confirmation_expired_never_posts(self):
        self.confirm.side_effect = TimeoutError
        self.assertEqual((await self.invoke())['code'], 'CONFIRMATION_EXPIRED')
        self.assertFalse(any(entry[3] for entry in self.plugin.sent))

    async def test_offline_dsh_does_not_disable_chat(self):
        async def disconnect(reader, writer):
            writer.close()
            await writer.wait_closed()

        server = await asyncio.start_server(disconnect, '127.0.0.1', 0)
        self.addCleanup(server.close)
        self.tools.http = DshClient(f'http://127.0.0.1:{server.sockets[0].getsockname()[1]}', 'synthetic').request
        await self.event('response.function_call_arguments.done', call_id='x', name='qi_get_binding')
        await asyncio.gather(*self.bridge.dsh_calls.values())
        self.assertEqual(json.loads(self.upstream[0]['item']['output'])['code'], 'DSH_UNAVAILABLE')
        await self.event('output.transcript.done', text='普通回答')
        self.assertEqual(self.device[-1]['text'], '普通回答')
        self.assertTrue(self.bridge.listening)


class TransportTests(unittest.IsolatedAsyncioTestCase):
    def test_loopback_and_credential_boundary(self):
        for host in ['localhost', '192.168.1.1', 'example.org', '127.0.0.1@other', 'bad@127.0.0.1']:
            with self.assertRaises(ValueError):
                DshClient('http://' + host + ':8080', 'synthetic')
        for suffix in ['/other', '?token=x', '#frag']:
            with self.assertRaises(ValueError):
                DshClient('http://127.0.0.1:8080' + suffix, 'synthetic')
        with self.assertRaises(ValueError):
            DshClient('http://[::1]:8080', 'synthetic', ['synthetic'])

    async def test_never_follows_redirect_or_accepts_foreign_trace(self):
        seen = []

        async def handler(reader, writer):
            seen.append(await reader.readuntil(b'\r\n\r\n'))
            status = b'302 Found' if len(seen) == 1 else b'200 OK'
            writer.write(b'HTTP/1.1 ' + status + b'\r\nLocation: /other\r\nConnection: close\r\n\r\n'
                         b'{"request_id":"wrong","data":{"status":"accepted"}}')
            await writer.drain()
            writer.close()
            await writer.wait_closed()

        async with await asyncio.start_server(handler, '127.0.0.1', 0) as server:
            client = DshClient(f'http://127.0.0.1:{server.sockets[0].getsockname()[1]}', 'synthetic')
            for _ in range(2):
                with self.assertRaisesRegex(DshError, 'OUTCOME_UNKNOWN'):
                    await client.request('POST', '/tasks', SUBMIT, 'original')
        self.assertEqual(len(seen), 2)
        for headers in seen:
            self.assertIn(b'Authorization: Bearer synthetic', headers)
            self.assertIn(b'Idempotency-Key: original', headers)
            self.assertIn(b'POST /api/qi/v1/dsh/tasks ', headers)
        self.assertNotEqual(*seen)
