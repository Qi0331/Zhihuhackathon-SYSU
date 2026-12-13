import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createDshClient } from '../../../local-gateway/dist/dsh/client.js';
import { consumeDshEvents } from '../../../local-gateway/dist/dsh/events.js';
import { createDshTools } from '../../../local-gateway/dist/dsh/tools.js';
import { openStore as openGatewayStore } from '../../../local-gateway/host/store.mjs';
import { openStore as openPluginStore } from '../../lib/store.mjs';
import { fingerprint } from '../../lib/protocol.mjs';

const startCursor = 'evt-000000000000';
const timeout = () => AbortSignal.timeout(5000);

async function eventual(get, matches, label, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  let value;
  while (Date.now() < end) {
    value = await get();
    if (matches(value)) return value;
    await delay(35);
  }
  assert.fail(`${label}, last value: ${JSON.stringify(value)}`);
}

async function success(operation) {
  const result = await operation.send(timeout());
  assert.equal(result.kind, 'success', JSON.stringify(result));
  return result.data;
}

async function reject(operation, status, code) {
  const result = await operation.send(timeout());
  assert.equal(result.kind, 'plugin', JSON.stringify(result));
  assert.equal(result.status, status);
  assert.equal(result.code, code);
}

function gateway({ origin, token }) {
  return createDshClient({ QI_DSH_ORIGIN: origin, QI_DSH_API_TOKEN: token });
}

export async function verifyDesktop({ root, origin, token }) {
  const file = join(root, 'm1-ready.json');
  await eventual(() => existsSync(file), Boolean, 'M4 fixture ready');
  const { a, workspaceId } = JSON.parse(await readFile(file, 'utf8'));
  const { handlers } = createDshTools(gateway({ origin, token }), () => true, new Set([workspaceId])).registry.snapshot();
  async function call(name, args = {}, callId = randomUUID()) {
    const result = await handlers.get(name).handler(args, { callId, signal: timeout() });
    assert.equal(result.ok, true, result.code);
    return result.data;
  }
  const binding = await call('qi_get_binding');
  const target = await call('qi_bind_session', { session_id: a, expected_binding_version: binding.binding_version });
  const args = { instruction: 'm1-fixture: list unfinished items', expected_binding_version: target.binding_version };
  const submitted = await call('qi_submit_task', args, 'duplicate');
  assert.deepEqual(await call('qi_submit_task', args, 'duplicate'), submitted);
  const task = await eventual(() => call('qi_get_task', { task_id: submitted.task_id }),
    item => item.status === 'completed', 'desktop checklist');
  assert.ok(task.result_summary);
  assert.equal((await call('qi_list_tasks')).items.length, 1);
  assert.deepEqual((await call('qi_handover_summary', { session_id: a })).remaining, ['replay、delivery']);
  assert.equal(await readFile(join(root, 'workspace', 'remaining.txt'), 'utf8'), 'replay、delivery\n');
  return { tasks: 1, status: task.status, artifact: true };
}

export async function verifyM1({ root, origin, token, restart }) {
  let client = gateway({ origin, token });
  const file = join(root, 'm1-ready.json');
  await eventual(() => existsSync(file), Boolean, 'prepared DSH sessions');
  const { a, b, c, workspaceId, hiddenWorkspaceId, failure } = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(failure, undefined);
  assert.ok(a && b && c && new Set([a, b, c]).size === 3);
  const getTask = (id) => success(client.getTask(id));
  const taskState = (id, status) => eventual(() => getTask(id), (task) => task.status === status, `task ${status}`);
  const signalFor = (name) => writeFile(join(root, name), 'release');

  async function raw(path, options = {}) {
    const requestId = 'm1-contract-request';
    const response = await fetch(`${origin}/api/qi/v1/dsh${path}`, { ...options, signal: timeout(),
      headers: { Authorization: `Bearer ${token}`, 'X-Request-ID': requestId, ...options.headers } });
    const envelope = await response.json();
    assert.equal(envelope.request_id, requestId);
    return { status: response.status, ...envelope };
  }

  const gatewayStore = openGatewayStore(origin, 'm1-test', join(root, 'gateway-data'));
  const seen = [];
  let snapshots = 0;
  let cursor;
  let listened;
  const heart = new AbortController();
  function listen(resumeAfter) {
    const stop = new AbortController();
    const finished = consumeDshEvents(client, {
      async applySnapshot(data) {
        snapshots++;
        return gatewayStore.applySnapshot(data, 'event_cursor');
      },
      async enqueueEvent(event, speak, status) {
        gatewayStore.enqueue(event, speak, status);
        seen.push({ event, speak, status });
      },
      async checkpoint(id) {
        cursor = id;
        gatewayStore.checkpoint(id);
      },
    }, stop.signal, resumeAfter);
    return async () => { stop.abort(); await finished; };
  }
  const eventSeen = (taskId, type) => eventual(() => seen.find(({ event }) => event.task_id === taskId && event.type === type),
    Boolean, `gateway received ${type}`);
  let heartbeat;
  try {
    assert.deepEqual(await success(client.getBinding()), { session_id: null, binding_version: 0, bound: false });
    const initial = await success(client.sync());
    assert.equal(initial.event_cursor, startCursor);
    assert.equal(Object.hasOwn(initial, 'latest_event_id'), false);
    assert.equal(initial.binding_version, initial.binding.binding_version);
    assert.equal((await success(client.health())).api_version, '1.0');
    await reject(client.submitTask({ instruction: 'unused', expected_binding_version: 7 }), 409, 'BINDING_VERSION_CONFLICT');
    await reject(client.submitTask({ instruction: 'unused', expected_binding_version: 0 }), 409, 'NO_BOUND_SESSION');
    const caps = await success(client.capabilities());
    assert.equal(caps.api_version, '1.0');
    assert.deepEqual(initial.capabilities, caps);
    assert.equal(caps.sessions.search, true);
    assert.equal(caps.sessions.handover_summary, true);
    assert.equal(caps.sessions.workspaces, true);
    assert.equal(caps.tasks.submit, true);
    assert.equal(caps.tasks.exact_cancel, false);
    assert.deepEqual(caps.events, { sse: true, replay: true, levels: true });
    assert.equal((await success(client.listSessions({ limit: 1 }))).has_more, true);
    const searched = await success(client.listSessions({ query: 'searchable sandbox primer' }));
    assert.ok(searched.items.some((session) => session.session_id === a));
    assert.equal((await success(client.getSession(a))).title, 'M1 fixture session');
    for (const item of searched.items) assert.equal(Object.hasOwn(item, 'cwd'), false);
    await reject(client.getSession('missing-session'), 404, 'SESSION_NOT_FOUND');
    await reject(client.getTask('missing-task'), 404, 'TASK_NOT_FOUND');
    assert.match((await success(client.handoverSummary(a))).goal, /searchable sandbox primer/);
    await reject(client.createSession({ workspace_id: randomUUID(), expected_binding_version: 0 }), 404, 'WORKSPACE_NOT_FOUND');
    await reject(client.cancelTask('missing-task', { expected_binding_version: 0 }), 404, 'TASK_NOT_FOUND');

    const rawHeaders = { 'Content-Type': 'application/json', 'Idempotency-Key': 'm1-raw-key' };
    assert.equal((await raw('/binding', { method: 'PUT', headers: rawHeaders, body: '{' })).status, 400);
    assert.equal((await raw('/tasks', { method: 'POST', headers: rawHeaders, body: JSON.stringify({ instruction: 'x'.repeat(70000) }) })).status, 400);
    assert.equal((await raw('/reporting-mode', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"mode":"brief"}' })).status, 400);
    assert.equal((await raw('/reporting-mode', { method: 'PUT', headers: rawHeaders, body: '{"mode":"brief"}' })).status, 200);
    const clash = await raw('/reporting-mode', { method: 'PUT', headers: rawHeaders, body: '{"mode":"detailed"}' });
    assert.equal(clash.error.code, 'IDEMPOTENCY_CONFLICT');

    const pulse = client.openEvents(undefined, heart.signal);
    heartbeat = (async () => {
      const response = await pulse;
      assert.equal(response.status, 200);
      const reader = response.body.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) return false;
          if (new TextDecoder().decode(value).includes(': heartbeat')) return true;
        }
      } finally { await reader.cancel().catch(() => {}); }
    })().catch(() => false);
    listened = listen('evt-999999999999');
    await eventual(() => snapshots, (count) => count >= 2, 'gateway resynced expired cursor');

    const { registry } = createDshTools(client, () => true);
    const bind = registry.snapshot().handlers.get('qi_bind_session').handler;
    const bound = await bind({ session_id: a, expected_binding_version: 0 }, { callId: 'm1-takeover', signal: timeout() });
    assert.equal(bound.ok, true);
    assert.match(bound.handover.goal, /searchable sandbox primer/);
    const version = bound.data.binding_version;
    assert.equal(version, 1);
    assert.equal((await success(client.bind({ session_id: a, expected_binding_version: version }))).binding_version, version);
    const changedMode = await success(client.setReportingMode('detailed'));
    assert.equal(changedMode.revision, 1);
    assert.deepEqual(await success(client.setReportingMode('detailed')), changedMode);

    const holdOp = client.submitTask({ instruction: 'm1-fixture: hold', expected_binding_version: version });
    const held = await success(holdOp);
    await eventual(() => existsSync(join(root, 'held-model')), Boolean, 'model received held task');
    await taskState(held.task_id, 'running');
    assert.deepEqual(await success(holdOp), held);
    const failed = await success(client.submitTask({ instruction: 'm1-fixture: fail', expected_binding_version: version }));
    await taskState(failed.task_id, 'queued');
    assert.equal((await success(client.sync())).tasks.length, 2);
    await eventSeen(failed.task_id, 'task.queued');
    const saved = cursor;
    assert.ok(saved && saved !== startCursor);
    await listened();
    listened = undefined;
    const switches = await Promise.all([client.bind({ session_id: b, expected_binding_version: version }).send(),
      client.bind({ session_id: b, expected_binding_version: version }).send()]);
    assert.equal(switches.filter((result) => result.kind === 'success').length, 1);
    assert.equal(switches.find((result) => result.kind === 'plugin')?.code, 'BINDING_VERSION_CONFLICT');
    let binding = await success(client.getBinding());
    assert.equal(binding.binding_version, 2);
    assert.equal((await success(client.listTasks())).items.length, 0);
    await signalFor('finish-held');
    await taskState(held.task_id, 'completed');
    await taskState(failed.task_id, 'failed');
    assert.deepEqual((await success(client.listTasks({ session_id: a, status: 'failed' }))).items.map((task) => task.task_id), [failed.task_id]);

    listened = listen(saved);
    for (const [task, type] of [[held, 'task.completed'], [failed, 'task.failed']]) {
      const received = await eventSeen(task.task_id, type);
      assert.equal(received.event.session_id, a);
      assert.equal(received.event.binding_version_at_submit, 1);
      assert.equal(received.event.binding_version_at_event, 2);
      assert.equal(received.event.is_current_binding_at_event, false);
      assert.equal(received.speak, false);
      const view = await getTask(task.task_id);
      assert.ok(received.event.summary === (type === 'task.failed' ? view.error_summary : view.result_summary));
    }

    const approval = await success(client.submitTask({ instruction: 'm1-fixture: approval', expected_binding_version: 2 }));
    await eventual(() => existsSync(join(root, 'approval-open')), Boolean, 'native tool approval opened');
    await taskState(approval.task_id, 'waiting_user');
    assert.equal((await success(client.getSession(b))).pending_input, true);
    assert.equal((await eventSeen(approval.task_id, 'task.needs_user')).speak, true);
    await signalFor('answer-approval');
    await taskState(approval.task_id, 'completed');

    const question = await success(client.submitTask({ instruction: 'm1-fixture: question', expected_binding_version: 2 }));
    await eventual(() => existsSync(join(root, 'm1-question-open')), Boolean, 'native legacy question opened');
    await taskState(question.task_id, 'waiting_user');
    assert.equal((await eventSeen(question.task_id, 'task.needs_user')).event.level, 'L2');
    assert.equal(await Promise.race([heartbeat, delay(20000, false, { ref: false })]), true);
    await signalFor('reload-plugin');
    const reloadReport = join(root, 'reload-result.json');
    const reload = await eventual(async () => {
      if (!existsSync(reloadReport)) return undefined;
      try { return JSON.parse(await readFile(reloadReport, 'utf8')); } catch { return undefined; }
    }, Boolean, 'native bundle reload finished');
    assert.deepEqual(reload, { reloaded: true });
    await taskState(question.task_id, 'unknown');
    assert.equal((await success(client.getSession(b))).pending_input, undefined);
    await signalFor('answer-m1-question');
    await taskState(question.task_id, 'completed');
    const pending = await eventual(() => success(client.getSession(b)), (item) => item.pending_input === false,
      'cleared session pending_input');
    assert.equal(pending.running, false);
    const completion = await eventSeen(question.task_id, 'task.completed');
    assert.equal(completion.speak, true);
    const timedBinding = await success(client.bind({ session_id: c, expected_binding_version: 2 }));
    const timedQuestion = await success(client.submitTask({ instruction: 'm1-fixture: timed question',
      expected_binding_version: timedBinding.binding_version }));
    await eventual(() => existsSync(join(root, 'm1-timed-question-open')), Boolean, 'timed question opened');
    await eventSeen(timedQuestion.task_id, 'task.needs_user');
    await taskState(timedQuestion.task_id, 'completed');
    await eventual(() => success(client.getSession(c)), (item) => item.pending_input === true && !item.running,
      'timed question remains answerable after task completed');
    assert.equal(seen.filter(({ event }) => event.type === 'task.needs_user' && event.session_id === c).length, 1);
    await success(client.bind({ session_id: b, expected_binding_version: timedBinding.binding_version }));
    binding = await success(client.getBinding());
    assert.ok(gatewayStore.pending());
    assert.equal(new Set(seen.map(({ event }) => event.event_id)).size, seen.length);
    assert.doesNotMatch(JSON.stringify(seen), /M1 private|private detail/);

    const afterNative = { key: 'm1-recovery-after', taskId: `qi-task-${randomUUID()}`, requestId: `qi-req-${randomUUID()}`,
      sessionId: a, body: { instruction: 'm1-fixture: recovery after native acceptance', expected_binding_version: 1 } };
    const beforeNative = { key: 'm1-recovery-before', taskId: `qi-task-${randomUUID()}`, requestId: `qi-req-${randomUUID()}`,
      sessionId: b, body: { instruction: 'm1-fixture: recovery before native invocation', expected_binding_version: binding.binding_version } };
    const unsentTask = `qi-task-${randomUUID()}`;
    const command = join(root, 'recovery-prompt.json');
    await writeFile(`${command}.tmp`, JSON.stringify({ requestId: afterNative.requestId }));
    await rename(`${command}.tmp`, command);
    await eventual(() => existsSync(join(root, 'recovery-prompt-done')), Boolean, 'native acceptance persisted before simulated interrupted write');
    const beforeRestart = (await success(client.sync())).event_cursor;
    await listened();
    listened = undefined;
    // Recreate the two SQLite checkpoint states with the actual DSH process
    // stopped. The native event log was written only for the afterNative case.
    const restarted = await restart(() => {
      const store = openPluginStore(join(root, 'home', 'qi-dsh-plugin'));
      try {
        store.transaction(() => {
          for (const reserved of [afterNative, beforeNative]) {
            const keyId = fingerprint('idempotency-key', reserved.key);
            const time = new Date().toISOString();
            const baseline = store.follower(reserved.sessionId)?.cursor;
            assert.ok(Number.isSafeInteger(baseline));
            store.saveRequest(keyId, { fingerprint: fingerprint('POST /tasks', reserved.body), taskId: reserved.taskId });
            store.saveTask({ task_id: reserved.taskId, request_id: reserved.requestId, session_id: reserved.sessionId,
              binding_version_at_submit: reserved.body.expected_binding_version, status: 'submitting',
              created_at: time, updated_at: time, idempotency_key: keyId, baseline_seq: baseline });
          }
          const guideId = `qi-guide-${randomUUID()}`;
          const key = fingerprint('idempotency-key', 'm2-unsent-guidance');
          const cursor = store.follower(b).cursor;
          store.saveRequest(key, { fingerprint: 'fixture-reserved-guidance', taskId: unsentTask, guidanceId: guideId });
          store.saveTask({ task_id: unsentTask, request_id: `qi-req-${randomUUID()}`, session_id: b,
            binding_version_at_submit: binding.binding_version, status: 'queued', created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(), turn_end: cursor, last_outcome: { kind: 'completed', seq: cursor },
            guidance: { [guideId]: { id: guideId, key, phase: 'pending', delivery: 'queue', bindingVersion: binding.binding_version } } });
        });
      } finally { store.close(); }
    });
    ({ origin, token } = restarted);
    client = gateway(restarted);
    await eventual(() => client.health().send(timeout()), (result) => result.kind === 'success' && result.data.status === 'ok', 'restarted plugin ready');
    assert.deepEqual(await success(client.getBinding()), binding);
    assert.deepEqual(await success(client.getReportingMode()), changedMode);
    assert.equal((await getTask(question.task_id)).status, 'completed');
    await taskState(unsentTask, 'completed');
    await taskState(afterNative.taskId, 'completed');
    assert.notEqual((await success(client.sync())).event_cursor, beforeRestart);
    await reject(client.getTask(beforeNative.taskId), 404, 'TASK_NOT_FOUND');
    for (const reserved of [afterNative, beforeNative]) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const { status, data } = await raw('/tasks', { method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': reserved.key }, body: JSON.stringify(reserved.body) });
        assert.equal(status, 200);
        assert.equal(data.task_id, reserved.taskId);
        assert.equal(data.status, 'accepted');
      }
      await taskState(reserved.taskId, 'completed');
    }
    const unbound = await success(client.unbind({ expected_binding_version: binding.binding_version }));
    assert.equal(unbound.binding_version, binding.binding_version + 1);
    assert.deepEqual(await success(client.getBinding()), { bound: false, session_id: null, binding_version: unbound.binding_version });

    const workspaceList = await success(client.listWorkspaces());
    assert.deepEqual(new Set(workspaceList.items.map((item) => item.workspace_id)), new Set([workspaceId, hiddenWorkspaceId]));
    assert.ok(workspaceList.items.every((item) => Object.keys(item).length === 3));
    const scoped = await success(client.listSessions({ workspace_id: workspaceId }));
    assert.deepEqual(scoped.items.map((item) => [item.session_id, item.workspace_id]), [[a, workspaceId]]);
    assert.deepEqual((await success(client.listSessions({ workspace_id: workspaceId, query: 'searchable sandbox primer' }))).items, scoped.items);
    const trusted = createDshTools(client, () => true, new Set([workspaceId])).registry.snapshot().handlers;
    const context = { callId: 'm2-list', signal: timeout() };
    const listed = await trusted.get('qi_list_workspaces').handler({}, context);
    assert.deepEqual(listed.data.items.map((item) => item.workspace_id), [workspaceId]);
    assert.equal((await trusted.get('qi_list_sessions').handler({ workspace_id: hiddenWorkspaceId }, context)).code, 'PERMISSION_DENIED');
    await reject(client.createSession({ workspace_id: workspaceId, expected_binding_version: 0 }), 409, 'BINDING_VERSION_CONFLICT');
    const creation = client.createSession({ workspace_id: workspaceId, expected_binding_version: unbound.binding_version });
    const made = await success(creation);
    assert.equal(made.bound, true);
    assert.equal(made.binding_version, unbound.binding_version + 1);
    const summary = await success(client.handoverSummary(made.session_id));
    assert.equal(summary.goal, '');
    assert.ok(summary.unknowns.length);
    assert.equal((await success(client.getSession(made.session_id))).workspace_id, workspaceId);

    listened = listen((await success(client.sync())).event_cursor);
    const v = { expected_binding_version: made.binding_version };
    const active = await success(client.submitTask({ ...v, instruction: 'm1-fixture: gate m2-primary' }));
    await eventual(() => existsSync(join(root, 'm2-primary-entered')), Boolean, 'M2 primary round entered');
    await taskState(active.task_id, 'running');
    await reject(client.cancelTask(active.task_id, v), 409, 'CANCEL_UNSAFE');
    const steer = client.guideTask(active.task_id, { ...v, delivery: 'steer', instruction: 'M2 same-round steer' });
    const steered = await success(steer);
    assert.equal(steered.delivery, 'steer');
    assert.deepEqual(await success(steer), steered);
    const queue = client.guideTask(active.task_id, { ...v, delivery: 'queue', instruction: 'm1-fixture: gate m2-guidance' });
    const guided = await success(queue);
    assert.equal(guided.delivery, 'queue');
    for (const reply of [steered, guided]) {
      assert.equal(reply.task_id, active.task_id);
      assert.equal(reply.session_id, made.session_id);
      assert.equal(reply.binding_version, made.binding_version);
      assert.equal(reply.status, 'accepted');
      assert.equal(reply.task_status, 'running');
      assert.ok(reply.guidance_id);
    }
    assert.notEqual(steered.guidance_id, guided.guidance_id);
    assert.deepEqual(await success(queue), guided);
    await reject(client.guideTask(active.task_id, { ...v, delivery: 'steer', instruction: 'must not steer past a queue' }), 409, 'STEER_UNSAFE');
    const removable = await success(client.submitTask({ ...v, instruction: 'm1-fixture: gate m2-cancelled' }));
    await taskState(removable.task_id, 'queued');
    const cancellation = client.cancelTask(removable.task_id, v);
    assert.equal((await success(cancellation)).status, 'cancel_requested');
    const cancelled = await taskState(removable.task_id, 'cancelled');
    assert.equal((await success(cancellation)).status, 'cancel_requested');
    await eventSeen(removable.task_id, 'task.cancel_requested');
    const stopped = await eventSeen(removable.task_id, 'task.cancelled');
    assert.ok(stopped.speak && stopped.event.summary === cancelled.result_summary);
    await signalFor('m2-primary-release');
    await eventual(() => existsSync(join(root, 'm2-guidance-entered')), Boolean, 'M2 guidance round entered');
    await taskState(active.task_id, 'running');
    assert.equal(seen.filter(({ event }) => event.task_id === active.task_id && event.type === 'task.completed').length, 0);
    await signalFor('m2-guidance-release');
    const completed = await taskState(active.task_id, 'completed');
    const finished = await eventSeen(active.task_id, 'task.completed');
    assert.ok(finished.speak && finished.event.summary === completed.result_summary);
    assert.ok(completed.result_summary === '已按引导复查登录，刷新测试未执行。');
    assert.equal(seen.filter(({ event }) => event.task_id === active.task_id && event.type === 'task.completed').length, 1);
    assert.equal(existsSync(join(root, 'm2-cancelled-entered')), false);
    assert.deepEqual(await success(creation), made);
    await reject(client.guideTask(active.task_id, { ...v, delivery: 'queue', instruction: 'too late' }), 409, 'TASK_TERMINAL');

    const guideOnly = await success(client.submitTask({ ...v, instruction: 'm1-fixture: gate m2-beforecancel' }));
    await eventual(() => existsSync(join(root, 'm2-beforecancel-entered')), Boolean, 'turn before guided cancellation');
    const unrelated = await success(client.submitTask({ ...v, instruction: 'm1-fixture: gate m2-unrelated' }));
    for (const name of ['m2-removedone', 'm2-removedtwo']) {
      await success(client.guideTask(guideOnly.task_id, { ...v, delivery: 'queue', instruction: `m1-fixture: gate ${name}` }));
    }
    await signalFor('m2-beforecancel-release');
    await eventual(() => existsSync(join(root, 'm2-unrelated-entered')), Boolean, 'unrelated turn ahead of queued guidance');
    await taskState(guideOnly.task_id, 'queued');
    await success(client.cancelTask(guideOnly.task_id, v));
    await taskState(guideOnly.task_id, 'cancelled');
    await taskState(unrelated.task_id, 'running');
    await signalFor('m2-unrelated-release');
    await taskState(unrelated.task_id, 'completed');
    assert.ok(['m2-removedone', 'm2-removedtwo'].every((name) => !existsSync(join(root, `${name}-entered`))));

    for (const [mode, kind, notify] of [['detailed', 'm2-detail', true], ['brief', 'm2-brief', false], ['brief', 'm2-high', true]]) {
      await success(client.setReportingMode(mode));
      const reported = await success(client.submitTask({ ...v, instruction: `m1-fixture: report ${kind}` }));
      const progress = await eventSeen(reported.task_id, 'task.progress');
      assert.equal(progress.event.level, 'L1');
      assert.equal(progress.event.notify, notify);
      assert.equal(progress.speak, notify);
      if (kind === 'm2-high') assert.match(progress.event.summary, /连续三次失败/);
      else assert.equal(progress.event.summary, '登录仅在测试环境失败，初步怀疑配置差异。');
      await signalFor(`${kind}-release`);
      await taskState(reported.task_id, 'completed');
    }
    return { binding: 'takeover, duplicate, conflict, switch, unbind and restart', tasks: 'accepted, queued, running, waiting_user, completed, failed',
      pendingInput: 'approval, legacy and timed questions; old legacy wait degrades safely after bundle reload',
      events: 'gateway resync, replay, heartbeat, L2, terminal and old binding isolation',
      reporting: 'persisted across host restart', recovery: 'reservations before native prompt and after native acceptance reconcile on restart',
      health: 'same native WebServer', privacy: 'no fixture details in events',
      m2: 'workspace whitelist and archive filtering, create and replay, real handover, steer and queue, guarded cancellation, one guided-task terminal event and L1 filtering in both modes' };
  } finally {
    heart.abort();
    await listened?.();
    gatewayStore.close();
  }
}
