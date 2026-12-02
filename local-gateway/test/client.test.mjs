import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MossClient, nodeSocket } from '../dist/moss/client.js';

const env = { MOSS_API_KEY: 'fake-only' };
const attached = { action: 'session_attached', data: { session_id: 's1', memory_scope: 'session', delegation: 'none' } };
class FakeSocket extends EventTarget {
  readyState = 0; bufferedAmount = 0; sent = [];
  send(data) { this.sent.push(data); }
  open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
  close() { this.readyState = 3; this.dispatchEvent(new CloseEvent('close', { code: 1000 })); }
  message(data) { this.dispatchEvent(new MessageEvent('message', { data: typeof data === 'object' && !(data instanceof ArrayBuffer) ? JSON.stringify(data) : data })); }
}
function setup(options = {}) {
  const socket = new FakeSocket();
  const client = new MossClient(options, (url, headers) => {
    assert.match(url, /^wss:\/\/api\.mosi\.cn/);
    assert.equal(headers.Authorization, 'Bearer fake-only');
    return socket;
  });
  return { client, socket, ready: client.connect(env) };
}
test('config before input, raw PCM output and context pairing', async () => {
  const audio = [];
  const { client, socket, ready } = setup({ configuration: { instructions: 'test' }, onAudio: (context, bytes) => audio.push([context, [...bytes]]) });
  socket.open();
  assert.equal(JSON.parse(socket.sent[0]).action, 'attach_session');
  socket.message(attached);
  assert.equal(JSON.parse(socket.sent[1]).action, 'session.update');
  assert.throws(() => client.setMicrophone(true));
  socket.message({ action: 'session.updated', data: { error: '' } });
  await ready;
  client.setMicrophone(true);
  client.sendAudio(Uint8Array.of(1, 2));
  assert.deepEqual([...socket.sent[3]], [1, 2]);
  const ids = { run_id: 'r', turn_id: 't', chunk_id: 'c' };
  socket.message({ action: 'response.audio.context', data: ids });
  socket.message(Uint8Array.of(3, 4).buffer);
  assert.deepEqual(audio, [[ids, [3, 4]]]);
  assert.equal(socket.sent.length, 4); // receiving audio never acknowledges playback
  client.close();
});
test('backpressure and disabled microphone prevent upload', async () => {
  const { client, socket, ready } = setup({ maxBufferedBytes: 4 });
  socket.open(); socket.message(attached); await ready;
  assert.throws(() => client.sendAudio(Uint8Array.of(0, 0)), /disabled/);
  client.setMicrophone(true); socket.bufferedAmount = 4;
  assert.throws(() => client.sendAudio(Uint8Array.of(0, 0)), /backpressure/);
  client.close();
});
test('initialization rejection closes connection', async () => {
  const { client, socket, ready } = setup();
  socket.open(); socket.message({ action: 'error' });
  await assert.rejects(ready); assert.equal(client.state, 'closed');
});
test('timeout rejects and closes even without open', async () => {
  const { client, ready } = setup({ timeoutMs: 10 });
  await assert.rejects(ready, /timeout/); assert.equal(client.state, 'closed');
});
test('binary without context closes and notifies once', async () => {
  const ends = [];
  const { client, socket, ready } = setup({ onEnd: reason => ends.push(reason) });
  socket.open(); socket.message(attached); await ready;
  socket.message(Uint8Array.of(0, 0).buffer); client.close();
  assert.equal(client.state, 'closed'); assert.equal(ends.length, 1);
});
test('native client sends authorization header to local upgrade endpoint', async () => {
  const server = http.createServer();
  let authorization;
  server.on('upgrade', (request, socket) => { authorization = request.headers.authorization; socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const ws = nodeSocket(`ws://127.0.0.1:${server.address().port}`, { Authorization: 'Bearer fake-only' });
    await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('upgrade timeout')), 2000); ws.addEventListener('error', () => { clearTimeout(timer); resolve(); }); });
    assert.equal(authorization, 'Bearer fake-only');
  } finally { await new Promise(resolve => server.close(resolve)); }
});
test('playback receipts are sent only after ready and do not disable input', async () => {
  const { client, socket, ready } = setup();
  const receipt = { action: 'playback.stopped', run_id: 'r', turn_id: 't', played_audio_ms: 25 };
  assert.throws(() => client.sendPlaybackReceipt(receipt), /not ready/);
  socket.open(); socket.message(attached); await ready;
  client.setMicrophone(true);
  client.sendPlaybackReceipt(receipt);
  assert.deepEqual(JSON.parse(socket.sent[2]), receipt);
  client.sendAudio(Uint8Array.of(1, 2));
  assert.deepEqual([...socket.sent[3]], [1, 2]);
  client.close();
  assert.throws(() => client.sendPlaybackReceipt(receipt), /not ready/);
});
