import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateProgress, flushProgress } from '../lib/progress.mjs';

const start = 100_000;
const turn = () => ({ number: 1, approvals: {} });
const record = (turn, type, data, time = start) => evaluateProgress(turn, { type, data: { turn: 1, ...data }, time });

test('L1 preserves the high-priority report, coalesces within 60 seconds and omits tool input', () => {
  const current = turn();
  record(current, 'tool/call', { name: 'read_file', callId: 'read', arguments: '{"path":"private path"}' });
  record(current, 'tool/result', { message: { toolCallId: 'read', isError: false } });
  record(current, 'tool/call', { name: 'edit_file', callId: 'write', arguments: '{"text":"private source"}' });
  record(current, 'tool/result', { message: { toolCallId: 'write', isError: false } });
  assert.equal(flushProgress(current, 0, start), undefined);
  const change = flushProgress(current, 0, start + 1000);
  assert.equal(change.importance, 'high');
  assert.match(change.summary, /转入修改/);
  assert.doesNotMatch(change.summary, /private/);
  record(current, 'tool/call', { name: 'bash', callId: 'test', arguments: '{"command":"npm test"}' }, start + 2000);
  record(current, 'tool/result', { message: { toolCallId: 'test', isError: false } }, start + 3000);
  assert.equal(flushProgress(current, start + 1000, start + 60_999), undefined);
  assert.match(flushProgress(current, start + 1000, start + 61_000).summary, /已通过/);
});

test('L1 detects three consecutive failures and a 60-second outstanding result', () => {
  const current = turn();
  for (let i = 0; i < 3; i++) {
    record(current, 'tool/call', { name: 'unclassified', callId: String(i) });
    record(current, 'tool/result', { message: { toolCallId: String(i), isError: true } });
  }
  assert.match(flushProgress(current, 0, start + 1000).summary, /连续三次失败/);
  const long = turn();
  record(long, 'tool/call', { name: 'unclassified', callId: 'long' });
  assert.equal(flushProgress(long, 0, start + 59_999), undefined);
  assert.equal(flushProgress(long, 0, start + 60_000), undefined);
  assert.match(flushProgress(long, 0, start + 61_000).summary, /至少 60 秒/);
});
