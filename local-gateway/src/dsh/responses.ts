type Fields = Record<string, unknown>;
export function record(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const id = (value: unknown) => typeof value === 'string' && value.length > 0;
const version = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const strings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === 'string');

export const session = (v: unknown) => record(v) && id(v.session_id) && typeof v.updated_at === 'string' &&
  typeof v.running === 'boolean' && typeof v.agent_available === 'boolean' && typeof v.blank === 'boolean' &&
  typeof v.is_bound === 'boolean' && (v.title === undefined || typeof v.title === 'string') &&
  (v.workspace_id === undefined || id(v.workspace_id));
export const sessions = (v: unknown) => record(v) && Array.isArray(v.items) && v.items.every(session) &&
  typeof v.has_more === 'boolean';
export const workspaces = (v: unknown) => record(v) && Array.isArray(v.items) && v.items.every(item =>
  record(item) && id(item.workspace_id) && typeof item.title === 'string' && id(item.updated_at));
export const created = (v: unknown) => record(v) && id(v.session_id) && v.created === true &&
  typeof v.bound === 'boolean' && (v.bound ? version(v.binding_version) : v.binding_version === undefined || version(v.binding_version));
export const binding = (v: unknown) => record(v) && version(v.binding_version) &&
  ((v.bound === true && id(v.session_id)) || (v.bound === false && v.session_id === null));
export const bound = (v: unknown) => record(v) && binding(v) && v.bound === true &&
  (v.previous_session_id === null || id(v.previous_session_id));
export const unbound = (v: unknown) => record(v) && version(v.binding_version) && v.bound === false &&
  (v.previous_session_id === null || id(v.previous_session_id));
export const accepted = (v: unknown) => record(v) && id(v.task_id) && id(v.session_id) &&
  v.status === 'accepted' && version(v.binding_version);
const states = new Set(['accepted', 'queued', 'running', 'waiting_user', 'completed', 'failed', 'cancel_requested', 'cancelled', 'unknown']);
export const task = (v: unknown) => record(v) && id(v.task_id) && id(v.session_id) &&
  typeof v.status === 'string' && states.has(v.status) && id(v.created_at) && id(v.updated_at);
export const tasks = (v: unknown) => record(v) && Array.isArray(v.items) && v.items.every(task);
export const guidance = (v: unknown) => accepted(v) && record(v) && id(v.guidance_id) &&
  (v.delivery === 'queue' || v.delivery === 'steer') && typeof v.task_status === 'string' && states.has(v.task_status);
export const cancelRequested = (v: unknown) => record(v) && v.status === 'cancel_requested';
export const mode = (v: unknown) => record(v) && (v.mode === 'brief' || v.mode === 'detailed') && version(v.revision);
export const summary = (v: unknown) => record(v) && id(v.session_id) && id(v.generated_at) &&
  typeof v.goal === 'string' && [v.completed, v.in_progress, v.remaining, v.pending_decisions, v.unknowns].every(strings);
export const health = (v: unknown) => record(v) && ['ok', 'degraded', 'unavailable'].some(s => s === v.status) &&
  id(v.plugin_version) && id(v.api_version);
