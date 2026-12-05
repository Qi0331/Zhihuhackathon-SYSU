import test from 'node:test';
import assert from 'node:assert/strict';
import { mossUrl, mossConfig, attachSession, parseServerEvent, readAttached, readAudioContext, PCM } from '../dist/moss/protocol.js';
import { MossHandshake } from '../dist/moss/handshake.js';

const attached = { action: 'session_attached', data: { session_id: 's-1', memory_scope: 'session', delegation: 'none' } };

test('URL has only model and encoded optional user', () => {
  const url = new URL(mossUrl(undefined, 'u & 1'));
  assert.equal(url.protocol, 'wss:');
  assert.equal(url.host, 'api.mosi.cn');
  assert.equal(url.pathname, '/v1/realtime');
  assert.equal(url.searchParams.get('model'), 'moss-live-1.0');
  assert.equal(url.searchParams.get('user'), 'u & 1');
});
test('missing or malformed secret rejected; secret only in header', () => {
  assert.throws(() => mossConfig({}), /MOSS_API_KEY/);
  assert.throws(() => mossConfig({ MOSS_API_KEY: 'invalid key' }), /MOSS_API_KEY/);
  const c = mossConfig({ MOSS_API_KEY: 'test-only-secret' });
  assert.equal(c.headers.Authorization, 'Bearer test-only-secret');
  assert.ok(!c.url.includes('test-only-secret'));
});
test('attach supports new session and explicit resume', () => {
  assert.deepEqual(attachSession(), { action: 'attach_session', session_id: null, memory_scope: 'session', delegation: { type: 'none' } });
  assert.equal(attachSession({ sessionId: 's-1', delegation: 'client' }).session_id, 's-1');
  assert.throws(() => attachSession({ sessionId: '' }), /session_id/);
});
test('parses events and rejects malformed JSON or data', () => {
  assert.deepEqual(parseServerEvent(JSON.stringify(attached)), attached);
  for (const raw of ['{', 'null', '[]', '{}', '{"action":"x","data":[]}']) assert.throws(() => parseServerEvent(raw));
});
test('reads actual attached configuration and audio identifiers', () => {
  assert.deepEqual(readAttached(attached), { sessionId: 's-1', memoryScope: 'session', delegation: 'none' });
  const ids = { run_id: 'r1', turn_id: 't1', chunk_id: 'c1' };
  assert.deepEqual(readAudioContext({ action: 'response.audio.context', data: ids }), ids);
  assert.throws(() => readAudioContext({ action: 'response.audio.context', data: { run_id: 'r1' } }));
  assert.deepEqual(PCM, { inputHz: 16000, outputHz: 48000, channels: 1, bytesPerSample: 2 });
});
test('microphone gated until session attached', () => {
  const h = new MossHandshake();
  assert.throws(() => h.micState(true));
  h.start();
  assert.throws(() => h.micState(true));
  h.accept(attached);
  assert.equal(h.state, 'ready');
  assert.deepEqual(h.micState(true), { action: 'mic_state', enabled: true });
  h.close();
  assert.throws(() => h.micState(true));
});
test('configuration acknowledgment gates microphone', () => {
  const h = new MossHandshake();
  const session = { persona: { name: '小七' } };
  h.start({}, session);
  assert.deepEqual(h.accept(attached), { action: 'session.update', session });
  assert.equal(h.state, 'configuring');
  assert.throws(() => h.micState(true));
  h.accept({ action: 'session.updated', data: { error: '' } });
  assert.equal(h.state, 'ready');
});
test('failed configuration cannot enable microphone', () => {
  const h = new MossHandshake();
  h.start({}, {});
  h.accept(attached);
  assert.throws(() => h.accept({ action: 'session.updated', data: { error: 'invalid' } }));
  assert.equal(h.state, 'failed');
  assert.throws(() => h.micState(true));
});
test('out-of-order or malformed handshake fails closed', () => {
  const h = new MossHandshake();
  h.start();
  assert.throws(() => h.accept({ action: 'session_attached', data: {} }));
  assert.equal(h.state, 'failed');
  const h2 = new MossHandshake();
  h2.start();
  assert.throws(() => h2.accept({ action: 'session.updated', data: { error: '' } }));
  assert.equal(h2.state, 'failed');
});
test('unexpected actual delegation or resumed session fails closed', () => {
  const h = new MossHandshake();
  h.start({ delegation: 'client' });
  assert.throws(() => h.accept(attached), /Unexpected attached/);
  assert.equal(h.state, 'failed');
  const h2 = new MossHandshake();
  h2.start({ sessionId: 'other' });
  assert.throws(() => h2.accept(attached), /Unexpected attached/);
  assert.equal(h2.state, 'failed');
});
