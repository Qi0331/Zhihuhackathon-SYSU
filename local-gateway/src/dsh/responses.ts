type Fields = Record<string, unknown>;
export function record(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const id = (value: unknown) => typeof value === 'string' && value.length > 0;
const version = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const strings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === 'string');

export const session = (v: unknown) => record(v) && id(v.session_id) && typeof v.updated_at === 'string' &&
  typeof v.running === 'boolean' && typeof v.agent_available === 'boolean' && typeof v.blank === 'boolean' &&
  typeof v.is_bound === 'boolean' && (v.title === undefined || typeof v.title === 'string');
export const sessions = (v: unknown) => record(v) && Array.isArray(v.items) && v.items.every(session) &&
  typeof v.has_more === 'boolean';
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
export const cancelRequested = (v: unknown) => record(v) && v.status === 'cancel_requested';
export const mode = (v: unknown) => record(v) && (v.mode === 'brief' || v.mode === 'detailed') && version(v.revision);
export const summary = (v: unknown) => record(v) && id(v.session_id) && id(v.generated_at) &&
  typeof v.goal === 'string' && [v.completed, v.in_progress, v.remaining, v.pending_decisions, v.unknowns].every(strings);
export const health = (v: unknown) => record(v) && ['ok', 'degraded', 'unavailable'].some(s => s === v.status) &&
  id(v.plugin_version) && id(v.api_version);

const optionalText = (v: Fields, key: string) => v[key] === undefined || typeof v[key] === 'string';
const interactionOption = (v: unknown) => record(v) && typeof v.label === 'string' && optionalText(v, 'description');
const questionIntent = (v: unknown) => record(v) && typeof v.kind === 'string' &&
  optionalText(v, 'approve') && optionalText(v, 'reject');
const interactionQuestion = (v: unknown) => record(v) && id(v.id) && typeof v.question === 'string' &&
  optionalText(v, 'header') && optionalText(v, 'detail') && typeof v.multi_select === 'boolean' &&
  Array.isArray(v.options) && v.options.every(interactionOption) && (v.intent === undefined || questionIntent(v.intent));
const interaction = (v: unknown) => record(v) && id(v.interaction_id) && id(v.session_id) &&
  (v.kind === 'question' || v.kind === 'approval') &&
  (v.approval_scope === undefined || ['once', 'session', 'unknown'].some(scope => scope === v.approval_scope)) &&
  (v.questions === undefined || Array.isArray(v.questions) && v.questions.every(interactionQuestion)) &&
  ['tool_name', 'reason', 'action_summary'].every(key => optionalText(v, key));
export const interactions = (v: unknown) => record(v) && version(v.binding_version) &&
  (v.session_id === null || id(v.session_id)) && Array.isArray(v.items) &&
  (v.session_id === null ? v.items.length === 0 : v.items.every(item => interaction(item) && item.session_id === v.session_id));
export const interactionSubmitted = (v: unknown) => record(v) && v.accepted === true &&
  id(v.interaction_id) && id(v.session_id) && version(v.binding_version) && v.status === 'submitted' &&
  (v.binding_changed === undefined || typeof v.binding_changed === 'boolean');
