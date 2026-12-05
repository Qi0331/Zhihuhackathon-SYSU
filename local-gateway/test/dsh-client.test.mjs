import test from 'node:test';
import assert from 'node:assert/strict';
import { createDshClient } from '../dist/dsh/client.js';

const config = { QI_DSH_ORIGIN: 'http://127.0.0.1:3210', QI_DSH_API_TOKEN: 'test-only' };

test('explicit retry retains the submitted version, payload and logical key', async () => {
  const attempts = [];
  const client = createDshClient(config, async (url, init) => {
    attempts.push({ url, ...init });
    if (attempts.length === 1) throw new Error('connection lost');
    return Response.json({
      request_id: init.headers['X-Request-ID'],
      error: { code: 'BINDING_VERSION_CONFLICT', message: 'local detail', retryable: false }
    }, { status: 409 });
  });
  const input = { instruction: 'continue', expected_binding_version: 2 };
  const operation = client.submitTask(input);
  assert.equal((await operation.send()).kind, 'network');
  input.expected_binding_version = 3;
  const result = await operation.send();
  assert.equal(result.kind, 'plugin');
  assert.equal(result.code, 'BINDING_VERSION_CONFLICT');
  assert.equal(attempts.length, 2);
  const [first, second] = attempts;
  assert.equal(first.body, second.body);
  assert.equal(JSON.parse(second.body).expected_binding_version, 2);
  assert.equal(first.headers['Idempotency-Key'], operation.idempotencyKey);
  assert.equal(second.headers['Idempotency-Key'], operation.idempotencyKey);
  assert.notEqual(first.headers['X-Request-ID'], second.headers['X-Request-ID']);
  assert.equal(first.redirect, 'error');
});

test('rejects ambiguous origins and dot segments before transport', () => {
  for (const origin of ['https://example.org', config.QI_DSH_ORIGIN + '?', 'http://user@127.0.0.1']) {
    assert.throws(() => createDshClient({ ...config, QI_DSH_ORIGIN: origin }));
  }
  assert.throws(() => createDshClient(config).getSession('..'));
});
