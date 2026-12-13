"""Fault injection only for the disposable --m4 --voice profile."""
import asyncio
import json
from uuid import uuid4

from dsh_client import DshError
from dsh_tools import DshTools


async def lose_response(tools, name, args):
    # Lose the first receipt at the transport boundary. Only the harness can replay it.
    sent = []

    async def drop(method, path, body=None, key=None):
        result = await tools.http(method, path, body, key)
        if key:
            sent.append((method, path, body, key))
            raise DshError('OUTCOME_UNKNOWN')
        return result

    async def approve(*_):
        return True

    caller = DshTools(tools.client, tools.allowed, approve)
    caller.http = drop
    result = await caller.invoke('trial', uuid4().hex, name, args, lambda: True)
    assert result['code'] == 'OUTCOME_UNKNOWN' and not result['retryable']
    request, = sent
    first, second = await asyncio.gather(tools.http(*request), tools.http(*request))
    assert first == second
    return request, first


async def wait_status(tools, task, expected):
    async with asyncio.timeout(8):
        while True:
            state = await tools.read('qi_get_task', dict(task_id=task['task_id']))
            if state['status'] == expected:
                return
            assert state['status'] not in ('failed', 'completed', 'cancelled'), state['status']
            await asyncio.sleep(.03)


async def restore_trial(tools, original, owned, mode):
    # Only called in a disposable profile. V1 has no conditional write for reporting mode.
    current = await tools.http('GET', '/sync')
    if current['binding'] != owned or current['reporting_mode'] != mode:
        return False
    await tools.http('PUT', '/binding', dict(session_id=original['binding']['session_id'],
                     expected_binding_version=owned['binding_version']), uuid4().hex)
    restored = await tools.http('GET', '/sync')
    if (restored['binding_version'] != owned['binding_version'] + 1
            or restored['binding'] != dict(original['binding'], binding_version=restored['binding_version'])
            or restored['reporting_mode'] != mode):
        return False
    await tools.http('PUT', '/reporting-mode', dict(mode=original['reporting_mode']['mode']), uuid4().hex)
    return True


async def exercise(root, profile, tools, reports, memory, connected):
    original = await tools.http('GET', '/sync')
    workspace = dict(workspace_id=profile['workspaceId'])
    before = await tools.read('qi_list_sessions', workspace)
    assert not before['has_more']
    create, made = await lose_response(tools, 'qi_create_session',
                                       dict(**workspace, expected_binding_version=original['binding_version']))
    after = await tools.read('qi_list_sessions', workspace)
    assert made['bound'] and not after['has_more'] and len(after['items']) == len(before['items']) + 1
    trial = await tools.binding()
    assert trial['session_id'] == made['session_id'] and trial['binding_version'] == original['binding_version'] + 1
    v = dict(expected_binding_version=trial['binding_version'])
    mode = await tools.http('PUT', '/reporting-mode',
                            dict(mode='brief' if original['reporting_mode']['mode'] == 'detailed' else 'detailed'),
                            uuid4().hex)
    submit, active = await lose_response(tools, 'qi_submit_task', dict(instruction='m1-fixture: gate m2-fault', **v))
    await wait_status(tools, active, 'running')
    assert [row['task_id'] for row in (await tools.read('qi_list_tasks', {}))['items']] == [active['task_id']]

    # A desktop switch during voice confirmation wins.
    async def switch(*_):
        await tools.http('PUT', '/binding', dict(session_id=profile['a'], **v), uuid4().hex)
        return True

    voice = DshTools(tools.client, tools.allowed, switch)
    result = await voice.invoke('trial', uuid4().hex, 'qi_guide_task', dict(task_id=active['task_id'],
                                delivery='queue', instruction='stale', **v), lambda: True)
    assert result['code'] == 'BINDING_VERSION_CONFLICT'
    manual = await tools.binding()
    assert manual['session_id'] == profile['a']
    manual_tasks = await tools.read('qi_list_tasks', {})
    assert not await restore_trial(tools, original, trial, mode)
    assert await tools.http(*create) == made and await tools.http(*submit) == active
    assert await tools.binding() == manual and (await tools.read('qi_list_tasks', {})) == manual_tasks
    assert (await tools.http('GET', '/reporting-mode')) == mode
    await tools.http('PUT', '/binding', dict(session_id=trial['session_id'],
                     expected_binding_version=manual['binding_version']), uuid4().hex)
    owned = await tools.binding()
    assert owned == dict(trial, binding_version=trial['binding_version'] + 2)
    assert not await restore_trial(tools, original, trial, mode)
    assert await tools.binding() == owned
    assert len((await tools.read('qi_list_sessions', workspace))['items']) == len(after['items'])
    assert len((await tools.read('qi_list_tasks', {}))['items']) == 1
    v = dict(expected_binding_version=owned['binding_version'])
    await wait_status(tools, active, 'running')

    async def start_mic(moss, device):
        await device.send(json.dumps(dict(type='listen', enabled=True)))
        async with asyncio.timeout(5):
            while not moss.listening:
                await asyncio.sleep(.02)

    async with connected(tools, reports, memory) as (old, device):
        await start_mic(old, device)
        queued = await old.call('qi_submit_task', instruction='m1-fixture: continue', **v)
        await wait_status(tools, queued, 'queued')
        await old.call('qi_cancel_task', task_id=queued['task_id'], error='CONFIRMATION_REQUIRED', **v)
        code = old.played[-1].split('确认 ')[1].split('，')[0]
        output = reports.output
        assert output.control.waiting()
        old.unacknowledged = uuid4().hex
        await old.emit('response.function_call_arguments.done',
                       dict(call_id=old.unacknowledged, name='qi_get_binding', arguments='{}'))
        cid, reply = await asyncio.wait_for(old.outputs.get(), 5)
        assert cid == old.unacknowledged and reply['ok']
        continuations = old.continuations.copy()
        await old.queue.put(None)
        await asyncio.wait_for(device.wait_closed(), 5)
    assert output.closed and not output.control.waiting()
    async with connected(tools, reports, memory) as (new, device):
        await start_mic(new, device)
        await new.emit('conversation.item.created', dict(item=dict(type='function_call_output', call_id=cid)))
        await new.user('确认' + code)
        assert (await new.call('qi_get_task', task_id=queued['task_id']))['status'] == 'queued'
        assert cid not in new.continuations
        # Race a fresh voice confirmation against the desktop at HTTP dispatch.
        path = '/tasks/' + queued['task_id'] + '/cancel'
        await new.call('qi_cancel_task', task_id=queued['task_id'], error='CONFIRMATION_REQUIRED', **v)
        fresh = new.played[-1].split('确认 ')[1].split('，')[0]
        http = tools.http
        raced = asyncio.get_running_loop().create_future()

        async def compete(method, target, body=None, key=None):
            if target != path:
                return await http(method, target, body, key)
            # The terminal SSE may invalidate the voice handler before both replies arrive.
            replies = asyncio.gather(http(method, target, body, key), http('POST', path, v, uuid4().hex),
                                     return_exceptions=True)
            raced.set_result(replies)
            answer, _ = await asyncio.shield(replies)
            if isinstance(answer, Exception):
                raise answer
            return answer

        tools.http = compete
        try:
            await new.user('确认' + fresh)
            async with asyncio.timeout(6):
                answers = await (await raced)
        finally:
            tools.http = http
        accepted, = [x for x in answers if isinstance(x, dict)]
        rejected, = [x for x in answers if isinstance(x, DshError)]
        assert accepted['task_id'] == queued['task_id'] and accepted['status'] == 'cancel_requested'
        assert rejected.code in ('TASK_TERMINAL', 'CANCEL_UNSAFE')
        await wait_status(tools, queued, 'cancelled')
        await wait_status(tools, active, 'running')
        async with asyncio.timeout(5):
            while len(new.played) < 2:
                await asyncio.sleep(.02)
    # No device when the original task completes. Reconnect with output only.
    (root / 'm2-fault-release').touch()
    await wait_status(tools, active, 'completed')
    async with asyncio.timeout(5):
        while not reports.outbox.pending():
            await asyncio.sleep(.02)
    assert reports.outbox.pending()['task'] == active['task_id']
    async with connected(tools, reports, memory) as (recovered, device):
        await recovered.heard_completion(tools, active, 0)
        assert len(recovered.played) == 1 and not recovered.mic
    assert old.continuations == continuations
    assert await restore_trial(tools, original, owned, mode)
    final = await tools.http('GET', '/sync')
    assert final['binding']['session_id'] == original['binding']['session_id']
    assert final['reporting_mode']['mode'] == original['reporting_mode']['mode']
    return dict(requests_per_operation=4, new_sessions=1, new_tasks_before_cancel_case=1,
                versions=[x['binding_version'] for x in (original, trial, manual, owned, final)],
                stale_guidance=result['code'], cancellation_conflict=rejected.code,
                old_confirmation_discarded=True, old_ack_discarded=True, connections=3, offline_completed=True,
                recovered_played=1, stale_restore_skipped=True, restored=True)
