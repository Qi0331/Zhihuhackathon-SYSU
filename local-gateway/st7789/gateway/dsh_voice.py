"""Keep prompted speech separate from chat audio. Trust only correlated local playout."""
import asyncio
from dataclasses import dataclass
from hashlib import sha256
import json
import logging
import secrets
import time
import unicodedata
from uuid import uuid4

from dsh_client import DshError
from submit_speech import SubmitSpeech
from report_policy import ReportPolicy
from dsh_tools import check, command, segment, validate

LOG = logging.getLogger('xiaoqi-moss')


@dataclass
class Speech:
    event: str
    version: int
    key: str | None
    prompt: dict | None
    run: tuple | None = None
    audio: bool = False
    progress: tuple | None = None
    cancelling: bool = False
    mixed: bool = False


class SpeechOutput:
    def __init__(self, bridge, outbox, lab=False):
        self.bridge = bridge
        self.outbox = outbox
        self.control = VoiceControl(bridge) if lab else None
        self.active = None
        self.blocked = set()
        self.closed = False
        self.done = asyncio.Event()
        self.submit = SubmitSpeech(self)
        self.policy = ReportPolicy(self) if getattr(outbox, 'extended', False) is True else None

    def available(self):
        return (not self.closed and not self.active and not self.bridge.user_speaking
                and not (self.control and self.control.waiting()))

    def idle(self):
        return (self.available() and not self.submit.entries
                and all(r.completed or r.stopped for r in self.bridge.replies.values()))

    def mark(self, stage):
        if self.active.key:
            self.outbox.mark(self.active.key, stage)
        LOG.info('Workflow speech %s %s', self.active.event[-12:], stage)

    async def speak(self, text, version, key=None, prompt=None, *, replace=None, progress=None, guard=None):
        # Per-attempt ID prevents late audio from a failed attempt unlocking another prompt.
        event = 'qi.dsh.' + uuid4().hex
        speech = Speech(event, version, key, prompt, progress=progress)
        try:
            async with self.bridge._moss_lock:
                if self.submit.enabled and self.submit.version not in (None, version):
                    raise DshError('BINDING_VERSION_CONFLICT')
                allowed = self.submit.candidate() is replace if replace else self.idle()
                if not allowed or (guard and not guard()):
                    raise DshError('TOOL_BUSY')
                if guard:
                    self.outbox.attempt(key)
                self.active = speech
                self.done.clear()
                if key and self.submit.enabled:
                    self.mark('sent')
                if key:
                    self.outbox.trace('send', key)
                await self.bridge._send_moss_json({'action': 'response.create', 'event_id': event,
                                                  'response': {'speech': text, 'interrupt': bool(replace)}})
            await asyncio.wait_for(self.done.wait(), 90)
        except (TimeoutError, asyncio.CancelledError, OSError):
            if self.active is speech and self.submit.enabled:
                reply = self.bridge.replies.get(speech.run)
                self.abort('uncertain')
                if reply:
                    await self.bridge._stop(reply)
            raise
        finally:
            if self.active is speech:
                await self.interrupt()

    def abort(self, stage='interrupted'):
        if self.active:
            if self.active.run:
                self.blocked.add(self.active.run)
            if self.submit.enabled and self.active.key:
                if stage == 'interrupted' and not self.active.audio:
                    stage = 'pending' if self.outbox.retryable(self.active.key) else 'uncertain'
                    if self.active.progress and self.outbox.terminal(self.active.progress):
                        stage = 'obsolete'
                self.mark(stage)
            elif self.active.run:
                self.mark('interrupted')
            self.active = None
            self.done.set()

    async def interrupt(self):
        if self.active:
            reply = self.bridge.replies.get(self.active.run)
            self.abort()
            if reply:
                await self.bridge._stop(reply)

    async def cancel_call(self, call_id):
        if self.control.answer_call == call_id or (
                self.control.pending and self.control.pending.get('call') == call_id):
            self.control.reset()
        if self.active and self.active.prompt and self.active.prompt.get('call') == call_id:
            await self.interrupt()

    async def changed(self, version):
        if self.policy and self.submit.version != version:
            self.policy.chat = None
        await self.submit.changed(version)
        if self.control:
            self.control.changed(version)
        if self.active and self.active.version != version:
            reply = self.bridge.replies.get(self.active.run)
            self.abort('obsolete')
            if reply:
                await self.bridge._stop(reply)

    async def resolved(self, task_id):
        if self.control.pending and self.control.pending['task'] == task_id:
            self.control.reset()
        if self.active and self.active.prompt and self.active.prompt['task'] == task_id:
            await self.interrupt()

    def created(self, data):
        tag = data.get('client_event_id')
        if not isinstance(tag, str) or not tag.startswith('qi.dsh.'):
            return
        run = self.bridge._identity(data)
        if (self.closed or not self.active or self.active.event != tag
                or (self.active.run and self.active.run != run)):
            self.blocked.add(run)
        elif not self.active.run:
            self.active.run = run
            self.mark('accepted')

    def audio(self, run):
        if self.policy and not self.bridge.replies[run].chunks:
            self.submit.wake()
        if self.active and self.active.run == run and not self.active.audio:
            self.active.audio = True
            self.mark('audio')

    def finish(self, reply, played):
        run = (reply.run_id, reply.turn_id)
        if not self.active or self.active.run != run:
            return
        if not played or not self.active.audio or not reply.chunks:
            self.abort('obsolete' if self.active.cancelling else 'interrupted')
            return
        self.mark('played')
        if self.control and self.active.prompt:
            self.control.arm(self.active.prompt)
        self.active = None
        self.done.set()

    def close(self):
        self.closed = True
        self.abort('uncertain')
        if self.control:
            self.control.reset()


def normalized(text):
    text = unicodedata.normalize('NFKC', text).strip(' \t\n。！!，,.')
    return text.replace(' ', '').translate(str.maketrans('零〇一幺二两三四五六七八九', '0011223456789'))


def challenge(prompt, summary):
    code = f'{secrets.randbelow(10000):04}'
    prompt['code'] = code
    return f'{summary}。同意请在我说完后说确认 {" ".join(code)}，不同意请说拒绝。', prompt


class VoiceControl:
    """Only enabled by the isolated M4 harness. No model tool can provide input evidence."""
    def __init__(self, bridge):
        self.bridge = bridge
        self.tools = bridge.dsh
        self.seen = set()
        self.pending = self.answer = self.answer_call = None
        self.speaking = False
        self.last_result = None

    def reset(self):
        self.pending = None
        self.answer_call = None
        if self.answer:
            self.answer.cancel()
            self.answer = None

    def waiting(self):
        if self.pending and time.monotonic() >= self.pending['expires']:
            self.reset()
        return self.pending is not None

    def changed(self, version):
        if self.pending and self.pending['binding']['binding_version'] != version:
            self.reset()

    async def question(self, binding, tid, fallback):
        try:
            data = await self.tools.http('GET', '/interactions')
            if (data['session_id'] != binding['session_id'] or data['binding_version'] != binding['binding_version']
                    or len(data['items']) != 1 or not tid):
                return fallback, None
            item, = data['items']
            prompt = dict(binding=binding, task=tid, item=item, kind=item['kind'])
            if item['kind'] == 'question':
                q, = item['questions']
                labels = '，'.join(o['label'] for o in q['options'])
                return f"{q['question']}请选择，{labels}。", prompt
            if item['kind'] == 'approval' and item['approval_scope'] == 'once' and item['tool_name'] == 'qi_m4_approve':
                return challenge(prompt, f"当前会话尾号 {tid[-8:]} 的任务请求许可。{item['action_summary']}")
        except (DshError, KeyError, TypeError, ValueError):
            pass
        return fallback, None

    async def cancel_prompt(self, args, call_id, current):
        validate('qi_cancel_task', args)
        binding = await self.tools.binding()
        check(binding['binding_version'] == args['expected_binding_version'], 'BINDING_VERSION_CONFLICT')
        task = await self.tools.read('qi_get_task', {'task_id': args['task_id']})
        check(task['status'] == 'queued', 'CANCEL_UNSAFE')
        check(binding == await self.tools.binding() and current(), 'CALL_ABORTED')
        prompt = dict(kind='cancel', binding=binding, task=args['task_id'], args=args.copy(), call=call_id)
        text, prompt = challenge(prompt, f"将从当前会话移除尾号 {args['task_id'][-8:]} 的排队任务和关联排队引导，已发生的操作不会回滚")
        await self.bridge.output.speak(text, binding['binding_version'], prompt=prompt)
        return {'ok': False, 'code': 'CONFIRMATION_REQUIRED'}

    def arm(self, prompt):
        if self.bridge.user_speaking or not self.bridge.listening:
            return
        self.last_result = None
        self.pending = dict(prompt, expires=time.monotonic() + 60, speech=None, turn=None)

    def input(self, action, data):
        if action == 'input.speech.started':
            if self.answer and not self.answer.done():
                self.reset()
            if self.waiting():
                if self.pending['speech'] is not None or self.speaking:
                    self.reset()
                else:
                    self.pending['speech'] = self.bridge.speech_turn
                    self.pending['turn'] = data.get('turn')
            self.speaking = True
        elif action == 'input.transcript.revised':
            self.reset()
        elif action == 'input.transcript.done':
            fresh, self.speaking = self.speaking, False
            turn = data.get('turn')
            if not isinstance(turn, str) or not turn or turn in self.seen or len(self.seen) >= 4096:
                self.reset()
                return
            self.seen.add(turn)
            if not self.waiting():
                return
            prompt, self.pending = self.pending, None
            if (not fresh or self.bridge.user_speaking or not self.bridge.listening
                    or prompt['turn'] not in (None, turn)
                    or prompt['speech'] != self.bridge.speech_turn or not isinstance(data.get('text'), str)):
                return
            self.answer_call = prompt.get('call')
            self.answer = asyncio.create_task(self.respond(prompt, normalized(data['text'])))

    async def respond(self, prompt, text):
        try:
            kind = prompt['kind']
            binding = prompt['binding']
            tid = prompt['task']
            version = binding['binding_version']
            body = dict(expected_binding_version=version)
            if kind == 'question':
                q, = prompt['item']['questions']
                matches = [o['label'] for o in q['options'] if normalized(o['label']) == text]
                check(len(matches) == 1, 'AMBIGUOUS_ANSWER')
                body.update(kind=kind, answers=[dict(id=q['id'], selected=matches)])
            else:
                check(text in ('拒绝', '确认' + prompt['code']), 'CONFIRMATION_MISMATCH')
                if kind == 'cancel' and text == '拒绝':
                    self.last_result = 'declined'
                    return
                if kind == 'approval':
                    body.update(kind=kind, decision='deny' if text == '拒绝' else 'allow_once')
            task = await self.tools.read('qi_get_task', {'task_id': tid})
            check(binding == await self.tools.binding(), 'BINDING_VERSION_CONFLICT')
            if kind == 'cancel':
                check(task['status'] == 'queued', 'CANCEL_UNSAFE')
                _, path, body = command('qi_cancel_task', prompt['args'])
                key = sha256(json.dumps([self.bridge.voice_id, prompt['call']]).encode()).hexdigest()
            else:
                check(task['status'] == 'waiting_user', 'INTERACTION_STALE')
                items = await self.tools.http('GET', '/interactions')
                check(items['binding_version'] == version and items['session_id'] == binding['session_id']
                      and items['items'] == [prompt['item']], 'INTERACTION_STALE')
                key = prompt['item']['interaction_id']
                path = '/interactions/' + segment(key) + '/response'
            check(self.bridge.listening and self.bridge.speech_turn == prompt['speech']
                  and time.monotonic() < prompt['expires'], 'CONFIRMATION_EXPIRED')
            result = await self.tools.http('POST', path, body, key)
            if kind == 'cancel':
                check(result['task_id'] == tid and result['status'] == 'cancel_requested')
            else:
                check(result['interaction_id'] == key and result['status'] == 'submitted'
                      and result['binding_version'] == version and result['session_id'] == binding['session_id'])
            self.last_result = result['status']
        except (DshError, ValueError, KeyError, TypeError) as exc:
            self.last_result = exc.code if isinstance(exc, DshError) else 'OUTCOME_UNKNOWN'
        LOG.info('M4 interaction result %s', self.last_result)
