import test from 'node:test';
import assert from 'node:assert/strict';
import { MossToolRegistry, MossToolRuntime } from '../dist/moss/tools.js';

test('tool calls snapshot trusted voice evidence before asynchronous dispatch, including response.done fallback', async () => {
  const first = Object.freeze({ sequence: 1 }), second = Object.freeze({ sequence: 2 });
  let current = first;
  const contexts = [];
  const registry = new MossToolRegistry().register({ name: 'confirm', description: 'test', executionMode: 'async_effect', readOnly: false }, async (_args, context) => { contexts.push(context); return {}; });
  const runtime = new MossToolRuntime(registry.snapshot(), { sendToolOutput() {}, requestResponse() {} }, { inputEvidence: () => current });
  try {
    runtime.handleEvent({ action: 'response.function_call_arguments.done', data: { call_id: 'old', name: 'confirm', arguments: '{}', response_id: 'r1' } });
    current = second;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(contexts[0].inputEvidence, first);
    runtime.handleEvent({ action: 'response.done', data: { response: { id: 'r2', output: [{ type: 'function_call', call_id: 'new', name: 'confirm', arguments: '{}' }] } } });
    current = Object.freeze({ sequence: 3 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(contexts[1].inputEvidence, second);
    assert.equal(contexts[1].responseId, 'r2');
  } finally { runtime.close(); }
});
