"""Opt-in playback experiments. A target is a connection-local object, never a task command."""
from dataclasses import dataclass
from time import monotonic

MODES = ('phase2-wait', 'phase2-natural', 'phase2-force')
TERMINAL = {'task.completed', 'task.failed', 'task.cancelled'}


def question(item):
    return item['kind'] not in TERMINAL and (item['kind'] == 'task.needs_user' or item['level'] == 'L2')


def owner(item):
    return item['session'], item['version'], item['task']


@dataclass
class Chat:
    turn: int
    transcript: str | None = None
    expected: str | None = None
    run: tuple | None = None
    cancelling: bool = False


class ReportPolicy:
    def __init__(self, output):
        self.output = output
        self.bridge = output.bridge
        self.box = output.outbox
        self.chat = None
        self.current = None
        self.stopping = None

    def protected(self):
        control = self.output.control
        return bool(self.output.closed or self.bridge.user_speaking or self.bridge.dsh_calls
                    or (control and (control.waiting() or (control.answer and not control.answer.done()))))

    def event(self, action, data):
        run = data.get('run_id'), data.get('turn_id')
        if action == 'input.speech.started' and self.bridge.listening:
            self.chat = Chat(self.bridge.speech_turn + 1)
        elif action == 'input.transcript.done' and self.chat:
            turn = data.get('turn')
            if not self.chat.transcript and isinstance(turn, str) and turn:
                self.chat.transcript = turn
        elif action == 'input.completed' and self.chat:
            if (data.get('outcome') == 'response' and self.chat.transcript
                    and self.chat.transcript == data.get('turn')):
                self.chat.expected = run[0]
            else:
                self.chat = None
        elif action == 'response.created':
            self.current = run
            if (self.chat and self.chat.expected and self.chat.expected == run[0]
                    and data.get('kind') == 'speech' and not data.get('client_event_id')):
                self.chat.run = run
            else:
                self.chat = None
        elif action in ('response.audio.stop', 'response.interrupted') and self.current == run:
            self.current = None
        elif action in ('input.transcript.revised', 'response.function_call_arguments.done'):
            self.mixed()
        elif action == 'response.done':
            response = data.get('response')
            items = response.get('output') if isinstance(response, dict) else None
            if isinstance(items, list) and any(isinstance(i, dict) and i.get('type') == 'function_call' for i in items):
                self.mixed()

    def mixed(self):
        self.chat = None
        if self.output.active:
            self.output.active.mixed = True
        for entry in self.output.submit.entries.values():
            entry.mixed = True

    def plan(self):
        out = self.output
        if self.stopping:
            run, since = self.stopping
            reply = self.bridge.replies.get(run)
            if reply and not reply.stopped and not reply.completed:
                if monotonic() - since > 90:
                    raise ConnectionError('Response stop not confirmed')
                return None, None
            self.stopping = None
        if self.protected():
            return None, None
        confirmation = out.submit.candidate()
        item = self.box.pending()
        if not item or out.idle():
            return item, None
        if self.box.policy == 'phase2-wait' or self.bridge.pending_results:
            return None, None
        final = item['kind'] in TERMINAL
        if (confirmation and confirmation.run == self.current and confirmation.owner == owner(item)
                and (final or question(item))):
            return item, confirmation
        playing = [key for key, r in self.bridge.replies.items() if not r.completed and not r.stopped]
        if out.submit.entries or playing != [self.current]:
            return None, None
        reply = self.bridge.replies[self.current]
        if reply.stop_requested or not reply.chunks:
            return None, None
        active = out.active
        if active:
            if (active.run == self.current and active.audio and not active.cancelling and not active.mixed
                    and active.progress and active.progress == owner(item) and final):
                return item, active
        elif (self.chat and self.chat.turn == self.bridge.speech_turn and self.chat.run == self.current
              and not self.chat.cancelling and (question(item) or (final and self.box.policy == 'phase2-force'))):
            return item, self.chat
        return None, None

    def matches(self, key, target):
        item, current = self.plan()
        return item and item['id'] == key and current is target

    async def stop(self, key, target, current):
        async with self.bridge._moss_lock:
            if not current():
                return
            target.cancelling = True
            reply = self.bridge.replies.get(target.run)
            if reply:
                self.stopping = target.run, monotonic()
            if reply and reply.done:
                self.box.trace('stop_local', key)
                await self.bridge._stop(reply)
            else:
                self.box.trace('cancel_request', key)
                await self.bridge._send_moss_json({'action': 'response.cancel', 'run_id': target.run[0]})
