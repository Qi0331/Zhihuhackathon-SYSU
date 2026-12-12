import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../host/store.mjs';
import { createDshTools } from '../dist/dsh/tools.js';

test('desktop startup identifies invalid configuration without printing credentials', () => {
  const entry = fileURLToPath(new URL('../host/main.mjs', import.meta.url));
  const base = { ...process.env, MOSS_API_KEY: 'fixture-secret', MOSS_USER: 'test',
    QI_DSH_ORIGIN: 'http://127.0.0.1:3080', QI_DSH_API_TOKEN: 'fixture-token' };
  for (const [field, value] of [
    ['QI_DSH_API_TOKEN', ''], ['QI_DSH_API_TOKEN', base.MOSS_API_KEY],
    ['QI_DSH_ORIGIN', 'http://localhost:3080'], ['MOSS_API_KEY', ''], ['MOSS_USER', '']
  ]) {
    const result = spawnSync(process.execPath, [entry], {
      env: { ...base, [field]: value }, encoding: 'utf8', timeout: 5000
    });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(field));
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-secret|fixture-token/);
  }
});

test('pending report survives restart and duplicate replay without reopening a delivered event', () => {
  const directory = mkdtempSync(join(tmpdir(), 'qi-store-'));
  const open = () => openStore('http://127.0.0.1:8000', 'fixture', directory);
  let store = open();
  const event = { event_id: 'e', session_id: 's', type: 'task.completed', binding_version_at_event: 1, summary: '完成' };
  try {
    store.enqueue(event, true, 'completed');
    store.checkpoint('e');
    store.close();
    store = open();
    assert.equal(store.cursor, 'e');
    assert.equal(store.pending().id, 'e');
    store.finish('e');
    store.enqueue(event, true, 'completed');
    assert.equal(store.pending(), undefined);
  } finally { store.close(); rmSync(directory, { recursive: true }); }
});

test('bind fetches handover and suppresses its contents if the binding changes', async () => {
  const success = data => ({ send: async () => ({ kind: 'success', data }) });
  let version = 2, binds = 0;
  const adapter = createDshTools({
    bind: () => { binds++; return success({ bound: true, session_id: 's', binding_version: 2 }); },
    handoverSummary: () => success({ session_id: 's', goal: '修复登录', remaining: ['核对回执'] }),
    getBinding: () => success({ bound: true, session_id: 's', binding_version: version })
  }, () => true);
  const call = () => adapter.registry.snapshot().handlers.get('qi_bind_session').handler(
    { session_id: 's', expected_binding_version: 1 }, { callId: 'bind', signal: new AbortController().signal });
  assert.equal((await call()).handover.goal, '修复登录');
  version++;
  assert.equal((await call()).handover, 'BINDING_CHANGED_OR_UNKNOWN');
  assert.equal(binds, 1);
});
