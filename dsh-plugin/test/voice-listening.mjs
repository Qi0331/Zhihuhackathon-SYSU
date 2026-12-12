// Build an offline listening test. Large Flash batches load only the chosen WAV.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import assert from 'node:assert/strict';
import { voiceCases } from './fixtures/voice-cases.mjs';

const workspace = fileURLToPath(new URL('../.m0-work/', import.meta.url));
const groups = [];
const audioFiles = [];
let batch;
for (const folder of process.argv.slice(2)) {
  assert.match(folder, /^voice-(local|live)-[a-zA-Z0-9]+$/);
  const dir = join(workspace, folder);
  const report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
  const key = report.flash ? report.flash + ':' + report.live : 'legacy';
  batch ??= key;
  assert.equal(batch, key, 'Do not mix runs, V2 with historical tests, or live and simulated audio');
  const trial = report.flash ? (await import('./fixtures/flash-review.mjs')).readTrial(workspace, report.flash) : null;
  const samples = trial?.samples ?? voiceCases(report.review);
  if (report.flash) {
    assert.equal(report.mode, 'speech');
    assert.deepEqual(samples, report.samples);
  }
  for (const path of ['desktop', 'board']) {
    const rows = report[path];
    if (!rows.length) continue;
    const name = !report.live ? '离线合成' : path === 'board' ? '板端网关直读' :
      report.mode === 'speech' ? '桌面直读' : '桌面转述';
    const clips = {};
    if (report.flash) assert.deepEqual(rows.map(r => r.id), samples.map(s => s.id));
    for (const sample of samples) {
      const row = rows.find(r => r.id === sample.id);
      assert.ok(row?.accepted && row.simulatedReceipt && row.stage === 'complete' && row.sent === sample.text);
      const file = (report.live ? path + '-' : '') + sample.id + '.wav';
      const data = readFileSync(join(dir, file));
      const offset = data.indexOf('data', 36) + 8;
      const size = data.readUInt32LE(offset - 4);
      assert.equal(data.toString('ascii', 0, 4), 'RIFF');
      assert.equal(size, data.length - offset);
      assert.ok(Math.abs(size * 500 / data.readUInt32LE(24) - row.audioMs) < 1);
      const bars = Array.from({ length: 96 }, (_, i) => {
        let peak = 0;
        for (let j = Math.floor(i * size / 192); j < Math.floor((i + 1) * size / 192); j++) {
          peak = Math.max(peak, Math.abs(data.readInt16LE(offset + j * 2)));
        }
        return Math.round(4 + 92 * Math.sqrt(peak / 32768));
      });
      assert.ok(Math.max(...bars) > 4);
      const src = report.flash ? 'audio/' + audioFiles.push(data) + '.wav' : 'data:audio/wav;base64,' + data.toString('base64');
      clips[sample.id] = { src, bars, id: sample.id, name, folder,
        facts: sample.facts, sent: sample.text, transcript: row.transcript };
    }
    if (report.flash) {
      assert.ok(!groups.some(g => g.path === path));
      groups.push({ clips, path, version: trial.version });
    } else groups.push({ clips, kinds: report.review ? ['safe'] : ['safe', 'old'] });
    if (!report.live) break;
  }
}
assert.ok(groups.length);
const html = readFileSync(new URL('./fixtures/voice-listening.html', import.meta.url), 'utf8');
const dir = mkdtempSync(join(workspace, 'listening-'));
if (audioFiles.length) {
  mkdirSync(join(dir, 'audio'));
  audioFiles.forEach((data, i) => writeFileSync(join(dir, 'audio', (i + 1) + '.wav'), data));
}
const dest = join(dir, 'listen.html');
writeFileSync(dest, html.replace('/*CLIPS*/null', () => JSON.stringify(groups).replaceAll('<', '\\u003c')));
console.log(dest);
