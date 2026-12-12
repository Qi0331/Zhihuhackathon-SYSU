// From repository root after the gateway build. No network unless --live.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs, parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { voiceCases } from './fixtures/voice-cases.mjs';
import { desktop } from './fixtures/voice-desktop.mjs';

const { values: { live, python, path: route, mode, review, flash } } = parseArgs({ options: {
  flash: { type: 'string' },
  review: { type: 'boolean', default: false },
  mode: { type: 'string', default: 'speech' },
  path: { type: 'string', default: 'both' },
  live: { type: 'boolean', default: false }, python: { type: 'string', default: 'python' },
} });
assert.ok(['both', 'board', 'desktop'].includes(route));
assert.ok(['speech', 'commentary'].includes(mode));
const repo = fileURLToPath(new URL('../../', import.meta.url));
const workspace = join(repo, 'dsh-plugin/.m0-work');
mkdirSync(workspace, { recursive: true });
const root = mkdtempSync(join(workspace, live ? 'voice-live-' : 'voice-local-'));
console.log(root);
assert.ok(flash === undefined || (flash && !review && mode === 'speech'), 'Flash requires direct speech only');
const samples = flash ? (await import('./fixtures/flash-review.mjs')).readBatch(workspace, flash)
  : voiceCases(review).sort((a,b) => Number(b.id.endsWith('-safe')) - Number(a.id.endsWith('-safe')));
const input = JSON.stringify(samples.map(({ id, text, status }) => ({ id, text, status })));
const run = (cmd, args, env) => {
  const result = spawnSync(cmd, args, { cwd: repo, input, encoding: 'utf8', env, windowsHide: true, timeout: 480000 });
  if (result.status !== 0) {
    if (!live) console.error(result.stderr);
    throw Error('Voice test subprocess failed');
  }
  return result.stdout.trim();
};
const report = { live, mode, review, flash, samples, desktop: [], board: [], microphone: false, human: null };
const save = () => writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2));
let env;
if (live) {
  const path = join(repo, 'local-gateway/.env');
  const config = existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : {};
  const key = (process.env.MOSS_API_KEY ?? config.MOSS_API_KEY)?.trim();
  if (!key || /\s/.test(key)) throw Error('MOSS_API_KEY required');
  env = { MOSS_API_KEY: key, MOSS_MODEL: process.env.MOSS_MODEL ?? config.MOSS_MODEL };
} else {
  report.voice = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
    'dsh-plugin/test/fixtures/voice-render.ps1', root]);
}

// Offline recordings are mono PCM16, 24 kHz. Upsample by repetition for the
// desktop fixture only. This is a byte/receipt test, not an acoustic benchmark.
function offlinePcm(id) {
  const wav = readFileSync(join(root, id + '.wav'));
  assert.equal(wav.readUInt32LE(24), 24000);
  const offset = wav.indexOf('data', 36);
  assert.ok(offset >= 36);
  const source = wav.subarray(offset + 8, offset + 8 + wav.readUInt32LE(offset + 4));
  assert.ok(source.length && source.length % 2 === 0);
  const pcm = Buffer.alloc(source.length * 2);
  for (let i = 0; i < source.length; i += 2) {
    const word = source.readUInt16LE(i);
    pcm.writeUInt16LE(word, 2 * i);
    pcm.writeUInt16LE(word, 2 * i + 2);
  }
  return pcm;
}

function writeWav(path, pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(48000, 24);
  header.writeUInt32LE(96000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  writeFileSync(path, Buffer.concat([header, pcm]));
}

if (route !== 'board') await desktop(samples, { env, offlinePcm, mode }, (row, pcm) => {
  report.desktop.push(row);
  save();
  if (row.error) return;
  if (live) writeWav(join(root, 'desktop-' + row.id + '.wav'), pcm);
  else assert.ok(pcm.equals(offlinePcm(row.id)));
});
const childEnv = Object.fromEntries(['PATH', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA']
  .map(k => [k, process.env[k]]).filter(([,v]) => v));
if (route !== 'desktop') report.board = JSON.parse(run(python.includes('/') ? resolve(python) : python,
  ['-B', 'local-gateway/st7789/gateway/compare_voice.py', root, ...(live ? ['--live'] : []), ...(flash ? ['--flash'] : [])],
  { ...childEnv, ...(env ?? {}) }));
for (const path of route === 'both' ? ['desktop', 'board'] : [route]) {
  const rows = report[path];
  for (const row of rows) {
    const sample = samples.find(s => s.id === row.id);
    row.comparison = row.error ? 'incomplete' : !row.transcript ? 'unknown' :
      row.transcript === sample.text ? 'identical' : 'review';
    if (!live) {
      assert.equal(row.sent, sample.text);
      assert.equal(row.comparison, 'identical');
      assert.ok(row.simulatedReceipt && row.accepted && row.audioMs > 0);
    }
  }
  if (!live) assert.deepEqual(rows.map(r => r.id), samples.map(s => s.id));
  const end = rows.at(-1);
  const identical = rows.filter(row => row.comparison === 'identical').length;
  console.log(path, rows.length, end.stage, end.error ?? 'ok', 'accepted', rows.filter(r => r.accepted).length,
    'identical', identical);
  if (live && (path === 'board' || mode === 'speech') && identical !== samples.length) process.exitCode = 1;
}
save();
if ([...report.desktop, ...report.board].some(row => row.error)) process.exitCode = 1;
