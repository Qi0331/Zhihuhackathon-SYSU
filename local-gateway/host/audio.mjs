import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { PlaybackSynchronizer } from '../dist/moss/playback.js';

export function openAudio(voice, failed, startWorker = spawn) {
  const worker = startWorker(process.env.QI_AUDIO_PYTHON || 'python', [
    '-u', fileURLToPath(new URL('./audio.py', import.meta.url))
  ], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  let closed = false, serial = 0, epoch, mic = false;
  let accept, reject;
  const ready = new Promise((resolve, fail) => { accept = resolve; reject = fail; });
  const tickets = new Map(), stops = new Map();
  function send(message) {
    if (closed || worker.stdin.destroyed || worker.stdin.writableLength > 8 * 1024 * 1024) throw new Error('Audio unavailable');
    worker.stdin.write(JSON.stringify(message) + '\n');
  }
  // Hold the next run until the worker confirms the previous DAC stream has stopped.
  let playing;
  const held = new Map(), turns = new Map();
  function release(run) {
    held.delete(run);
    turns.delete(run);
    if (playing !== run) return;
    playing = undefined;
    const next = held.keys().next().value;
    if (next !== undefined) {
      playing = next;
      for (const chunk of held.get(next)) send(chunk);
      held.delete(next);
    }
  }
  const sync = new PlaybackSynchronizer(receipt => {
    voice.sendPlaybackReceipt(receipt, epoch);
    if (receipt.action === 'playback.completed') send({ kind: 'done', run: receipt.run_id });
    if (receipt.action !== 'playback.chunk.completed') release(receipt.run_id);
    device.onReceipt?.(receipt);
  }, run => {
    stops.set(run.run_id, run);
    const queued = held.get(run.run_id);
    if (queued) {
      const first = tickets.get(queued[0].ticket);
      held.delete(run.run_id);
      sync.stopped(run, first, 0);
      stops.delete(run.run_id);
      for (const chunk of queued) tickets.delete(chunk.ticket);
    } else send({ kind: 'stop', run: run.run_id });
  });
  function close() {
    if (closed) return;
    closed = true;
    reject(new Error('Desktop audio unavailable'));
    sync.close();
    worker.kill();
  }
  function fail() {
    if (closed) return;
    close();
    failed();
  }
  worker.on('error', fail).on('exit', fail);
  worker.stdin.on('error', fail);
  createInterface({ input: worker.stdout }).on('line', line => {
    if (closed) return;
    try {
      const m = JSON.parse(line);
      if (m.kind === 'ready') accept();
      if (m.kind === 'mic' && mic && epoch !== undefined && epoch === voice.epoch) {
        voice.sendAudio(Buffer.from(m.samples, 'base64'), epoch);
      }
      if (m.kind === 'played') {
        const ticket = tickets.get(m.ticket);
        if (!ticket) throw new Error('Unknown audio ticket');
        sync.played(ticket);
        tickets.delete(m.ticket);
      }
      if (m.kind === 'stopped') {
        const run = stops.get(m.run);
        if (!run) throw new Error('Unknown stop');
        sync.stopped(run, tickets.get(m.ticket), m.samples);
        stops.delete(m.run);
        for (const [id, ticket] of tickets) if (ticket.run_id === m.run) tickets.delete(id);
      }
    } catch { fail(); }
  });
  const device = {
    ready, close,
    stop(run_id) {
      const turn_id = turns.get(run_id);
      if (turn_id) sync.accept({ action: 'response.audio.stop', data: { run_id, turn_id } });
    },
    microphone(enabled) {
      epoch = voice.epoch;
      voice.setMicrophone(enabled);
      mic = enabled;
      send({ kind: 'mic', enabled });
    },
    event(event, generation) {
      epoch = generation;
      if (event.action === 'response.audio.started') turns.set(event.data.run_id, event.data.turn_id);
      sync.accept(event);
    },
    audio(context, pcm, generation) {
      epoch = generation;
      const ticket = sync.enqueue(context, pcm);
      if (!ticket) return;
      turns.set(context.run_id, context.turn_id);
      tickets.set(++serial, ticket);
      const chunk = { kind: 'audio', run: context.run_id, ticket: serial, samples: Buffer.from(pcm).toString('base64') };
      playing ??= chunk.run;
      if (playing === chunk.run) send(chunk);
      else {
        if (!held.has(chunk.run)) held.set(chunk.run, []);
        held.get(chunk.run).push(chunk);
      }
    }
  };
  return device;
}
