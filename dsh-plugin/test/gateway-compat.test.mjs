import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startTestServer } from './helpers.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const GATEWAY_ROOT = resolve(HERE, '../../local-gateway');

// Allow Node's native TypeScript stripping to load local-gateway's .ts sources
// whose relative ESM specifiers end in .js (standard NodeNext TS convention).
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.includes('/local-gateway/src/')) {
      const parentDir = dirname(fileURLToPath(context.parentURL));
      const tsPath = resolve(parentDir, specifier.slice(0, -3) + '.ts');
      if (existsSync(tsPath)) {
        return { url: pathToFileURL(tsPath).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith('/local-gateway/src/moss/tools.ts')) {
      let src = readFileSync(fileURLToPath(url), 'utf8');
      // Rewrite TypeScript parameter properties only in memory so strip-only mode loads moss/tools.ts.
      src = src.replace(
        'constructor(private snapshot: Snapshot, private transport: ToolTransport, private options: ToolRuntimeOptions = {}) {',
        'private snapshot: Snapshot; private transport: ToolTransport; private options: ToolRuntimeOptions;\n  constructor(snapshot: Snapshot, transport: ToolTransport, options: ToolRuntimeOptions = {}) {\n    this.snapshot = snapshot; this.transport = transport; this.options = options;',
      );
      return { format: 'module-typescript', source: src, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { createDshClient } = await import(pathToFileURL(resolve(GATEWAY_ROOT, 'src/dsh/client.ts')).href);
const { createDshTools } = await import(pathToFileURL(resolve(GATEWAY_ROOT, 'src/dsh/tools.ts')).href);
const { consumeDshEvents } = await import(pathToFileURL(resolve(GATEWAY_ROOT, 'src/dsh/events.ts')).href);
const { openStore } = await import(pathToFileURL(resolve(GATEWAY_ROOT, 'host/store.mjs')).href);

describe('Gateway and plugin compatibility with simulated DSH', () => {
  it('registers 17 tools and exercises selected gateway tools, client calls, SSE consumption, and SQLite storage', async () => {
    const env = await startTestServer({ heartbeatIntervalMs: 120 });
    const gwStore = openStore(env.origin, 'compat-test', env.dir);

    try {
      env.mock.addSession('sess-gw-1', {
        title: '知乎比赛联调会话',
        history: [
          { type: 'event', event: { type: 'turn/start', seq: 1, data: { turn: 1 } } },
          { type: 'event', event: { type: 'user/message', seq: 2, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '排查接口超时问题' }] } } },
          { type: 'event', event: { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: '已确认超时来自连接池配置。' }] } } } },
          { type: 'event', event: { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } } },
        ],
      });

      const client = createDshClient(
        {
          QI_DSH_ORIGIN: env.origin,
          QI_DSH_API_TOKEN: env.token,
          MOSS_API_KEY: 'different-moss-key',
        },
        env.transport,
      );

      // 1) Health, capabilities, sync with real gateway client
      const health = await client.health().send();
      assert.equal(health.kind, 'success');
      assert.equal(health.data.status, 'ok');

      const caps = await client.capabilities().send();
      assert.equal(caps.kind, 'success');
      assert.equal(caps.data.tasks.exact_cancel, true);

      // 2) Test real MossToolRegistry with all 17 qi_* tools
      const { registry } = createDshTools(client, () => true);
      const snapshot = registry.snapshot();
      assert.equal(snapshot.definitions.length, 17);
      const callTool = async (name, args, callId) => {
        const entry = snapshot.handlers.get(name);
        assert.ok(entry, `tool ${name} missing`);
        return entry.handler(args, { callId: callId || `call-${name}-${Math.random()}`, signal: new AbortController().signal });
      };

      const listed = await callTool('qi_list_sessions', {});
      assert.equal(listed.ok, true);
      assert.equal(listed.data.items.length, 1);

      const initialBind = await callTool('qi_get_binding', {});
      assert.equal(initialBind.ok, true);
      assert.equal(initialBind.data.bound, false);
      assert.equal(initialBind.data.binding_version, 0);

      // qi_bind_session automatically fetches handover-summary and validates binding_version!
      const bound = await callTool('qi_bind_session', { session_id: 'sess-gw-1', expected_binding_version: 0 });
      assert.equal(bound.ok, true);
      assert.equal(bound.data.session_id, 'sess-gw-1');
      assert.equal(bound.data.binding_version, 1);
      assert.equal(bound.handover.goal, '排查接口超时问题');

      // 3) Start real consumeDshEvents loop backed by real local-gateway/host/store.mjs
      const sseAbort = new AbortController();
      let synced = false;
      const consumerPromise = consumeDshEvents(
        client,
        {
          applySnapshot: async (data) => {
            const cursor = gwStore.applySnapshot(data, 'latest_event_id');
            synced = true;
            return cursor;
          },
          enqueueEvent: async (ev, speak, status) => {
            gwStore.enqueue(ev, speak, status);
          },
          checkpoint: async (id) => {
            gwStore.checkpoint(id);
          },
        },
        sseAbort.signal,
      );

      // Wait until snapshot sync completes
      for (let i = 0; i < 40 && !synced; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(synced, true);

      // Submit task via qi_submit_task, run it, and complete it -> gateway store should enqueue speakable completion!
      const submitted = await callTool('qi_submit_task', { instruction: '执行回归测试', expected_binding_version: 1 });
      assert.equal(submitted.ok, true);
      assert.equal(submitted.data.status, 'accepted');
      const taskId = submitted.data.task_id;
      const reqId = env.mock.promptCalls[0].requestId;

      const listTasks = await callTool('qi_list_tasks', {});
      assert.equal(listTasks.ok, true);
      assert.equal(listTasks.data.items.length, 1);

      // Switch reporting mode via tool
      const modeRes = await callTool('qi_set_reporting_mode', { mode: 'detailed' });
      assert.equal(modeRes.ok, true);
      assert.equal(modeRes.data.mode, 'detailed');

      // Drive task through running -> edit (notified in detailed!) -> completed
      env.mock.states.get('sess-gw-1').queue.length = 0;
      env.mock.states.get('sess-gw-1').running = true;
      env.mock.appendSessionEvent('sess-gw-1', 'turn/start', { turn: 2 });
      env.mock.appendSessionEvent('sess-gw-1', 'user/message', {
        source: { kind: 'user', rpcId: reqId },
        content: [{ type: 'text', text: '执行回归测试' }],
      });
      env.mock.appendSessionEvent('sess-gw-1', 'tool/call', {
        turn: 2, callId: 'c-edit', name: 'edit_file', arguments: JSON.stringify({ path: 'pool.ts' }),
      });
      env.mock.appendSessionEvent('sess-gw-1', 'tool/result', {
        turn: 2, message: { toolCallId: 'c-edit', isError: false },
      });
      env.mock.appendSessionEvent('sess-gw-1', 'assistant/message', {
        turn: 2, message: { content: [{ type: 'text', text: '回归测试全部通过。' }] },
      });
      env.mock.states.get('sess-gw-1').running = false;
      env.mock.appendSessionEvent('sess-gw-1', 'turn/end', { turn: 2, reason: { kind: 'completed' } });

      // Wait for real SSE consumer to receive and enqueue speakable events into gateway SQLite
      let pending;
      for (let i = 0; i < 40; i += 1) {
        pending = gwStore.pending();
        if (pending) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(pending, 'expected real gateway store to receive speakable event over SSE');
      assert.equal(pending.session, 'sess-gw-1');
      assert.equal(pending.version, 1);

      const queriedTask = await callTool('qi_get_task', { task_id: taskId });
      assert.equal(queriedTask.ok, true);
      assert.equal(queriedTask.data.status, 'completed');

      sseAbort.abort();
      await consumerPromise;
    } finally {
      gwStore.close();
      await env.close();
    }
  });
});
