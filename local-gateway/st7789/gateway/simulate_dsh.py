"""Companion to run-m0.mjs --m4. Only use the runner's disposable profile."""
import asyncio
import json
import os
from pathlib import Path
from uuid import uuid4

from websockets.asyncio.client import connect
from websockets.asyncio.server import serve

from dsh_tools import DshTools, TOOLS
from dsh_client import DshClient
from mock_moss import MockMoss
from server import relay


class ScriptedMoss(MockMoss):
    def __init__(self, memory=False):
        super().__init__(auto_tone=False)
        self.memory = memory
        self.outputs = asyncio.Queue()
        self.calls = set()
        self.continuations = set()

    async def send(self, message):
        await super().send(message)
        if not isinstance(message, str):
            return
        event = json.loads(message)
        if event['action'] == 'session.update':
            names = {tool['name'] for tool in event['session']['tools']}
            assert names == set(TOOLS) | {'show_expression'} | ({'personal_memory'} if self.memory else set())
        if event['action'] == 'conversation.item.create':
            item = event['item']
            result = json.loads(item['output'])
            await self.emit('conversation.item.created', {'item': item})
            await self.outputs.put((item['call_id'], result))
        if event['action'] == 'response.create':
            assert set(event['response']) == {'call_ids'}
            call_id, = event['response']['call_ids']
            assert call_id not in self.continuations
            self.continuations.add(call_id)
            if event.get('event_id', '').startswith('qi.submit.'):
                ids = dict(run_id=uuid4().hex, turn_id=uuid4().hex)
                await self.emit('response.created', dict(**ids, client_event_id=event['event_id']))
                await self.emit('response.ended', dict(**ids, status='completed'))

    async def call(self, name, *, error=None, **args):
        self.calls.add(name)
        await self.emit('input.speech.started', {})
        await self.emit('input.speech.stopped', {})
        await self.emit('input.transcript.done', {'text': '合成测试指令', 'turn': uuid4().hex})
        call = {'type': 'function_call', 'call_id': uuid4().hex, 'name': name, 'arguments': json.dumps(args)}
        await self.emit('response.function_call_arguments.done', call)
        await self.emit('response.done', {'response': {'output': [call]}})
        async with asyncio.timeout(8):
            cid, result = await self.outputs.get()
            assert cid == call['call_id']
            while cid not in self.continuations:
                await asyncio.sleep(.005)
        if error:
            assert result.get('code') == error
            return
        assert result.get('ok') is True, (name, result.get('code'))
        if name == 'qi_bind_session':
            assert 'unknowns' in result['handover']
        return result['data']


async def scenario(moss, root, profile):
    call = moss.call
    workspace = profile['workspaceId']
    assert [w['workspace_id'] for w in (await call('qi_list_workspaces'))['items']] == [workspace]
    await call('qi_list_sessions', workspace_id=profile['hiddenWorkspaceId'], error='PERMISSION_DENIED')
    listed = await call('qi_list_sessions', workspace_id=workspace)
    assert [s['session_id'] for s in listed['items']] == [profile['a']]
    first = await call('qi_get_binding')
    assert first['session_id'] == profile['a']
    made = await call('qi_create_session', workspace_id=workspace, expected_binding_version=first['binding_version'])
    assert made['created'] and made['bound']
    sid = made['session_id']
    assert (await call('qi_get_session', session_id=sid))['workspace_id'] == workspace
    cleared = await call('qi_unbind_session', expected_binding_version=made['binding_version'])
    bound = await call('qi_bind_session', session_id=sid, expected_binding_version=cleared['binding_version'])
    v = {'expected_binding_version': bound['binding_version']}
    (root / 'm4-manual').write_text(sid, encoding='utf-8')
    async with asyncio.timeout(8):
        while not (root / 'm4-manual-done').exists():
            await asyncio.sleep(.05)
    assert (await call('qi_get_binding')) == bound
    await call('qi_submit_task', instruction='stale', expected_binding_version=made['binding_version'],
               error='BINDING_VERSION_CONFLICT')

    async def wait(task, status):
        async with asyncio.timeout(10):
            while True:
                data = await call('qi_get_task', task_id=task['task_id'])
                assert data['session_id'] == sid
                if data['status'] == status:
                    return data
                await asyncio.sleep(.05)

    task = await call('qi_submit_task', instruction='m1-fixture: list unfinished items', **v)
    assert task['status'] == 'accepted'
    assert (await wait(task, 'completed'))['result_summary']
    assert len((await call('qi_list_tasks'))['items']) == 1
    summary = await call('qi_handover_summary', session_id=sid)
    assert summary['remaining'] == ['replay、delivery']
    assert (root / 'workspace' / 'remaining.txt').read_text(encoding='utf-8') == 'replay、delivery\n' * 2

    active = await call('qi_submit_task', instruction='m1-fixture: hold', **v)
    await wait(active, 'running')
    await call('qi_cancel_task', task_id=active['task_id'], error='CANCEL_UNSAFE', **v)
    guided = await call('qi_guide_task', task_id=active['task_id'], instruction='m1-fixture: continue',
                        delivery='queue', **v)
    assert guided['guidance_id'] and guided['task_status'] == 'running'
    queued = await call('qi_submit_task', instruction='m1-fixture: remove', **v)
    await wait(queued, 'queued')
    cancel = await call('qi_cancel_task', task_id=queued['task_id'], **v)
    assert cancel['status'] == 'cancel_requested'
    await wait(queued, 'cancelled')
    (root / 'finish-held').touch()
    await wait(active, 'completed')
    assert (await call('qi_set_reporting_mode', mode='detailed'))['mode'] == 'detailed'
    assert (await call('qi_get_reporting_mode'))['mode'] == 'detailed'
    assert moss.calls == set(TOOLS)
    return dict(tools=len(moss.calls), checklist_tasks=1, artifact=True, manual_isolation=True,
                duplicate_output=False, queued_cancel=True, active_cancel='CANCEL_UNSAFE')


async def main():
    root = Path(os.environ['QI_DSH_M0_ROOT'])
    if (not __debug__ or os.environ.get('QI_DSH_M4') != '1' or root / 'home' != Path(os.environ['DSH_HOME'])
            or not (root / 'm1-ready.json').exists()):
        raise SystemExit('Use the isolated --m4 runner')
    profile = json.loads((root / 'm1-ready.json').read_text(encoding='utf-8'))
    client = DshClient(os.environ['QI_DSH_ORIGIN'], os.environ['QI_DSH_API_TOKEN'])
    moss = ScriptedMoss()

    async def authorize(name, args, binding):
        return (args.get('instruction', '').startswith('m1-fixture:') if 'instruction' in args
                else name in ('qi_bind_session', 'qi_unbind_session', 'qi_create_session',
                              'qi_cancel_task', 'qi_set_reporting_mode'))

    async def handler(device):
        await relay(device, moss, '模拟设备', dsh=DshTools(client, {profile['workspaceId']}, authorize))

    async with serve(handler, '127.0.0.1', 0) as listener:
        async with connect(f'ws://127.0.0.1:{listener.sockets[0].getsockname()[1]}', proxy=None) as device:
            await device.send(json.dumps(dict(type='hello', version=1, input_rate=16000, output_rate=24000)))
            assert json.loads(await device.recv())['type'] == 'hello'
            await device.send(json.dumps(dict(type='listen', enabled=True)))
            assert json.loads(await device.recv())['emotion'] == 'microphone'
            async def drain():
                async for _ in device:
                    pass
            reader = asyncio.create_task(drain())
            try:
                print(json.dumps(await scenario(moss, root, profile)))
            finally:
                reader.cancel()
                await asyncio.gather(reader, return_exceptions=True)


if __name__ == '__main__':
    asyncio.run(main())
