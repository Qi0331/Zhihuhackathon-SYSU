export const DEFAULT_MODEL = 'moss-live-1.0';
export const PCM = { inputHz: 16000, outputHz: 48000, channels: 1, bytesPerSample: 2 } as const;
export type Fields = Record<string, unknown>;
export type ServerEvent = { action: string; data?: Fields };
export type AttachOptions = { sessionId?: string; delegation?: 'none' | 'client' };

function object(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Invalid ${field}`);
  return value;
}

export function mossUrl(model = DEFAULT_MODEL, user?: string): string {
  const url = new URL('wss://api.mosi.cn/v1/realtime');
  url.searchParams.set('model', requiredString(model, 'model'));
  if (user !== undefined) url.searchParams.set('user', requiredString(user, 'user'));
  return url.toString();
}

// Caller supplies local environment values; never log this returned object.
export function mossConfig(env: Record<string, string | undefined>) {
  const apiKey = requiredString(env.MOSS_API_KEY, 'MOSS_API_KEY').trim();
  if (/\s/.test(apiKey)) throw new Error('Invalid MOSS_API_KEY');
  return { url: mossUrl(env.MOSS_MODEL?.trim() || DEFAULT_MODEL, env.MOSS_USER), headers: { Authorization: `Bearer ${apiKey}` } };
}

export function attachSession(options: AttachOptions = {}): Fields {
  return {
    action: 'attach_session',
    session_id: options.sessionId === undefined ? null : requiredString(options.sessionId, 'session_id'),
    memory_scope: 'session',
    delegation: { type: options.delegation ?? 'none' }
  };
}

export function parseServerEvent(text: string): ServerEvent {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error('Invalid MOSS JSON'); }
  if (!object(value)) throw new Error('Invalid MOSS event');
  const action = requiredString(value.action, 'action');
  if (value.data === undefined) return { action };
  if (!object(value.data)) throw new Error('Invalid MOSS event data');
  return { action, data: value.data };
}

export function readAttached(event: ServerEvent) {
  if (event.action !== 'session_attached') throw new Error('Expected session_attached');
  const sessionId = requiredString(event.data?.session_id, 'session_id');
  const memoryScope = event.data?.memory_scope;
  const delegation = event.data?.delegation;
  if (memoryScope !== 'session' && memoryScope !== 'user') throw new Error('Invalid memory_scope');
  if (delegation !== 'none' && delegation !== 'client' && delegation !== 'server') throw new Error('Invalid delegation');
  return { sessionId, memoryScope, delegation };
}

export function readAudioContext(event: ServerEvent) {
  if (event.action !== 'response.audio.context') throw new Error('Expected response.audio.context');
  // Unsolicited commentary can have empty turn/chunk IDs; preserve server values.
  if (typeof event.data?.turn_id !== 'string') throw new Error('Invalid turn_id');
  if (typeof event.data?.chunk_id !== 'string') throw new Error('Invalid chunk_id');
  return {
    run_id: requiredString(event.data?.run_id, 'run_id'),
    turn_id: event.data.turn_id,
    chunk_id: event.data.chunk_id
  };
}
