import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { interactionLab } from '../lib/interaction-lab.mjs';

const env = { QI_DSH_M4: '1', QI_DSH_M0_ROOT: resolve('lab'), DSH_HOME: resolve('lab/home') };

test('an ordinary profile cannot enable the interaction experiment', () => {
  for (const overrides of [{ QI_DSH_M4: undefined }, { DSH_HOME: resolve('home') }, { QI_DSH_DATA_DIR: 'shared' }]) {
    assert.equal(interactionLab({}, {}, { ...env, ...overrides }), undefined);
  }
});

test('only a scoped single choice survives and its public identity expires on A → B → A', async t => {
  const binding = { binding_version: 1, session_id: 'A' };
  const question = { id: 'single', question: 'Priority?', options: [{ label: 'desktop' }, { label: 'board' }] };
  let disposed = 0;
  const connection = {
    createPeer: () => ({ dispose() { disposed++; } }),
    createSharedFetchHandler: () => ({ fetch: () => assert.fail('Unexpected answer') }),
  };
  const gateway = { wireStream: {
    async *open(_name, _args, _input, _peer, signal) {
      yield { type: 'ready', clientId: 'private-client' };
      const base = { type: 'waterfall', agentId: 'A', event: 'user-questions/request' };
      let id = 0;
      for (const changes of [{ intent: 'permission' }, { multiSelect: true }, { question: 'Bearer token' }, {}]) {
        yield { ...base, eventId: 'private-' + id++, request: { questions: [{ ...question, ...changes }] } };
      }
      yield { ...base, eventId: 'foreign', agentId: 'C', request: { questions: [question] } };
      yield { ...base, eventId: 'approval', event: 'approval/request', request: { toolName: 'other' } };
      await new Promise(done => signal.addEventListener('abort', done, { once: true }));
    },
  } };
  const lab = interactionLab({ get: key => key === 'connection' ? connection : gateway },
    { binding: () => ({ ...binding }) }, env);
  t.after(() => lab.close());
  const first = await lab.list();
  assert.equal(first.items.length, 1);
  assert.deepEqual(first.items[0].questions, [question]);
  assert.ok(!JSON.stringify(first).includes('private'));
  binding.session_id = 'B';
  binding.binding_version++;
  assert.deepEqual((await lab.list()).items, []);
  binding.session_id = 'A';
  binding.binding_version++;
  const old = first.items[0].interaction_id;
  assert.notEqual((await lab.list()).items[0].interaction_id, old);
  await assert.rejects(lab.respond(old, { expected_binding_version: 3 }),
    error => error.detail.code === 'INTERACTION_STALE');
  assert.equal(disposed, 2);
});
