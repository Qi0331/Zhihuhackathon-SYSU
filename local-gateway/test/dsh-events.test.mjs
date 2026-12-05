import assert from 'node:assert/strict';
import test from 'node:test';
import { readFrames } from '../dist/dsh/sse.js';
import { consumeDshEvents } from '../dist/dsh/events.js';

test('parses heartbeat, split UTF-8 and CRLF; discards an incomplete final event', async () => {
  const bytes = new TextEncoder().encode(': beat\r\nid: a\r\nevent: qi.dsh.event\r\ndata: 小七\r\ndata: two\r\n\r\nid: b\ndata: incomplete');
  const body = new ReadableStream({ start(c) {
    for (const byte of bytes) c.enqueue(Uint8Array.of(byte));
    c.close();
  } });
  const frames = [];
  for await (const frame of readFrames(body, 45000, () => {})) frames.push(frame);
  assert.deepEqual(frames, [{ id: 'a', type: 'qi.dsh.event', data: '小七\ntwo' }]);
});

test('records unique events and announces only eligible events of the verified binding', async () => {
  const stop = new AbortController();
  function frame(id, changes) {
    const data = { event_id: id, type: 'task.progress', session_id: 's', summary: '进度', level: 'L1',
      notify: false, is_current_binding_at_event: true, binding_version_at_event: 4, ...changes };
    return 'event: qi.dsh.event\nid: ' + id + '\ndata: ' + JSON.stringify(data) + '\n\n';
  }
  const stream = frame('1', {}) + frame('2', { level: 'L2', session_id: 'old' }) +
    frame('3', { type: 'task.completed' }) + frame('3', { type: 'task.completed' }) +
    frame('4', { level: 'L0' });
  const success = data => ({ send: async () => ({ kind: 'success', data }) });
  const recorded = [], spoken = [], cursors = [];
  await consumeDshEvents({
    sync: () => success({}),
    openEvents: async cursor => { cursors.push(cursor); return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }); },
    getBinding: () => success({ bound: true, session_id: 's', binding_version: 4 })
  }, {
    applySnapshot: async () => 'start', recordEvent: async e => { recorded.push(e.event_id); },
    voiceEpoch: () => 7, report: async (...args) => { spoken.push(args.slice(1, 4)); },
    checkpoint: async id => { if (id === '4') stop.abort(); }
  }, stop.signal);
  assert.deepEqual(cursors, ['start']);
  assert.deepEqual(recorded, ['1', '2', '3', '4']);
  assert.deepEqual(spoken, [['3', 'completed', 7]]);
});

test('expired saved cursor is replaced by the applied snapshot cursor', async () => {
  const stop = new AbortController(), cursors = [];
  let syncs = 0;
  await consumeDshEvents({
    sync: () => ({ send: async () => ({ kind: 'success', data: ++syncs }) }),
    openEvents: async cursor => {
      cursors.push(cursor);
      if (cursors.length === 2) stop.abort();
      const message = 'id: reset\nevent: qi.dsh.event\ndata: {"event_id":"reset","type":"stream.resync_required"}\n\n';
      return new Response(message, { headers: { 'Content-Type': 'text/event-stream' } });
    }
  }, { applySnapshot: async data => 'snapshot-' + data }, stop.signal, 'saved');
  assert.deepEqual(cursors, ['saved', 'snapshot-2']);
  assert.equal(syncs, 2);
});
