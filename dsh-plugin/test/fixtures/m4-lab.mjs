import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export async function verifyLab({ root, origin, token }) {
  async function request(path, body, key = randomUUID(), expected = 200) {
    const response = await fetch(origin + '/api/qi/v1/dsh' + path, {
      method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(5000), redirect: 'error',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: body && JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, expected, path + ' ' + result.error?.code);
    return result.data ?? result.error;
  }
  async function wait(read, label) {
    for (let i = 0; i < 100; i++) {
      const value = await read();
      if (value) return value;
      await sleep(50);
    }
    assert.fail(label);
  }
  const { binding_version: expected_binding_version } = await request('/binding');
  assert.equal((await request('/capabilities')).interaction_lab, true);
  const list = async () => (await request('/interactions')).items;
  assert.equal((await list()).length, 0);
  for (const kind of ['question', 'approval']) {
    const instruction = kind === 'question' ? 'm1-fixture: priority' : 'm1-fixture: audit';
    const task = await request('/tasks', { instruction, expected_binding_version });
    const item = await wait(async () => (await list())[0], 'missing native ' + kind);
    assert.equal(item.kind, kind);
    const path = '/interactions/' + item.interaction_id + '/response';
    const body = { kind, expected_binding_version, ...(kind === 'approval' ? { decision: 'deny' } :
      { answers: [{ id: 'priority', selected: ['设备体验'] }] }) };
    const key = randomUUID();
    const wrong = kind === 'approval' ? { decision: 'always' } : { answers: [{ id: 'priority', selected: ['none'] }] };
    await request(path, { ...body, ...wrong }, randomUUID(), 400);
    await request(path, { ...body, expected_binding_version: 0 }, randomUUID(), 409);
    const results = await Promise.all([request(path, body, key), request(path, body, key)]);
    assert.deepEqual(results[0], results[1]);
    assert.equal(results[0].status, 'submitted');
    assert.equal((await request(path, body, randomUUID(), 409)).code, 'INTERACTION_STALE');
    assert.equal((await request(path, { ...body, ...wrong }, key, 409)).code, 'IDEMPOTENCY_CONFLICT');
    await wait(async () => (await request('/tasks/' + task.task_id)).status === 'completed', kind + ' not resumed');
    assert.equal((await list()).length, 0);
  }
  assert.ok((await readFile(join(root, 'workspace', 'priority.txt'), 'utf8')).endsWith('设备体验\n'));
  return { answered: true, nativeCompleted: true, duplicateRejected: true };
}
