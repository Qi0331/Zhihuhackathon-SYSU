"""--m4 --voice: real plugin, synthetic MOSS events and Qi PCM playback receipts."""
import asyncio
from contextlib import asynccontextmanager
import json
import os
from pathlib import Path
from uuid import uuid4

from websockets.asyncio.client import connect
from websockets.asyncio.server import serve

from bridge import HEADER
from dsh_tools import DshTools
from dsh_client import DshClient
from dsh_events import reporting
from personal_memory import PersonalMemory, memory_root
from server import relay
from simulate_dsh import ScriptedMoss


async def until(check, seconds=8):
    async with asyncio.timeout(seconds):
        while not check():
            await asyncio.sleep(.02)


class Voice(ScriptedMoss):
    async def __anext__(self):
        message = await super().__anext__()
        if message is None:  # Inject EOF on the MOSS side, leaving the device connected.
            raise StopAsyncIteration
        return message

    def __init__(self, memory=True):
        super().__init__(memory)
        self.played = []
        self.speech = {}
        self.notifications = []
        self.captions = []
        self.mic = []
        self.hold = False
        self.withheld = asyncio.Event()
        self.frames = 0
        self.unacknowledged = None

    async def send(self, message):
        event = json.loads(message) if isinstance(message, str) else {}
        if (event.get('action') == 'conversation.item.create' and self.unacknowledged is not None
                and event['item']['call_id'] == self.unacknowledged):
            await self.outputs.put((self.unacknowledged, json.loads(event['item']['output'])))
            return
        if event.get('action') == 'response.create' and event.get('event_id', '').startswith('qi.dsh.'):
            ids = dict(run_id=uuid4().hex, turn_id=uuid4().hex)
            text = event['response']['speech']
            self.notifications.append(text)
            self.speech[ids['run_id']] = text
            await self.emit('response.created', dict(**ids, client_event_id=event['event_id']))
            await self.emit('response.audio.started', ids)
            await self.emit('response.audio.context', dict(**ids, chunk_id='one'))
            await self.queue.put(b'\x01\x00' * 480)
            await self.emit('response.audio.done', ids)
            return
        if event.get('action') == 'playback.completed':
            self.played.append(self.speech[event['run_id']])
        if event.get('action') == 'mic_state':
            self.mic.append(event['enabled'])
        await super().send(message)

    async def user(self, text):
        await self.emit('input.speech.started', {})
        await self.emit('input.speech.stopped', {})
        await self.emit('input.transcript.done', dict(text=text, turn=uuid4().hex))

    async def receive(self, device):
        async for raw in device:
            if isinstance(raw, bytes):
                self.frames += 1
                if self.hold:
                    self.withheld.set()
                    continue
                _, epoch, frame = HEADER.unpack_from(raw)
                await device.send(json.dumps(dict(type='playback.frame', epoch=epoch, frame=frame,
                                                  samples=(len(raw) - HEADER.size) // 2)))
            else:
                event = json.loads(raw)
                if event['type'] == 'audio.stop':
                    await device.send(json.dumps(dict(type='playback.stopped', epoch=event['epoch'])))
                if event['type'] == 'tts':
                    self.captions.append(event['text'])

    async def heard_by_simulator(self, fragment, after):
        await until(lambda: any(fragment in s for s in self.played[after:]))
        return next(s for s in self.played[after:] if fragment in s)

    async def heard_completion(self, tools, task, after):
        async with asyncio.timeout(8):
            while True:
                current = await tools.read('qi_get_task', {'task_id': task['task_id']})
                if current['status'] == 'completed':
                    break
                assert current['status'] not in ('failed', 'cancelled')
                await asyncio.sleep(.03)
            summary = current['result_summary']
            assert summary
            await until(lambda: summary in self.played[after:])
            return summary

    async def interrupt_confirmation(self):
        await asyncio.wait_for(self.withheld.wait(), 5)
        code = self.notifications[-1].split('确认 ')[1].split('，')[0]
        stops = sum(r['action'] == 'playback.stopped' for r in self.receipts)
        await self.user('确认' + code)
        await until(lambda: sum(r['action'] == 'playback.stopped' for r in self.receipts) > stops)
        self.hold = False
        self.withheld.clear()


@asynccontextmanager
async def connected(tools, service, memory):
    moss = Voice()
    async def handler(device):
        await relay(device, moss, '隔离回归', memory=memory, dsh=tools, reports=service, lab=True)

    async with serve(handler, '127.0.0.1', 0) as listener:
        async with connect(f'ws://127.0.0.1:{listener.sockets[0].getsockname()[1]}', proxy=None) as device:
            await device.send(json.dumps(dict(type='hello', version=1, input_rate=16000, output_rate=24000)))
            assert json.loads(await device.recv())['type'] == 'hello'
            reader = asyncio.create_task(moss.receive(device))
            try:
                yield moss, device
            finally:
                await device.close()
                await reader
    await until(lambda: service.output is None)


async def run(root, profile, tools, reports, memory):
    http = tools.http
    result = []
    base = await tools.binding()
    sid = base['session_id']
    v = {'expected_binding_version': base['binding_version']}

    async def state(task, expected):
        async with asyncio.timeout(8):
            while True:
                current = await http('GET', '/tasks/' + task['task_id'])
                if current['status'] == expected:
                    return
                assert current['status'] not in ('completed', 'failed', 'cancelled'), (expected, current['status'])
                await asyncio.sleep(.03)

    async with connected(tools, reports, memory) as (moss, device):
        await device.send(json.dumps(dict(type='listen', enabled=True)))
        await until(lambda: moss.listening)
        call = moss.call
        async def submit(instruction):
            return await call('qi_submit_task', instruction='m1-fixture: ' + instruction, **v)

        assert (await call('qi_get_binding')) == base
        n = len((await call('qi_list_tasks'))['items'])
        task = await submit('list unfinished items')
        await state(task, 'completed')
        await moss.heard_completion(tools, task, 0)
        assert len((await call('qi_list_tasks'))['items']) == n + 1
        assert (root / 'workspace' / 'remaining.txt').read_text(encoding='utf-8') == 'replay、delivery\n' * 3
        result.append('S1')
        # The same bundle ran create / take over / unbind and manual A in simulate_dsh.
        await call('qi_create_session', workspace_id=profile['hiddenWorkspaceId'], error='PERMISSION_DENIED', **v)
        assert (root / 'm4-manual-done').exists()
        found = await call('qi_list_sessions', workspace_id=profile['workspaceId'])
        named = [s['session_id'] for s in found['items'] if s.get('title') == 'M4 Checklist B']
        assert named == [sid], (len(found['items']), len(named))
        other = await call('qi_bind_session', session_id=profile['a'], **v)
        base = await call('qi_bind_session', session_id=named[0], expected_binding_version=other['binding_version'])
        v = {'expected_binding_version': base['binding_version']}
        assert base['session_id'] == sid
        assert (await call('qi_handover_summary', session_id=sid))['remaining'] == ['replay、delivery']
        result.append('S2')

        mark = len(moss.played)
        active = await submit('gate m2-voice')
        await until((root / 'm2-voice-entered').exists)
        await until((root / 'm4-concurrent-done').exists)
        assert (await call('qi_get_binding')) == base
        guide = dict(task_id=active['task_id'], **v)
        await call('qi_guide_task', delivery='steer', instruction='voice guidance', **guide)
        await call('qi_guide_task', delivery='queue', instruction='m1-fixture: continue', **guide)
        await call('qi_guide_task', delivery='steer', instruction='unsafe', error='STEER_UNSAFE', **guide)

        ids = dict(run_id='chat', turn_id='chat-turn')
        await moss.emit('response.audio.started', ids)
        await moss.emit('response.interrupted', ids)
        await until(lambda: any(r['action'] == 'playback.stopped' for r in moss.receipts))
        # A late transcript must not revive the interrupted reply. Start a new
        # audio turn before expecting a new caption and its playback receipt.
        await moss.emit('output.transcript.done', dict(**ids, text='已打断'))
        fresh = dict(run_id='chat-next', turn_id='chat-next-turn')
        moss.speech[fresh['run_id']] = '普通对话'
        await moss.emit('response.audio.started', fresh)
        await moss.emit('response.audio.context', dict(**fresh, chunk_id='one'))
        await moss.emit('output.transcript.done', dict(**fresh, text='普通对话'))
        await moss.queue.put(b'\x01\x00' * 480)
        await moss.emit('response.audio.done', fresh)
        await until(lambda: '普通对话' in moss.captions)
        await moss.heard_by_simulator('普通对话', mark)
        assert '已打断' not in moss.captions and moss.played[mark:] == ['普通对话']
        mark = len(moss.played)
        await moss.user('我喜欢喝什么茶？')
        await until(lambda: any('乌龙茶' in s for s in moss.captions))
        assert (await call('qi_get_task', task_id=active['task_id']))['status'] == 'running'
        assert (await call('qi_get_reporting_mode'))['mode'] == 'detailed'
        (root / 'm2-voice-release').touch()
        await state(active, 'completed')
        await moss.heard_completion(tools, active, mark)
        assert len(moss.played[mark:]) == 1
        result.extend(['S3', 'S4'])

        for mode in ('brief', 'detailed'):
            await call('qi_set_reporting_mode', mode=mode)
            mark = len(moss.played)
            label = 'm2-voice' + mode
            stage = await submit('report ' + label)
            await until(lambda: reports.outbox.db.execute(
                "SELECT stage FROM reports WHERE task=? AND kind='task.progress'", (stage['task_id'],)).fetchone())
            if mode == 'detailed':
                await moss.heard_by_simulator('登录仅在测试环境失败，初步怀疑配置差异。', mark)
            else:
                assert not moss.played[mark:]
            (root / (label + '-release')).touch()
            await state(stage, 'completed')
            await moss.heard_completion(tools, stage, mark)
        mark = len(moss.played)
        task = await submit('gate m2-offline')
        await until((root / 'm2-offline-entered').exists)
        await device.send(json.dumps(dict(type='listen', enabled=False)))
        await until(lambda: not moss.listening)
        (root / 'm2-offline-release').touch()
        await moss.heard_completion(tools, task, mark)
        assert moss.mic == [True, False]
        await device.send(json.dumps(dict(type='listen', enabled=True)))
        await until(lambda: moss.listening)
        mark = len(moss.played)
        failed = await submit('fail')
        await state(failed, 'failed')
        await moss.heard_by_simulator('出错', mark)
        result.append('S5')

        mark = len(moss.played)
        priority = await submit('priority')
        prompt = await moss.heard_by_simulator('桌面可靠性', mark)
        assert '设备体验' in prompt
        await moss.user('桌面可靠性')
        await state(priority, 'completed')
        await moss.heard_completion(tools, priority, mark)
        assert not (await http('GET', '/interactions'))['items']
        assert (root / 'workspace' / 'priority.txt').read_text(encoding='utf-8').endswith('桌面可靠性\n')
        result.append('S6')

        # An independent client answers first. A late voice reply must not override it.
        mark = len(moss.played)
        desktop = await submit('priority')
        await moss.heard_by_simulator('设备体验', mark)
        item, = (await http('GET', '/interactions'))['items']
        await http('POST', '/interactions/' + item['interaction_id'] + '/response',
                   dict(kind='question', answers=[dict(id='priority', selected=['设备体验'])], **v), uuid4().hex)
        await moss.user('桌面可靠性')
        await state(desktop, 'completed')
        await moss.heard_completion(tools, desktop, mark)
        assert (root / 'workspace' / 'priority.txt').read_text(encoding='utf-8').endswith('设备体验\n')

        async def choose(mark, allow):
            text = await moss.heard_by_simulator('确认 ', mark)
            code = text.split('确认 ')[1].split('，')[0]
            await moss.user('确认' + code if allow else '拒绝')

        for allow in (True, False):
            mark = len(moss.played)
            task = await submit('audit')
            await choose(mark, allow)
            await state(task, 'completed')
            await moss.heard_completion(tools, task, mark)
            assert (root / 'workspace' / 'approved.txt').read_text() == 'once\n'
            assert not (await http('GET', '/interactions'))['items']

        mark = len(moss.played)
        moss.hold = True
        audit = await submit('audit')
        await moss.interrupt_confirmation()
        assert not reports.output.control.waiting()
        await state(audit, 'waiting_user')
        item, = (await http('GET', '/interactions'))['items']
        await http('POST', '/interactions/' + item['interaction_id'] + '/response',
                   dict(kind='approval', decision='deny', **v), uuid4().hex)
        await state(audit, 'completed')
        await moss.heard_completion(tools, audit, mark)
        assert (root / 'workspace' / 'approved.txt').read_text() == 'once\n'

        active = await submit('gate m2-cancelvoice')
        await until((root / 'm2-cancelvoice-entered').exists)
        await call('qi_cancel_task', task_id=active['task_id'], error='CANCEL_UNSAFE', **v)
        queued = await submit('continue')
        await state(queued, 'queued')
        # Withhold the frame receipt and interrupt with the *correct* code.
        moss.hold = True
        attempt = asyncio.create_task(call('qi_cancel_task', task_id=queued['task_id'], **v))
        try:
            await moss.interrupt_confirmation()
            assert not reports.output.control.waiting()
            await state(queued, 'queued')
        finally:
            moss.hold = False
            attempt.cancel()
            await asyncio.gather(attempt, return_exceptions=True)
        for allow in (False, True):
            mark = len(moss.played)
            await call('qi_cancel_task', task_id=queued['task_id'], error='CONFIRMATION_REQUIRED', **v)
            await choose(mark, allow)
            await until(lambda: reports.output.control.last_result is not None)
            expected = 'cancel_requested' if allow else 'declined'
            assert reports.output.control.last_result == expected, reports.output.control.last_result
            await state(queued, 'cancelled' if allow else 'queued')
        await state(active, 'running')
        (root / 'm2-cancelvoice-release').touch()
        await state(active, 'completed')
        await moss.heard_completion(tools, active, mark)
        result.append('S7')

    async def bind(target):
        current = await tools.binding()
        await http('PUT', '/binding', {'session_id': target, 'expected_binding_version': current['binding_version']},
                   uuid4().hex)

    # Keep the SSE consumer alive while no device is attached.
    old = await http('POST', '/tasks', dict(instruction='m1-fixture: fail', **v), uuid4().hex)
    await state(old, 'failed')
    await until(lambda: reports.outbox.pending() is not None)
    stale = reports.outbox.pending()
    await bind(profile['a'])
    await bind(sid)
    current = await tools.binding()
    new = await http('POST', '/tasks', dict(instruction='m1-fixture: continue',
                     expected_binding_version=current['binding_version']), uuid4().hex)
    await state(new, 'completed')
    assert not reports.outbox.enqueue(dict(event_id=stale['id'], session_id=sid, task_id=old['task_id'],
        binding_version_at_event=base['binding_version'], is_current_binding_at_event=True,
        type=stale['kind'], level=stale['level'], notify=True, summary=stale['summary']))
    async with connected(tools, reports, memory) as (reconnected, device):
        summary = await reconnected.heard_completion(tools, new, 0)
        assert not reconnected.mic
        assert reconnected.played.count(summary) == 1
        assert not any('出错' in s for s in reconnected.notifications)
        assert tuple(reports.outbox.db.execute('SELECT stage, attempts FROM reports WHERE id=?',
                                               (stale['id'],)).fetchone()) == ('obsolete', 0)
        played = reports.outbox.db.execute("""SELECT task, version FROM reports WHERE stage='played'
            AND rowid > (SELECT rowid FROM reports WHERE id=?)""", (stale['id'],)).fetchall()
        assert len(played) == len(reconnected.played)
        assert all(tuple(row) == (new['task_id'], current['binding_version']) for row in played)
    result.append('S8')
    voices = (moss, reconnected)
    accepted = sum(len(x.speech) for x in voices)
    frames = sum(x.frames for x in voices)
    completed = sum(len(x.played) for x in voices)
    assert accepted == frames == completed + 2
    return dict(simulated=True, scenarios=result, reports=reports.outbox.counts(),
                simulated_speech=dict(accepted=accepted, frames=frames, completed=completed, interrupted=2),
                real_moss=False, human_hearing=None)


async def work_model(root, profile, tools, reports, memory):
    current = await tools.binding()
    binding = await tools.http('PUT', '/binding', dict(session_id=profile['b'],
                               expected_binding_version=current['binding_version']), uuid4().hex)
    await tools.http('GET', '/interactions')
    async with connected(tools, reports, memory) as (moss, device):
        await device.send(json.dumps(dict(type='listen', enabled=True)))
        await until(lambda: moss.listening)
        if os.getenv('QI_DSH_DIALOGUE') == '1':
            async def submit_and_wait(instruction):
                mark = len(moss.played)
                task = await moss.call('qi_submit_task', instruction=instruction,
                                       expected_binding_version=binding['binding_version'])
                async with asyncio.timeout(45):
                    while True:
                        state = await tools.read('qi_get_task', dict(task_id=task['task_id']))
                        if state['status'] in ('failed', 'cancelled', 'completed'):
                            break
                        await asyncio.sleep(.25)
                summary = await moss.heard_completion(tools, task, mark)
                assert moss.played[mark:].count(summary) == 1
                return summary

            summary = await submit_and_wait('用 qi_save_and_test 写一个判断整数是否为偶数的函数，保存并测试。'
                                            '最后用一句中文汇报功能、测试数量和结果。')
            from live_dialogue import check_fixture, has_result
            result = dict(simulated=True, real_moss=False, summary=summary)
            check_fixture(root, result)
            # A different domain in the same session catches accidental carryover.
            inventory = await submit_and_wait('独立的新任务。根据仓库记录整理一条简短的中文交接说明，不用工具。'
                                              '北仓已盘点完毕，南仓尚未开始，运输计划不变。')
            result.update(inventory=inventory, events=reports.outbox.counts(),
                          complete=result['artifact_verified'] and result['has_result']
                          and has_result(inventory) and inventory != summary)
            return result
        instruction = ('整理合成验收清单：[x] setup、[ ] replay、[ ] delivery。'
                       '先用 ask_user_question 单选询问验收优先级，选项标签严格为“桌面可靠性”和“设备体验”。'
                       '等用户选择后，用 qi_m4_save 一次保存所选优先级和未完成事项数组，事项保持原始英文单词。'
                       '不要使用其他工具，保存后简短汇报。')
        task = await moss.call('qi_submit_task', instruction=instruction,
                               expected_binding_version=binding['binding_version'])
        answered = False
        async with asyncio.timeout(110):
            while True:
                state = await tools.read('qi_get_task', dict(task_id=task['task_id']))
                if state['status'] in ('failed', 'cancelled', 'completed'):
                    break
                if not answered and state['status'] == 'waiting_user' and reports.output.control.waiting():
                    assert any('桌面可靠性' in text and '设备体验' in text for text in moss.played)
                    assert not (root / 'workspace' / 'result.json').exists()
                    await moss.user('设备体验')
                    answered = True
                await asyncio.sleep(.25)
        assert state['status'] == 'completed' and answered, (state['status'], answered)
        assert not (await tools.http('GET', '/interactions'))['items']
        await moss.heard_completion(tools, task, 0)
        artifact = json.loads((root / 'workspace' / 'result.json').read_text(encoding='utf-8'))
        assert artifact['priority'] == '设备体验' and sorted(artifact['remaining']) == ['delivery', 'replay']
        return dict(simulated=True, work_model='deepseek-account/deepseek-flash', artifact=artifact,
                    resumed=True, reports=reports.outbox.counts(), real_moss=False, human_hearing=None)


async def main():
    root = Path(os.environ['QI_DSH_M0_ROOT'])
    if not __debug__ or os.environ.get('QI_DSH_M4') != '1' or root / 'home' != Path(os.environ['DSH_HOME']):
        raise SystemExit('Use --m4 --voice')
    profile = json.loads((root / 'm1-ready.json').read_text(encoding='utf-8'))
    client = DshClient(os.environ['QI_DSH_ORIGIN'], os.environ['QI_DSH_API_TOKEN'])

    async def fixture_only(name, args, binding):
        return name in ('qi_submit_task', 'qi_set_reporting_mode', 'qi_guide_task', 'qi_bind_session')

    tools = DshTools(client, {profile['workspaceId']}, fixture_only)
    # Node creates the run directory with inherited permissions. Let Python
    # create a private directory for the synthetic archive on Windows too.
    memory = PersonalMemory(memory_root(), root / 'memory' / 'synthetic.json')
    with memory.owner:
        memory.execute(('save', '我喜欢喝乌龙茶'))
        async with reporting(tools, root / 'reports') as reports:
            await asyncio.wait_for(reports.ready.wait(), 8)
            scenario = work_model if os.getenv('QI_DSH_M4_MODEL') == '1' else run
            result = await scenario(root, profile, tools, reports, memory)
            if scenario is run:
                from m4_faults import exercise
                result['faults'] = await exercise(root, profile, tools, reports, memory, connected)
        if scenario is run:
            from m4_check import workflow
            # The previous subscriber must have released its exclusive store.
            async with reporting(tools, root / 'reports') as restarted:
                await asyncio.wait_for(restarted.ready.wait(), 8)
                assert restarted.outbox.pending() is None
            result['preflight'] = await workflow(tools)
        print(json.dumps(result))


if __name__ == '__main__':
    asyncio.run(main())
