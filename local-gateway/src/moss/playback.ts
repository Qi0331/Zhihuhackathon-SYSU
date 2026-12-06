import { PCM, type ServerEvent } from './protocol.js';
import type { AudioContext } from './client.js';

export type RunId = Readonly<Omit<AudioContext, 'chunk_id'>>;
export type ChunkTicket = Readonly<AudioContext & { samples: number }>;
export type PlaybackReceipt =
  | (AudioContext & { action: 'playback.chunk.completed' })
  | (RunId & { action: 'playback.completed' })
  | (RunId & { action: 'playback.stopped'; played_audio_ms: number });
type Run = { id: RunId; phase: 'receiving' | 'draining' | 'stopping' | 'completed' | 'stopped'; queue: ChunkTicket[]; seen: Set<string> };

// One instance per connection. Tickets are opaque by identity, never device wire IDs.
// The owner must synchronously request player stop on onStop, flush all playback on
// connection close/failure, and report actual playback in FIFO order for each run.
export class PlaybackSynchronizer {
  private runs = new Map<string, Run>();
  private closed = false;
  constructor(private readonly onReceipt: (receipt: PlaybackReceipt) => void,
              private readonly onStop: (run: RunId) => void) {}

  private getRun(id: RunId): Run {
    // A passive report may have no user turn yet. Keep the server's empty ID.
    if (!id.run_id || typeof id.turn_id !== 'string') throw new Error('Invalid playback run');
    let run = this.runs.get(id.run_id);
    if (run) {
      if (run.id.turn_id !== id.turn_id) throw new Error('Playback turn mismatch');
      return run;
    }
    // Keep terminal IDs until close to reject delayed frames; cap metadata growth.
    if (this.runs.size >= 4096) throw new Error('Playback run limit');
    run = { id: Object.freeze({ run_id: id.run_id, turn_id: id.turn_id }), phase: 'receiving', queue: [], seen: new Set() };
    this.runs.set(id.run_id, run);
    return run;
  }
  private terminal(run: Run) { return run.phase === 'completed' || run.phase === 'stopped'; }
  private completeIfDrained(run: Run) {
    if (run.phase !== 'draining' || run.queue.length) return;
    run.phase = 'completed';
    run.seen.clear();
    this.onReceipt({ action: 'playback.completed', ...run.id });
  }
  // Pass only PCM paired by MossClient. Undefined means discard; never enqueue it.
  enqueue(context: AudioContext, pcm: Uint8Array): ChunkTicket | undefined {
    if (this.closed) return;
    const run = this.getRun(context);
    if (this.terminal(run) || run.phase === 'stopping') return;
    if (run.phase !== 'receiving') throw new Error('Audio after done');
    if (typeof context.chunk_id !== 'string' || !pcm.byteLength || pcm.byteLength % PCM.bytesPerSample) throw new Error('Invalid playback chunk');
    // Passive speech uses an empty chunk_id on multiple PCM frames. Each frame
    // still gets its own local ticket and receipt; an empty ID is not a dedupe key.
    if (context.chunk_id && run.seen.has(context.chunk_id)) throw new Error('Duplicate playback chunk');
    if (run.seen.size >= 65536 || run.queue.length >= 1024) throw new Error('Playback chunk limit');
    const ticket = Object.freeze({ ...context, samples: pcm.byteLength / PCM.bytesPerSample });
    if (ticket.chunk_id) run.seen.add(ticket.chunk_id);
    run.queue.push(ticket);
    return ticket;
  }
  accept(event: ServerEvent): void {
    if (this.closed || !['response.audio.started', 'response.audio.done', 'response.audio.stop'].includes(event.action)) return;
    const { run_id, turn_id } = event.data ?? {};
    if (typeof run_id !== 'string' || typeof turn_id !== 'string') throw new Error('Missing playback identifiers');
    const run = this.getRun({ run_id, turn_id });
    if (this.terminal(run) || run.phase === 'stopping') return;
    if (event.action === 'response.audio.done') {
      run.phase = 'draining';
      this.completeIfDrained(run);
    } else if (event.action === 'response.audio.stop') {
      run.phase = 'stopping';
      this.onStop(run.id);
    }
  }
  // Report only when the entire ticket has actually played, not when queued to DMA.
  played(ticket: ChunkTicket): void {
    const run = this.runs.get(ticket.run_id);
    if (!run || this.terminal(run) || !run.queue.includes(ticket)) return;
    if (run.queue[0] !== ticket) throw new Error('Playback completion out of order');
    run.queue.shift();
    const { run_id, turn_id, chunk_id } = ticket;
    this.onReceipt({ action: 'playback.chunk.completed', run_id, turn_id, chunk_id });
    this.completeIfDrained(run);
  }
  // After physical stop: report all fully played tickets first, then the remaining head.
  stopped(id: RunId, head: ChunkTicket | undefined, playedSamples: number): void {
    const run = this.runs.get(id.run_id);
    if (!run || run.id !== id || run.phase !== 'stopping') return;
    if (head !== run.queue[0] || !Number.isSafeInteger(playedSamples) || playedSamples < 0 ||
        (head ? playedSamples >= head.samples : playedSamples !== 0)) throw new Error('Invalid stop progress');
    run.phase = 'stopped';
    run.queue = [];
    run.seen.clear();
    this.onReceipt({ action: 'playback.stopped', ...run.id, played_audio_ms: playedSamples * 1000 / PCM.outputHz });
  }
  close(): void { this.closed = true; this.runs.clear(); }
}
