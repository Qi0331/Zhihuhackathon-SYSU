import test from 'node:test';
import assert from 'node:assert/strict';
import { VoiceSessionManager } from '../dist/moss/lifecycle.js';
import { MossToolRegistry } from '../dist/moss/tools.js';

const env = { MOSS_API_KEY: 'fake-only' };
class Socket extends EventTarget {
  readyState = 0; bufferedAmount = 0; sent = [];
  send(data) { this.sent.push(JSON.parse(data)); }
  open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
  close() { this.readyState = 3; this.dispatchEvent(Object.assign(new Event('close'), { code: 1000 })); }
  message(action, data) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ action, data }) })); }
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('VoiceSessionManager carries the same frozen tool registry through initial connect', async () => {
  const registry = new MossToolRegistry().register({ name: 'health', description: 'Health check' }, () => ({ ok: true }));
  const socket = new Socket();
  const manager = new VoiceSessionManager({ onDisconnect() {}, tools: registry }, () => socket);
  const start = manager.start(env);
  await tick();
  socket.open();
  socket.message('session_attached', { session_id: 'voice-1', memory_scope: 'session', delegation: 'none' });
  assert.equal(socket.sent[1].action, 'session.update');
  assert.equal(socket.sent[1].session.tools[0].name, 'health');
  socket.message('session.updated', { error: '' });
  await start;
  socket.message('response.function_call_arguments.done', { call_id: 'call-1', name: 'health', arguments: '{}' });
  await tick();
  assert.equal(socket.sent[2].action, 'conversation.item.create');
  socket.message('conversation.item.created', { item: { type: 'function_call_output', call_id: 'call-1' } });
  await tick();
  assert.equal(socket.sent[3].action, 'response.create');
  const ending = manager.end();
  socket.close();
  await ending;
});
