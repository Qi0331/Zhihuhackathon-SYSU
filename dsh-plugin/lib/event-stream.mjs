import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { ApiError } from './protocol.mjs';

const frame = (event) => `id: ${event.event_id}\nevent: qi.dsh.event\ndata: ${JSON.stringify(event)}\n\n`;

export function eventStreams(store, { maxClients = 4, heartbeatMs = 15000, drainMs = 15000, maxBuffer = 1024 * 1024 } = {}) {
  const clients = new Set();
  const unsubscribe = store.subscribe(() => {
    for (const client of clients) client.pump();
  });

  return {
    open(res, lastEventId) {
      if (clients.size >= maxClients) throw new ApiError('DSH_UNAVAILABLE');
      let cursor = store.resume(lastEventId);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.flushHeaders();
      function resync() {
        res.end(frame({ event_id: `resync-${randomUUID()}`, type: 'stream.resync_required' }));
      }
      if (cursor === null) return resync();

      let writing = false;
      const abort = new AbortController();
      function close() {
        abort.abort();
        clearInterval(heartbeat);
        clients.delete(client);
      }
      const client = {
        pump() {
          if (writing || abort.signal.aborted) return;
          writing = true;
          void (async () => {
            try {
              while (!abort.signal.aborted) {
                const batch = store.readEvents(cursor, 64);
                if (batch === null) { resync(); return; }
                if (!batch.length) return;
                for (const { seq, ...event } of batch) {
                  if (abort.signal.aborted) return;
                  const writable = res.write(frame(event));
                  if (res.writableLength > maxBuffer) { res.destroy(); return; }
                  if (!writable) await once(res, 'drain', { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(drainMs)]) });
                  cursor = seq;
                }
              }
            } catch {
              res.destroy();
            } finally {
              writing = false;
            }
          })();
        },
        stop() { close(); res.destroy(); },
      };
      const heartbeat = setInterval(() => {
        if (!writing && !abort.signal.aborted) {
          try {
            if (!res.write(': heartbeat\n\n')) res.destroy();
          } catch { res.destroy(); }
        }
      }, heartbeatMs);
      heartbeat.unref();
      res.once('close', close);
      clients.add(client);
      client.pump();
    },
    close() {
      unsubscribe();
      for (const client of clients) client.stop();
    },
  };
}
