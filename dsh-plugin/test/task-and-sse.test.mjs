import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { apply as applyClientProbe } from '../src/client/index.js';
import { startTestServer } from './helpers.mjs';

function parseSseChunks(text) {
  const frames = [];
  let id = '';
  let event = '';
  let data = [];
  for (const line of text.split(/\r?\n/)) {
    if (line === '') {
      if (data.length) frames.push({ id, event, data: JSON.parse(data.join('\n')) });
      id = '';
      event = '';
      data = [];
    } else if (line.startsWith('id:')) {
      id = line.slice(3).trim();
    } else if (line.startsWith('event:')) {
      event = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      data.push(line.slice(5).trim());
    }
  }
  return frames;
}

describe('Task Lifecycle, Safe Steer, Exact Cancel & Manual Turn Mode', () => {
  it('tracks accepted -> queued -> running -> waiting_user -> completed and supports safe steer/cancel', async () => {
    const env = await startTestServer();
    try {
      env.mock.addSession('sess-1', { title: '核心联调' });
      await env.api('PUT', '/binding', { body: { session_id: 'sess-1', expected_binding_version: 0 } });

      // 1) Submit task -> accepted, mock prompt inserts into queue -> queued
      const submit = await env.api('POST', '/tasks', {
        body: { instruction: '排查 401 并运行测试', expected_binding_version: 1 },
        headers: { 'Idempotency-Key': 'idem-task-1' },
      });
      assert.equal(submit.status, 202);
      assert.equal(submit.json.data.status, 'accepted');
      const taskId = submit.json.data.task_id;
      const reqId = env.mock.promptCalls[0].requestId;

      const tQueued = await env.api('GET', `/tasks/${taskId}`);
      assert.equal(tQueued.status, 200);
      assert.equal(tQueued.json.data.status, 'queued');

      // While only queued (not running), steer MUST be rejected with STEER_UNSAFE
      const unsafeSteer = await env.api('POST', `/tasks/${taskId}/guidance`, {
        body: { instruction: '顺便看下配置', delivery: 'steer', expected_binding_version: 1 },
      });
      assert.equal(unsafeSteer.status, 409);
      assert.equal(unsafeSteer.json.error.code, 'STEER_UNSAFE');

      // Move task from queue into active running turn
      env.mock.states.get('sess-1').queue.length = 0;
      env.mock.states.get('sess-1').running = true;
      env.mock.appendSessionEvent('sess-1', 'turn/start', { turn: 1 });
      env.mock.appendSessionEvent('sess-1', 'user/message', {
        source: { kind: 'user', rpcId: reqId },
        content: [{ type: 'text', text: '排查 401 并运行测试' }],
      });

      const tRunning = await env.api('GET', `/tasks/${taskId}`);
      assert.equal(tRunning.json.data.status, 'running');

      // Now steer is provably safe and succeeds
      const okSteer = await env.api('POST', `/tasks/${taskId}/guidance`, {
        body: { instruction: '顺便看下 JWT_SECRET', delivery: 'steer', expected_binding_version: 1 },
      });
      assert.equal(okSteer.status, 202);
      assert.equal(env.mock.promptCalls.at(-1).mode, 'steer');

      // Approval triggers L2 task.needs_user & waiting_user
      env.mock.states.get('sess-1').pendingInput = ['approval'];
      env.mock.appendSessionEvent('sess-1', 'approval/asked', { toolName: 'bash', reason: '执行测试命令' });
      const tWait = await env.api('GET', `/tasks/${taskId}`);
      assert.equal(tWait.json.data.status, 'waiting_user');

      env.mock.states.get('sess-1').pendingInput = [];
      env.mock.appendSessionEvent('sess-1', 'approval/decided', { outcome: 'allowed-once' });
      // File edit (normal L1) vs verify command (high L1) in brief mode
      env.mock.appendSessionEvent('sess-1', 'tool/call', {
        turn: 1, callId: 'tc-edit', name: 'str_replace_editor', arguments: JSON.stringify({ path: 'src/auth.ts' }),
      });
      env.mock.appendSessionEvent('sess-1', 'tool/result', {
        turn: 1, message: { toolCallId: 'tc-edit', isError: false },
      });
      env.mock.appendSessionEvent('sess-1', 'tool/call', {
        turn: 1, callId: 'tc-test', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }),
      });
      env.mock.appendSessionEvent('sess-1', 'tool/result', {
        turn: 1, message: { toolCallId: 'tc-test', isError: false },
      });
      env.mock.appendSessionEvent('sess-1', 'assistant/message', {
        turn: 1, message: { content: [{ type: 'text', text: '已修复 JWT_SECRET 并通过所有测试。' }] },
      });
      env.mock.states.get('sess-1').running = false;
      env.mock.appendSessionEvent('sess-1', 'turn/end', { turn: 1, reason: { kind: 'completed' } });

      const tDone = await env.api('GET', `/tasks/${taskId}`);
      assert.equal(tDone.json.data.status, 'completed');
      assert.ok(tDone.json.data.result_summary.includes('JWT_SECRET'));

      // Inspect stored events: brief mode silenced normal L1 (edit), notified high L1 (test), L2 (approval), and terminal completed
      const replayed = env.store.replayAfter('evt-000001').events;
      const editEv = replayed.find((e) => e.summary.includes('已更新文件'));
      const testEv = replayed.find((e) => e.summary.includes('验证命令执行通过'));
      const l2Ev = replayed.find((e) => e.type === 'task.needs_user');
      const doneEv = replayed.find((e) => e.type === 'task.completed');
      assert.equal(editEv.level, 'L1');
      assert.equal(editEv.notify, false);
      assert.equal(testEv.level, 'L1');
      assert.equal(testEv.notify, true);
      assert.equal(l2Ev.level, 'L2');
      assert.equal(l2Ev.notify, true);
      assert.equal(doneEv.notify, true);
    } finally {
      await env.close();
    }
  });

  it('removes queued task precisely and refuses CANCEL_UNSAFE when a manual turn is running', async () => {
    const env = await startTestServer();
    try {
      env.mock.addSession('sess-1', { title: '精准取消测试' });
      await env.api('PUT', '/binding', { body: { session_id: 'sess-1', expected_binding_version: 0 } });

      // Case A: queued task -> removed via updateQueue without session cancel
      const subA = await env.api('POST', '/tasks', {
        body: { instruction: '排队任务 A', expected_binding_version: 1 },
      });
      const taskA = subA.json.data.task_id;
      const cancelA = await env.api('POST', `/tasks/${taskA}/cancel`, {
        body: { expected_binding_version: 1, reason: '用户取消排队任务' },
      });
      assert.equal(cancelA.status, 202);
      assert.equal(cancelA.json.data.status, 'cancel_requested');
      assert.equal(env.mock.updateQueueCalls.length, 1);
      assert.equal(env.mock.cancelCalls.length, 0);
      assert.equal((await env.api('GET', `/tasks/${taskA}`)).json.data.status, 'cancelled');

      // Case B: task B submitted, queue drained by something else, manual turn running -> MUST return 409 CANCEL_UNSAFE
      const subB = await env.api('POST', '/tasks', {
        body: { instruction: '任务 B', expected_binding_version: 1 },
      });
      const taskB = subB.json.data.task_id;
      env.mock.states.get('sess-1').queue.length = 0;
      env.mock.states.get('sess-1').running = true;
      env.mock.appendSessionEvent('sess-1', 'turn/start', { turn: 2 });
      env.mock.appendSessionEvent('sess-1', 'user/message', {
        source: { kind: 'user' }, // manual turn, no rpcId matching taskB!
        content: [{ type: 'text', text: '用户自己在桌面打字的任务' }],
      });

      const cancelB = await env.api('POST', `/tasks/${taskB}/cancel`, {
        body: { expected_binding_version: 1 },
      });
      assert.equal(cancelB.status, 409);
      assert.equal(cancelB.json.error.code, 'CANCEL_UNSAFE');
      assert.equal(env.mock.cancelCalls.length, 0);

      // Verify manual turn reporting toggle: enabled -> reports with task_id: null; disabled -> silent
      env.mock.appendSessionEvent('sess-1', 'turn/end', { turn: 2, reason: { kind: 'completed' } });
      const allAfterManual = env.store.replayAfter('evt-000001').events;
      const manualDone = allAfterManual.filter((e) => e.type === 'task.completed' && e.task_id === null);
      assert.equal(manualDone.length, 1);

      // Disable manual-turns mode -> next manual turn emits nothing
      env.options.setOverride('reportManualTurns', false);
      const countBefore = env.store.replayAfter('evt-000001').events.length;
      env.mock.appendSessionEvent('sess-1', 'turn/start', { turn: 3 });
      env.mock.appendSessionEvent('sess-1', 'user/message', {
        source: { kind: 'user' },
        content: [{ type: 'text', text: '关闭手动播报后的任务' }],
      });
      env.mock.appendSessionEvent('sess-1', 'turn/end', { turn: 3, reason: { kind: 'completed' } });
      assert.equal(env.store.replayAfter('evt-000001').events.length, countBefore);
    } finally {
      await env.close();
    }
  });
});

describe('SSE Streaming, Heartbeat, Last-Event-ID Replay & Resync + Headless Click-Focus Probe', () => {
  it('streams heartbeats, replays from Last-Event-ID, and sends stream.resync_required when cursor expired', async () => {
    const env = await startTestServer({ heartbeatIntervalMs: 80 });
    try {
      env.mock.addSession('sess-sse', { title: 'SSE 测试' });
      await env.api('PUT', '/binding', { body: { session_id: 'sess-sse', expected_binding_version: 0 } });
      const ev1 = env.sse.publish({
        type: 'task.progress',
        session_id: 'sess-sse',
        task_id: null,
        level: 'L1',
        notify: true,
        summary: '第一条进展',
        is_current_binding_at_event: true,
        binding_version_at_event: 1,
      });
      const ev2 = env.sse.publish({
        type: 'task.completed',
        session_id: 'sess-sse',
        task_id: null,
        level: 'L1',
        notify: true,
        summary: '任务完成',
        is_current_binding_at_event: true,
        binding_version_at_event: 1,
      });

      // Verify /sync exposes top-level latest_event_id
      const syncRes = await env.api('GET', '/sync');
      assert.equal(syncRes.status, 200);
      assert.equal(syncRes.json.data.latest_event_id, ev2.event_id);

      // Connect SSE with Last-Event-ID = ev1 -> should receive ev2 + heartbeat
      const ac1 = new AbortController();
      const res1 = await env.transport(`${env.origin}/api/qi/v1/dsh/events`, {
        headers: {
          Accept: 'text/event-stream',
          Authorization: `Bearer ${env.token}`,
          'Last-Event-ID': ev1.event_id,
        },
        signal: ac1.signal,
      });
      assert.equal(res1.status, 200);
      const reader1 = res1.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline && (!buf.includes(ev2.event_id) || !buf.includes(': heartbeat'))) {
        const { value, done } = await reader1.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
      }
      ac1.abort();
      const frames1 = parseSseChunks(buf);
      assert.equal(frames1.length, 1);
      assert.equal(frames1[0].id, ev2.event_id);
      assert.equal(frames1[0].event, 'qi.dsh.event');
      assert.ok(buf.includes(': heartbeat'));

      // Expired / unknown Last-Event-ID -> sends stream.resync_required
      const ac2 = new AbortController();
      const res2 = await env.transport(`${env.origin}/api/qi/v1/dsh/events`, {
        headers: {
          Accept: 'text/event-stream',
          Authorization: `Bearer ${env.token}`,
          'Last-Event-ID': 'evt-999999',
        },
        signal: ac2.signal,
      });
      const reader2 = res2.body.getReader();
      let buf2 = '';
      while (!buf2.includes('stream.resync_required')) {
        const { value, done } = await reader2.read();
        if (done) break;
        buf2 += decoder.decode(value, { stream: true });
      }
      ac2.abort();
      const frames2 = parseSseChunks(buf2);
      assert.equal(frames2[0].data.type, 'stream.resync_required');
    } finally {
      await env.close();
    }
  });

  it('headless client probe binds clicked mainView session and executes reverse openSession on voice bind', async () => {
    const env = await startTestServer();
    try {
      env.mock.addSession('sess-click-1', { title: '会话一' });
      env.mock.addSession('sess-click-2', { title: '会话二' });

      // Simulate DSH Host `connection.fetch.register` + Web `createWebConnectionRpc` client-request envelope!
      const registeredFetchRoutes = new Map();
      const disposeRoutes = env.focus.registerWithConnection({
        fetch: {
          register(route) {
            registeredFetchRoutes.set(route.path, route);
            return () => { registeredFetchRoutes.delete(route.path); };
          },
        },
      });

      let listSnapshot = {
        byId: {
          'sess-click-1': { id: 'sess-click-1', retainedBy: { mainView: 1 } },
          'sess-click-2': { id: 'sess-click-2', retainedBy: {} },
        },
      };
      const listListeners = new Set();
      const retainListeners = new Map();
      const openedByVoice = [];
      let effectCleanup = null;

      const fakeClientCtx = {
        sessions: {
          list: {
            getSnapshot: () => listSnapshot,
            subscribe: (fn) => { listListeners.add(fn); return () => listListeners.delete(fn); },
          },
          retainInfo: (id) => ({
            getSnapshot: () => ({ retainedBy: listSnapshot.byId[id]?.retainedBy || {} }),
            subscribe: (fn) => {
              let set = retainListeners.get(id);
              if (!set) { set = new Set(); retainListeners.set(id, set); }
              set.add(fn);
              return () => set.delete(fn);
            },
          }),
        },
        connection: {
          generation: { getSnapshot: () => ({ id: 'gen-1' }), subscribe: () => () => {} },
          rpc: {
            async call(channel, endpoint, payload, signal) {
              assert.equal(channel, '/api');
              const routePath = `${channel}/${endpoint}`;
              const registered = registeredFetchRoutes.get(routePath);
              assert.ok(registered, `Expected fetch route registered at ${routePath}`);
              const rpcId = `rpc-${Math.random().toString(36).slice(2, 8)}`;
              const req = new Request(`http://127.0.0.1:3080${routePath}`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  type: 'client-request',
                  rpcId,
                  method: endpoint,
                  payload,
                }),
                signal,
              });
              const response = await registered.fetch(req);
              assert.equal(response.status, 200);
              const envelope = await response.json();
              assert.equal(envelope.type, 'server-response');
              assert.equal(envelope.rpcId, rpcId);
              return envelope.result;
            },
          },
        },
        uiWorkspace: {
          openSession: (id) => { openedByVoice.push(id); },
        },
        get(key) { return this[key]; },
        effect(fn) { effectCleanup = fn(); },
      };

      applyClientProbe(fakeClientCtx);
      // Wait for 50ms debounce
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(env.store.getBinding().session_id, 'sess-click-1');
      assert.equal(env.store.getBinding().binding_version, 1);
      assert.equal(env.focus.getDiagnostics().connected, true);

      // User clicks sess-click-2 in DSH Desktop UI
      listSnapshot = {
        byId: {
          'sess-click-1': { id: 'sess-click-1', retainedBy: {} },
          'sess-click-2': { id: 'sess-click-2', retainedBy: { mainView: 1 } },
        },
      };
      for (const fn of listListeners) fn();
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(env.store.getBinding().session_id, 'sess-click-2');
      assert.equal(env.store.getBinding().binding_version, 2);

      // User runs `/qi unbind` while viewing sess-click-2, then clicks the ALREADY-OPEN sess-click-2 row
      // (`replaceMain` transiently bumps retainedBy.mainView 1 -> 2 -> 1) -> re-binds sess-click-2!
      env.qiCommand.handler({ agent: { id: 'sess-click-2' }, rawInput: 'unbind' });
      assert.equal(env.store.getBinding().bound, false);
      listSnapshot = {
        byId: {
          'sess-click-1': { id: 'sess-click-1', retainedBy: {} },
          'sess-click-2': { id: 'sess-click-2', retainedBy: { mainView: 2 } },
        },
      };
      for (const fn of retainListeners.get('sess-click-2') || []) fn();
      listSnapshot = {
        byId: {
          'sess-click-1': { id: 'sess-click-1', retainedBy: {} },
          'sess-click-2': { id: 'sess-click-2', retainedBy: { mainView: 1 } },
        },
      };
      for (const fn of retainListeners.get('sess-click-2') || []) fn();
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(env.store.getBinding().bound, true);
      assert.equal(env.store.getBinding().session_id, 'sess-click-2');
      assert.equal(env.store.getBinding().binding_version, 4);

      // Now voice switches back to sess-click-1 via PUT /binding -> probe receives openSession('sess-click-1')
      const voiceBind = await env.api('PUT', '/binding', {
        body: { session_id: 'sess-click-1', expected_binding_version: 4 },
      });
      assert.equal(voiceBind.status, 200);
      await new Promise((r) => setTimeout(r, 120));
      assert.deepEqual(openedByVoice, ['sess-click-1']);

      // Turning click-bind off prevents clicks from overriding binding
      env.options.setOverride('followDesktopClick', false);
      listSnapshot = {
        byId: {
          'sess-click-1': { id: 'sess-click-1', retainedBy: {} },
          'sess-click-2': { id: 'sess-click-2', retainedBy: { mainView: 1 } },
        },
      };
      for (const fn of listListeners) fn();
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(env.store.getBinding().session_id, 'sess-click-1');

      effectCleanup?.();
      await disposeRoutes?.();
    } finally {
      await env.close();
    }
  });
});
