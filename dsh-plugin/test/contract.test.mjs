import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { isLoopbackAddress } from '../src/host/auth.js';
import { startTestServer } from './helpers.mjs';

describe('V1.0 Security, Envelopes & Idempotency', () => {
  it('enforces strict loopback address classification', () => {
    assert.equal(isLoopbackAddress('127.0.0.1'), true);
    assert.equal(isLoopbackAddress('127.0.0.42'), true);
    assert.equal(isLoopbackAddress('::1'), true);
    assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
    assert.equal(isLoopbackAddress('192.168.1.10'), false);
    assert.equal(isLoopbackAddress('10.0.0.5'), false);
    assert.equal(isLoopbackAddress('::ffff:192.168.1.10'), false);
    assert.equal(isLoopbackAddress(''), false);
    assert.equal(isLoopbackAddress(undefined), false);
  });

  it('rejects missing, invalid, query-string tokens and non-loopback requests', async () => {
    const env = await startTestServer();
    try {
      const noAuth = await env.api('GET', '/health', { tokenOverride: null });
      assert.equal(noAuth.status, 401);
      assert.equal(noAuth.json.request_id, noAuth.requestId);
      assert.equal(noAuth.json.error.code, 'AUTH_REQUIRED');
      assert.equal('data' in noAuth.json, false);

      const badAuth = await env.api('GET', '/health', { tokenOverride: 'wrong-token' });
      assert.equal(badAuth.status, 401);
      assert.equal(badAuth.json.error.code, 'AUTH_REQUIRED');

      const queryToken = await env.api('GET', `/health?token=${env.token}`);
      assert.equal(queryToken.status, 401);
      assert.equal(queryToken.json.error.code, 'AUTH_REQUIRED');

      // Simulate non-loopback socket directly through handler
      let capturedStatus = 0;
      let capturedBody = '';
      await env.handler(
        {
          method: 'GET',
          url: '/api/qi/v1/dsh/health',
          headers: { authorization: `Bearer ${env.token}`, 'x-request-id': 'req-remote' },
          socket: { remoteAddress: '192.168.1.99' },
          once() {},
          removeListener() {},
        },
        {
          writableEnded: false,
          once() {},
          removeListener() {},
          writeHead(s) { capturedStatus = s; },
          end(b) { capturedBody = b; this.writableEnded = true; },
        },
      );
      assert.equal(capturedStatus, 403);
      const parsed = JSON.parse(capturedBody);
      assert.equal(parsed.request_id, 'req-remote');
      assert.equal(parsed.error.code, 'LOCAL_ONLY');
    } finally {
      await env.close();
    }
  });

  it('echoes X-Request-ID on idempotent retry and rejects conflicting body', async () => {
    const env = await startTestServer();
    try {
      const r1 = await env.api('POST', '/sessions', {
        body: { workspace_id: 'ws-1', bind_after_create: true, expected_binding_version: 0 },
        headers: { 'X-Request-ID': 'req-1', 'Idempotency-Key': 'idem-create-1' },
      });
      assert.equal(r1.status, 201);
      assert.equal(r1.json.request_id, 'req-1');
      assert.equal(r1.json.data.created, true);
      assert.equal(r1.json.data.bound, true);
      assert.equal(r1.json.data.binding_version, 1);

      // Retry with same Idempotency-Key + same body, DIFFERENT X-Request-ID
      const r2 = await env.api('POST', '/sessions', {
        body: { expected_binding_version: 0, bind_after_create: true, workspace_id: 'ws-1' },
        headers: { 'X-Request-ID': 'req-2', 'Idempotency-Key': 'idem-create-1' },
      });
      assert.equal(r2.status, 201);
      assert.equal(r2.json.request_id, 'req-2');
      assert.equal(r2.json.data.session_id, r1.json.data.session_id);

      // Same Idempotency-Key + DIFFERENT body -> 409 IDEMPOTENCY_CONFLICT
      const r3 = await env.api('POST', '/sessions', {
        body: { workspace_id: 'ws-2', bind_after_create: true, expected_binding_version: 0 },
        headers: { 'X-Request-ID': 'req-3', 'Idempotency-Key': 'idem-create-1' },
      });
      assert.equal(r3.status, 409);
      assert.equal(r3.json.request_id, 'req-3');
      assert.equal(r3.json.error.code, 'IDEMPOTENCY_CONFLICT');
    } finally {
      await env.close();
    }
  });
});

describe('V1.0 Sessions, Binding, Handover Summary & /qi Command', () => {
  it('lists/searches sessions without exposing cwd or subagents, handles binding versions & persistence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qi-dsh-persist-'));
    let env = await startTestServer({ persistDir: dir });
    try {
      env.mock.addSession('sess-a', { title: '登录接口 401 排查', updatedAt: 2000, cwd: '/Users/secret/proj-a' });
      env.mock.addSession('sess-b', { title: '前端样式调整', updatedAt: 1000, cwd: '/Users/secret/proj-b' });
      env.mock.addSession('sess-sub', { title: '子代理', origin: 'subagent', updatedAt: 3000 });

      const health = await env.api('GET', '/health');
      assert.equal(health.status, 200);
      assert.equal(health.json.data.status, 'ok');
      assert.equal(health.json.data.api_version, '1.0');

      const caps = await env.api('GET', '/capabilities');
      assert.equal(caps.status, 200);
      assert.equal(caps.json.data.tasks.exact_cancel, true);

      const listed = await env.api('GET', '/sessions');
      assert.equal(listed.status, 200);
      assert.equal(listed.json.data.items.length, 2);
      assert.equal(listed.json.data.items[0].session_id, 'sess-a');
      assert.equal(listed.json.data.items[0].title, '登录接口 401 排查');
      assert.equal('cwd' in listed.json.data.items[0], false);

      const searched = await env.api('GET', '/sessions?query=401&limit=5');
      assert.equal(searched.status, 200);
      assert.equal(searched.json.data.items.length, 1);
      assert.equal(searched.json.data.items[0].session_id, 'sess-a');

      // Bind sess-a
      const b1 = await env.api('PUT', '/binding', {
        body: { session_id: 'sess-a', expected_binding_version: 0 },
      });
      assert.equal(b1.status, 200);
      assert.equal(b1.json.data.bound, true);
      assert.equal(b1.json.data.binding_version, 1);
      assert.equal(env.sessionAuth.getAuthorizedSessionId(), 'sess-a');

      // Re-bind same session is idempotent without bumping binding_version
      const bSame = await env.api('PUT', '/binding', {
        body: { session_id: 'sess-a', expected_binding_version: 1 },
      });
      assert.equal(bSame.status, 200);
      assert.equal(bSame.json.data.binding_version, 1);

      // Stale version fails with 409 BINDING_VERSION_CONFLICT
      const bConflict = await env.api('PUT', '/binding', {
        body: { session_id: 'sess-b', expected_binding_version: 0 },
      });
      assert.equal(bConflict.status, 409);
      assert.equal(bConflict.json.error.code, 'BINDING_VERSION_CONFLICT');

      // Switch to sess-b revokes sess-a authorization and grants sess-b
      const b2 = await env.api('PUT', '/binding', {
        body: { session_id: 'sess-b', expected_binding_version: 1 },
      });
      assert.equal(b2.status, 200);
      assert.equal(b2.json.data.previous_session_id, 'sess-a');
      assert.equal(b2.json.data.binding_version, 2);
      assert.equal(env.sessionAuth.getAuthorizedSessionId(), 'sess-b');

      // Simulate restart: binding_version must NOT roll back
      await env.close();
      env = await startTestServer({ persistDir: dir });
      const afterRestart = await env.api('GET', '/binding');
      assert.equal(afterRestart.status, 200);
      assert.equal(afterRestart.json.data.session_id, 'sess-b');
      assert.equal(afterRestart.json.data.binding_version, 2);

      // Unbind revokes session auth without stopping session
      const unbind = await env.api('POST', '/binding/unbind', {
        body: { expected_binding_version: 2 },
      });
      assert.equal(unbind.status, 200);
      assert.equal(unbind.json.data.bound, false);
      assert.equal(unbind.json.data.binding_version, 3);
      assert.equal(env.sessionAuth.getAuthorizedSessionId(), null);
    } finally {
      await env.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('produces evidence-backed handover summaries without leaking thinking blocks or fabricating from title', async () => {
    const env = await startTestServer();
    try {
      env.mock.addSession('sess-work', {
        title: '不要从标题猜测',
        running: true,
        pendingInput: ['approval'],
        history: [
          { type: 'event', event: { type: 'turn/start', seq: 1, data: { turn: 1 } } },
          { type: 'event', event: { type: 'user/message', seq: 2, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '修复登录接口 401 错误' }] } } },
          { type: 'event', event: { type: 'tool/call', seq: 3, data: { turn: 1, callId: 'c1', name: 'str_replace_editor', arguments: JSON.stringify({ path: '/Users/alice/app/src/auth.ts' }) } } },
          { type: 'event', event: { type: 'tool/result', seq: 4, data: { turn: 1, message: { toolCallId: 'c1', isError: false } } } },
          {
            type: 'event',
            event: {
              type: 'assistant/message',
              seq: 5,
              data: {
                turn: 1,
                message: {
                  content: [
                    { type: 'thinking', thinking: 'SECRET_COT_DO_NOT_LEAK' },
                    { type: 'text', text: '已定位 JWT_SECRET 环境变量读取键名错误。' },
                  ],
                },
              },
            },
          },
          {
            type: 'event',
            event: {
              type: 'tool/call',
              seq: 6,
              data: {
                turn: 1,
                callId: 'c2',
                name: 'todo_write',
                arguments: JSON.stringify({ todos: [{ content: '跑登录回归测试', status: 'pending' }] }),
              },
            },
          },
          { type: 'event', event: { type: 'tool/call', seq: 7, data: { turn: 1, callId: 'c3', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } } },
        ],
      });

      const res = await env.api('POST', '/sessions/sess-work/handover-summary');
      assert.equal(res.status, 200);
      const data = res.json.data;
      assert.equal(data.goal, '修复登录接口 401 错误');
      assert.ok(data.completed.some((s) => s.includes('auth.ts')));
      assert.ok(data.in_progress.some((s) => s.includes('bash')));
      assert.ok(data.remaining.some((s) => s.includes('跑登录回归测试')));
      assert.ok(data.pending_decisions.some((s) => s.includes('审批')));
      assert.equal(JSON.stringify(data).includes('SECRET_COT_DO_NOT_LEAK'), false);
      assert.equal(JSON.stringify(data).includes('/Users/alice'), false);
      assert.equal(typeof data.source_cursor, 'number');

      // Blank session puts gap into unknowns instead of inventing goal from title
      env.mock.addSession('sess-blank', { title: '假标题', blank: true, history: [] });
      const blankRes = await env.api('POST', '/sessions/sess-blank/handover-summary');
      assert.equal(blankRes.status, 200);
      assert.equal(blankRes.json.data.goal, '');
      assert.ok(blankRes.json.data.unknowns.length > 0);
    } finally {
      await env.close();
    }
  });

  it('supports zero-UI /qi slash command to inspect and toggle runtime modes', async () => {
    const env = await startTestServer();
    try {
      env.mock.addSession('sess-cmd', { title: '命令测试' });
      const rBind = env.qiCommand.handler({ agent: { id: 'sess-cmd' }, rawInput: 'bind' });
      assert.equal(rBind.kind, 'success');
      assert.equal(env.store.getBinding().session_id, 'sess-cmd');

      const rMode = env.qiCommand.handler({ agent: { id: 'sess-cmd' }, rawInput: 'mode detailed' });
      assert.equal(rMode.kind, 'success');
      assert.equal(env.store.getReportingMode().mode, 'detailed');

      const rSet = env.qiCommand.handler({ agent: { id: 'sess-cmd' }, rawInput: 'set manual-turns off' });
      assert.equal(rSet.kind, 'success');
      assert.equal(env.options.reportManualTurns, false);

      const rStatus = env.qiCommand.handler({ agent: { id: 'sess-cmd' }, rawInput: 'status' });
      assert.equal(rStatus.kind, 'success');
      assert.ok(rStatus.text.includes('manual-turns=off'));
      assert.ok(rStatus.text.includes('sess-cmd'));
    } finally {
      await env.close();
    }
  });
});
