import { randomUUID } from 'node:crypto';

export function formatSseFrame(event) {
  const payload = JSON.stringify(event);
  return `id: ${event.event_id}\nevent: qi.dsh.event\ndata: ${payload}\n\n`;
}

export function createSseHub(store, options) {
  const clients = new Set();

  function removeClient(client) {
    if (!clients.has(client)) return;
    clients.delete(client);
    clearInterval(client.timer);
    if (!client.res.writableEnded) {
      try {
        client.res.end();
      } catch {
        // Ignore already-closed socket errors.
      }
    }
  }

  function safeWrite(client, text) {
    if (client.res.writableEnded || client.res.destroyed) {
      removeClient(client);
      return false;
    }
    try {
      client.res.write(text);
      return true;
    } catch {
      removeClient(client);
      return false;
    }
  }

  function handleStream(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    const intervalMs = options.heartbeatIntervalMs;
    const client = {
      res,
      timer: null,
    };
    clients.add(client);

    const onClose = () => removeClient(client);
    res.once('close', onClose);
    res.once('error', onClose);

    if (!safeWrite(client, ': connected\n\n')) return;

    const lastEventId = typeof req.headers?.['last-event-id'] === 'string'
      ? req.headers['last-event-id'].trim()
      : '';

    if (lastEventId) {
      const replay = store.replayAfter(lastEventId);
      if (replay.status === 'resync_required') {
        const resyncId = `resync-${randomUUID()}`;
        const binding = store.getBinding();
        const frame = formatSseFrame({
          event_id: resyncId,
          type: 'stream.resync_required',
          occurred_at: new Date().toISOString(),
          session_id: binding.session_id,
          task_id: null,
          level: null,
          notify: false,
          summary: '事件游标超出可恢复范围，请调用 /sync 重新同步',
          is_current_binding_at_event: binding.bound,
          binding_version_at_event: binding.binding_version,
        });
        safeWrite(client, frame);
      } else {
        for (const ev of replay.events) {
          if (!safeWrite(client, formatSseFrame(ev))) return;
        }
      }
    }

    client.timer = setInterval(() => {
      safeWrite(client, ': heartbeat\n\n');
    }, intervalMs);
    client.timer.unref?.();
  }

  function publish(eventInput) {
    const saved = store.appendEvent(eventInput, {
      retentionHours: options.eventRetentionHours,
      minCapacity: options.eventMinCapacity,
    });
    const frame = formatSseFrame(saved);
    for (const client of [...clients]) {
      safeWrite(client, frame);
    }
    return saved;
  }

  function clientCount() {
    return clients.size;
  }

  function dispose() {
    for (const client of [...clients]) {
      removeClient(client);
    }
  }

  return {
    handleStream,
    publish,
    clientCount,
    dispose,
  };
}
