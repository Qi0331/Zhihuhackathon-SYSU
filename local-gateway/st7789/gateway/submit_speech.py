"""Connection-local ownership of a submission continuation. Never cancel a DSH task."""
import asyncio
import os
from dataclasses import dataclass
from time import monotonic
from uuid import uuid4


@dataclass
class Confirmation:
    owner: tuple
    turn: int
    tag: str
    created: float
    run: tuple | None = None
    cancelling: bool = False
    mixed: bool = False


class SubmitSpeech:
    def __init__(self, output):
        self.output = output
        self.bridge = output.bridge
        self.entries = {}
        self.wake = lambda: None
        self.version = None
        self.deferred = {}
        self.release_at = None
        # Experimental only. Apply a grace period only after existing speech.
        value = os.getenv('QI_SUBMIT_GRACE_MS', '500')
        self.grace = int(value) / 1000 if value.isascii() and value.isdigit() and len(value) <= 4 else .5
        self.enabled = getattr(output.outbox, 'scheduling', False) is True
        self.tracing = self.enabled or getattr(output.outbox, 'policy', None) == 'observe'

    async def changed(self, version):
        if self.version is not None and version is not None and version < self.version:
            return
        self.version = version
        for tag, entry in list(self.entries.items()):
            if version == entry.owner[1] or entry.mixed:
                continue
            self.entries.pop(tag)
            if entry.run:
                self.output.blocked.add(entry.run)
                reply = self.bridge.replies.get(entry.run)
                if reply:
                    await self.bridge._stop(reply)
        self.wake()

    def defer_or_send(self, call_id, owner):
        if (self.enabled and owner and not self.bridge.pending_results and
                (not self.output.idle() or (self.output.policy and self.output.outbox.question(owner)))):
            # Waiting only for L2 validation does not consume a playback grace window.
            self.release_at = 0 if self.output.idle() else None
            self.deferred[call_id] = (owner, self.bridge.speech_turn)
            self.output.outbox.trace('defer_confirm', call_id)
            self.wake()
            return None
        return self.continuation(call_id, owner)

    async def flush(self):
        if not self.deferred:
            return
        async with self.bridge._moss_lock:
            for call_id, (owner, turn) in list(self.deferred.items()):
                if turn != self.bridge.speech_turn or self.version not in (None, owner[1]):
                    self.deferred.pop(call_id)
                elif self.output.outbox.terminal(owner):
                    self.deferred.pop(call_id)
                    self.output.outbox.trace('skip_confirm', call_id)
                elif self.output.policy and (item := self.output.outbox.question(owner)):
                    if item['stage'] != 'pending':
                        self.deferred.pop(call_id)
                        self.output.outbox.trace('skip_confirm', call_id)
                elif self.output.policy and self.output.policy.protected():
                    continue
                elif self.output.idle():
                    if self.release_at is None:
                        self.release_at = monotonic() + self.grace
                        asyncio.get_running_loop().call_later(self.grace, self.wake)
                    if monotonic() < self.release_at:
                        continue
                    self.deferred.pop(call_id)
                    request = self.continuation(call_id, owner)
                    if request:
                        await self.bridge._send_moss_json(request)

    def continuation(self, call_id, owner):
        request = {'action': 'response.create', 'response': {'call_ids': [call_id]}}
        if not owner:
            return request
        mixed = bool(self.bridge.pending_results or self.bridge.dsh_calls.keys() - {call_id})
        if self.enabled and self.version is not None and self.version != owner[1]:
            return None
        if self.enabled and not mixed and self.output.outbox.terminal(owner):
            self.output.outbox.trace('skip_confirm', call_id)
            return None
        tag = 'qi.submit.' + uuid4().hex
        request['event_id'] = tag
        if self.enabled:
            self.entries[tag] = Confirmation(owner, self.bridge.speech_turn, tag, monotonic(), mixed=mixed)
            self.wake()
        return request

    def event(self, action, data):
        if not self.enabled:
            return
        tag = data.get('client_event_id')
        entry = self.entries.get(tag) if isinstance(tag, str) else None
        if action == 'response.created' and isinstance(tag, str) and tag.startswith('qi.submit.'):
            run = self.bridge._identity(data)
            if entry is None:
                self.output.blocked.add(run)
            elif entry.run is None:
                entry.run = run
                entry.mixed |= run in self.bridge.replies
            elif entry.run != run:
                entry.mixed = True
        elif action == 'response.created' and not tag:
            # Some servers do not echo call_ids request IDs. Never guess the
            # owner or cancel by a locally generated ID alone.
            for pending in self.entries.values():
                if pending.run is None:
                    pending.mixed = True
        elif action == 'response.cancelled' and entry and entry.run is None:
            del self.entries[tag]
        elif action in ('response.ended', 'response.interrupted', 'response.audio.stop'):
            run = (data.get('run_id'), data.get('turn_id'))
            if all(isinstance(k, str) for k in run) and run not in self.bridge.replies:
                self.finished(run)
                if self.output.active and self.output.active.run == run:
                    self.output.abort()
        elif action == 'response.function_call_arguments.done':
            for pending in self.entries.values():
                pending.mixed = True
        else:
            return
        self.wake()

    def finished(self, run):
        for tag, entry in list(self.entries.items()):
            if entry.run == run:
                self.entries.pop(tag)
                self.output.blocked.add(run)
        if self.bridge.replies.get(run):
            for tag, entry in list(self.entries.items()):
                if entry.run is None and entry.mixed:
                    self.entries.pop(tag)
        self.wake()

    def candidate(self):
        # Never target a mixed turn or another speaker. Missing server receipts
        # cannot keep the queue locked forever; discard late starts after expiry.
        for tag, entry in list(self.entries.items()):
            if entry.cancelling and monotonic() - entry.created > 90:
                # A stuck output must not admit overlapping audio. Let the relay
                # clean up this connection; the result is still pending.
                raise ConnectionError('Submission playback did not finish')
            if entry.run not in self.bridge.replies and monotonic() - entry.created > 15:
                self.entries.pop(tag)
                if entry.run:
                    self.output.blocked.add(entry.run)
                self.output.outbox.trace('confirm_timeout', tag)
        if len(self.entries) != 1 or not self.output.available():
            return
        entry = next(iter(self.entries.values()))
        if (entry.turn != self.bridge.speech_turn or entry.mixed or entry.cancelling
                or self.version not in (None, entry.owner[1]) or self.bridge.pending_results
                or self.bridge.dsh_calls):
            return
        if entry.run is None:
            return
        for run, reply in self.bridge.replies.items():
            if not reply.completed and not reply.stopped and (run != entry.run or reply.stop_requested):
                return
        return entry

    async def cancel(self, entry):
        # Serialize the final ownership check with the WebSocket send.
        async with self.bridge._moss_lock:
            if self.candidate() is not entry:
                return
            entry.cancelling = True
            await self.bridge._send_moss_json({'action': 'response.cancel', 'run_id': entry.run[0]})
