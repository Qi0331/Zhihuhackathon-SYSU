import test from 'node:test';
import assert from 'node:assert/strict';
import { VoiceSessionManager } from '../dist/moss/lifecycle.js';
const env = { MOSS_API_KEY: 'fake-only', MOSS_USER: 'user 1' };
const tick = () => new Promise(resolve => setImmediate(resolve));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
class Socket extends EventTarget {
  readyState = 0; bufferedAmount = 0; sent = [];
  send(data) { this.sent.push(typeof data === 'string' ? JSON.parse(data) : data); }
  open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
  close() { this.readyState = 2; } // physical closure is deliberately asynchronous
  finish(code = 1000) { this.readyState = 3; this.dispatchEvent(Object.assign(new Event('close'), { code })); }
  message(action, data) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ action, data }) })); }
  attach(session_id = 's1', delegation = 'none') { this.open(); this.message('session_attached', { session_id, memory_scope: 'session', delegation }); }
}
function setup(options = {}) {
  const sockets = [], urls = [], events = [], cleanups = [];
  const manager = new VoiceSessionManager({ onDisconnect: () => cleanups.push(1), onEvent: e => events.push(e), ...options }, (url, headers) => {
    assert.equal(headers.Authorization, 'Bearer fake-only');
    urls.push(url); const socket = new Socket(); sockets.push(socket); return socket;
  });
  return { manager, sockets, urls, events, cleanups };
}
async function start(s, options = {}) {
  const p = s.manager.start(env, options); await tick();
  const socket = s.sockets.at(-1); socket.attach('s1', options.delegation);
  if (options.configuration) socket.message('session.updated', { error: '' });
  await p; return socket;
}
async function end(s) { const p = s.manager.end(); s.sockets.at(-1)?.finish(); await p; }
test('speech reports correlate creation with this attempt, including retries of the same event', async () => {
  const s = setup({ reportMode: 'speech' });
  const socket = await start(s);
  const text = '47 项单测通过，集成测试未运行，未部署。';
  const send = signal => s.manager.report(text, 'same', 'completed', s.manager.epoch, signal);
  const stop = new AbortController();
  const first = send(stop.signal);
  const request = socket.sent.at(-1);
  assert.equal(request.action, 'response.create');
  assert.deepEqual(request.response, { speech: text, interrupt: false });
  stop.abort();
  await assert.rejects(first);
  let accepted = false;
  const retry = send(new AbortController().signal).then(() => { accepted = true; });
  const id = socket.sent.at(-1).event_id;
  assert.notEqual(id, request.event_id);
  const context = { run_id: 'r', turn_id: 't' };
  socket.message('response.created', { ...context, client_event_id: request.event_id });
  socket.message('session.commentary.appended', { client_event_id: id });
  await tick();
  assert.equal(accepted, false);
  socket.message('response.created', { ...context, client_event_id: id });
  await retry;
  assert.equal(accepted, true);
  const invalid = send(new AbortController().signal);
  socket.message('response.created', { client_event_id: socket.sent.at(-1).event_id });
  await assert.rejects(invalid);
  await end(s);
});
test('start and explicit end clear voice identity, reject concurrent start', async () => {
  const s = setup(); const a = await start(s);
  assert.equal(s.manager.state, 'active'); assert.equal(s.manager.sessionId, 's1');
  await assert.rejects(s.manager.start(env), /busy/);
  s.manager.setMicrophone(true); s.manager.sendAudio(Uint8Array.of(1, 2), s.manager.epoch);
  assert.equal(a.sent[1].action, 'mic_state');
  await end(s); assert.equal(s.manager.state, 'idle'); assert.equal(s.manager.sessionId, undefined);
  await assert.rejects(s.manager.resume(), /No resumable/);
});
test('resume waits for physical close, retains user and original options, restores mic', async () => {
  const s = setup(); const options = { delegation: 'client', configuration: { instructions: 'old' } };
  const a = await start(s, options); s.manager.setMicrophone(true);
  options.configuration.instructions = 'changed';
  a.dispatchEvent(new Event('error')); assert.equal(s.manager.state, 'disconnected');
  const p = s.manager.resume(); await tick(); assert.equal(s.sockets.length, 1);
  a.finish(1006); await tick(); const b = s.sockets[1];
  b.open(); assert.equal(b.sent[0].session_id, 's1'); assert.equal(b.sent[0].delegation.type, 'client');
  assert.equal(s.urls[0], s.urls[1]); assert.equal(new URL(s.urls[1]).searchParams.get('user'), 'user 1');
  b.message('session_attached', { session_id: 's1', memory_scope: 'session', delegation: 'client' });
  assert.equal(b.sent[1].session.instructions, 'old'); b.message('session.updated', { error: '' }); await p;
  assert.deepEqual(b.sent[2], { action: 'mic_state', enabled: true });
  const n = s.events.length; a.message('output.transcript.done', { text: 'old' }); assert.equal(s.events.length, n);
  await end(s);
});
test('close timeout prevents overlapping connections', async () => {
  const s = setup({ closeTimeoutMs: 10 }); const a = await start(s);
  a.dispatchEvent(new Event('error'));
  await assert.rejects(s.manager.resume(), /close timeout/); assert.equal(s.sockets.length, 1);
  a.finish(); await end(s);
});
test('end while connecting supersedes pending start', async () => {
  const s = setup(); const p = s.manager.start(env); const rejected = assert.rejects(p); await tick();
  await end(s); await rejected; assert.equal(s.manager.state, 'idle'); assert.equal(s.manager.sessionId, undefined);
});
test('automatic reconnect is opt-in and limited to one per explicit start or resume', async () => {
  const s = setup({ autoReconnectDelayMs: 0 }); const a = await start(s);
  a.finish(1006); await delay(10); assert.equal(s.sockets.length, 2);
  const b = s.sockets[1]; b.attach(); await tick(); assert.equal(s.manager.state, 'active');
  b.finish(1006); await delay(10); assert.equal(s.sockets.length, 2); assert.equal(s.manager.state, 'disconnected'); await end(s);
});
test('failed resume does not silently create another session', async () => {
  const s = setup(); const a = await start(s); a.finish(1006);
  const p = s.manager.resume(); const rejected = assert.rejects(p); await tick();
  const b = s.sockets[1]; b.attach('wrong'); b.finish(); await rejected;
  assert.equal(s.manager.state, 'disconnected'); assert.equal(s.manager.sessionId, 's1'); assert.equal(s.sockets.length, 2); await end(s);
});
test('explicit end cancels pending reconnect', async () => {
  const s = setup({ autoReconnectDelayMs: 20 }); const a = await start(s); a.finish(1006);
  await end(s); await delay(30); assert.equal(s.sockets.length, 1); assert.equal(s.manager.state, 'idle');
});
test('cleanup failure blocks new connection rather than risking stale audio', async () => {
  const s = setup({ onDisconnect: () => { throw new Error('player failure'); } }); const a = await start(s); a.finish(1006);
  await assert.rejects(s.manager.resume(), /cleanup failed/); assert.equal(s.sockets.length, 1); await end(s);
});
test('old capture and playback callbacks cannot transmit to resumed connection', async () => {
  const s = setup(); const a = await start(s); const old = s.manager.epoch; a.finish(1006);
  const p = s.manager.resume(); await tick(); const b = s.sockets[1]; b.attach(); await p;
  s.manager.setMicrophone(true);
  const receipt = { action: 'playback.completed', run_id: 'r', turn_id: 't' };
  assert.throws(() => s.manager.sendPlaybackReceipt(receipt, old), /Stale/);
  assert.throws(() => s.manager.sendAudio(Uint8Array.of(1, 2), old), /Stale/);
  s.manager.sendPlaybackReceipt(receipt, s.manager.epoch);
  assert.deepEqual(b.sent.at(-1), receipt); await end(s);
});
