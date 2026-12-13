import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { openAudio } from '../host/audio.mjs';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore } from '../host/store.mjs';
import { VoiceSchedule } from '../host/scheduling.mjs';
import { MossToolRuntime } from '../dist/moss/tools.js';
import { createDshTools } from '../dist/dsh/tools.js';

const owner = { session: 's', version: 3, task: 't' };
const run = { run_id: 'submit', turn_id: 'turn' };
const report = { run_id: 'result', turn_id: 'turn2' };

function setup(t, mode = 'targeted') {
  const dir = mkdtempSync(join(tmpdir(), 'qi-schedule-'));
  const open = () => openStore('http://127.0.0.1:1234', 'test', dir);
  let store = open();
  t.after(() => { store.close(); rmSync(dir, { recursive: true }); });
  const actions = [], trace = [];
  const voice = { epoch: 1, cancelResponse: id => actions.push(['cancel', id]),
    report: async (...args) => actions.push(['report', args.at(-1)]) };
  const s = new VoiceSchedule(store, mode, () => {}, stage => trace.push(stage));
  const emit = (action, data) => s.event({ action, data });
  const submit = () => s.submission(owner, 'qi.submit.a', () => actions.push(['submit']));
  const active = () => {
    submit();
    emit('response.created', { ...run, client_event_id: 'qi.submit.a' });
    emit('response.audio.started', run);
  };
  const enqueue = (id = 'e', type = 'task.completed', task = 't', version = 3) =>
    store.enqueue({ event_id: id, type, session_id: 's', binding_version_at_event: version,
      task_id: task, summary: '完成', level: type === 'task.progress' ? 'L1' : null }, true, 'completed', true);
  const deliver = () => s.deliver(voice, s.select(), 1, new AbortController().signal);
  return { s, store, enqueue, submit, active, deliver, actions, emit, trace,
    restart: () => { store.close(); store = open(); return store; } };
}

test('one submitted tool yields ownership, batched tool results never do', async () => {
  const { registry } = createDshTools({ submitTask: () => ({ send: async () => ({
    kind: 'success', data: { status: 'accepted', task_id: 't', session_id: 's', binding_version: 3 }
  }) }) }, () => true);
  const results = [];
  const runtime = new MossToolRuntime(registry.snapshot(), {
    sendToolOutput() {}, requestResponse: (...args) => results.push(args)
  });
  for (const ids of [['one'], ['two', 'three']]) {
    for (const call_id of ids) runtime.handleEvent({ action: 'response.function_call_arguments.done', data: {
      call_id, name: 'qi_submit_task', arguments: { instruction: 'test', expected_binding_version: 3 }
    } });
    await new Promise(resolve => setImmediate(resolve));
    for (const call_id of ids) runtime.handleEvent({ action: 'conversation.item.created',
      data: { item: { type: 'function_call_output', call_id } } });
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(results, [[['one'], owner], [['two','three'], undefined]]);
});

test('already terminal and replayed SSE suppress confirmation only once', t => {
  const { enqueue, submit, trace, actions, store } = setup(t);
  enqueue(); enqueue(); submit();
  assert.deepEqual(trace, ['skip_confirm']);
  assert.deepEqual(actions, []);
  store.finish('e');
  enqueue();
  assert.equal(store.pending(), undefined);
});

for (const gap of [-3799, 295, 600]) {
  test('deferred submission with terminal offset ' + gap + ' ms', t => {
    const { s, enqueue, submit, actions, emit } = setup(t);
    s.grace = 500;
    let clock = 0;
    t.mock.method(performance, 'now', () => clock);
    emit('response.audio.started', run);
    submit();
    if (gap < 0) enqueue();
    s.receipt({ ...run, action: 'playback.completed' });
    s.select();
    clock = Math.max(0, gap);
    if (gap > 500) s.select();
    if (gap > 0) enqueue();
    const event = s.select();
    assert.deepEqual(actions, gap > 500 ? [['submit']] : []);
    if (gap <= 500) assert.equal(event.id, 'e');
  });
}

test('cancel only named run, wait for stopped, retain report through actual playback', async t => {
  const { s, enqueue, active, actions, deliver, store, emit } = setup(t);
  active();
  enqueue('p', 'task.progress'); enqueue();
  await deliver();
  assert.deepEqual(actions, [['submit'], ['cancel', 'submit']]);
  assert.equal(s.select(), undefined);
  emit('response.audio.stop', run);
  assert.equal(s.select(), undefined);
  s.receipt({ action: 'playback.stopped', ...run });
  assert.equal(s.audio(run), false);
  await deliver();
  const attempt = actions.at(-1)[1];
  assert.equal(attempt.interrupt, false);
  emit('response.created', { ...report, client_event_id: attempt.id });
  assert.equal(store.stage('e').stage, 'accepted');
  assert.equal(s.audio(report), true);
  emit('response.audio.done', report);
  assert.equal(store.stage('e').stage, 'audio');
  s.receipt({ action: 'playback.completed', ...report });
  assert.equal(store.stage('e').stage, 'played');
  assert.equal(store.stage('p').stage, 'obsolete');
  assert.equal(s.select(), undefined);
});

test('direct interruption of a linked continuation never sends a second cancel', async t => {
  const { active, enqueue, deliver, actions } = setup(t, 'interrupt');
  active(); enqueue('e', 'task.cancelled');
  await deliver();
  assert.equal(actions.length, 2);
  assert.equal(actions[1][1].interrupt, true);
});

test('protected turn, different task, version and unlinked run are not preempted', t => {
  const { s, active, enqueue, emit } = setup(t);
  active(); enqueue('other', 'task.failed', 'x'); enqueue('old', 'task.failed', 't', 1);
  assert.equal(s.select(), undefined);
  enqueue();
  emit('input.speech.started');
  assert.equal(s.select(), undefined);
  emit('input.speech.stopped');
  assert.equal(s.select(), undefined);
  const b = setup(t);
  b.submit(); b.enqueue(); b.emit('response.created', run);
  assert.equal(b.s.select(), undefined);
  b.emit('response.audio.started', run);
  assert.equal(b.s.select(), undefined);
  b.s.receipt({ ...run, action: 'playback.completed' });
  assert.equal(b.s.select().id, 'e');
});

test('natural completion racing cancellation leaves only the result', async t => {
  const { s, active, enqueue, deliver, actions } = setup(t);
  active(); enqueue('e', 'task.failed');
  s.receipt({ action: 'playback.completed', ...run });
  await deliver();
  assert.equal(actions.at(-1)[0], 'report');
  assert.equal(actions.at(-1)[1].interrupt, false);
});

test('no audio retries once, interrupted and uncertain playback are not marked played', async t => {
  const { s, enqueue, deliver, actions, store, emit, restart } = setup(t);
  enqueue(); await deliver();
  emit('response.created', { ...report, client_event_id: actions.at(-1)[1].id });
  emit('response.interrupted', report);
  assert.equal(store.stage('e').stage, 'pending');
  await deliver();
  const second = { ...report, run_id: 'next' };
  emit('response.created', { ...second, client_event_id: actions.at(-1)[1].id });
  s.audio(second);
  s.receipt({ ...second, action: 'playback.stopped' });
  assert.equal(store.stage('e').stage, 'interrupted');
  enqueue('two'); await deliver();
  const fresh = restart();
  assert.equal(fresh.uncertain(), 1);
  assert.equal(fresh.pending(), undefined);
});

test('desktop audio holds new PCM until physical stop and ignores delayed tickets', async t => {
  const messages = [], receipts = [];
  const worker = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stdin: new PassThrough(), kill() {}
  });
  worker.stdin.on('data', line => messages.push(JSON.parse(line)));
  const device = openAudio({ sendPlaybackReceipt: value => receipts.push(value) },
    () => assert.fail('unexpected audio error'), () => worker);
  t.after(() => device.close());
  const reply = value => worker.stdout.write(JSON.stringify(value) + '\n');
  reply({ kind: 'ready' });
  await device.ready;
  const send = (ids, chunk_id) => device.audio({ ...ids, chunk_id }, new Uint8Array(480), 1);
  send(run, 'one');
  device.event({ action: 'response.audio.stop', data: run }, 1);
  send(run, 'late');
  send(report, 'next');
  assert.deepEqual(messages.map(m => m.kind), ['audio', 'stop']);
  reply({ kind: 'stopped', run: run.run_id, ticket: 1, samples: 96 });
  assert.equal(receipts[0].played_audio_ms, 2);
  assert.equal(messages.at(-1).run, report.run_id);
  device.event({ action: 'response.audio.done', data: report }, 1);
  reply({ kind: 'played', ticket: 2 });
  assert.deepEqual(receipts.map(r => r.action), ['playback.stopped','playback.chunk.completed','playback.completed']);
});

test('user input during a result stops the right run and preserves the incomplete record', async t => {
  const { s, enqueue, deliver, actions, store, emit } = setup(t);
  enqueue(); await deliver();
  emit('response.created', { ...report, client_event_id: actions.at(-1)[1].id });
  s.audio(report);
  let stopped;
  s.event({ action: 'input.speech.started' }, id => { stopped = id; });
  assert.equal(stopped, report.run_id);
  assert.equal(s.audio(report), false);
  assert.equal(store.stage('e').stage, 'interrupted');
  assert.equal(s.select(), undefined);
});

test('switch invalidates outstanding playback and rejects late PCM', async t => {
  const { s, enqueue, deliver, actions, store, emit } = setup(t);
  enqueue(); await deliver();
  emit('response.created', { ...report, client_event_id: actions.at(-1)[1].id });
  s.audio(report);
  let stopped;
  s.changed(4, id => { stopped = id; });
  assert.equal(stopped, report.run_id);
  assert.equal(s.audio(report), false);
  assert.equal(store.stage('e').stage, 'obsolete');
});
