import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { describe, it } from 'node:test';
import { startTestServer } from './helpers.mjs';

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function addTask(env, id, sessionId, status = 'accepted', offset = 0) {
  const time = new Date(1700000000000 + offset * 1000).toISOString();
  return env.store.createTask({
    task_id: id,
    request_id: `request-${id}`,
    session_id: sessionId,
    status,
    instruction_preview: '测试任务',
    binding_version_at_submit: 1,
    created_at: time,
    updated_at: time,
  });
}

function bind(env, sessionId) {
  env.mock.addSession(sessionId);
  env.store.bindSession(sessionId);
}

function publishState(env, sessionId) {
  return env.sse.publish({
    type: 'session.state_changed', session_id: sessionId, task_id: null,
    level: null, notify: false, summary: '测试状态变化',
    is_current_binding_at_event: true,
    binding_version_at_event: env.store.getBinding().binding_version,
  });
}

describe('HTTP idempotency under overlapping requests', () => {
  it('creates only one session for concurrent retries and preserves each request ID', async () => {
    const env = await startTestServer();
    const gate = deferred();
    const create = env.mock.sessionController.create;
    env.mock.sessionController.create = async (request) => {
      await gate.promise;
      return create(request);
    };
    const send = (requestId) => env.api('POST', '/sessions', {
      body: { bind_after_create: false },
      headers: { 'Idempotency-Key': 'concurrent-create', 'X-Request-ID': requestId },
    });
    try {
      const first = send('first-request');
      const second = send('second-request');
      await nextTurn();
      gate.resolve();
      const [a, b] = await Promise.all([first, second]);
      assert.equal(a.status, 201);
      assert.equal(b.status, 201);
      assert.equal(a.json.data.session_id, b.json.data.session_id);
      assert.equal(env.mock.sessions.size, 1);
      assert.equal(a.json.request_id, 'first-request');
      assert.equal(b.json.request_id, 'second-request');
      const replay = await send('replay-request');
      assert.equal(replay.json.data.session_id, a.json.data.session_id);
      assert.equal(replay.json.request_id, 'replay-request');
      assert.equal(env.mock.sessions.size, 1);
    } finally {
      gate.resolve();
      await env.close();
    }
  });

  for (const conflict of [
    { name: 'different body', method: 'POST', path: '/sessions', body: { bind_after_create: false, workspace_id: 'other-workspace' } },
    { name: 'different method and path', method: 'PUT', path: '/reporting-mode', body: { mode: 'detailed' } },
  ]) {
    it(`rejects an in-flight key reused with ${conflict.name}`, async () => {
      const env = await startTestServer();
      const gate = deferred();
      const create = env.mock.sessionController.create;
      env.mock.sessionController.create = async (request) => {
        await gate.promise;
        return create(request);
      };
      try {
        const first = env.api('POST', '/sessions', {
          body: { bind_after_create: false }, headers: { 'Idempotency-Key': 'conflicting-key' },
        });
        await nextTurn();
        let settled = false;
        const second = env.api(conflict.method, conflict.path, {
          body: conflict.body, headers: { 'Idempotency-Key': 'conflicting-key' },
        }).then((response) => { settled = true; return response; });
        await nextTurn();
        const rejectedBeforeCompletion = settled;
        gate.resolve();
        const [a, b] = await Promise.all([first, second]);
        assert.equal(a.status, 201);
        assert.equal(b.status, 409);
        assert.equal(b.json.error.code, 'IDEMPOTENCY_CONFLICT');
        assert.equal(rejectedBeforeCompletion, true);
        assert.equal(env.mock.sessions.size, 1);
        assert.equal(env.store.getReportingMode().mode, 'brief');
      } finally {
        gate.resolve();
        await env.close();
      }
    });
  }

  it('releases failed in-flight work so a later retry can succeed', async () => {
    const env = await startTestServer();
    const gate = deferred();
    const create = env.mock.sessionController.create;
    let unavailable = true;
    env.mock.sessionController.create = async (request) => {
      await gate.promise;
      if (unavailable) throw new Error('DSH temporarily unavailable');
      return create(request);
    };
    const send = (id) => env.api('POST', '/sessions', {
      body: { bind_after_create: false },
      headers: { 'Idempotency-Key': 'retry-after-failure', 'X-Request-ID': id },
    });
    try {
      const first = send('failed-first');
      const second = send('failed-second');
      await nextTurn();
      gate.resolve();
      const responses = await Promise.all([first, second]);
      assert.deepEqual(responses.map((r) => r.status), [503, 503]);
      assert.deepEqual(responses.map((r) => r.json.request_id), ['failed-first', 'failed-second']);
      unavailable = false;
      const retry = await send('successful-retry');
      assert.equal(retry.status, 201);
      assert.equal(env.mock.sessions.size, 1);
    } finally {
      gate.resolve();
      await env.close();
    }
  });

  for (const [name, key] of [['missing', null], ['empty', ''], ['blank', '  '], ['too long', 'k'.repeat(257)]]) {
    it(`rejects a ${name} idempotency key before creating a session`, async () => {
      const env = await startTestServer();
      try {
        const response = await env.api('POST', '/sessions', {
          body: { bind_after_create: false }, headers: { 'Idempotency-Key': key },
        });
        assert.equal(response.status, 400);
        assert.equal(response.json.error.code, 'INVALID_ARGUMENT');
        assert.equal(env.mock.sessions.size, 0);
      } finally {
        await env.close();
      }
    });
  }
});

describe('Complete, consistent synchronization snapshots', () => {
  it('keeps every nonterminal task even when newer completed tasks exceed the history limit', async () => {
    const env = await startTestServer();
    try {
      bind(env, 'session-a');
      for (let i = 0; i < 205; i++) addTask(env, `active-${i}`, 'session-a', 'unknown', i);
      for (let i = 0; i < 55; i++) addTask(env, `done-${i}`, 'session-a', 'completed', 300 + i);
      const response = await env.api('GET', '/sync');
      assert.equal(response.status, 200);
      const ids = new Set(response.json.data.tasks.map((task) => task.task_id));
      assert.equal(ids.size, 255);
      for (let i = 0; i < 205; i++) assert.ok(ids.has(`active-${i}`));
      assert.equal(ids.has('done-4'), false);
      assert.equal(ids.has('done-5'), true);
      assert.equal(ids.has('done-54'), true);
    } finally {
      await env.close();
    }
  });

  it('refreshes task status using current DSH state', async () => {
    const env = await startTestServer();
    try {
      bind(env, 'session-a');
      addTask(env, 'queued-task', 'session-a');
      env.mock.states.get('session-a').queue = [{ id: 'queue-item', rpcId: 'request-queued-task', placement: 'queued' }];
      const response = await env.api('GET', '/sync');
      assert.equal(response.status, 200);
      assert.equal(response.json.data.tasks[0].status, 'queued');
      assert.equal(env.store.getTask('queued-task').item_id, 'queue-item');
    } finally {
      await env.close();
    }
  });

  it('restarts reconciliation when the binding changes while reading DSH state', async () => {
    const env = await startTestServer();
    const gate = deferred();
    try {
      bind(env, 'session-a');
      env.mock.addSession('session-b');
      addTask(env, 'old-task', 'session-a');
      addTask(env, 'new-task', 'session-b');
      env.mock.states.get('session-b').queue = [{ id: 'queue-b', rpcId: 'request-new-task', placement: 'queued' }];
      const state = env.mock.sessionController.state;
      env.mock.sessionController.state = async (request, signal) => {
        if (request.sessionId === 'session-a') await gate.promise;
        return state(request, signal);
      };
      const pending = env.api('GET', '/sync');
      await nextTurn();
      env.store.bindSession('session-b');
      env.store.setReportingMode('detailed');
      const latest = publishState(env, 'session-b');
      gate.resolve();
      const response = await pending;
      assert.equal(response.status, 200);
      assert.equal(response.json.data.binding.session_id, 'session-b');
      assert.equal(response.json.data.binding_version, 2);
      assert.deepEqual(response.json.data.tasks.map((task) => [task.task_id, task.status]), [['new-task', 'queued']]);
      assert.equal(response.json.data.reporting_mode.mode, 'detailed');
      assert.equal(response.json.data.latest_event_id, latest.event_id);
    } finally {
      gate.resolve();
      await env.close();
    }
  });

  it('includes changes made during reconciliation before advancing the snapshot cursor', async () => {
    const env = await startTestServer();
    const gate = deferred();
    try {
      bind(env, 'session-a');
      addTask(env, 'old-task', 'session-a');
      const state = env.mock.sessionController.state;
      env.mock.sessionController.state = async (request, signal) => {
        await gate.promise;
        return state(request, signal);
      };
      const pending = env.api('GET', '/sync');
      await nextTurn();
      env.store.updateTask('old-task', { status: 'completed' });
      addTask(env, 'new-task', 'session-a', 'queued', 1);
      env.store.setReportingMode('detailed');
      const latest = publishState(env, 'session-a');
      gate.resolve();
      const response = await pending;
      assert.equal(response.status, 200);
      const statuses = Object.fromEntries(response.json.data.tasks.map((task) => [task.task_id, task.status]));
      assert.deepEqual(statuses, { 'new-task': 'queued', 'old-task': 'completed' });
      assert.equal(response.json.data.reporting_mode.mode, 'detailed');
      assert.equal(response.json.data.latest_event_id, latest.event_id);
    } finally {
      gate.resolve();
      await env.close();
    }
  });

  it('returns a retryable conflict when continuous binding changes prevent a stable snapshot', async () => {
    const env = await startTestServer();
    try {
      bind(env, 'session-a');
      env.mock.addSession('session-b');
      addTask(env, 'task-a', 'session-a');
      addTask(env, 'task-b', 'session-b');
      const state = env.mock.sessionController.state;
      env.mock.sessionController.state = async (request, signal) => {
        env.store.bindSession(request.sessionId === 'session-a' ? 'session-b' : 'session-a');
        return state(request, signal);
      };
      const response = await env.api('GET', '/sync');
      assert.equal(response.status, 409);
      assert.equal(response.json.error.code, 'BINDING_VERSION_CONFLICT');
      assert.equal(response.json.error.retryable, true);
    } finally {
      await env.close();
    }
  });
});
