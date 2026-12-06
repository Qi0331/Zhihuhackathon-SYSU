import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createDshClient } from '../dist/dsh/client.js';
import { createDshTools } from '../dist/dsh/tools.js';
import { MossToolRuntime } from '../dist/moss/tools.js';

const config = { QI_DSH_ORIGIN: 'http://127.0.0.1:3210', QI_DSH_API_TOKEN: 'test-only' };
const context = (callId = 'interaction-call') => ({ callId, signal: new AbortController().signal });
const submitted = { accepted: true, interaction_id: 'interaction-1', session_id: 'session-1', binding_version: 4, status: 'submitted' };
const interactions = {
  session_id: 'session-1', binding_version: 4,
  items: [{ interaction_id: 'interaction-1', session_id: 'session-1', kind: 'question',
    questions: [{ id: 'question-1', question: 'Choose the scope', header: 'Permission', detail: 'Read this test directory',
      options: [{ label: 'Allow for this session', description: 'Only this session' }, { label: 'Deny' }], multi_select: false,
      intent: { kind: 'permission', approve: 'Allow for this session', reject: 'Deny' } }] }],
};
const response = (init, data, status = 200) => Response.json({ request_id: init.headers['X-Request-ID'], data }, { status });
function handler(adapter, name) {
  const entry = adapter.registry.snapshot().handlers.get(name);
  assert.ok(entry, `missing interaction tool: ${name}`);
  return entry.handler;
}

test('maps interaction listing and preserves nested answer snapshots across retries', async () => {
  const requests = [];
  const client = createDshClient(config, async (url, init) => {
    requests.push({ url, ...init });
    return response(init, init.method === 'GET' ? interactions : { ...submitted, interaction_id: 'question / 1' });
  });
  assert.equal((await client.listInteractions().send()).kind, 'success');
  const input = { expected_binding_version: 4, kind: 'question', answers: [{ id: 'q1', selected: ['Option A'], custom: 'Additional detail' }] };
  const operation = client.respondToInteraction('question / 1', input);
  input.answers[0].selected[0] = 'Changed after preparation';
  const first = await operation.send();
  const retry = await operation.send();
  assert.equal(first.kind, 'success');
  assert.equal(retry.kind, 'success');
  assert.equal(requests[0].url, 'http://127.0.0.1:3210/api/qi/v1/dsh/interactions');
  assert.equal(requests[0].headers['Idempotency-Key'], undefined);
  assert.equal(requests[1].url, 'http://127.0.0.1:3210/api/qi/v1/dsh/interactions/question%20%2F%201/response');
  assert.equal(requests[1].method, 'POST');
  assert.deepEqual(JSON.parse(requests[1].body), { expected_binding_version: 4, kind: 'question', answers: [{ id: 'q1', selected: ['Option A'], custom: 'Additional detail' }] });
  assert.equal(requests[1].body, requests[2].body);
  assert.equal(requests[1].headers['Idempotency-Key'], operation.idempotencyKey);
  assert.equal(requests[2].headers['Idempotency-Key'], operation.idempotencyKey);
  assert.notEqual(first.request_id, retry.request_id);
  assert.throws(() => client.respondToInteraction('..', input));
});

test('preserves interaction rejection codes without exposing peer error text', async () => {
  for (const code of ['INTERACTION_NOT_FOUND', 'INTERACTION_STALE', 'INTERACTION_BUSY', 'INTERACTION_UNAVAILABLE']) {
    const client = createDshClient(config, async (_url, init) => Response.json({
      request_id: init.headers['X-Request-ID'], error: { code, message: 'PRIVATE_NATIVE_BODY', retryable: false },
    }, { status: code === 'INTERACTION_NOT_FOUND' ? 404 : 409 }));
    const result = await client.respondToInteraction('interaction-1', { expected_binding_version: 4, kind: 'approval', decision: 'deny' }).send();
    assert.equal(result.kind, 'plugin');
    assert.equal(result.code, code);
    assert.equal(result.message, 'DSH request rejected');
  }
});

test('rejects malformed nested interaction snapshots and cross-session items', async () => {
  const invalid = [
    { ...interactions, binding_version: -1 },
    { ...interactions, session_id: null },
    { ...interactions, items: [{ ...interactions.items[0], session_id: 'different-session' }] },
    { ...interactions, items: [{ ...interactions.items[0], kind: 'unknown' }] },
    { ...interactions, items: [{ ...interactions.items[0], questions: [{ id: 'q', question: 'Choose', options: [], multi_select: 'yes' }] }] },
    { ...interactions, items: [{ ...interactions.items[0], questions: [{ id: 'q', question: 'Choose', options: [{ label: 1 }], multi_select: false }] }] },
    { ...interactions, items: [{ ...interactions.items[0], questions: [{ id: 'q', question: 'Choose', options: [], multi_select: false, intent: { kind: 'permission', approve: {} } }] }] },
  ];
  for (const value of invalid) {
    const client = createDshClient(config, async (_url, init) => response(init, value));
    assert.equal((await client.listInteractions().send()).kind, 'protocol');
  }
  const unbound = createDshClient(config, async (_url, init) => response(init, { session_id: null, binding_version: 5, items: [] }));
  assert.equal((await unbound.listInteractions().send()).kind, 'success');
});

test('requires a submitted acknowledgement rather than treating a reply as resolved', async () => {
  for (const value of [{ ...submitted, status: 'resolved' }, { ...submitted, accepted: false }, { ...submitted, session_id: null }]) {
    const client = createDshClient(config, async (_url, init) => response(init, value));
    assert.equal((await client.respondToInteraction('interaction-1', { expected_binding_version: 4, kind: 'approval', decision: 'allow_once' }).send()).kind, 'protocol');
  }
});

test('projects nested questions and approval scope through an explicit privacy whitelist', async () => {
  const question = interactions.items[0].questions[0];
  const raw = { ...interactions, private_body: 'SECRET_TOP', items: [
    { ...interactions.items[0], native_event_id: 'SECRET_EVENT', private_body: 'SECRET_ITEM', questions: [{
      ...question, native_call_id: 'SECRET_CALL', options: question.options.map((option) => ({ ...option, private_body: 'SECRET_OPTION' })),
      intent: { ...question.intent, policy: 'SECRET_POLICY' },
    }] },
    { interaction_id: 'approval-1', session_id: 'session-1', kind: 'approval', tool_name: 'shell', reason: 'Needs permission',
      action_summary: 'Run the requested test', native_approval_id: 'SECRET_APPROVAL', raw_arguments: 'SECRET_ARGS' },
  ] };
  const client = createDshClient(config, async (_url, init) => response(init, raw));
  const answer = await handler(createDshTools(client, () => true), 'qi_list_interactions')({}, context());
  assert.deepEqual(answer, { ok: true, data: { session_id: 'session-1', binding_version: 4, items: [
    { interaction_id: 'interaction-1', session_id: 'session-1', kind: 'question', questions: [{
      id: 'question-1', question: 'Choose the scope', header: 'Permission', detail: 'Read this test directory',
      options: [{ label: 'Allow for this session', description: 'Only this session' }, { label: 'Deny' }], multi_select: false,
      intent: { kind: 'permission', approve: 'Allow for this session', reject: 'Deny' },
    }] },
    { interaction_id: 'approval-1', session_id: 'session-1', kind: 'approval', tool_name: 'shell', reason: 'Needs permission', action_summary: 'Run the requested test' },
  ] } });
  assert.equal(JSON.stringify(answer).includes('SECRET_'), false);
});

test('freezes every nested authorization input before asynchronous approval', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let received;
  const client = createDshClient(config, async (_url, init) => { received = JSON.parse(init.body); return response(init, submitted); });
  const adapter = createDshTools(client, async (_name, args) => {
    assert.ok(Object.isFrozen(args));
    assert.ok(Object.isFrozen(args.answers));
    assert.ok(Object.isFrozen(args.answers[0]));
    assert.ok(Object.isFrozen(args.answers[0].selected));
    await gate;
    return true;
  });
  const args = { interaction_id: 'interaction-1', expected_binding_version: 4, answers: [{ id: 'q', selected: ['Allow for this session'] }] };
  const result = handler(adapter, 'qi_answer_question')(args, context());
  assert.throws(() => args.answers[0].selected.push('Always allow'), TypeError);
  assert.throws(() => { args.answers[0].id = 'another-question'; }, TypeError);
  release();
  assert.equal((await result).data.status, 'submitted');
  assert.deepEqual(received, { expected_binding_version: 4, kind: 'question', answers: [{ id: 'q', selected: ['Allow for this session'] }] });
});

test('deduplicates reordered nested answer fields and explicitly retries an uncertain result', async () => {
  const requests = [];
  const client = createDshClient(config, async (_url, init) => {
    requests.push(init);
    if (requests.length === 1) throw new Error('lost acknowledgement');
    return response(init, { ...submitted, private_body: 'SECRET_ACK' });
  });
  const adapter = createDshTools(client, () => true);
  const answer = handler(adapter, 'qi_answer_question');
  const first = { interaction_id: 'interaction-1', expected_binding_version: 4, answers: [{ id: 'q', selected: ['A'], custom: 'detail' }] };
  const reordered = { answers: [{ custom: 'detail', selected: ['A'], id: 'q' }], expected_binding_version: 4, interaction_id: 'interaction-1' };
  assert.equal((await answer(first, context('same-call'))).code, 'OUTCOME_UNKNOWN');
  assert.equal((await answer(reordered, context('same-call'))).code, 'OUTCOME_UNKNOWN');
  assert.equal((await answer({ ...reordered, answers: [{ id: 'q', selected: ['B'] }] }, context('same-call'))).code, 'CALL_CONFLICT');
  assert.equal(requests.length, 1);
  assert.equal((await adapter.retryUncertain('same-call')).kind, 'success');
  assert.equal(requests[0].body, requests[1].body);
  assert.equal(requests[0].headers['Idempotency-Key'], requests[1].headers['Idempotency-Key']);
  const final = await answer(reordered, context('same-call'));
  assert.deepEqual(final, { ok: true, data: submitted });
  assert.equal(requests.length, 2);
});

test('sends only an explicit once-or-deny approval decision and preserves submitted status', async () => {
  const requests = [];
  const client = createDshClient(config, async (_url, init) => { requests.push(JSON.parse(init.body)); return response(init, { ...submitted, private_body: 'SECRET_ACK' }); });
  const adapter = createDshTools(client, () => true);
  const decide = handler(adapter, 'qi_decide_approval');
  for (const decision of ['allow_once', 'deny']) {
    const result = await decide({ interaction_id: 'interaction-1', expected_binding_version: 4, decision }, context(decision));
    assert.deepEqual(result, { ok: true, data: submitted });
  }
  assert.deepEqual(requests, [
    { expected_binding_version: 4, kind: 'approval', decision: 'allow_once' },
    { expected_binding_version: 4, kind: 'approval', decision: 'deny' },
  ]);
});

test('runtime rejects malformed nested answers and broadened approval choices before authorization', async () => {
  let authorizations = 0;
  const client = createDshClient(config, async (_url, init) => response(init, submitted));
  const adapter = createDshTools(client, () => { authorizations++; return true; });
  const sent = [];
  const runtime = new MossToolRuntime(adapter.registry.snapshot(), {
    sendToolOutput: (callId, output) => sent.push({ callId, value: JSON.parse(output) }), requestResponse() {},
  });
  const base = { interaction_id: 'interaction-1', expected_binding_version: 4 };
  const cases = [
    ['qi_answer_question', { ...base, answers: [] }],
    ['qi_answer_question', { ...base, answers: [{ id: 'q', selected: 'A' }] }],
    ['qi_answer_question', { ...base, answers: [{ id: 'q', selected: ['A'], native_event_id: 'must-not-forward' }] }],
    ['qi_answer_question', { ...base, answers: [{ id: 'q', selected: [4] }] }],
    ['qi_decide_approval', { ...base, decision: 'allow_always' }],
  ];
  try {
    for (const [index, [name, args]] of cases.entries()) runtime.handleEvent({ action: 'response.function_call_arguments.done', data: {
      name, call_id: `invalid-${index}`, arguments: JSON.stringify(args),
    } });
    await tick();
    assert.equal(sent.length, cases.length);
    assert.deepEqual(sent.map((item) => item.value.error.code), cases.map(() => 'INVALID_ARGUMENTS'));
    assert.equal(authorizations, 0);
    runtime.handleEvent({ action: 'response.function_call_arguments.done', data: {
      name: 'qi_answer_question', call_id: 'valid-free-text', arguments: JSON.stringify({ ...base, answers: [{ id: 'q', selected: [], custom: 'User supplied text' }] }),
    } });
    await tick();
    assert.deepEqual(sent.at(-1).value, { ok: true, data: submitted });
    assert.equal(authorizations, 1);
  } finally { runtime.close(); }
});

test('does not submit an interaction response when the host denies authorization', async () => {
  let transported = false;
  const client = createDshClient(config, async (_url, init) => { transported = true; return response(init, submitted); });
  const adapter = createDshTools(client, () => false);
  const result = await handler(adapter, 'qi_decide_approval')({ interaction_id: 'interaction-1', expected_binding_version: 4, decision: 'allow_once' }, context());
  assert.deepEqual(result, { ok: false, code: 'PERMISSION_DENIED' });
  assert.equal(transported, false);
});

test('retains approval scope and binding-change acknowledgements without adjacent private fields', async () => {
  const client = createDshClient(config, async (_url, init) => response(init, init.method === 'GET'
    ? { ...interactions, items: [{ ...interactions.items[0], approval_scope: 'session', native_policy: 'PRIVATE_POLICY' }] }
    : { ...submitted, binding_changed: true, native_response: 'PRIVATE_REPLY' }));
  const adapter = createDshTools(client, () => true);
  const listed = await handler(adapter, 'qi_list_interactions')({}, context('list-scope'));
  assert.equal(listed.data.items[0].approval_scope, 'session');
  assert.equal(listed.data.items[0].native_policy, undefined);
  for (const [name, args] of [
    ['qi_answer_question', { answers: [{ id: 'q', selected: ['A'] }] }],
    ['qi_decide_approval', { decision: 'allow_once' }],
  ]) {
    const result = await handler(adapter, name)({ interaction_id: 'interaction-1', expected_binding_version: 4, ...args }, context(name));
    assert.deepEqual(result, { ok: true, data: { ...submitted, binding_changed: true } });
  }
});

test('rejects invalid approval scopes and nonboolean binding-change flags', async () => {
  for (const approval_scope of ['once', 'session', 'unknown', 'always', false]) {
    const client = createDshClient(config, async (_url, init) => response(init, {
      ...interactions, items: [{ ...interactions.items[0], approval_scope }],
    }));
    assert.equal((await client.listInteractions().send()).kind,
      ['once', 'session', 'unknown'].includes(approval_scope) ? 'success' : 'protocol');
  }
  for (const binding_changed of [true, false, 'true', null]) {
    const client = createDshClient(config, async (_url, init) => response(init, { ...submitted, binding_changed }));
    assert.equal((await client.respondToInteraction('interaction-1', {
      expected_binding_version: 4, kind: 'approval', decision: 'deny',
    }).send()).kind, typeof binding_changed === 'boolean' ? 'success' : 'protocol');
  }
});
