import test from 'node:test';
import assert from 'node:assert/strict';
import { MossClient } from '../dist/moss/client.js';
import { MossToolRegistry } from '../dist/moss/tools.js';

const env = { MOSS_API_KEY: 'fake-only' };
const attached = { action: 'session_attached', data: { session_id: 's1', memory_scope: 'session', delegation: 'none' } };
class FakeSocket extends EventTarget {
  readyState = 0; bufferedAmount = 0; sent = [];
  send(data) { this.sent.push(data); }
  open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  message(data) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
}

test('client registers tools before mic and dispatches a full MOSS tool-call round trip', async () => {
  const socket = new FakeSocket();
  const registry = new MossToolRegistry().register({
    name: 'echo_text', description: 'Echo text',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false }
  }, args => ({ echoed: args.text }));
  const client = new MossClient({ tools: registry }, () => socket);
  const ready = client.connect(env);
  socket.open();
  assert.equal(JSON.parse(socket.sent[0]).action, 'attach_session');
  socket.message({ action: 'response.function_call_arguments.done', data: { call_id: 'early', name: 'echo_text', arguments: '{"text":"early"}' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(socket.sent.length, 1);
  socket.message(attached);
  const update = JSON.parse(socket.sent[1]);
  assert.equal(update.action, 'session.update');
  assert.equal(update.session.tools[0].name, 'echo_text');
  assert.equal(update.session.tools[0].type, 'function');
  socket.message({ action: 'session.updated', data: { error: '' } });
  await ready;
  socket.message({ action: 'response.function_call_arguments.done', data: { call_id: 'c-1', name: 'echo_text', arguments: '{"text":"hello"}' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(JSON.parse(socket.sent[2]), {
    action: 'conversation.item.create',
    item: { type: 'function_call_output', call_id: 'c-1', output: '{"echoed":"hello"}' }
  });
  socket.message({ action: 'conversation.item.created', data: { item: { type: 'function_call_output', call_id: 'c-1' } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(JSON.parse(socket.sent[3]), { action: 'response.create', response: { call_ids: ['c-1'] } });
  client.close();
});
