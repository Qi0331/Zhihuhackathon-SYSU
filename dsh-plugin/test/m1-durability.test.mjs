import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { eventStreams } from '../lib/event-stream.mjs';
import { observeQuestion } from '../lib/followers.mjs';
import { initialCursor, openStore } from '../lib/store.mjs';

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'qi-dsh-m1-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

const fixtureEvent = { type: 'session.bound', summary: 'Fixture only' };

test('event retention keeps a contiguous 24-hour window and at least 10000 entries', async (t) => {
  const path = await directory(t);
  const store = openStore(path);
  try {
    assert.throws(() => openStore(path), /locked/);
    assert.equal(store.cursor(), initialCursor);
    assert.throws(() => store.transaction(() => {
      store.setBinding({ session_id: 's', binding_version: 1 });
      store.append(fixtureEvent);
      throw Error('abort commit');
    }), /abort commit/);
    assert.equal(store.binding().binding_version, 0);
    assert.equal(store.cursor(), initialCursor);
    store.transaction(() => {
      for (let index = 0; index < 10002; index++) store.append(fixtureEvent);
    });
    store.transaction(() => store.prune());
    assert.equal(store.readEvents(0, 1)[0].seq, 1);
    store.transaction(() => store.prune(Date.now() + 25 * 60 * 60 * 1000));
    assert.equal(store.resume(initialCursor), null);
    assert.equal(store.resume('evt-000000000002'), 2);
    assert.equal(store.readEvents(2, 1)[0].seq, 3);
    assert.equal(store.resume('evt-000000010003'), null);
  } finally { store.close(); }

  const reopened = openStore(path);
  try {
    assert.equal(reopened.cursor(), 'evt-000000010002');
    reopened.transaction(() => reopened.append(fixtureEvent));
    assert.equal(reopened.cursor(), 'evt-000000010003');
  } finally { reopened.close(); }
});

class TestResponse extends EventEmitter {
  chunks = [];
  writableLength = 0;
  writeHead(status, headers) { this.status = status; this.headers = headers; }
  flushHeaders() {}
  write(chunk) {
    this.chunks.push(chunk);
    return this.writableLength === 0;
  }
  end(chunk) {
    if (chunk) this.chunks.push(chunk);
    this.emit('close');
  }
  destroy() { this.destroyed = true; this.end(); }
}

test('SSE resumes after drain, rejects obsolete cursors and limits a stalled writer', async (t) => {
  const store = openStore(await directory(t));
  const streams = eventStreams(store, { maxBuffer: 64, drainMs: 40 });
  try {
    store.transaction(() => store.append(fixtureEvent));
    const response = new TestResponse();
    response.writableLength = 12;
    streams.open(response, initialCursor);
    assert.match(response.chunks[0], /^id: evt-000000000001/);
    store.transaction(() => store.append(fixtureEvent));
    assert.equal(response.chunks.length, 1);
    response.writableLength = 0;
    response.emit('drain');
    await delay(0);
    assert.match(response.chunks[1], /^id: evt-000000000002/);
    assert.equal(response.headers['Content-Type'], 'text/event-stream');
    response.end();

    const invalid = new TestResponse();
    streams.open(invalid, 'unknown-cursor');
    assert.match(invalid.chunks[0], /"type":"stream.resync_required"/);
    const oversized = new TestResponse();
    oversized.writableLength = 100;
    streams.open(oversized, initialCursor);
    assert.equal(oversized.destroyed, true);
    const stalled = new TestResponse();
    stalled.writableLength = 10;
    streams.open(stalled, initialCursor);
    await delay(70);
    assert.equal(stalled.destroyed, true);
  } finally { streams.close(); store.close(); }
});

test('question observer preserves answer identity and rejection when its own hooks fail', async () => {
  const result = { answers: [] };
  const failure = new Error('answerer canceled');
  const broken = () => { throw Error('observer failed'); };
  assert.equal(await observeQuestion({}, () => result, broken), result);
  assert.equal(await observeQuestion({}, () => result, () => broken), result);
  assert.equal(await observeQuestion({}, () => result, () => undefined), result);
  await assert.rejects(observeQuestion({}, () => Promise.reject(failure), () => broken), (error) => error === failure);
});
