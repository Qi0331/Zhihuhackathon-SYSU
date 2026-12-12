import { createHash } from 'node:crypto';

const errors = {
  INTERACTION_STALE: [409, '事项已失效，请重新核实'],
  INTERACTION_UNAVAILABLE: [503, '无法确认原生待决状态，请在电脑核实', true],
  INVALID_ARGUMENT: [400, '请求参数无效'],
  AUTH_REQUIRED: [401, '小七接口需要有效的本机 Token'],
  LOCAL_ONLY: [403, '小七接口仅接受本机直连请求'],
  SESSION_NOT_FOUND: [404, '找不到可访问的 DSH 会话'],
  WORKSPACE_NOT_FOUND: [404, 'DSH 工作区不存在或已被删除'],
  TASK_NOT_FOUND: [404, '找不到可访问的小七任务'],
  NO_BOUND_SESSION: [409, '当前没有绑定 DSH 工作会话'],
  BINDING_VERSION_CONFLICT: [409, '绑定版本已变化，请先查询当前绑定'],
  TASK_NOT_IN_CURRENT_SESSION: [409, '任务不属于当前绑定的会话'],
  TASK_TERMINAL: [409, '任务已结束'],
  STEER_UNSAFE: [409, '无法安全向目标轮次插话'],
  CANCEL_UNSAFE: [409, '无法安全移除目标任务的队列项'],
  IDEMPOTENCY_CONFLICT: [409, '幂等键已用于不同的请求'],
  CAPABILITY_UNAVAILABLE: [422, '当前插件或宿主未提供此能力'],
  DSH_UNAVAILABLE: [503, 'DSH 插件暂不可用，请稍后重试', true],
  INTERNAL_ERROR: [500, '小七插件内部错误', true],
};

export class ApiError extends Error {
  constructor(code) {
    const [status, message, retryable = false] = errors[code];
    super(message);
    this.status = status;
    this.detail = { code, message, retryable };
  }
}

export function nativeError(error) {
  if (error instanceof ApiError) return error;
  switch (error?.code) {
    case 'session/not-found': return new ApiError('SESSION_NOT_FOUND');
    case 'workspace/not-found': return new ApiError('WORKSPACE_NOT_FOUND');
    case 'session/steer-unavailable': return new ApiError('STEER_UNSAFE');
    case 'gateway/bad-request':
    case 'session/conflict':
    case 'session/invalid-time-zone': return new ApiError('INVALID_ARGUMENT');
    case 'session/migration-required': return new ApiError('CAPABILITY_UNAVAILABLE');
    default: return new ApiError('DSH_UNAVAILABLE');
  }
}

export function requireInput(condition) {
  if (!condition) throw new ApiError('INVALID_ARGUMENT');
}

export function fingerprint(route, body) {
  const canonical = JSON.stringify(body, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])) : value);
  return createHash('sha256').update(route).update('\n').update(canonical).digest('hex');
}

export const terminal = new Set(['completed', 'failed', 'cancelled']);
export const statuses = new Set(['accepted', 'queued', 'running', 'waiting_user', 'unknown', 'cancel_requested', ...terminal]);
export const visibleTask = (task) => statuses.has(task.status);
export const activeTask = (task) => task.status !== 'rejected' && !terminal.has(task.status);

export function taskView(task) {
  const { task_id, session_id, status, created_at, updated_at, started_at, result_summary, error_summary } = task;
  return { task_id, session_id, status, created_at, updated_at, started_at, result_summary, error_summary };
}

export function bindingView(binding) {
  return { session_id: binding.session_id, binding_version: binding.binding_version, bound: binding.session_id !== null };
}
