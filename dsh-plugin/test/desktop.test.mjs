import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore } from '../lib/store.mjs';
import { desktopCommand } from '../lib/desktop.mjs';
import { createService } from '../lib/service.mjs';

test('desktop scopes lists, focus and stale task attempts to a single unarchived workspace', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qi-scope-'));
  const store = openStore(dir);
  const workspaceController = () => ({
    async *follow() {
      yield { type: 'baseline', value: { archivedSessionIds: ['archived'], items: [
        { workspaceId: 'lab', sessionIds: ['first', 'second', 'archived'], updatedAt: 1 },
        { workspaceId: 'other', sessionIds: ['private'], updatedAt: 1 },
      ] } };
    },
  });
  const host = {
    list: async () => ({ items: ['first', 'second', 'archived', 'private'].map(sessionId =>
      ({ sessionId, updatedAt: 1, running: false, blank: true })) }),
    async *follow() {}, page() {}, projections() {},
    prompt() { assert.fail('stale write reached DSH'); },
  };
  const service = createService({ store, controller: () => host, workspaceController, desktop: { workspace: 'lab' } });
  t.after(async () => { service.close(); await rm(dir, { recursive: true }); });
  const get = path => service.route({ method: 'GET', path, query: new URLSearchParams() });
  assert.deepEqual((await get('/workspaces')).items.map(row => row.workspace_id), ['lab']);
  assert.deepEqual((await get('/sessions')).items.map(row => row.session_id), ['first', 'second']);
  await service.focus('first');
  const v = store.binding().binding_version;
  await service.focus('first');
  assert.equal(store.binding().binding_version, v);
  await service.focus('private');
  assert.equal(store.binding().session_id, null);
  await service.focus('archived');
  assert.equal(store.binding().session_id, null);
  await service.focus('second');
  const command = desktopCommand(service, store, { 'sync-view': true }, () => 'second');
  const run = (id, rawInput) => command.handler({ agent: { id }, rawInput });
  assert.equal((await run('private', 'unbind')).kind, 'error');
  assert.equal((await run('second', 'set sync-view off')).kind, 'success');
  assert.equal((await run('second', 'mode detailed')).kind, 'success');
  assert.equal(store.reporting().mode, 'detailed');
  assert.doesNotMatch((await run('second', 'status')).text, /second|private/);
  await assert.rejects(service.route({ method: 'POST', path: '/tasks', key: 'once',
    body: { instruction: 'synthetic', expected_binding_version: v } }),
    e => e.detail?.code === 'BINDING_VERSION_CONFLICT');
  assert.equal(store.binding().session_id, 'second');
  assert.equal(store.tasks('second', undefined, 10).length, 0);
  await assert.rejects(service.route({ method: 'POST', path: '/sessions', key: 'bad',
    body: { workspace_id: 'other', expected_binding_version: 3 } }));
});
