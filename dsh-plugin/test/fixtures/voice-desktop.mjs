import { channel } from 'node:diagnostics_channel';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { MossClient, nodeSocket } from '../../../local-gateway/dist/moss/client.js';
import { PlaybackSynchronizer } from '../../../local-gateway/dist/moss/playback.js';

class Fixture extends EventTarget {
  readyState = 1;
  constructor(receiptOnly) {
    super();
    this.receiptOnly = receiptOnly;
    queueMicrotask(() => this.dispatchEvent(new Event('open')));
  }
  close() { this.readyState = 3; }
  emit(action, data) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ action, data }) }));
  }
  send(raw) {
    const event = JSON.parse(raw);
    if (event.action === 'attach_session') {
      this.emit('session_attached', { session_id: 'fixture', delegation: 'none', memory_scope: 'session' });
    } else if (event.action === 'session.update') this.emit('session.updated', { error: '' });
    else if (event.action === 'session.commentary.append' || event.action === 'response.create') {
      const direct = event.action === 'response.create';
      const text = direct ? event.response.speech : event.content;
      if (text !== this.sample.text || (direct ? event.response.interrupt !== false : event.status !== this.sample.status))
        throw Error('Fixture mismatch');
      const ids = { run_id: this.sample.id, turn_id: 'turn' };
      this.emit(direct ? 'response.created' : 'session.commentary.appended', { ...ids, client_event_id: event.event_id });
      if (this.receiptOnly) return;
      this.emit('response.audio.started', ids);
      this.emit('output.transcript.done', { ...ids, text });
      this.emit('response.audio.context', { ...ids, chunk_id: 'one' });
      this.dispatchEvent(new MessageEvent('message', { data: Uint8Array.from(this.pcm).buffer }));
      this.emit('response.audio.done', ids);
    }
  }
}

// One outstanding report per connection. Stop on an ambiguous run or a missing
// response, so delayed audio cannot be credited to the next sample.
export async function desktop(samples, { env, offlinePcm, mode = 'commentary', receiptOnly = false, timeout = 15000 }, save) {
  const seen = new Set();
  let row, done, chunks, sentAt, identity, transcript, failure, http;
  const headers = channel('undici:request:headers');
  const status = ({ request, response }) => {
    if (['https://api.mosi.cn', 'wss://api.mosi.cn'].includes(request.origin)) http = response.statusCode;
  };
  const fail = reason => { failure ??= reason; done.resolve(); };
  const match = data => {
    if (!data?.run_id || !data?.turn_id) return false;
    const key = JSON.stringify([data.run_id, data.turn_id]);
    if (seen.has(key)) return false;
    identity ??= key;
    return identity === key;
  };
  let fixture;
  const playback = new PlaybackSynchronizer(receipt => {
    client.sendPlaybackReceipt(receipt);
    if (receipt.action === 'playback.completed') {
      row.simulatedReceipt = true;
      done.resolve();
    }
  }, () => fail('interrupted'));
  const client = new MossClient({
    reportMode: mode,
    configuration: { instructions: '用简短自然的中文回答。' },
    onEnd: () => fail('closed'),
    onEvent(event) {
      const { action, data } = event;
      if (action === 'error' || action === 'session.closing') return fail('rejected');
      if (mode === 'speech' && action === 'response.created' && !match(data)) return fail('unrelated_audio');
      if (action === 'response.interrupted') return fail('interrupted');
      if (action === 'output.transcript.done' && match(data) && typeof data.text === 'string') transcript = data.text;
      if (action.startsWith('response.audio.') && (!sentAt || !match(data))) return fail('unrelated_audio');
      playback.accept(event);
    },
    onAudio(context, bytes) {
      if (!sentAt || !match(context)) return fail('unrelated_audio');
      row.firstAudioMs ??= performance.now() - sentAt;
      chunks.push(Buffer.from(bytes));
      const ticket = playback.enqueue(context, bytes);
      if (ticket) playback.played(ticket);
    },
  }, (url, auth) => {
    const socket = env ? nodeSocket(url, auth) : (fixture = new Fixture(receiptOnly));
    socket.addEventListener('open', () => { row.stage = 'session'; });
    return socket;
  });
  if (env) headers.subscribe(status);
  try {
    for (const sample of samples) {
      row = { id: sample.id, stage: 'handshake', accepted: false, transcript: null, firstAudioMs: null,
        audioMs: null, simulatedReceipt: false, sent: null };
      done = Promise.withResolvers();
      chunks = [];
      sentAt = identity = transcript = undefined;
      try {
        if (client.state === 'idle') await client.connect(env ?? { MOSS_API_KEY: 'offline' });
        if (fixture) Object.assign(fixture, { sample, pcm: offlinePcm(sample.id) });
        row.stage = 'report';
        sentAt = performance.now();
        await client.report(sample.text, randomUUID(), sample.status, AbortSignal.timeout(timeout));
        row.sent = sample.text;
        row.accepted = true;
        row.stage = 'audio';
        const timer = setTimeout(done.resolve, timeout);
        try { await done.promise; } finally { clearTimeout(timer); }
        if (env && row.simulatedReceipt) await wait(500);
        if (failure || !row.simulatedReceipt || !chunks.length) row.error = failure ?? 'no_complete_audio';
        else {
          seen.add(identity);
          row.stage = 'complete';
          row.transcript = transcript ?? null;
          row.audioMs = chunks.reduce((n, b) => n + b.length, 0) / 96;
        }
      } catch {
        row.error = http >= 400 ? 'http_' + http : failure ?? 'transport_or_timeout';
      }
      row.http = http;
      save(row, Buffer.concat(chunks));
      if (row.error) break;
    }
  } finally {
    if (env) headers.unsubscribe(status);
    playback.close();
    client.close();
    await client.waitForTransportClosed(3000);
  }
}
