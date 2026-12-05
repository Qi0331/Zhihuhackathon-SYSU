export class InvalidEventStream extends Error {}

export interface EventFrame { id: string; type: string; data: string }

// A partial final frame is deliberately left uncommitted and replayed on reconnect.
export async function* readFrames(body: ReadableStream<Uint8Array>, idleMs: number, abort: () => void) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '', skipLF = false, id = '', type = '', size = 0;
  let data: string[] = [];
  const maxChars = 256 * 1024;
  try {
    while (true) {
      const timer = setTimeout(abort, idleMs);
      let packet;
      try { packet = await reader.read(); } finally { clearTimeout(timer); }
      if (packet.done) return;
      let chunk: string;
      try { chunk = decoder.decode(packet.value, { stream: true }); }
      catch { throw new InvalidEventStream('Invalid SSE encoding'); }
      const lines = /[\r\n]/g;
      let start = 0;
      for (const match of chunk.matchAll(lines)) {
        const index = match.index!;
        if (skipLF && index === start && match[0] === '\n') {
          skipLF = false; start = index + 1; continue;
        }
        const line = pending + chunk.slice(start, index);
        start = index + 1;
        pending = '';
        skipLF = match[0] === '\r';
        if (line.length > maxChars) throw new InvalidEventStream('Oversized SSE line');
        if (line === '') {
          if (data.length) yield { id, type, data: data.join('\n') };
          id = ''; type = ''; size = 0; data = [];
        } else if (!line.startsWith(':')) {
          size += line.length + 1;
          if (size > maxChars) throw new InvalidEventStream('Oversized SSE frame');
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
          if (field === 'data') data.push(value);
          if (field === 'id') id = value;
          if (field === 'event') type = value;
        }
      }
      if (start < chunk.length) { skipLF = false; pending += chunk.slice(start); }
      if (pending.length > maxChars) throw new InvalidEventStream('Oversized SSE line');
    }
  } finally {
    abort();
    reader.releaseLock();
  }
}
