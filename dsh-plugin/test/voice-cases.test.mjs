import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { voiceCases } from './fixtures/voice-cases.mjs';

test('six controlled comparisons retain conditions, numbers, negation and a conservative fallback', () => {
  const cases = voiceCases();
  assert.equal(new Set(cases.map(item => item.id)).size, 12);
  assert.deepEqual(cases.filter(item => item.fallback).map(item => item.id), ['F-safe']);
  for (const item of cases) {
    assert.doesNotMatch(item.text, /背景说明|\*|准备修复/);
    assert.ok(item.text.length <= 2000 && item.facts.length > 0);
  }
  const review = voiceCases(true);
  assert.deepEqual(review.filter(s => s.original).map(s => s.id), ['B-safe', 'D-safe', 'E-safe']);
  for (const item of review) {
    const original = cases.find(s => s.id === item.id);
    assert.deepEqual(item.facts, original.facts);
    assert.equal(item.original ?? item.text, original.text);
  }
});

// Keep the standalone plugin test suite usable without building the separate gateway.
test('both desktop modes separate a service receipt from audio and correlate consecutive clips', {
  skip: !existsSync(new URL('../../local-gateway/dist/moss/client.js', import.meta.url)),
}, async () => {
  const { desktop } = await import('./fixtures/voice-desktop.mjs');
  const samples = voiceCases();
  for (const mode of ['speech', 'commentary']) {
    const output = [];
    const options = { mode, offlinePcm: () => Buffer.alloc(960) };
    await desktop(samples, options, row => output.push(row));
    assert.deepEqual(output.map(r => r.transcript), samples.map(s => s.text));
    assert.ok(output.every(r => r.accepted && r.simulatedReceipt && r.audioMs === 10));
    await desktop(samples, { ...options, receiptOnly: true, timeout: 50 }, row => output.push(row));
    assert.equal(output.length, samples.length + 1);
    assert.equal(output.at(-1).accepted, true);
    assert.equal(output.at(-1).audioMs, null);
    assert.equal(output.at(-1).error, 'no_complete_audio');
  }
});
