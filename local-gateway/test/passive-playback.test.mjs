import test from 'node:test';
import assert from 'node:assert/strict';
import { MossClient } from '../dist/moss/client.js';
import { PlaybackSynchronizer } from '../dist/moss/playback.js';
import { readAudioContext } from '../dist/moss/protocol.js';

class NotificationSocket extends EventTarget {
  readyState = 0; bufferedAmount = 0; sent = [];
  send(data) {
    this.sent.push(data);
    if (typeof data !== 'string') return;
    const message = JSON.parse(data);
    if (message.action === 'session.commentary.append') {
      queueMicrotask(() => this.message({ action: 'session.commentary.appended', data: { client_event_id: message.event_id } }));
    }
  }
  open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
  close() { this.readyState = 3; this.dispatchEvent(new CloseEvent('close', { code: 1000 })); }
  message(data) { this.dispatchEvent(new MessageEvent('message', { data: data instanceof ArrayBuffer ? data : JSON.stringify(data) })); }
}

test('passive commentary preserves repeated anonymous audio frames and receipts without microphone input', async () => {
  const socket = new NotificationSocket(), tickets = [], received = [], receipts = [];
  let client;
  const playback = new PlaybackSynchronizer(receipt => { receipts.push(receipt); client.sendPlaybackReceipt(receipt); }, () => {});
  client = new MossClient({
    onEvent: event => playback.accept(event),
    onAudio: (context, pcm) => { received.push([...pcm]); tickets.push(playback.enqueue(context, pcm)); }
  }, () => socket);
  try {
    const ready = client.connect({ MOSS_API_KEY: 'fake-only' });
    socket.open();
    socket.message({ action: 'session_attached', data: { session_id: 'passive', memory_scope: 'session', delegation: 'none' } });
    await ready;
    await client.report('A real task needs a decision', 'event-needs-user', 'in_progress', AbortSignal.timeout(1000));
    assert.deepEqual(receipts, []); // An append acknowledgement is not playback.
    assert.deepEqual(received, []);
    // Observed from MOSS for an unsolicited report before any user speech.
    socket.message({ action: 'response.audio.started', data: { kind: 'speech', run_id: 'notice-run', turn_id: '' } });
    assert.equal(client.state, 'ready');
    for (const samples of [[1, 2], [3, 4], [5, 6]]) {
      socket.message({ action: 'response.audio.context', data: { run_id: 'notice-run', turn_id: '', chunk_id: '' } });
      socket.message(Uint8Array.from(samples).buffer);
    }
    socket.message({ action: 'response.audio.done', data: { run_id: 'notice-run', turn_id: '' } });
    assert.deepEqual(received, [[1, 2], [3, 4], [5, 6]]);
    assert.deepEqual(receipts, []);
    playback.played(tickets[0]);
    assert.equal(receipts.length, 1);
    playback.played(tickets[1]);
    assert.equal(receipts.length, 2);
    playback.played(tickets[2]);
    assert.deepEqual(receipts, [
      { action: 'playback.chunk.completed', run_id: 'notice-run', turn_id: '', chunk_id: '' },
      { action: 'playback.chunk.completed', run_id: 'notice-run', turn_id: '', chunk_id: '' },
      { action: 'playback.chunk.completed', run_id: 'notice-run', turn_id: '', chunk_id: '' },
      { action: 'playback.completed', run_id: 'notice-run', turn_id: '' }
    ]);
    // Current public API rejects receipts with anonymous IDs. Keep local playback
    // accounting, but never fabricate IDs or transmit known-invalid requests.
    assert.deepEqual(socket.sent.map(JSON.parse).filter(frame => frame.action.startsWith('playback.')), []);
    assert.ok(socket.sent.every(frame => typeof frame === 'string' && JSON.parse(frame).action !== 'mic_state'));
    assert.throws(() => client.sendAudio(Uint8Array.of(0, 0)), /Microphone disabled/);
  } finally { playback.close(); client.close(); }
});

test('unsolicited runs sharing an empty turn ID keep stop and completion receipts separate', () => {
  const receipts = [], stops = [];
  const playback = new PlaybackSynchronizer(receipt => receipts.push(receipt), run => stops.push(run));
  const first = playback.enqueue({ run_id: 'first', turn_id: '', chunk_id: '' }, new Uint8Array(9600));
  const second = playback.enqueue({ run_id: 'second', turn_id: '', chunk_id: '' }, new Uint8Array(9600));
  playback.accept({ action: 'response.audio.stop', data: { run_id: 'first', turn_id: '' } });
  playback.stopped(stops[0], first, 2400);
  playback.accept({ action: 'response.audio.done', data: { run_id: 'second', turn_id: '' } });
  playback.played(second);
  assert.deepEqual(receipts, [
    { action: 'playback.stopped', run_id: 'first', turn_id: '', played_audio_ms: 50 },
    { action: 'playback.chunk.completed', run_id: 'second', turn_id: '', chunk_id: '' },
    { action: 'playback.completed', run_id: 'second', turn_id: '' }
  ]);
});

test('anonymous audio compatibility still rejects missing or non-string IDs and empty run IDs', () => {
  const valid = { run_id: 'run', turn_id: '', chunk_id: '' };
  assert.deepEqual(readAudioContext({ action: 'response.audio.context', data: valid }), valid);
  for (const key of ['turn_id', 'chunk_id']) {
    for (const value of [undefined, null, 0, false]) {
      assert.throws(() => readAudioContext({ action: 'response.audio.context', data: { ...valid, [key]: value } }));
      const playback = new PlaybackSynchronizer(() => {}, () => {});
      assert.throws(() => playback.enqueue({ ...valid, [key]: value }, Uint8Array.of(0, 0)));
    }
  }
  assert.throws(() => readAudioContext({ action: 'response.audio.context', data: { ...valid, run_id: '' } }));
});
