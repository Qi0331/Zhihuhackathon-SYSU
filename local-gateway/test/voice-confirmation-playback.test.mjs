import test from 'node:test';
import assert from 'node:assert/strict';
import { createConfirmationPlayback } from '../host/voice-confirmation-playback.mjs';
import { createVoiceConfirmationGate } from '../host/voice-confirmation.mjs';

const prepared = (id = 'confirmation-a', challenge = '1234') => ({
  confirmation_required: true, confirmation_id: id, challenge,
  prompt: `取消任务 A，请说确认 ${challenge}`,
});
const transcript = (action = 'output.transcript.done', text = '取消任务 A，请说确认 1234', run_id = 'run-a', turn_id = 'turn-a') =>
  ({ action, data: { text, run_id, turn_id } });
const completed = (run_id = 'run-a', turn_id = 'turn-a') => ({ action: 'playback.completed', run_id, turn_id });
const chunkCompleted = (run_id = 'run-a', turn_id = 'turn-a') => ({ action: 'playback.chunk.completed', run_id, turn_id, chunk_id: '' });
function fixture(options = {}) {
  const marks = [];
  const playback = createConfirmationPlayback({ gate: { markPromptPlayed: (...args) => { marks.push(args); return true; } }, ...options });
  playback.prepared(prepared(), 1);
  return { playback, marks };
}

test('a zero-audio completed receipt cannot unlock a spoken confirmation prompt', () => {
  const s = fixture();
  s.playback.event(transcript(), 1);
  s.playback.receipt(completed(), 1);
  assert.deepEqual(s.marks, []);
});

test('played audio evidence must belong to the same run and contain a valid chunk ID type', () => {
  const s = fixture();
  s.playback.event(transcript(), 1);
  s.playback.receipt(chunkCompleted('another-run'), 1);
  s.playback.receipt({ action: 'playback.chunk.completed', run_id: 'run-a', turn_id: 'turn-a' }, 1);
  s.playback.receipt(completed(), 1);
  assert.deepEqual(s.marks, []);
  s.playback.receipt(chunkCompleted(), 1);
  assert.deepEqual(s.marks, [['confirmation-a', 1]]);
});

for (const action of ['output.transcript.updated', 'output.transcript.done']) {
  for (const audioFirst of [false, true]) {
    test(`${action} and local completion wait for final text in either order (audio first: ${audioFirst})`, () => {
      const s = fixture();
      const text = () => s.playback.event(transcript(action), 1);
      const audio = () => { s.playback.receipt(chunkCompleted(), 1); s.playback.receipt(completed(), 1); };
      (audioFirst ? audio : text)();
      assert.deepEqual(s.marks, []);
      (audioFirst ? text : audio)();
      if (action === 'output.transcript.updated') {
        assert.deepEqual(s.marks, []);
        s.playback.event(transcript('output.transcript.done'), 1);
      }
      assert.deepEqual(s.marks, [['confirmation-a', 1]]);
      text(); audio();
      assert.equal(s.marks.length, 1);
    });
  }
}

test('server acknowledgements, audio done, ended and chunk completion cannot open the gate', () => {
  const s = fixture();
  s.playback.event(transcript(), 1);
  for (const action of ['session.commentary.appended', 'response.done', 'response.audio.done', 'response.ended', 'playback.completed']) {
    s.playback.event({ action, data: { run_id: 'run-a', turn_id: 'turn-a', status: 'completed' } }, 1);
  }
  s.playback.receipt({ action: 'playback.chunk.completed', run_id: 'run-a', turn_id: 'turn-a', chunk_id: 'chunk-a' }, 1);
  assert.deepEqual(s.marks, []);
  s.playback.receipt(completed(), 1);
  assert.equal(s.marks.length, 1);
});

test('matching intermediate text cannot authorize when the final transcript changes the operation', async () => {
  const gate = createVoiceConfirmationGate({ random: () => 1234 });
  const playback = createConfirmationPlayback({ gate });
  let executions = 0, turn = 0;
  const say = text => {
    gate.observeInput({ action: 'input.speech.started' }, 1);
    gate.observeInput({ action: 'input.transcript.done', data: { text, turn: String(++turn) } }, 1);
    return gate.snapshot();
  };
  const p = gate.prepare({ kind: 'cancel', target: 'task-a', summary: '取消任务 A', execute: () => ++executions }, say('取消任务 A'));
  playback.prepared(p, 1);
  playback.event(transcript('output.transcript.updated', p.prompt), 1);
  playback.receipt(chunkCompleted(), 1);
  playback.receipt(completed(), 1);
  playback.event(transcript('output.transcript.done', p.prompt.replace('取消任务 A', '取消全部任务')), 1);
  const result = await gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, say('确认1234'));
  assert.equal(result.ok, false);
  assert.equal(executions, 0);
});

test('text and local completion must match both run and turn IDs', () => {
  const s = fixture();
  s.playback.event(transcript(), 1);
  s.playback.receipt(chunkCompleted(), 1);
  s.playback.receipt(completed('other-run'), 1);
  assert.deepEqual(s.marks, []);
  s.playback.receipt(completed('run-a', 'other-turn'), 1);
  s.playback.receipt(completed(), 1);
  assert.deepEqual(s.marks, []); // A conflicting turn makes that run unusable.
  s.playback.event(transcript('output.transcript.done', prepared().prompt, 'new-run'), 1);
  s.playback.receipt(chunkCompleted('new-run'), 1);
  s.playback.receipt(completed('new-run'), 1);
  assert.equal(s.marks.length, 1);
});

test('missing or malformed IDs cannot be used as a correlation key', () => {
  for (const ids of [{}, { run_id: 'r' }, { turn_id: 't' }, { run_id: '', turn_id: 't' }, { run_id: 1, turn_id: 't' }, { run_id: 'r', turn_id: null }]) {
    const s = fixture();
    s.playback.event({ action: 'output.transcript.done', data: { text: prepared().prompt, ...ids } }, 1);
    s.playback.receipt({ action: 'playback.chunk.completed', chunk_id: '', ...ids }, 1);
    s.playback.receipt({ action: 'playback.completed', ...ids }, 1);
    assert.deepEqual(s.marks, []);
  }
});

test('a real passive empty turn ID is preserved and can match a nonempty run', () => {
  const s = fixture();
  s.playback.event(transcript('output.transcript.done', prepared().prompt, 'passive-run', ''), 1);
  s.playback.receipt(chunkCompleted('passive-run', ''), 1);
  s.playback.receipt(completed('passive-run', ''), 1);
  assert.deepEqual(s.marks, [['confirmation-a', 1]]);
});

test('transcript snapshots replace previous text instead of retaining an earlier challenge', () => {
  const s = fixture();
  s.playback.event(transcript('output.transcript.updated'), 1);
  s.playback.event(transcript('output.transcript.updated', '还未读出确认码'), 1);
  s.playback.receipt(chunkCompleted(), 1);
  s.playback.receipt(completed(), 1);
  assert.deepEqual(s.marks, []);
  s.playback.event(transcript('output.transcript.done', '取消任务A。请说确认，一 二 三 四！'), 1);
  assert.equal(s.marks.length, 1);
});

test('a final transcript is not overwritten by a delayed intermediate snapshot', () => {
  const s = fixture();
  s.playback.event(transcript('output.transcript.done', '不包含确认码'), 1);
  s.playback.event(transcript('output.transcript.updated'), 1);
  s.playback.receipt(chunkCompleted(), 1);
  s.playback.receipt(completed(), 1);
  assert.deepEqual(s.marks, []);
});

test('a different code or a four-digit substring of a larger number is insufficient', () => {
  for (const code of ['1235', '01234', '12345', '一千二百三十四']) {
    const s = fixture();
    const text = prepared().prompt.replace('1234', code);
    s.playback.event(transcript('output.transcript.done', text), 1);
    s.playback.receipt(chunkCompleted(), 1);
    s.playback.receipt(completed(), 1);
    assert.deepEqual(s.marks, []);
  }
});

test('reading only the code, omitting the operation or paraphrasing the scope cannot unlock confirmation', () => {
  for (const text of ['确认1234', '请说确认1234', '取消任务B，请说确认1234', '允许所有任务，请说确认1234']) {
    const s = fixture();
    s.playback.event(transcript('output.transcript.done', text), 1);
    s.playback.receipt(chunkCompleted(), 1);
    s.playback.receipt(completed(), 1);
    assert.deepEqual(s.marks, []);
  }
});

for (const stopSource of ['server', 'local']) {
  test(`${stopSource} stop prevents delayed text or completion from authorizing the run`, () => {
    const s = fixture();
    if (stopSource === 'server') s.playback.event({ action: 'response.audio.stop', data: { run_id: 'run-a', turn_id: 'turn-a' } }, 1);
    else s.playback.receipt({ action: 'playback.stopped', run_id: 'run-a', turn_id: 'turn-a', played_audio_ms: 10 }, 1);
    s.playback.event(transcript(), 1);
    s.playback.receipt(chunkCompleted(), 1);
    s.playback.receipt(completed(), 1);
    assert.deepEqual(s.marks, []);
  });
}

test('interruption and failed server completion also invalidate a run', () => {
  for (const event of [
    { action: 'response.interrupted', data: { run_id: 'run-a', turn_id: 'turn-a' } },
    { action: 'response.ended', data: { run_id: 'run-a', turn_id: 'turn-a', status: 'failed' } },
  ]) {
    const s = fixture();
    s.playback.event(transcript(), 1);
    s.playback.receipt(chunkCompleted(), 1);
    s.playback.event(event, 1);
    s.playback.receipt(completed(), 1);
    assert.deepEqual(s.marks, []);
  }
});

test('new epochs invalidate outstanding matches and ignore delayed old callbacks', () => {
  const s = fixture();
  s.playback.event(transcript(), 1);
  s.playback.receipt(completed(), 2);
  s.playback.receipt(completed(), 1);
  assert.equal(s.playback.prepared(prepared(), 1), false);
  assert.deepEqual(s.marks, []);
  s.playback.prepared(prepared('confirmation-b'), 2);
  s.playback.event(transcript(), 2);
  s.playback.receipt(chunkCompleted(), 2);
  s.playback.receipt(completed(), 2);
  assert.deepEqual(s.marks, [['confirmation-b', 2]]);
});

test('clear discards pending evidence and an old run cannot authorize a new preparation', () => {
  const s = fixture();
  s.playback.event(transcript(), 1);
  s.playback.clear();
  s.playback.receipt(completed(), 1);
  s.playback.prepared(prepared('confirmation-b'), 1);
  s.playback.event(transcript(), 1);
  s.playback.receipt(chunkCompleted(), 1);
  s.playback.receipt(completed(), 1);
  assert.deepEqual(s.marks, []);
  s.playback.event(transcript('output.transcript.done', prepared().prompt, 'new-run'), 1);
  s.playback.receipt(chunkCompleted('new-run'), 1);
  s.playback.receipt(completed('new-run'), 1);
  assert.deepEqual(s.marks, [['confirmation-b', 1]]);
});

test('duplicate preparation does not discard already observed prompt evidence', () => {
  const s = fixture();
  s.playback.event(transcript(), 1);
  assert.equal(s.playback.prepared(prepared(), 1), true);
  assert.equal(s.playback.prepared(prepared('confirmation-a', '5678'), 1), false);
  s.playback.receipt(chunkCompleted(), 1);
  s.playback.receipt(completed(), 1);
  assert.deepEqual(s.marks, [['confirmation-a', 1]]);
});

test('bounded run storage fails closed without evicting stop records and resets on a new epoch', () => {
  const s = fixture({ maxRuns: 1 });
  s.playback.event({ action: 'response.audio.stop', data: { run_id: 'run-a', turn_id: 'turn-a' } }, 1);
  s.playback.event(transcript('output.transcript.done', prepared().prompt, 'overflow-run'), 1);
  s.playback.receipt(chunkCompleted('overflow-run'), 1);
  s.playback.receipt(completed('overflow-run'), 1);
  s.playback.event(transcript(), 1);
  s.playback.receipt(chunkCompleted(), 1);
  s.playback.receipt(completed(), 1);
  assert.deepEqual(s.marks, []);
  s.playback.prepared(prepared('confirmation-b'), 2);
  s.playback.event(transcript(), 2);
  s.playback.receipt(chunkCompleted(), 2);
  s.playback.receipt(completed(), 2);
  assert.deepEqual(s.marks, [['confirmation-b', 2]]);
});

test('invalid preparation and model evidence fields cannot create a pending prompt', () => {
  const marks = [];
  const playback = createConfirmationPlayback({ gate: { markPromptPlayed: (...args) => marks.push(args) } });
  for (const bad of [{}, { ...prepared(), confirmation_required: false }, { ...prepared(), challenge: '12' }, { ...prepared(), confirmation_id: '' }, { ...prepared(), prompt: '确认12345' }]) {
    assert.equal(playback.prepared(bad, 1), false);
  }
  playback.event({ action: 'response.function_call_arguments.done', data: { arguments: JSON.stringify({ ...prepared(), playback_completed: true }) } }, 1);
  playback.event(transcript(), 1);
  playback.receipt(chunkCompleted(), 1);
  playback.receipt(completed(), 1);
  assert.deepEqual(marks, []);
});

test('real confirmation gate opens only for speech that begins after matched local playback', async () => {
  const gate = createVoiceConfirmationGate({ random: () => 1234 });
  const playback = createConfirmationPlayback({ gate });
  let executions = 0, turn = 0;
  const say = text => {
    gate.observeInput({ action: 'input.speech.started' }, 1);
    gate.observeInput({ action: 'input.transcript.done', data: { text, turn: String(++turn) } }, 1);
    return gate.snapshot();
  };
  const p = gate.prepare({ kind: 'cancel', target: 'task-a', summary: '取消任务 A', execute: () => ++executions }, say('取消任务 A'));
  playback.prepared(p, 1);
  playback.event(transcript('output.transcript.done', p.prompt), 1);
  const early = say('确认1234');
  assert.equal((await gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, early)).ok, false);
  playback.receipt(chunkCompleted(), 1);
  playback.receipt(completed(), 1);
  assert.equal((await gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, early)).ok, false);
  assert.equal((await gate.confirm({ confirmation_id: p.confirmation_id, decision: 'confirm' }, say('确认1234'))).ok, true);
  assert.equal(executions, 1);
});
