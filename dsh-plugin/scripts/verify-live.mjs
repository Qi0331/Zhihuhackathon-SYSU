import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { discoverLiveDsh, GATEWAY_ROOT, parseEnvFile } from './discover.mjs';

const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  const mark = ok ? 'PASS' : 'FAIL';
  console.log(`[${mark}] ${name}${detail ? ` — ${detail}` : ''}`);
}

async function runCheck(name, fn) {
  try {
    const detail = await fn();
    record(name, true, detail || '');
  } catch (error) {
    record(name, false, error instanceof Error ? error.message : String(error));
  }
}

async function main() {
  const gatewayEnv = parseEnvFile(join(GATEWAY_ROOT, '.env'));
  const live = await discoverLiveDsh({ gatewayEnv, waitMs: 3000 });
  console.log(`已自动发现本机 DSH：${live.origin}（pid=${live.pid}）\n`);

  const call = async (method, path, { body, headers = {}, withAuth = true } = {}) => {
    const reqId = headers['X-Request-ID'] || `verify-${randomUUID().slice(0, 8)}`;
    const res = await fetch(`${live.origin}/api/qi/v1/dsh${path}`, {
      method,
      headers: {
        'X-Request-ID': reqId,
        ...(['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
          ? { 'Idempotency-Key': `verify-${randomUUID()}` }
          : {}),
        ...(withAuth ? { Authorization: `Bearer ${live.token}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000),
    });
    const json = await res.json();
    return { status: res.status, reqId, json };
  };

  let originalMode = null;

  try {
    // 1. Auth & security guards
    await runCheck('安全鉴权：无 Token 拒绝 (401 AUTH_REQUIRED)', async () => {
      const r = await call('GET', '/health', { withAuth: false });
      assert.equal(r.status, 401);
      assert.equal(r.json.request_id, r.reqId);
      assert.equal(r.json.error.code, 'AUTH_REQUIRED');
      return `status=${r.status}`;
    });

    await runCheck('安全鉴权：URL query token 拒绝 (401 AUTH_REQUIRED)', async () => {
      const r = await call('GET', '/health?token=invalid-test-value');
      assert.equal(r.status, 401);
      assert.equal(r.json.error.code, 'AUTH_REQUIRED');
      return `status=${r.status}`;
    });

    // 2. Health, capabilities, sync
    await runCheck('GET /health', async () => {
      const r = await call('GET', '/health');
      assert.equal(r.status, 200);
      assert.equal(r.json.request_id, r.reqId);
      assert.equal(r.json.data.status, 'ok');
      assert.equal(r.json.data.api_version, '1.0');
      return `plugin=${r.json.data.plugin_version}`;
    });

    await runCheck('GET /capabilities', async () => {
      const r = await call('GET', '/capabilities');
      assert.equal(r.status, 200);
      assert.equal(r.json.data.sessions.bind, true);
      assert.equal(r.json.data.tasks.exact_cancel, true);
      assert.equal(r.json.data.events.sse, true);
      return 'all capabilities true';
    });

    let syncData;
    await runCheck('GET /sync（含 latest_event_id、可调开关与桌面探针状态）', async () => {
      const r = await call('GET', '/sync');
      assert.equal(r.status, 200);
      syncData = r.json.data;
      assert.equal(Object.hasOwn(syncData, 'latest_event_id'), true);
      assert.equal(typeof syncData.binding_version, 'number');
      const probe = syncData.desktop_probe;
      return `cursor=${syncData.latest_event_id ?? 'null'}, bound=${syncData.binding.session_id ?? 'none'} (v${syncData.binding_version}), probe=${probe?.connected ? `connected(${probe.last_desktop_session_id ?? 'none'})` : 'waiting'}`;
    });

    await runCheck('POST /api/qi-focus/report（桌面点击探针通道已挂载且受 Owner Cookie 保护）', async () => {
      const res = await fetch(`${live.origin}/api/qi-focus/report`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: live.origin,
        },
        body: '{}',
        signal: AbortSignal.timeout(5000),
      });
      // Mounted under HostConnectionService `/api`: unauthenticated call must return 401 (never 405 fallback)
      assert.equal(res.status, 401);
      assert.ok(syncData?.desktop_probe !== undefined, 'Host 未暴露 desktop_probe（需重启 DeepSeek Harness.app 加载新代码）');
      return `status=${res.status}, probe_connected=${Boolean(syncData?.desktop_probe?.connected)}`;
    });

    // 3. Sessions list, search, detail, handover summary
    let sessionsData;
    await runCheck('GET /sessions（列表、隐私过滤无 cwd）', async () => {
      const r = await call('GET', '/sessions?limit=10');
      assert.equal(r.status, 200);
      sessionsData = r.json.data;
      assert.ok(Array.isArray(sessionsData.items));
      for (const item of sessionsData.items) {
        assert.equal('cwd' in item, false);
      }
      return `count=${sessionsData.items.length}, has_more=${sessionsData.has_more}`;
    });

    await runCheck('GET /sessions?query=...（检索）', async () => {
      const r = await call('GET', '/sessions?query=test&limit=5');
      assert.equal(r.status, 200);
      assert.ok(Array.isArray(r.json.data.items));
      return `hits=${r.json.data.items.length}`;
    });

    // 4. Binding read, stale-version conflict, idempotent re-bind
    let binding;
    await runCheck('GET /binding', async () => {
      const r = await call('GET', '/binding');
      assert.equal(r.status, 200);
      binding = r.json.data;
      return `bound=${binding.bound}, session=${binding.session_id ?? 'null'}, v=${binding.binding_version}`;
    });

    const targetSessionId = binding?.session_id || sessionsData?.items?.[0]?.session_id || null;
    if (targetSessionId) {
      await runCheck('GET /sessions/{id}（单会话公开状态）', async () => {
        const r = await call('GET', `/sessions/${encodeURIComponent(targetSessionId)}`);
        assert.equal(r.status, 200);
        assert.equal(r.json.data.session_id, targetSessionId);
        return `running=${r.json.data.running}, blank=${r.json.data.blank}, pending_input=${r.json.data.pending_input}`;
      });

      await runCheck('POST /sessions/{id}/handover-summary（真实交接摘要）', async () => {
        const r = await call('POST', `/sessions/${encodeURIComponent(targetSessionId)}/handover-summary`);
        assert.equal(r.status, 200);
        assert.equal(r.json.data.session_id, targetSessionId);
        assert.ok(Array.isArray(r.json.data.completed));
        assert.ok(Array.isArray(r.json.data.unknowns));
        return `goal=${JSON.stringify((r.json.data.goal || '').slice(0, 30))}, cursor=${r.json.data.source_cursor ?? 'n/a'}`;
      });

      await runCheck('PUT /binding 版本冲突保护 (409 BINDING_VERSION_CONFLICT)', async () => {
        const staleVersion = binding.binding_version + 999;
        const r = await call('PUT', '/binding', {
          body: { session_id: targetSessionId, expected_binding_version: staleVersion },
        });
        assert.equal(r.status, 409);
        assert.equal(r.json.error.code, 'BINDING_VERSION_CONFLICT');
        return `rejected stale v=${staleVersion}`;
      });

      if (binding.bound) {
        await runCheck('PUT /binding 同会话幂等重绑（不误增版本号）', async () => {
          const r = await call('PUT', '/binding', {
            body: { session_id: binding.session_id, expected_binding_version: binding.binding_version },
          });
          assert.equal(r.status, 200);
          assert.equal(r.json.data.binding_version, binding.binding_version);
          return `version unchanged v=${r.json.data.binding_version}`;
        });
      }
    }

    // 5. Reporting mode + Idempotency-Key replay & conflict (restores original mode!)
    await runCheck('GET /reporting-mode & PUT /reporting-mode + 幂等键校验', async () => {
      const cur = await call('GET', '/reporting-mode');
      assert.equal(cur.status, 200);
      originalMode = cur.json.data.mode;
      const flipped = originalMode === 'brief' ? 'detailed' : 'brief';
      const idemKey = `verify-idem-${randomUUID()}`;

      const w1 = await call('PUT', '/reporting-mode', {
        body: { mode: flipped },
        headers: { 'Idempotency-Key': idemKey },
      });
      assert.equal(w1.status, 200);
      assert.equal(w1.json.data.mode, flipped);

      // Replay with same Idempotency-Key and new X-Request-ID
      const w2 = await call('PUT', '/reporting-mode', {
        body: { mode: flipped },
        headers: { 'Idempotency-Key': idemKey },
      });
      assert.equal(w2.status, 200);
      assert.equal(w2.json.request_id, w2.reqId);
      assert.equal(w2.json.data.revision, w1.json.data.revision);

      // Same Idempotency-Key + different body -> 409 IDEMPOTENCY_CONFLICT
      const w3 = await call('PUT', '/reporting-mode', {
        body: { mode: originalMode },
        headers: { 'Idempotency-Key': idemKey },
      });
      assert.equal(w3.status, 409);
      assert.equal(w3.json.error.code, 'IDEMPOTENCY_CONFLICT');
      return `${originalMode} -> ${flipped} (replay + conflict ok)`;
    });

    // 6. Tasks endpoints (read-only non-destructive)
    await runCheck('GET /tasks & GET /tasks/{missing} (404 TASK_NOT_FOUND)', async () => {
      const list = await call('GET', '/tasks');
      assert.equal(list.status, 200);
      assert.ok(Array.isArray(list.json.data.items));
      const missing = await call('GET', '/tasks/qi-task-nonexistent');
      assert.equal(missing.status, 404);
      assert.equal(missing.json.error.code, 'TASK_NOT_FOUND');
      return `tracked_tasks=${list.json.data.items.length}`;
    });

    // 7. SSE live connection + expired Last-Event-ID resync check
    await runCheck('GET /events（SSE 连接建立 + 过期游标 stream.resync_required）', async () => {
      const ac = new AbortController();
      const res = await fetch(`${live.origin}/api/qi/v1/dsh/events`, {
        headers: {
          Accept: 'text/event-stream',
          Authorization: `Bearer ${live.token}`,
          'Last-Event-ID': 'evt-nonexistent-cursor',
        },
        signal: ac.signal,
      });
      assert.equal(res.status, 200);
      assert.ok(res.headers.get('content-type')?.includes('text/event-stream'));
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && !buf.includes('stream.resync_required')) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
      }
      ac.abort();
      assert.ok(buf.includes(': connected'));
      assert.ok(buf.includes('stream.resync_required'));
      return 'connected + resync_required verified';
    });
  } finally {
    if (originalMode) {
      await call('PUT', '/reporting-mode', { body: { mode: originalMode } }).catch(() => {});
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n汇总：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('实机验证失败：', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
