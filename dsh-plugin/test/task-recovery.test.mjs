import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTick } from 'node:timers/promises';
import { test } from 'node:test';
import { openPluginStore } from '../src/host/store.js';
import { createTaskTracker } from '../src/host/task-tracker.js';
import { createMockDshEnv } from './helpers.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'qi-recovery-'));
  let store = openPluginStore(join(dir, 'state.sqlite'));
  const mock = createMockDshEnv();
  mock.addSession('session');
  store.bindSession('session');
  let dispose = () => {};
  const env = {
    mock,
    get store() { return store; },
    restart() {
      dispose();
      store.close();
      store = openPluginStore(join(dir, 'state.sqlite'));
      env.tracker = createTaskTracker({
        sessionController: mock.sessionController, store,
        options: { reportManualTurns: true, l1ThrottleMs: 0 },
        sse: { publish() {} },
      });
      dispose = env.tracker.attachListeners(mock.ctx);
    },
    event(type, data) { return mock.appendSessionEvent('session', type, data); },
    async submit() {
      const { task_id } = await env.tracker.submitTask({ instruction: '测试任务', expectedBindingVersion: 1 });
      return store.getTask(task_id);
    },
    start(task, turn = 1) {
      mock.states.get('session').queue.length = 0;
      mock.states.get('session').running = true;
      env.event('turn/start', { turn });
      env.event('user/message', { source: { kind: 'user', rpcId: task.request_id }, content: [{ type: 'text', text: '测试任务' }] });
    },
    reconcile(task) { return env.tracker.reconcileTaskWithState(store.getTask(task.task_id), new AbortController().signal); },
  };
  env.restart();
  t.after(() => { dispose(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return env;
}

for (const [reason, expected] of [['completed', 'completed'], ['error', 'failed'], ['aborted', 'cancelled']]) {
  test(`reload recovers ${expected} from the matching historical turn without using a later manual result`, async (t) => {
    const env = fixture(t);
    const task = await env.submit();
    env.start(task);
    env.restart();
    // The completion occurs while the plugin is unloaded, so only the durable history knows it.
    env.mock.histories.get('session').push(
      { type: 'event', event: { seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '目标任务结果' }] } } } },
      { type: 'event', event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: reason, error: { message: '目标任务错误' } } } } },
      { type: 'event', event: { seq: 5, type: 'turn/start', data: { turn: 2 } } },
      { type: 'event', event: { seq: 6, type: 'user/message', data: { source: { kind: 'user', rpcId: 'manual' }, content: [] } } },
    );
    env.mock.states.get('session').cursor = 6;
    const result = await env.reconcile(task);
    assert.equal(result.status, expected);
    assert.equal(env.tracker.getActiveTurn('session')?.ownerTaskId ?? null, null);
    if (expected === 'completed') assert.equal(result.result_summary, '目标任务结果');
  });
}

test('reload marks an unproven stale running task unknown and refuses cancellation of a manual turn', async (t) => {
  const env = fixture(t);
  const task = await env.submit();
  env.start(task);
  env.restart();
  env.mock.histories.set('session', []);
  env.mock.states.get('session').running = false;
  assert.equal((await env.reconcile(task)).status, 'unknown');
  env.mock.states.get('session').running = true;
  env.event('turn/start', { turn: 2 });
  env.event('user/message', { source: { kind: 'user' }, content: [] });
  await assert.rejects(env.tracker.cancelTask({ taskId: task.task_id, expectedBindingVersion: 1 }), { code: 'CANCEL_UNSAFE' });
  assert.equal(env.mock.cancelCalls.length, 0);
});

test('reload restores the latest matching active turn and permits precise cancellation', async (t) => {
  const env = fixture(t);
  const task = await env.submit();
  env.start(task);
  env.restart();
  const result = await env.tracker.cancelTask({ taskId: task.task_id, expectedBindingVersion: 1 });
  assert.equal(result.status, 'cancel_requested');
  assert.deepEqual(env.mock.cancelCalls, [{ sessionId: 'session' }]);
  env.event('turn/end', { turn: 1, reason: { kind: 'aborted' } });
  assert.equal(env.store.getTask(task.task_id).status, 'cancelled');
});

test('recovery reads earlier pages at the same cut to prove a long active turn', async (t) => {
  const env = fixture(t);
  const task = await env.submit();
  env.start(task);
  env.restart();
  env.mock.states.get('session').cursor = 4;
  const older = env.mock.histories.get('session');
  env.mock.sessionController.events = async (req) => {
    assert.equal(req.throughSeq, 4);
    if (req.beforeSeq === undefined) return { cursor: 4, hasMore: true, records: [
      { type: 'event', event: { seq: 3, type: 'step/start', data: { turn: 1, step: 2 } } },
      { type: 'event', event: { seq: 4, type: 'assistant/message', data: { turn: 1, message: { content: [] } } } },
    ] };
    assert.equal(req.beforeSeq, 3);
    return { cursor: 4, hasMore: false, records: older };
  };
  await env.tracker.guideTask({ taskId: task.task_id, instruction: '继续', delivery: 'steer', expectedBindingVersion: 1 });
  assert.equal(env.mock.promptCalls.at(-1).mode, 'steer');
});

test('recovery refuses active ownership when the live cursor changes during the history read', async (t) => {
  const env = fixture(t);
  const task = await env.submit();
  env.start(task);
  env.restart();
  const events = env.mock.sessionController.events;
  env.mock.sessionController.events = async (req) => {
    const page = await events(req);
    env.mock.states.get('session').cursor += 1;
    return page;
  };
  assert.equal((await env.reconcile(task)).status, 'unknown');
  await assert.rejects(env.tracker.cancelTask({ taskId: task.task_id, expectedBindingVersion: 1 }), { code: 'CANCEL_UNSAFE' });
  assert.equal(env.mock.cancelCalls.length, 0);
});

test('a persisted turn number alone cannot grant cancellation of a different latest request', async (t) => {
  const env = fixture(t);
  const task = await env.submit();
  env.start(task);
  env.restart();
  env.mock.histories.get('session')[1].event.data.source.rpcId = 'different-request';
  assert.equal((await env.reconcile(task)).status, 'unknown');
  await assert.rejects(env.tracker.cancelTask({ taskId: task.task_id, expectedBindingVersion: 1 }), { code: 'CANCEL_UNSAFE' });
  assert.equal(env.mock.cancelCalls.length, 0);
});

test('an unknown task can recover after history becomes available again', async (t) => {
  const env = fixture(t);
  const task = await env.submit();
  env.start(task);
  env.restart();
  const history = env.mock.histories.get('session');
  env.mock.histories.set('session', []);
  assert.equal((await env.reconcile(task)).status, 'unknown');
  env.mock.histories.set('session', history);
  assert.equal((await env.reconcile(task)).status, 'running');
});

test('a live terminal event during recovery wins over the earlier running history snapshot', async (t) => {
  const env = fixture(t);
  const task = await env.submit();
  env.start(task);
  env.restart();
  const events = env.mock.sessionController.events;
  env.mock.sessionController.events = async (req) => {
    const page = await events(req);
    // Re-establish live ownership before the terminal event, as an in-flight prompt can do.
    env.event('user/message', { source: { kind: 'user', rpcId: task.request_id }, content: [] });
    env.event('turn/end', { turn: 1, reason: { kind: 'aborted' } });
    return page;
  };
  assert.equal((await env.reconcile(task)).status, 'cancelled');
  assert.equal(env.tracker.getActiveTurn('session'), null);
});

test('recovered ownership follows subsequent live events and still permits safe steer', async (t) => {
  const env = fixture(t);
  const task = await env.submit();
  env.start(task);
  env.restart();
  assert.equal((await env.reconcile(task)).status, 'running');
  env.event('tool/call', { turn: 1, callId: 'read', name: 'read_file', arguments: '{}' });
  await env.tracker.guideTask({ taskId: task.task_id, instruction: '继续', delivery: 'steer', expectedBindingVersion: 1 });
  assert.equal(env.mock.promptCalls.at(-1).mode, 'steer');
});

test('recovery refuses control of a turn containing another user request', async (t) => {
  const env = fixture(t);
  const task = await env.submit();
  env.start(task);
  env.event('user/message', { source: { kind: 'user', rpcId: 'other-request' }, content: [] });
  env.restart();
  assert.equal((await env.reconcile(task)).status, 'unknown');
  await assert.rejects(env.tracker.cancelTask({ taskId: task.task_id, expectedBindingVersion: 1 }), { code: 'CANCEL_UNSAFE' });
  assert.equal(env.mock.cancelCalls.length, 0);
});

for (const fails of [false, true]) {
  test(`a live task start supersedes a stale queue state read (${fails ? 'failed read' : 'old snapshot'})`, async (t) => {
    const env = fixture(t);
    const task = await env.submit();
    const state = env.mock.sessionController.state;
    env.mock.sessionController.state = async (req) => {
      const before = await state(req);
      env.start(task);
      if (fails) throw new Error('temporarily unavailable');
      return before;
    };
    assert.equal((await env.reconcile(task)).status, 'running');
    assert.equal(env.tracker.getActiveTurn('session').ownerTaskId, task.task_id);
  });
}

for (const action of ['cancel', 'steer']) {
  test(`a binding switch during recovery prevents stale ${action}`, async (t) => {
    const env = fixture(t);
    const task = await env.submit();
    env.start(task);
    env.restart();
    const events = env.mock.sessionController.events;
    env.mock.sessionController.events = async (req) => {
      const page = await events(req);
      env.store.bindSession('other-session');
      return page;
    };
    const operation = action === 'cancel'
      ? () => env.tracker.cancelTask({ taskId: task.task_id, expectedBindingVersion: 1 })
      : () => env.tracker.guideTask({ taskId: task.task_id, expectedBindingVersion: 1, delivery: 'steer', instruction: '继续' });
    await assert.rejects(operation(), { code: 'BINDING_VERSION_CONFLICT' });
    assert.equal(env.mock.cancelCalls.length, 0);
    assert.equal(env.mock.promptCalls.length, 1);
  });
}

for (const pendingInput of [[], ['approval']]) {
  test(`question result restores running only when no other input remains (${pendingInput.join() || 'none'})`, async (t) => {
    const env = fixture(t);
    const task = await env.submit();
    env.start(task);
    env.mock.states.get('session').pendingInput = ['question'];
    env.event('tool/call', { turn: 1, callId: 'ask', name: 'ask_user_question', arguments: '{"questions":[{"question":"继续吗？"}]}' });
    assert.equal(env.store.getTask(task.task_id).status, 'waiting_user');
    env.mock.states.get('session').pendingInput = pendingInput;
    env.event('tool/result', { turn: 1, message: { toolCallId: 'ask', isError: false, content: [] } });
    await nextTick();
    assert.equal(env.store.getTask(task.task_id).status, pendingInput.length ? 'waiting_user' : 'running');
  });
}

test('reconciliation clears waiting_user after the host question settles', async (t) => {
  const env = fixture(t);
  const task = await env.submit();
  env.start(task);
  env.store.updateTask(task.task_id, { status: 'waiting_user' });
  assert.equal((await env.reconcile(task)).status, 'running');
});

test('question calls, results, and reconciliation never overwrite cancellation intent', async (t) => {
  const env = fixture(t);
  const task = await env.submit();
  env.start(task);
  await env.tracker.cancelTask({ taskId: task.task_id, expectedBindingVersion: 1 });
  env.mock.states.get('session').pendingInput = ['question'];
  env.event('tool/call', { turn: 1, callId: 'ask', name: 'ask_user_question', arguments: '{}' });
  assert.equal((await env.reconcile(task)).status, 'cancel_requested');
  env.mock.states.get('session').pendingInput = [];
  env.event('tool/result', { turn: 1, message: { toolCallId: 'ask', isError: false } });
  await nextTick();
  assert.equal(env.store.getTask(task.task_id).status, 'cancel_requested');
});
