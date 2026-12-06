import test from 'node:test';
import assert from 'node:assert/strict';
import { createVoiceConfirmationGate } from '../host/voice-confirmation.mjs';

function fixture() {
  let time = 1000, turn = 0, executions = 0;
  const gate = createVoiceConfirmationGate({ clock: () => time, random: () => 1234, ttlMs: 1000 });
  const input = (action, data = {}, epoch = 1) => gate.observeInput({ action, data }, epoch);
  const say = (text, epoch = 1) => {
    input('input.speech.started', {}, epoch);
    input('input.speech.stopped', {}, epoch);
    input('input.transcript.done', { text, turn: String(++turn) }, epoch);
    return gate.snapshot();
  };
  const prepare = (evidence = say('取消当前任务'), execute = () => { executions++; return 'cancel accepted'; }) =>
    gate.prepare({ kind: 'cancel', target: 'task-a', summary: '取消任务 A，已产生的修改不会回滚', execute }, evidence);
  return { gate, input, say, prepare, advance: ms => { time += ms; }, count: () => executions };
}

test('isCurrent rejects copied, in-progress, revised and cleared evidence', () => {
  const s = fixture();
  assert.equal(s.gate.isCurrent(undefined), false);
  const first = s.say('查看任务');
  assert.equal(s.gate.isCurrent(first), true);
  assert.equal(s.gate.isCurrent({ ...first }), false);
  s.input('input.speech.started');
  assert.equal(s.gate.isCurrent(first), false);
  s.input('input.transcript.done', { text: '继续任务', turn: 'current-check' });
  const next = s.gate.snapshot();
  assert.equal(s.gate.isCurrent(next), true);
  s.input('input.transcript.revised', { text: '不要继续任务', turn: 'current-check' });
  assert.equal(s.gate.snapshot(), next);
  assert.equal(s.gate.isCurrent(next), false);
  const final = s.say('读取状态');
  s.gate.clear();
  assert.equal(s.gate.isCurrent(final), false);
});

test('prepare has no side effect and only a fresh post-playback confirmation executes once', async () => {
  const s = fixture(), prepared = s.prepare();
  assert.equal(prepared.confirmation_required, true);
  assert.match(prepared.challenge, /^\d{4}$/);
  assert.ok(prepared.prompt.includes('取消任务 A'));
  assert.ok(prepared.prompt.includes('确认 1234'));
  assert.equal(s.count(), 0);
  assert.equal(s.gate.markPromptPlayed(prepared.confirmation_id, 1), true);
  const evidence = s.say('确认 1234');
  assert.deepEqual(await s.gate.confirm({ confirmation_id: prepared.confirmation_id, decision: 'confirm' }, evidence),
    { ok: true, confirmed: true, result: 'cancel accepted' });
  assert.equal(s.count(), 1);
  assert.equal((await s.gate.confirm({ confirmation_id: prepared.confirmation_id, decision: 'confirm' }, evidence)).ok, false);
  assert.equal(s.count(), 1);
});

test('confirm forwards only the host execution context and defaults to undefined', async () => {
  const controller = new AbortController();
  for (const context of [undefined, Object.freeze({ signal: controller.signal, callId: 'current-confirm-call' })]) {
    const s = fixture();
    let calls = 0, observed;
    const p = s.prepare(s.say('取消当前任务'), executionContext => { calls++; observed = executionContext; });
    s.gate.markPromptPlayed(p.confirmation_id, 1);
    const result = await s.gate.confirm({
      confirmation_id: p.confirmation_id, decision: 'confirm', executionContext: { callId: 'model-supplied' },
    }, s.say('确认1234'), context);
    assert.equal(result.ok, true);
    assert.equal(calls, 1);
    assert.equal(observed, context);
  }
});

test('same input cannot self-confirm even after playback and a different model call', async () => {
  const s = fixture(), old = s.say('取消任务然后确认 1234'), p = s.prepare(old);
  s.gate.markPromptPlayed(p.confirmation_id, 1);
  const result = await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm', call_id: 'new-call' }, old);
  assert.equal(result.ok, false);
  assert.equal(s.count(), 0);
});

test('a forged or copied input snapshot cannot authorize an operation', async () => {
  const s = fixture(), evidence = s.say('取消任务');
  assert.ok(Object.isFrozen(evidence));
  assert.equal(s.prepare({ ...evidence }).ok, false);
  const p = s.prepare(evidence);
  s.gate.markPromptPlayed(p.confirmation_id, 1);
  const fresh = s.say('确认 1234');
  assert.equal((await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, { ...fresh })).ok, false);
  assert.equal(s.count(), 0);
});

test('new input before the prompt plays is insufficient', async () => {
  const s = fixture(), p = s.prepare(), early = s.say('确认 1234');
  assert.equal((await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, early)).code, 'PROMPT_NOT_PLAYED');
  s.gate.markPromptPlayed(p.confirmation_id, 1);
  assert.equal((await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, early)).ok, false);
  assert.equal(s.count(), 0);
});

test('speech begun before playback cannot become confirmation when its final transcript arrives late', async () => {
  const s = fixture(), p = s.prepare();
  s.input('input.speech.started');
  s.gate.markPromptPlayed(p.confirmation_id, 1);
  s.input('input.speech.stopped');
  s.input('input.transcript.done', { text: '确认 1234', turn: 'late' });
  assert.equal((await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, s.gate.snapshot())).ok, false);
  assert.equal(s.count(), 0);
});

test('old final replay and revised text do not create fresh input evidence', async () => {
  const s = fixture(), initial = s.say('取消任务'), p = s.prepare(initial);
  s.gate.markPromptPlayed(p.confirmation_id, 1);
  s.input('input.transcript.done', { text: '确认 1234', turn: '1' });
  s.input('input.transcript.revised', { text: '确认 1234', previous: '取消任务', turn: '1' });
  assert.equal(s.gate.snapshot(), initial);
  s.input('input.speech.started');
  s.input('input.transcript.done', { text: '确认 1234', turn: '1' });
  assert.equal(s.gate.snapshot(), initial);
  assert.equal((await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, initial)).ok, false);
});

test('an updated transcript or output transcript is never user confirmation', async () => {
  const s = fixture(), p = s.prepare(), before = s.gate.snapshot();
  s.gate.markPromptPlayed(p.confirmation_id, 1);
  s.input('input.speech.started');
  s.input('input.transcript.updated', { text: '确认 1234' });
  s.input('output.transcript.done', { text: '确认 1234', run_id: 'model', turn_id: 'model-turn' });
  assert.equal(s.gate.snapshot(), before);
  assert.equal((await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, before)).ok, false);
});

for (const text of ['确认 一 二 三 四。', '确认１２３４', '确认，幺二三四']) {
  test(`normalizes an unambiguous spoken code: ${text}`, async () => {
    const s = fixture(), p = s.prepare();
    s.gate.markPromptPlayed(p.confirmation_id, 1);
    assert.equal((await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, s.say(text))).ok, true);
    assert.equal(s.count(), 1);
  });
}

for (const text of ['确认', '确认 1235', '不要确认1234', '确认一千二百三十四', '他说确认1234', '确认1234还是拒绝']) {
  test(`does not guess ambiguous or mismatched confirmation: ${text}`, async () => {
    const s = fixture(), p = s.prepare();
    s.gate.markPromptPlayed(p.confirmation_id, 1);
    assert.equal((await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, s.say(text))).ok, false);
    assert.equal(s.count(), 0);
  });
}

test('an explicit spoken refusal consumes the pending action without execution', async () => {
  const s = fixture(), p = s.prepare();
  s.gate.markPromptPlayed(p.confirmation_id, 1);
  assert.equal((await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'reject' }, s.say('拒绝。'))).code, 'CONFIRMATION_REJECTED');
  assert.equal((await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, s.say('确认1234'))).ok, false);
  assert.equal(s.count(), 0);
});

test('a model decision cannot contradict the actual user transcript', async () => {
  const s = fixture(), p = s.prepare();
  s.gate.markPromptPlayed(p.confirmation_id, 1);
  assert.equal((await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'reject' }, s.say('确认1234'))).ok, false);
  assert.equal(s.count(), 0);
});

test('only one pending action exists and a second prepare cannot replace its target', async () => {
  const s = fixture(), p = s.prepare();
  assert.equal(s.prepare().code, 'CONFIRMATION_PENDING');
  s.gate.markPromptPlayed(p.confirmation_id, 1);
  await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, s.say('确认1234'));
  assert.equal(s.count(), 1);
});

test('clear invalidates pending operations and all previously issued input evidence', async () => {
  const s = fixture(), p = s.prepare(), old = s.gate.snapshot();
  s.gate.clear();
  assert.equal(s.gate.markPromptPlayed(p.confirmation_id, 1), false);
  assert.equal(s.prepare(old).ok, false);
  assert.equal((await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, old)).ok, false);
  assert.equal(s.count(), 0);
});

test('expired confirmation cannot execute and a new operation may be prepared', async () => {
  const s = fixture(), p = s.prepare();
  s.gate.markPromptPlayed(p.confirmation_id, 1);
  s.advance(1000);
  assert.equal((await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, s.say('确认1234'))).code, 'CONFIRMATION_EXPIRED');
  assert.equal(s.prepare().confirmation_required, true);
  assert.equal(s.count(), 0);
});

test('new epochs revoke pending operations and late events from an old epoch are ignored', async () => {
  const s = fixture(), p = s.prepare(), old = s.gate.snapshot();
  assert.equal(s.gate.markPromptPlayed(p.confirmation_id, 2), false);
  const current = s.say('新的会话', 2);
  s.input('input.speech.started', {}, 1);
  s.input('input.transcript.done', { text: '确认1234', turn: 'old' }, 1);
  assert.equal(s.gate.snapshot(), current);
  assert.equal((await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, old)).ok, false);
  assert.equal(s.count(), 0);
});

test('concurrent confirms and executor failures never repeat the side effect', async () => {
  const s = fixture();
  let executions = 0, release;
  const wait = new Promise(resolve => { release = resolve; });
  const p = s.prepare(s.say('取消任务'), async () => { executions++; await wait; throw new Error('operation outcome unknown'); });
  s.gate.markPromptPlayed(p.confirmation_id, 1);
  const evidence = s.say('确认1234');
  const first = s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, evidence);
  const second = await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, evidence);
  assert.equal(second.ok, false);
  release();
  assert.equal((await first).code, 'EXECUTION_FAILED');
  assert.equal(executions, 1);
});

test('the first playback completion establishes the boundary even when callbacks repeat', async () => {
  const s = fixture(), p = s.prepare();
  s.gate.markPromptPlayed(p.confirmation_id, 1);
  const evidence = s.say('确认1234');
  s.gate.markPromptPlayed(p.confirmation_id, 1);
  assert.equal((await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, evidence)).ok, true);
});

test('a replayed final without a transcript turn ID cannot masquerade as a new confirmation', async () => {
  const s = fixture(), p = s.prepare();
  s.input('input.speech.started');
  s.input('input.transcript.done', { text: '确认1234' });
  const old = s.gate.snapshot();
  s.gate.markPromptPlayed(p.confirmation_id, 1);
  s.input('input.speech.started');
  s.input('input.transcript.done', { text: '确认1234' });
  assert.equal(s.gate.snapshot(), old);
  assert.equal((await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, s.gate.snapshot())).ok, false);
  assert.equal(s.count(), 0);
});

test('new speech in progress revokes the previous final as executable confirmation evidence', async () => {
  const s = fixture(), p = s.prepare();
  s.gate.markPromptPlayed(p.confirmation_id, 1);
  const previous = s.say('确认1234');
  s.input('input.speech.started'); // The user may now be saying "wait, do not cancel".
  assert.equal((await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, previous)).ok, false);
  assert.equal(s.count(), 0);
});

test('a revision invalidates saved affirmative evidence without creating a new input sequence', async () => {
  const s = fixture(), p = s.prepare();
  s.gate.markPromptPlayed(p.confirmation_id, 1);
  const previous = s.say('确认1234');
  s.input('input.transcript.revised', { turn: '2', previous: '确认1234', text: '拒绝' });
  assert.equal(s.gate.snapshot().sequence, previous.sequence);
  assert.equal((await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, previous)).ok, false);
  assert.equal(s.count(), 0);
});

test('overlapping speech starts with an unfinalized predecessor do not attribute a delayed final', async () => {
  const s = fixture(), p = s.prepare();
  s.input('input.speech.started');
  s.gate.markPromptPlayed(p.confirmation_id, 1);
  s.input('input.speech.started');
  s.input('input.transcript.done', { text: '确认1234', turn: 'uncertain' });
  assert.equal((await s.gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, s.gate.snapshot())).ok, false);
  assert.equal(s.count(), 0);
});
