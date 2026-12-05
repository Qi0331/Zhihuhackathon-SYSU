import test from 'node:test';
import assert from 'node:assert/strict';
import { MossToolRegistry, MossToolRuntime } from '../dist/moss/tools.js';

const call = (call_id, name, args = '{}', extra = {}) => ({
  action: 'response.function_call_arguments.done',
  data: { call_id, name, arguments: args, ...extra }
});
const ack = call_id => ({ action: 'conversation.item.created', data: { item: { type: 'function_call_output', call_id } } });
const tick = () => new Promise(resolve => setImmediate(resolve));
function setup(registry, options = {}) {
  const sent = [], responses = [], errors = [];
  const runtime = new MossToolRuntime(registry.snapshot(), {
    sendToolOutput: (callId, output) => sent.push({ callId, output }),
    requestResponse: callIds => responses.push(callIds)
  }, { acknowledgementTimeoutMs: 100, onError: e => errors.push(e), ...options });
  return { runtime, sent, responses, errors };
}

test('registers stable MOSS definitions and freezes after first snapshot', () => {
  const registry = new MossToolRegistry();
  registry.register({
    name: 'lookup_status', description: '查询状态', executionMode: 'async_query', readOnly: true,
    parameters: { type: 'object', properties: { id: { type: 'string', minLength: 1 } }, required: ['id'], additionalProperties: false }
  }, async () => ({ status: 'ok' }));
  const snapshot = registry.snapshot();
  assert.deepEqual(snapshot.definitions, [{
    type: 'function', name: 'lookup_status', description: '查询状态',
    parameters: { type: 'object', properties: { id: { type: 'string', minLength: 1 } }, required: ['id'], additionalProperties: false },
    execution_mode: 'async_query', read_only: true
  }]);
  assert.throws(() => registry.register({ name: 'later', description: 'late' }, () => 'x'), /frozen/);
  assert.deepEqual(registry.snapshot().definitions, snapshot.definitions);
});

test('rejects invalid names, duplicate names and inconsistent async read-only modes', () => {
  const registry = new MossToolRegistry();
  assert.throws(() => registry.register({ name: 'not-valid!', description: 'x' }, () => 'x'), /name/);
  assert.throws(() => registry.register({ name: 'x', description: ' ' }, () => 'x'), /description/);
  assert.throws(() => registry.register({ name: 'q', description: 'q', executionMode: 'async_query' }, () => 'x'), /readOnly=true/);
  assert.throws(() => registry.register({ name: 'e', description: 'e', executionMode: 'async_effect', readOnly: true }, () => 'x'), /readOnly=false/);
  registry.register({ name: 'same', description: 'first' }, () => '1');
  assert.throws(() => registry.register({ name: 'same', description: 'second' }, () => '2'), /Duplicate/);
});

test('executes a tool once, returns output and waits for output acknowledgement before response.create', async () => {
  let executions = 0;
  const registry = new MossToolRegistry().register({
    name: 'add', description: 'Add two numbers', parameters: {
      type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'], additionalProperties: false
    }
  }, args => { executions++; return { sum: args.a + args.b }; });
  const s = setup(registry);
  s.runtime.handleEvent(call('c1', 'add', '{"a":2,"b":3}'));
  await tick();
  assert.equal(executions, 1);
  assert.deepEqual(s.sent, [{ callId: 'c1', output: '{"sum":5}' }]);
  assert.deepEqual(s.responses, []);
  s.runtime.handleEvent(ack('c1'));
  await tick();
  assert.deepEqual(s.responses, [['c1']]);
  s.runtime.handleEvent(call('c1', 'add', '{"a":2,"b":3}'));
  await tick();
  assert.equal(executions, 1);
  assert.deepEqual(s.responses, [['c1']]);
  s.runtime.close();
});

test('response.done fallback dispatches a call and deduplicates the arguments-done event', async () => {
  let executions = 0;
  const registry = new MossToolRegistry().register({ name: 'ping', description: 'Ping' }, () => { executions++; return 'pong'; });
  const s = setup(registry);
  s.runtime.handleEvent({ action: 'response.done', data: { response: { output: [{ type: 'function_call', call_id: 'c2', name: 'ping', arguments: '{}' }] } } });
  s.runtime.handleEvent(call('c2', 'ping'));
  await tick();
  assert.equal(executions, 1);
  assert.deepEqual(s.sent, [{ callId: 'c2', output: 'pong' }]);
  s.runtime.handleEvent(ack('c2'));
  await tick();
  assert.deepEqual(s.responses, [['c2']]);
  s.runtime.close();
});

test('unknown tools and invalid arguments return structured errors without executing handlers', async () => {
  let executions = 0;
  const registry = new MossToolRegistry().register({
    name: 'get_item', description: 'Get item', parameters: {
      type: 'object', properties: { id: { type: 'string', minLength: 1 } }, required: ['id'], additionalProperties: false
    }
  }, () => { executions++; return 'unexpected'; });
  const s = setup(registry);
  s.runtime.handleEvent(call('bad-1', 'missing'));
  s.runtime.handleEvent(call('bad-2', 'get_item', '{"id":""}'));
  s.runtime.handleEvent(call('bad-3', 'get_item', '{not-json'));
  await tick();
  assert.equal(executions, 0);
  assert.deepEqual(s.sent.map(x => JSON.parse(x.output).error.code), ['UNKNOWN_TOOL', 'INVALID_ARGUMENTS', 'INVALID_ARGUMENTS']);
  s.runtime.close();
});

test('tool exceptions and oversized results are converted to safe error outputs', async () => {
  const registry = new MossToolRegistry()
    .register({ name: 'throws', description: 'throws' }, () => { throw new Error('secret should not leak'); })
    .register({ name: 'large', description: 'large' }, () => 'x'.repeat(20));
  const s = setup(registry, { maxOutputChars: 10 });
  s.runtime.handleEvent(call('err-1', 'throws'));
  s.runtime.handleEvent(call('err-2', 'large'));
  await tick();
  assert.deepEqual(s.sent.map(x => JSON.parse(x.output).error.code), ['TOOL_EXECUTION_FAILED', 'INVALID_TOOL_OUTPUT']);
  assert.ok(!s.sent.some(x => x.output.includes('secret')));
  s.runtime.close();
});

test('cancellation aborts the handler and suppresses late output', async () => {
  let signal;
  let finish;
  const registry = new MossToolRegistry().register({ name: 'wait', description: 'wait', executionMode: 'async_effect', readOnly: false }, (_args, context) => {
    signal = context.signal;
    return new Promise(resolve => { finish = resolve; });
  });
  const s = setup(registry);
  s.runtime.handleEvent(call('cancel-1', 'wait', '{}', { task_id: 'task-1', revision: 1 }));
  await tick();
  assert.ok(signal);
  s.runtime.handleEvent({ action: 'response.function_call.cancel_requested', data: { call_id: 'cancel-1', task_id: 'task-1', revision: 1, reason: 'cancelled' } });
  assert.equal(signal.aborted, true);
  finish('late result');
  await tick();
  assert.deepEqual(s.sent, []);
  assert.deepEqual(s.responses, []);
  s.runtime.close();
});

test('execution timeout returns a failure result', async () => {
  const registry = new MossToolRegistry().register({ name: 'never', description: 'never' }, () => new Promise(() => {}));
  const s = setup(registry, { executionTimeoutMs: 10 });
  s.runtime.handleEvent(call('timeout-1', 'never'));
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(JSON.parse(s.sent[0].output).error.code, 'TOOL_TIMEOUT');
  s.runtime.close();
});

test('late acknowledgement after timeout still resumes the model exactly once', async () => {
  const registry = new MossToolRegistry().register({ name: 'quick', description: 'quick' }, () => 'ok');
  const s = setup(registry, { acknowledgementTimeoutMs: 5 });
  s.runtime.handleEvent(call('late-ack', 'quick'));
  await tick();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(s.errors[0].code, 'TOOL_OUTPUT_ACK_TIMEOUT');
  s.runtime.handleEvent(ack('late-ack'));
  await tick();
  s.runtime.handleEvent(ack('late-ack'));
  await tick();
  assert.deepEqual(s.responses, [['late-ack']]);
  s.runtime.close();
});

test('cancelling a non-cooperative handler releases a concurrency slot', async () => {
  const registry = new MossToolRegistry()
    .register({ name: 'stuck', description: 'stuck', executionMode: 'async_effect', readOnly: false }, () => new Promise(() => {}))
    .register({ name: 'next', description: 'next' }, () => 'next-result');
  const s = setup(registry, { maxConcurrentCalls: 1, executionTimeoutMs: 1000 });
  s.runtime.handleEvent(call('stuck-1', 'stuck'));
  await tick();
  s.runtime.handleEvent({ action: 'response.function_call.cancel_requested', data: { call_id: 'stuck-1' } });
  s.runtime.handleEvent(call('next-1', 'next'));
  await tick();
  assert.deepEqual(s.sent.map(x => x.callId), ['next-1']);
  assert.equal(s.sent[0].output, 'next-result');
  s.runtime.close();
});

test('prunes terminal call records before reaching the per-connection memory cap', async () => {
  const registry = new MossToolRegistry().register({ name: 'quick', description: 'quick',
    parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false } }, args => args.value);
  const s = setup(registry, { maxRememberedCalls: 2 });
  for (const id of ['one', 'two']) {
    s.runtime.handleEvent(call(id, 'quick', JSON.stringify({ value: id })));
    await tick();
    s.runtime.handleEvent(ack(id));
    await tick();
  }
  s.runtime.handleEvent(call('three', 'quick', JSON.stringify({ value: 'three' })));
  await tick();
  assert.deepEqual(s.sent.map(x => x.callId), ['one', 'two', 'three']);
  assert.deepEqual(s.sent.map(x => x.output), ['one', 'two', 'three']);
  s.runtime.close();
});
