import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { PlaybackSynchronizer } from '../dist/moss/playback.js';

export function openAudio(voice, failed, { onPlaybackReceipt } = {}) {
  const worker = spawn(process.env.QI_AUDIO_PYTHON || 'python', [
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
  const sync = new PlaybackSynchronizer(receipt => {
    voice.sendPlaybackReceipt(receipt, epoch);
    onPlaybackReceipt?.(receipt, epoch);
    if (receipt.action === 'playback.completed') send({ kind: 'done', run: receipt.run_id });
  }, run => {
    stops.set(run.run_id, run);
    send({ kind: 'stop', run: run.run_id });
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
  return {
    ready, close,
    microphone(enabled) {
      epoch = voice.epoch;
      voice.setMicrophone(enabled);
      mic = enabled;
      send({ kind: 'mic', enabled });
    },
    event(event, generation) { epoch = generation; sync.accept(event); },
    audio(context, pcm, generation) {
      epoch = generation;
      const ticket = sync.enqueue(context, pcm);
      if (!ticket) return;
      tickets.set(++serial, ticket);
      send({ kind: 'audio', run: context.run_id, ticket: serial, samples: Buffer.from(pcm).toString('base64') });
    }
  };
}
