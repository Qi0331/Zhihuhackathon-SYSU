"""Opt-in one-turn M4 probe. Only the microphone, local approval and speaker are simulated."""
import asyncio
import json
import os
from pathlib import Path
from time import monotonic
from uuid import uuid4
import wave

from websockets.asyncio.client import connect
from websockets.asyncio.server import serve
from websockets.exceptions import InvalidStatus

from bridge import HEADER, RATE
from dsh_client import DshClient
from dsh_events import reporting
from dsh_tools import DshTools
from server import ENDPOINT, relay


def synthetic_task(text):
    return '偶数' in text and '测试' in text and '函数' in text


def has_result(text):
    """Catch the plugin's status-only fallback without grading model wording."""
    return bool(text and text.strip() and text.strip() != '这轮工作已结束，暂时没有可确认的结果说明。')


def check_fixture(root, result):
    """Verify actual execution. The report preserves the speech for separate review."""
    checks = root / 'workspace' / 'checks.json'
    cases = json.loads(checks.read_text(encoding='utf-8')) if checks.exists() else []
    result['passed'] = sum(c['actual'] is (c['n'] % 2 == 0) for c in cases)
    result['artifact_verified'] = (len(cases) == result['passed'] == 7
                                   and (root / 'workspace' / 'isEven.mjs').is_file())
    result['has_result'] = has_result(result.get('summary'))
    result['semantic_review'] = 'pending' if result['has_result'] else 'unavailable'


class Probe:
    """Observe the real socket without changing messages or supplying any tool results."""
    def __init__(self, ws, result):
        self.ws, self.result = ws, result
        self.start = monotonic()
        self.requests = {}
        self.runs = {}
        self.submissions = set()
        self.timeline = result.setdefault('timeline', [])
        self.labels = {}
        self.context = None
        self.seen = set()

    def trace(self, stage, key=None):
        label = self.labels.setdefault(key, len(self.labels) + 1)
        self.timeline.append(dict(stage=stage, ref=label, ms=self.ms()))

    def first(self, stage, key):
        if (stage, key) not in self.seen:
            self.seen.add((stage, key))
            self.trace(stage, key)

    def ms(self):
        return round((monotonic() - self.start) * 1000)

    async def send(self, raw):
        if isinstance(raw, str):
            event = json.loads(raw)
            eid = event.get('event_id', '')
            if event['action'] == 'response.create' and self.submissions.intersection(
                    event['response'].get('call_ids', [])):
                self.result['submit_replies'] += 1
                self.trace('submit_request', eid)
            if event['action'] == 'response.cancel':
                self.trace('cancel_request', event.get('run_id', eid))
            if event['action'] == 'response.create' and 'speech' in event['response']:
                row = dict(sent=event['response']['speech'], sent_ms=self.ms(),
                           interrupt=event['response'].get('interrupt', False))
                self.requests[eid] = row
                self.result['reports' if eid.startswith('qi.dsh.') else 'extra_speech'].append(row)
            if event['action'] == 'playback.stopped':
                self.trace('stopped', (event['run_id'], event['turn_id']))
            if event['action'] == 'playback.completed':
                self.trace('completed', (event['run_id'], event['turn_id']))
                row = self.runs.get((event['run_id'], event['turn_id']))
                if row:
                    row['receipt_ms'] = self.ms()
        await self.ws.send(raw)

    async def __aiter__(self):
        async for raw in self.ws:
            if isinstance(raw, str):
                event = json.loads(raw)
                action, data = event.get('action'), event.get('data') or {}
                key = data.get('run_id'), data.get('turn_id')
                tag = data.get('client_event_id')
                if action == 'response.created':
                    self.trace('linked' if tag else 'unlinked', tag)
                    if tag:
                        self.labels[key] = self.labels.setdefault(tag, len(self.labels) + 1)
                    self.trace('created', key)
                if action == 'response.cancelled':
                    self.trace('cancelled', tag)
                if action in ('response.audio.stop', 'response.ended', 'response.interrupted'):
                    self.trace(action, key)
                if action == 'response.audio.context':
                    self.context = key
                    self.first('context', key)
                if action == 'response.created' and data.get('client_event_id') in self.requests:
                    self.runs[key] = self.requests[data['client_event_id']]
                if action == 'error':
                    self.trace('service_error', tag)
                if action == 'input.transcript.done':
                    self.result['input'].append(dict(text=data.get('text'), ms=self.ms()))
                if action == 'output.transcript.done':
                    self.result['output'].append(dict(text=data.get('text'), ms=self.ms()))
                    if key in self.runs:
                        self.runs[key]['transcript'] = data.get('text')
                if action == 'response.audio.context' and key in self.runs:
                    self.runs[key].setdefault('first_context_ms', self.ms())
            elif self.context:
                self.first('pcm', self.context)
                if self.context in self.runs and raw:
                    self.runs[self.context].setdefault('first_pcm_ms', self.ms())
                self.context = None
            yield raw


async def microphone(device, pcm):
    await device.send(json.dumps(dict(type='listen', enabled=True)))
    data = bytes(6400) + pcm
    start = monotonic()
    i = 0
    while True:
        await device.send(data[i:i+640].ljust(640, b'\0'))
        i += 640
        await asyncio.sleep(max(0, start + i / 32000 - monotonic()))


async def speaker(device, root, result, probe):
    buffers = {}
    async for raw in device:
        if isinstance(raw, bytes):
            magic, epoch, number = HEADER.unpack_from(raw)
            pcm = raw[HEADER.size:]
            assert magic == b'QPCM' and 0 < len(pcm) <= 960 and len(pcm) % 2 == 0
            buffers[epoch].extend(pcm)
            probe.first('device_pcm', epoch)
            await asyncio.sleep(len(pcm) / (RATE * 2))
            probe.first('device_frame', epoch)
            await device.send(json.dumps(dict(type='playback.frame', epoch=epoch, frame=number,
                                              samples=len(pcm) // 2)))
            continue
        event = json.loads(raw)
        epoch = event.get('epoch')
        if event['type'] == 'audio.start':
            buffers[epoch] = bytearray()
        if event['type'] in ('audio.end', 'audio.stop'):
            pcm = buffers.pop(epoch)
            if event['type'] == 'audio.stop':
                probe.trace('device_stop', epoch)
                await device.send(json.dumps(dict(type='playback.stopped', epoch=epoch)))
            if pcm:
                name = f'reply-{epoch}.wav'
                with wave.open(str(root / name), 'wb') as out:
                    out.setparams((1, 2, RATE, 0, 'NONE', 'not compressed'))
                    out.writeframes(pcm)
                result['audio'].append(dict(file=name, ms=probe.ms(), state=event['type'],
                                            duration_ms=round(len(pcm) * 500 / RATE)))
    raise ConnectionError('device closed')


async def verify(tools, reports, result, probe):
    while True:
        tasks = (await tools.read('qi_list_tasks', {}))['items']
        result['tasks'] = len(tasks)
        assert len(tasks) <= 1
        if tasks:
            task = tasks[0]
            if task['status'] != result.get('status'):
                result.update(status=task['status'], status_ms=probe.ms())
            if task['status'] in ('failed', 'cancelled', 'waiting_user'):
                return
            if task['status'] == 'completed':
                result['summary'] = task.get('result_summary')
                rows = reports.outbox.db.execute(
                    "SELECT stage,attempts FROM reports WHERE task=? AND kind='task.completed'",
                    (task['task_id'],)).fetchall()
                if rows and rows[0]['stage'] in ('played', 'interrupted', 'obsolete'):
                    await asyncio.sleep(.6)
                    result['completion'] = [dict(row) for row in rows]
                    matched = [r for r in result['reports'] if r['sent'] == result['summary']]
                    result['complete'] = (
                        synthetic_task(''.join(r['text'] or '' for r in result['input']))
                        and sum(c['name'] == 'qi_submit_task' and c.get('ok') is True
                                for c in result['calls']) == 1
                        and result['completion'] == [dict(stage='played', attempts=1)]
                        and len(matched) == 1 and 'receipt_ms' in matched[0]
                        and matched[0].get('transcript') == matched[0]['sent']
                        and any(a['state'] == 'audio.end' for a in result['audio']))
                    return
        await asyncio.sleep(.2)


async def run(root, result):
    profile = json.loads((root / 'm1-ready.json').read_text(encoding='utf-8'))
    with wave.open(str(root / 'request.wav'), 'rb') as source:
        assert (source.getnchannels(), source.getsampwidth(), source.getframerate()) == (1, 2, 16000)
        pcm = source.readframes(source.getnframes())
        assert 0 < len(pcm) <= 32000 * 30
    client = DshClient(os.environ['QI_DSH_ORIGIN'], os.environ['QI_DSH_API_TOKEN'])
    approved = False

    async def confirm(name, args, before):
        nonlocal approved
        if (not approved and name == 'qi_submit_task' and before['session_id'] == profile['b']
                and synthetic_task(args['instruction'])):
            approved = True
            result['instruction'] = args['instruction']
            return True
        return False

    class ObservedTools(DshTools):
        async def invoke(self, voice_id, call_id, name, args, current):
            item = dict(name=name, ms=probe.ms())
            result['calls'].append(item)
            answer = await super().invoke(voice_id, call_id, name, args, current)
            item.update(ok=answer['ok'], code=answer.get('code'))
            if name == 'qi_submit_task' and answer['ok']:
                probe.submissions.add(call_id)
            return answer

    tools = ObservedTools(client, {profile['workspaceId']}, confirm)
    current = await tools.binding()
    assert not current['bound']
    await tools.http('PUT', '/binding', dict(session_id=profile['b'],
                     expected_binding_version=current['binding_version']), uuid4().hex)
    assert not (await tools.read('qi_list_tasks', {}))['items']
    async with reporting(tools, root / 'reports') as reports:
        await asyncio.wait_for(reports.ready.wait(), 8)
        result['stage'] = 'handshake'
        async with connect(ENDPOINT, additional_headers={'Authorization': 'Bearer ' + os.environ['MOSS_API_KEY']},
                           proxy=None, compression=None, open_timeout=15) as ws:
            probe = Probe(ws, result)
            reports.outbox.trace = probe.trace
            path = '/' + uuid4().hex
            result['stage'] = 'session'

            async def handler(peer):
                if peer.request.path != path:
                    return
                try:
                    await relay(peer, probe, '用简短自然的中文回答。用户修正问题时，按最新要求继续对话。',
                                dsh=tools, reports=reports)
                except Exception as exc:
                    result['relay_error'] = type(exc).__name__

            async with serve(handler, '127.0.0.1', 0, close_timeout=2) as listener:
                url = f'ws://127.0.0.1:{listener.sockets[0].getsockname()[1]}{path}'
                async with connect(url, proxy=None, close_timeout=2) as device:
                    await device.send(json.dumps(dict(type='hello', version=1, input_rate=16000, output_rate=RATE)))
                    assert json.loads(await device.recv())['type'] == 'hello'
                    result['stage'] = 'dialogue'
                    jobs = [asyncio.create_task(job) for job in (microphone(device, pcm),
                            speaker(device, root, result, probe), verify(tools, reports, result, probe))]
                    try:
                        done, _ = await asyncio.wait(jobs, timeout=65, return_when=asyncio.FIRST_COMPLETED)
                        if not done:
                            raise TimeoutError()
                        for job in done:
                            job.result()
                    finally:
                        for job in jobs:
                            job.cancel()
                        await asyncio.gather(*jobs, return_exceptions=True)
                        result['events'] = reports.outbox.counts()


if __name__ == '__main__':
    root = Path(os.environ['QI_DSH_M0_ROOT'])
    if not __debug__ or root / 'home' != Path(os.environ['DSH_HOME']) or Path.cwd() != root / 'workspace' or any(
            os.getenv(k) != '1' for k in ('QI_DSH_M4', 'QI_DSH_M4_MODEL', 'QI_DSH_DIALOGUE')):
        raise SystemExit('Use run-m0 --m4 --voice --work-model --dialogue')
    result = dict(simulated=['microphone', 'approval', 'speaker'], complete=False, stage='setup',
                  input=[], output=[], calls=[], reports=[], extra_speech=[], submit_replies=0, audio=[])
    try:
        asyncio.run(run(root, result))
    except InvalidStatus as exc:
        result['error'] = 'http_' + str(exc.response.status_code)
        for value in exc.response.headers.get_all('Retry-After'):
            if value.isdecimal() and len(value) <= 8:
                result['retry_after_seconds'] = int(value)
    except Exception as exc:
        result['error'] = type(exc).__name__
    result['policy'] = os.getenv('QI_VOICE_SCHEDULING', 'off')
    result['delivery_verified'] = result['complete']
    check_fixture(root, result)
    result['no_fixed_ack'] = result['stage'] == 'dialogue' and not result['extra_speech']
    result['no_polling'] = not any(c['name'] in ('qi_get_task', 'qi_list_tasks') for c in result['calls'])
    result['complete'] &= (result['artifact_verified'] and result['has_result']
                           and result['no_fixed_ack'] and result['no_polling']
                           and (result['submit_replies'] == 1 or (result['submit_replies'] == 0
                                and any(e['stage'] == 'skip_confirm' for e in result.get('timeline', [])))))
    print(json.dumps(result))
