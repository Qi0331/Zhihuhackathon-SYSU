import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaybackSynchronizer } from '../dist/moss/playback.js';
const id = { run_id: 'r', turn_id: 't' };
const bytes = new Uint8Array(9600); // 4800 samples at 48 kHz = 100 ms
const event = (action, data = id) => ({ action, data });
function setup() {
  const receipts = [], stops = [];
  const sync = new PlaybackSynchronizer(x => receipts.push(x), x => stops.push(x));
  const chunk = (chunk_id, run = id) => sync.enqueue({ ...run, chunk_id }, bytes);
  return { sync, receipts, stops, chunk };
}
test('receiving and audio.done never acknowledge queued audio', () => {
  const { sync, receipts, chunk } = setup();
  const a = chunk('a'), b = chunk('b');
  sync.accept(event('response.audio.done'));
  assert.deepEqual(receipts, []);
  sync.played(a); sync.played(a);
  assert.deepEqual(receipts, [{ action: 'playback.chunk.completed', ...id, chunk_id: 'a' }]);
  sync.played(b);
  assert.deepEqual(receipts.slice(1), [{ action: 'playback.chunk.completed', ...id, chunk_id: 'b' }, { action: 'playback.completed', ...id }]);
});
test('playing before audio.done waits for server end', () => {
  const { sync, receipts, chunk } = setup();
  sync.played(chunk('a'));
  assert.equal(receipts.length, 1);
  sync.accept(event('response.audio.done'));
  sync.accept(event('response.audio.done'));
  assert.equal(receipts.length, 2);
});
test('stop requests player immediately, waits for measured partial progress', () => {
  const { sync, receipts, stops, chunk } = setup();
  const a = chunk('a'), b = chunk('b');
  sync.accept(event('response.audio.stop'));
  assert.equal(stops.length, 1); assert.equal(receipts.length, 0);
  assert.equal(chunk('late'), undefined);
  sync.played(a);
  sync.accept(event('response.audio.done'));
  sync.stopped(stops[0], b, 1200);
  assert.deepEqual(receipts, [{ action: 'playback.chunk.completed', ...id, chunk_id: 'a' }, { action: 'playback.stopped', ...id, played_audio_ms: 25 }]);
  sync.played(b); sync.stopped(stops[0], b, 1200); sync.accept(event('response.audio.stop'));
  assert.equal(receipts.length, 2); assert.equal(stops.length, 1);
});
test('stop before first chunk acknowledges zero after confirmation', () => {
  const { sync, receipts, stops } = setup();
  sync.accept(event('response.audio.stop'));
  sync.stopped(stops[0], undefined, 0);
  assert.deepEqual(receipts, [{ action: 'playback.stopped', ...id, played_audio_ms: 0 }]);
});
test('invalid stop progress and out-of-order completion are rejected', () => {
  const { sync, receipts, stops, chunk } = setup();
  const a = chunk('a'), b = chunk('b');
  assert.throws(() => sync.played(b), /order/);
  sync.accept(event('response.audio.stop'));
  for (const args of [[b, 0], [a, -1], [a, 4800], [a, NaN]]) assert.throws(() => sync.stopped(stops[0], ...args), /progress/);
  assert.equal(receipts.length, 0);
});
test('old run stop does not affect new run or respond to interrupted alone', () => {
  const { sync, receipts, stops, chunk } = setup();
  const a = chunk('a'), newId = { run_id: 'r2', turn_id: 't2' }, b = chunk('b', newId);
  sync.accept(event('response.interrupted')); assert.equal(stops.length, 0);
  sync.accept(event('response.audio.stop')); sync.stopped(stops[0], a, 0);
  sync.played(b); sync.accept(event('response.audio.done', newId));
  assert.deepEqual(receipts.at(-1), { action: 'playback.completed', ...newId });
});
test('close and new connection ignore old tickets and stop confirmations', () => {
  const first = setup(); const a = first.chunk('a'); first.sync.accept(event('response.audio.stop'));
  first.sync.close(); first.sync.played(a); assert.equal(first.receipts.length, 0);
  const next = setup(); const b = next.chunk('a'); next.sync.accept(event('response.audio.stop'));
  next.sync.played(a); next.sync.stopped(first.stops[0], a, 0);
  assert.equal(next.receipts.length, 0); next.sync.stopped(next.stops[0], b, 0);
  assert.equal(next.receipts.length, 1);
});
test('duplicate chunks, turn mismatch and audio after done are rejected', () => {
  const { sync, chunk } = setup(); chunk('a');
  assert.throws(() => chunk('a'), /Duplicate/);
  assert.throws(() => chunk('b', { ...id, turn_id: 'wrong' }), /mismatch/);
  sync.accept(event('response.audio.done'));
  assert.throws(() => chunk('b'), /after done/);
});
