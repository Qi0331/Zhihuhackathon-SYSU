import * as responseShape from './responses.js';

type Fields = Record<string, unknown>;
type Version = { expected_binding_version: number };
type Workspace = { workspace_id?: string; cwd?: never } | { cwd: string; workspace_id?: never };
export type CreateSession = Workspace & (
  { bind_after_create?: true } & Version | { bind_after_create: false; expected_binding_version?: number }
);
export type QuestionAnswer = { id: string; selected: string[]; custom?: string };
export type InteractionResponse = Version & (
  { kind: 'question'; answers: QuestionAnswer[] } |
  { kind: 'approval'; decision: 'allow_once' | 'deny' }
);
export type TaskStatus = 'accepted' | 'queued' | 'running' | 'waiting_user' | 'completed' |
  'failed' | 'cancel_requested' | 'cancelled' | 'unknown';
type Mode = 'brief' | 'detailed';
const pluginCodes = new Set([
  'INVALID_ARGUMENT', 'AUTH_REQUIRED', 'LOCAL_ONLY', 'NO_BOUND_SESSION', 'SESSION_NOT_FOUND',
  'TASK_NOT_FOUND', 'BINDING_VERSION_CONFLICT', 'TASK_NOT_IN_CURRENT_SESSION', 'IDEMPOTENCY_CONFLICT',
  'TASK_TERMINAL', 'STEER_UNSAFE', 'CANCEL_UNSAFE', 'CAPABILITY_UNAVAILABLE', 'DSH_UNAVAILABLE', 'INTERNAL_ERROR',
  'INTERACTION_NOT_FOUND', 'INTERACTION_STALE', 'INTERACTION_BUSY', 'INTERACTION_UNAVAILABLE'
]);

function segment(id: string) {
  if (!id || id === '.' || id === '..') throw new Error('Invalid DSH identifier');
  return encodeURIComponent(id);
}

function query(params: Record<string, string | number | undefined>) {
  const values = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) values.set(key, String(value));
  }
  return values.size ? '?' + values : '';
}

export type DshResult =
  | { kind: 'success'; request_id: string; status: number; data: unknown }
  | { kind: 'plugin'; request_id: string; status: number; code: string; message: string; retryable: boolean }
  | { kind: 'network' | 'protocol' | 'timeout' | 'aborted'; request_id: string; status?: number };

export interface DshOperation {
  readonly idempotencyKey?: string;
  send(signal?: AbortSignal): Promise<DshResult>;
}

export function createDshClient(env: Record<string, string | undefined>, transport = fetch, timeoutMs = 10000) {
  // Require a literal loopback origin; reject DNS and URL parser normalization.
  const endpoint = env.QI_DSH_ORIGIN ?? '';
  if (!/^https?:\/\/(?:127(?:\.(?:0|[1-9]\d{0,2})){3}|\[::1\])(?::\d+)?\/?$/.test(endpoint) ||
      /\s/.test(endpoint)) throw new Error('Invalid DSH loopback origin');
  let origin: string;
  try { origin = new URL(endpoint).origin; } catch { throw new Error('Invalid DSH loopback origin'); }
  const token = env.QI_DSH_API_TOKEN;
  if (!token || /[^!-~]/.test(token) || token === env.MOSS_API_KEY) throw new Error('Invalid DSH token');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
    throw new Error('Invalid DSH timeout');
  }

  function prepare(method: string, path: string, body?: Fields, valid: (data: unknown) => boolean = responseShape.record): DshOperation {
    const payload = JSON.stringify(body);
    const idempotencyKey = body === undefined ? undefined : crypto.randomUUID();
    return Object.freeze({
      idempotencyKey,
      async send(signal?: AbortSignal): Promise<DshResult> {
        const request_id = crypto.randomUUID();
        const headers: Record<string, string> = {
          Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'X-Request-ID': request_id
        };
        if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
        const deadline = AbortSignal.timeout(timeoutMs);
        const combined = signal ? AbortSignal.any([deadline, signal]) : deadline;
        let status: number | undefined;
        try {
          const response = await transport(origin + '/api/qi/v1/dsh' + path, {
            method, headers, body: payload, redirect: 'error', credentials: 'omit', signal: combined
          });
          status = response.status;
          const raw = await response.text();
          let envelope: unknown;
          try { envelope = JSON.parse(raw); } catch { return { kind: 'protocol', request_id, status }; }
          if (!responseShape.record(envelope) || envelope.request_id !== request_id) return { kind: 'protocol', request_id, status };
          if (response.ok && 'data' in envelope && valid(envelope.data) && !('error' in envelope)) {
            return { kind: 'success', request_id, status, data: envelope.data };
          }
          const error = envelope.error;
          if (!response.ok && !('data' in envelope) && responseShape.record(error) &&
              typeof error.code === 'string' && typeof error.message === 'string' && typeof error.retryable === 'boolean') {
            // The peer's free text may include local paths, credentials or exception details.
            const code = pluginCodes.has(error.code)
              ? error.code : 'UNRECOGNIZED_ERROR';
            return { kind: 'plugin', request_id, status, code, message: 'DSH request rejected', retryable: error.retryable };
          }
          return { kind: 'protocol', request_id, status };
        } catch {
          const kind = deadline.aborted ? 'timeout' : signal?.aborted ? 'aborted' : 'network';
          return { kind, request_id, status };
        }
      }
    });
  }

  return {
    openEvents: (cursor: string | undefined, signal: AbortSignal) => {
      const headers: Record<string, string> = { Accept: 'text/event-stream', Authorization: 'Bearer ' + token };
      if (cursor !== undefined) headers['Last-Event-ID'] = cursor;
      return transport(origin + '/api/qi/v1/dsh/events', {
        headers, signal, redirect: 'error', credentials: 'omit', cache: 'no-store'
      });
    },
    listSessions: (params: { query?: string; limit?: number } = {}) =>
      prepare('GET', '/sessions' + query({ query: params.query, limit: params.limit }), undefined, responseShape.sessions),
    createSession: (input: CreateSession) => prepare('POST', '/sessions', input, responseShape.created),
    getSession: (id: string) => prepare('GET', '/sessions/' + segment(id), undefined, responseShape.session),
    getBinding: () => prepare('GET', '/binding', undefined, responseShape.binding),
    bind: (input: Version & { session_id: string }) => prepare('PUT', '/binding', input, responseShape.bound),
    unbind: (input: Version) => prepare('POST', '/binding/unbind', input, responseShape.unbound),
    listInteractions: () => prepare('GET', '/interactions', undefined, responseShape.interactions),
    respondToInteraction: (id: string, input: InteractionResponse) =>
      prepare('POST', '/interactions/' + segment(id) + '/response', input, responseShape.interactionSubmitted),
    submitTask: (input: Version & { instruction: string }) => prepare('POST', '/tasks', input, responseShape.accepted),
    listTasks: (params: { status?: TaskStatus; limit?: number; session_id?: string } = {}) =>
      prepare('GET', '/tasks' + query({ status: params.status, limit: params.limit, session_id: params.session_id }), undefined, data => Array.isArray(data) || responseShape.record(data)),
    getTask: (id: string) => prepare('GET', '/tasks/' + segment(id), undefined, responseShape.task),
    guideTask: (id: string, input: Version & { instruction: string; delivery: 'steer' | 'queue' }) =>
      prepare('POST', '/tasks/' + segment(id) + '/guidance', input),
    cancelTask: (id: string, input: Version & { reason?: string }) =>
      prepare('POST', '/tasks/' + segment(id) + '/cancel', input, responseShape.cancelRequested),
    handoverSummary: (id: string) => prepare('POST', '/sessions/' + segment(id) + '/handover-summary', undefined, responseShape.summary),
    getReportingMode: () => prepare('GET', '/reporting-mode', undefined, responseShape.mode),
    setReportingMode: (mode: Mode) => prepare('PUT', '/reporting-mode', { mode }),
    health: () => prepare('GET', '/health', undefined, responseShape.health),
    capabilities: () => prepare('GET', '/capabilities'),
    sync: () => prepare('GET', '/sync')
  };
}
