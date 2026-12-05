import type { createDshClient } from './client.js';
import { record } from './responses.js';
import { InvalidEventStream, readFrames, type EventFrame } from './sse.js';

type Client = ReturnType<typeof createDshClient>;
type CommentaryStatus = 'in_progress' | 'completed' | 'failed';
type EventRecord = Readonly<Record<string, unknown>>;
export type EventConsumer = {
  // The host maps the plugin's snapshot cursor field at integration time.
  applySnapshot(data: unknown): Promise<string | null>;
  checkpoint?(cursor: string): Promise<void>;
  onRecovery?(reason: 'snapshot' | 'reconnect'): void;
} & ({
  enqueueEvent(event: EventRecord, speak: boolean, status: CommentaryStatus): Promise<void>;
} | {
  recordEvent(event: EventRecord): Promise<void>;
  voiceEpoch(): number | undefined;
  report(summary: string, eventId: string, status: CommentaryStatus, epoch: number, signal: AbortSignal): Promise<void>;
});
const mandatory = new Set(['task.needs_user', 'task.completed', 'task.failed', 'task.cancelled']);
function parse(frame: EventFrame) {
  let data: unknown;
  try { data = JSON.parse(frame.data); } catch { throw new InvalidEventStream('Invalid event JSON'); }
  if (!record(data) || !frame.id || /[^\x21-\x7e]/.test(frame.id) ||
      data.event_id !== frame.id || typeof data.type !== 'string') throw new InvalidEventStream('Invalid event identity');
  if (data.type === 'stream.resync_required') return { resync: true } as const;
  if (frame.type !== 'qi.dsh.event' || typeof data.session_id !== 'string' || !data.session_id ||
      typeof data.notify !== 'boolean' || typeof data.is_current_binding_at_event !== 'boolean' ||
      !Number.isSafeInteger(data.binding_version_at_event) ||
      ![null, 'L0', 'L1', 'L2'].some(level => level === data.level) || typeof data.summary !== 'string') {
    throw new InvalidEventStream('Invalid DSH event');
  }
  const speak = data.is_current_binding_at_event && (mandatory.has(data.type) || data.level === 'L2' ||
    (data.level === 'L1' && data.notify));
  if (speak && (!data.summary.trim() || Array.from(data.summary).length > 2000)) throw new InvalidEventStream('Invalid summary');
  const status: CommentaryStatus = data.type === 'task.failed' ? 'failed' :
    data.type === 'task.completed' || data.type === 'task.cancelled' ? 'completed' : 'in_progress';
  return { resync: false, data, speak, summary: data.summary, status, session: data.session_id, version: data.binding_version_at_event } as const;
}

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}

export async function consumeDshEvents(client: Client, host: EventConsumer, signal: AbortSignal, resumeAfter?: string) {
  let cursor = resumeAfter;
  let synchronize = true;
  let useSavedCursor = resumeAfter !== undefined;
  let delay = 500;
  const seen = new Set<string>();
  while (!signal.aborted) {
    const connection = new AbortController();
    const active = AbortSignal.any([signal, connection.signal]);
    try {
      if (synchronize) {
        const snapshot = await client.sync().send(active);
        if (snapshot.kind !== 'success') throw new Error('Snapshot unavailable');
        const latest = await host.applySnapshot(snapshot.data);
        if (latest !== null && (!latest || /[^\x21-\x7e]/.test(latest))) throw new Error('Invalid snapshot cursor');
        if (!useSavedCursor) cursor = latest ?? undefined;
        useSavedCursor = false;
        synchronize = false;
      }
      active.throwIfAborted();
      const timeout = setTimeout(() => connection.abort(), 45000);
      let response;
      try { response = await client.openEvents(cursor, active); } finally { clearTimeout(timeout); }
      if (response.status !== 200 || !response.body ||
          response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'text/event-stream') {
        throw new Error('DSH event stream unavailable');
      }
      for await (const frame of readFrames(response.body, 45000, () => connection.abort())) {
        active.throwIfAborted();
        const event = parse(frame);
        if (event.resync) throw new InvalidEventStream('Event cursor expired');
        if (seen.has(frame.id) || cursor === frame.id) continue;
        if ('enqueueEvent' in host) await host.enqueueEvent(event.data, event.speak, event.status);
        else await host.recordEvent(event.data);
        if (!('enqueueEvent' in host) && event.speak) {
          const epoch = host.voiceEpoch();
          const binding = await client.getBinding().send(active);
          if (binding.kind !== 'success' || !record(binding.data)) throw new Error('Binding unavailable');
          if (binding.data.bound === true && binding.data.session_id === event.session &&
              binding.data.binding_version === event.version) {
            if (epoch === undefined || host.voiceEpoch() !== epoch) throw new Error('Voice unavailable');
            active.throwIfAborted();
            await host.report(event.summary, frame.id, event.status, epoch, active);
          }
        }
        await host.checkpoint?.(frame.id);
        cursor = frame.id;
        seen.add(frame.id);
        if (seen.size > 10000) seen.delete(seen.values().next().value!);
        delay = 500;
      }
    } catch (error) {
      if (error instanceof InvalidEventStream) synchronize = true;
    } finally { connection.abort(); }
    if (!signal.aborted) {
      host.onRecovery?.(synchronize ? 'snapshot' : 'reconnect');
      await pause(delay, signal);
      delay = Math.min(delay * 2, 15000);
    }
  }
}
