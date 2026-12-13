import test from 'node:test';
import assert from 'node:assert/strict';
import { createDshClient } from '../dist/dsh/client.js';
import { createDshTools } from '../dist/dsh/tools.js';
import { MossToolRuntime } from '../dist/moss/tools.js';

test('accepted submission continues through MOSS once, skipped polls stay silent and a new utterance can ask again', async () => {
  const requests = [];
  const client = createDshClient({ QI_DSH_ORIGIN: 'http://127.0.0.1', QI_DSH_API_TOKEN: 'test' },
    async (_url, init) => {
      requests.push(init.method);
      const data = init.method === 'POST'
        ? { task_id: 't', session_id: 's', binding_version: 1, status: 'accepted' } : { items: [] };
      return Response.json({ request_id: init.headers['X-Request-ID'], data });
    });
  let next;
  const continuations = [];
  const runtime = new MossToolRuntime(createDshTools(client, () => true).registry.snapshot(), {
    sendToolOutput: (id, data) => next(JSON.parse(data)), requestResponse: ids => continuations.push(ids)
  });
  let i = 0;
  const invoke = (name, args) => new Promise(resolve => {
    next = resolve;
    runtime.handleEvent({ action: 'response.function_call_arguments.done',
      data: { name, call_id: String(++i), arguments: args } });
  });
  try {
    const receipt = await invoke('qi_submit_task', { instruction: 'synthetic', expected_binding_version: 1 });
    assert.equal(receipt.data.status, 'accepted');
    assert.deepEqual(continuations, []);
    const ack = id => runtime.handleEvent({ action: 'conversation.item.created',
      data: { item: { type: 'function_call_output', call_id: id } } });
    ack('1'); ack('1');
    await Promise.resolve();
    assert.deepEqual(continuations, [['1']]);
    assert.equal((await invoke('qi_list_tasks', {})).skipped, true);
    assert.equal((await invoke('qi_get_task', { task_id: 't' })).skipped, true);
    ack('2'); ack('3');
    await Promise.resolve();
    assert.deepEqual(continuations, [['1']]);
    runtime.handleEvent({ action: 'input.speech.started', data: {} });
    assert.equal((await invoke('qi_list_tasks', {})).ok, true);
    ack('4');
    await Promise.resolve();
    assert.deepEqual(continuations, [['1'], ['4']]);
    assert.deepEqual(requests, ['POST', 'GET']);
  } finally { runtime.close(); }
});

test('replayed submit keeps its original operation across runtime snapshots', async () => {
  const requests = [];
  const client = createDshClient({ QI_DSH_ORIGIN: 'http://127.0.0.1', QI_DSH_API_TOKEN: 'test-only' },
    async (_url, init) => {
      requests.push(init);
      if (requests.length === 1) throw new Error('lost acknowledgement');
      return Response.json({ request_id: init.headers['X-Request-ID'], data: {
        task_id: 't', session_id: 's', binding_version: 2, status: 'accepted', private_log: 'internal'
      } });
    });
  const adapter = createDshTools(client, () => true);
  const submit = (version) => adapter.registry.snapshot().handlers.get('qi_submit_task').handler(
    { instruction: 'continue', expected_binding_version: version }, { callId: 'call1', signal: new AbortController().signal });
  assert.equal((await submit(2)).code, 'OUTCOME_UNKNOWN');
  assert.equal((await submit(2)).code, 'OUTCOME_UNKNOWN');
  assert.equal((await submit(3)).code, 'CALL_CONFLICT');
  assert.equal(requests.length, 1);
  await adapter.retryUncertain('call1');
  assert.equal(requests[0].headers['Idempotency-Key'], requests[1].headers['Idempotency-Key']);
  assert.equal(requests[0].body, requests[1].body);
  const result = await submit(2);
  assert.equal(result.data.status, 'accepted');
  assert.equal(result.data.private_log, undefined);
  assert.equal(requests.length, 2);
});
