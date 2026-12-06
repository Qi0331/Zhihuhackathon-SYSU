import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from './helpers.mjs';

test('interaction routes advertise only available native service and return its scoped snapshot', async () => {
  const snapshot = { session_id: 'bound', binding_version: 4, items: [] };
  const env = await startTestServer({ interactions: { available: true, list: async () => snapshot } });
  try {
    const result = await env.api('GET', '/interactions');
    assert.equal(result.status, 200);
    assert.deepEqual(result.json.data, snapshot);
    assert.equal((await env.api('GET', '/capabilities')).json.data.interactions.answer_question, true);
    assert.equal((await env.api('GET', '/interactions', { tokenOverride: null })).status, 401);
  } finally { await env.close(); }
  const absent = await startTestServer();
  try {
    assert.equal((await absent.api('GET', '/capabilities')).json.data.interactions.answer_question, false);
    const result = await absent.api('GET', '/interactions');
    assert.equal(result.status, 503);
    assert.equal(result.json.error.code, 'INTERACTION_UNAVAILABLE');
  } finally { await absent.close(); }
});

test('concurrent interaction answers execute once and require idempotency before native dispatch', async () => {
  let calls = 0, received;
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  const env = await startTestServer({ interactions: { available: true, respond: async input => {
    calls++; received = input;
    await barrier;
    return { accepted: true, interaction_id: input.interactionId, session_id: 'bound', binding_version: 4, status: 'submitted' };
  } } });
  const body = { kind: 'question', expected_binding_version: 4, answers: [{ id: 'priority', selected: ['桌面可靠性'] }] };
  try {
    const missing = await env.api('POST', '/interactions/item/response', { body, headers: { 'Idempotency-Key': null } });
    assert.equal(missing.status, 400); assert.equal(calls, 0);
    const a = env.api('POST', '/interactions/item/response', { body, headers: { 'Idempotency-Key': 'one-answer', 'X-Request-ID': 'a' } });
    const b = env.api('POST', '/interactions/item/response', { body, headers: { 'Idempotency-Key': 'one-answer', 'X-Request-ID': 'b' } });
    await new Promise(resolve => setImmediate(resolve));
    release();
    const [first, second] = await Promise.all([a, b]);
    assert.equal(first.status, 202); assert.equal(second.status, 202); assert.equal(calls, 1);
    assert.equal(first.json.request_id, 'a'); assert.equal(second.json.request_id, 'b');
    assert.deepEqual(received, { interactionId: 'item', expectedBindingVersion: 4, kind: 'question', answers: body.answers, decision: undefined });
    const conflict = await env.api('POST', '/interactions/item/response', { body: { ...body, answers: [] }, headers: { 'Idempotency-Key': 'one-answer' } });
    assert.equal(conflict.status, 409); assert.equal(calls, 1);
  } finally { release(); await env.close(); }
});

test('a failed native stream can recover through the next interactions query', async () => {
  let available = false;
  const env = await startTestServer({ interactions: {
    get available() { return available; },
    async list() { available = true; return { session_id: null, binding_version: 0, items: [] }; },
  } });
  try {
    assert.equal((await env.api('GET', '/capabilities')).json.data.interactions.list, false);
    assert.equal((await env.api('GET', '/interactions')).status, 200);
    assert.equal((await env.api('GET', '/capabilities')).json.data.interactions.list, true);
  } finally { await env.close(); }
});
