import { MossToolRegistry, type JsonSchema, type ToolCallContext } from '../moss/tools.js';
import type { createDshClient, DshOperation, DshResult } from './client.js';
import { record } from './responses.js';

type Client = ReturnType<typeof createDshClient>;
type Args = Record<string, unknown>;
type Permission = (tool: string, args: Readonly<Args>, context: ToolCallContext) => boolean | Promise<boolean>;
const text: JsonSchema = { type: 'string', minLength: 1 };
const version: JsonSchema = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const expected = { expected_binding_version: version };
const sessionFields = ['session_id', 'title', 'updated_at', 'running', 'agent_available', 'blank', 'is_bound', 'pending_input'];
const taskFields = ['task_id', 'session_id', 'status', 'created_at', 'updated_at', 'started_at', 'result_summary'];
const bindingFields = ['session_id', 'previous_session_id', 'bound', 'binding_version'];

function project(data: unknown, fields: string[], arrays: string[] = []) {
  const out: Args = {};
  if (!record(data)) return out;
  for (const key of fields) {
    const value = data[key];
    if (typeof value === 'boolean' || typeof value === 'string' || typeof value === 'number' || value === null) out[key] = value;
  }
  for (const key of arrays) {
    const value = data[key];
    if (Array.isArray(value) && value.every(item => typeof item === 'string')) out[key] = value;
  }
  return out;
}

type Projection = (data: unknown) => unknown;
function list(data: unknown, fields: string[]) {
  const items = Array.isArray(data) ? data : record(data) ? data.items : undefined;
  if (!Array.isArray(items)) throw new Error('Unsupported list response');
  return { items: items.map(item => project(item, fields)), ...project(data, ['has_more']) };
}

function output(result: DshResult, effect: boolean, select: Projection) {
  if (result.kind === 'success') return { ok: true, data: select(result.data) };
  if (result.kind === 'plugin') return { ok: false, code: result.code, retryable: result.retryable };
  return { ok: false, code: effect ? 'OUTCOME_UNKNOWN' : 'QUERY_FAILED', reason: result.kind };
}

// Keep this instance for the lifetime of one trusted voice session, including reconnects.
export function createDshTools(client: Client, authorize: Permission, workspaceIds: ReadonlySet<string> = new Set()) {
  const registry = new MossToolRegistry();
  const submitted = new WeakSet<object>();
  const effects = new Map<string, { fingerprint: string; op: DshOperation; result: Promise<DshResult> }>();
  function add(name: string, description: string, properties: Record<string, JsonSchema>, required: string[],
    effect: boolean, prepare: (args: Args) => DshOperation, select: Projection) {
    registry.register({
      name, description, executionMode: effect ? 'async_effect' : 'async_query', readOnly: !effect,
      parameters: { type: 'object', properties, required, additionalProperties: false }
    }, async (args, context) => {
      Object.freeze(args); // All declared parameters are scalars.
      if (context.speechTurn && submitted.has(context.speechTurn) &&
          (name === 'qi_list_tasks' || name === 'qi_get_task')) {
        context.skipContinuation?.();
        return { skipped: true, reason: '任务已受理，等待主动汇报。' };
      }
      if (await authorize(name, args, context) !== true) return { ok: false, code: 'PERMISSION_DENIED' };
      if (context.signal.aborted) return { ok: false, code: 'CALL_ABORTED' };
      if (name === 'qi_list_workspaces' || (name === 'qi_list_sessions' && args.workspace_id !== undefined)) {
        if (args.workspace_id !== undefined && !workspaceIds.has(args.workspace_id as string)) {
          return { ok: false, code: 'PERMISSION_DENIED' };
        }
        const caps = await client.capabilities().send(context.signal);
        if (caps.kind !== 'success') return output(caps, false, select);
        if (!record(caps.data) || !record(caps.data.sessions) || caps.data.sessions.workspaces !== true) {
          return { ok: false, code: 'CAPABILITY_UNAVAILABLE' };
        }
      }
      if (!effect) return output(await prepare(args).send(context.signal), false, select);
      const fingerprint = JSON.stringify([name, Object.keys(args).sort().map(key => [key, args[key]])]);
      let entry = effects.get(context.callId);
      if (entry && entry.fingerprint !== fingerprint) return { ok: false, code: 'CALL_CONFLICT' };
      if (!entry) {
        if (effects.size >= 4096) return { ok: false, code: 'CALL_CAPACITY' };
        const op = prepare(args);
        entry = { fingerprint, op, result: op.send(context.signal) };
        effects.set(context.callId, entry);
      }
      const result = await entry.result;
      const answer = output(result, true, select);
      if (name === 'qi_submit_task' && result.kind === 'success' && record(result.data) &&
          result.data.status === 'accepted') {
        if (context.speechTurn) submitted.add(context.speechTurn);
        const { session_id, binding_version, task_id } = result.data;
        if (typeof session_id === 'string' && session_id && typeof task_id === 'string' && task_id &&
            typeof binding_version === 'number' && binding_version === args.expected_binding_version) {
          context.submitted?.({ session: session_id, version: binding_version, task: task_id });
        }
        return answer;
      }
      if (name !== 'qi_bind_session' || result.kind !== 'success' || !record(result.data)) return answer;
      const session = args.session_id as string;
      if (result.data.session_id !== session) return { ok: false, code: 'BINDING_RESPONSE_MISMATCH' };
      if (await authorize('qi_handover_summary', { session_id: session }, context) !== true || context.signal.aborted) {
        return { ...answer, handover: 'SUMMARY_UNAVAILABLE' };
      }
      const summary = await client.handoverSummary(session).send(context.signal);
      const current = await client.getBinding().send(context.signal);
      if (current.kind !== 'success' || !record(current.data) || current.data.session_id !== session ||
          current.data.binding_version !== result.data.binding_version) return { ...answer, handover: 'BINDING_CHANGED_OR_UNKNOWN' };
      if (summary.kind !== 'success' || !record(summary.data) || summary.data.session_id !== session) {
        return { ...answer, handover: 'SUMMARY_UNAVAILABLE' };
      }
      return { ...answer, handover: project(summary.data, ['goal', 'generated_at'],
        ['completed', 'in_progress', 'remaining', 'pending_decisions', 'unknowns']) };
    });
  }
  const pick = (...fields: string[]): Projection => data => project(data, fields);
  const v = (a: Args) => ({ expected_binding_version: a.expected_binding_version as number });
  const instruction = { type: 'string', minLength: 1, maxLength: 16000 } as const;
  const workspaceAllowed = (data: Args) => typeof data.workspace_id === 'string' && workspaceIds.has(data.workspace_id);
  const sessionProjection = (data: unknown) => project(data,
    record(data) && workspaceAllowed(data) ? [...sessionFields, 'workspace_id'] : sessionFields);

  add('qi_list_workspaces', '列出已授权的 DSH 工作区，用于按名称选择创建或查找会话。', {}, [], false,
    () => client.listWorkspaces(), d => {
      const result = list(d, ['workspace_id', 'title', 'updated_at']);
      return { items: result.items.filter(workspaceAllowed) };
    });
  add('qi_list_sessions', '列出或检索可接管的会话，可按已授权工作区筛选。',
    { query: text, workspace_id: text, limit: { type: 'integer', minimum: 1, maximum: 20 } }, [], false,
    a => client.listSessions({ query: a.query as string | undefined, limit: a.limit as number | undefined,
      workspace_id: a.workspace_id as string | undefined }), d => {
      const result = list(d, [...sessionFields, 'workspace_id']);
      return { ...result, items: result.items.map(sessionProjection) };
    });
  add('qi_get_session', '查询指定会话的公开状态。', { session_id: text }, ['session_id'], false,
    a => client.getSession(a.session_id as string), sessionProjection);
  add('qi_get_binding', '查询当前绑定及版本；写操作使用用户作出决定时的版本。', {}, [], false,
    () => client.getBinding(), pick(...bindingFields));
  add('qi_create_session', '在授权工作区创建并绑定会话，检查返回的 created 和 bound。', { workspace_id: text, ...expected },
    ['workspace_id', 'expected_binding_version'], true,
    a => client.createSession({ workspace_id: a.workspace_id as string, bind_after_create: true, ...v(a) }), pick('created', ...bindingFields));
  add('qi_bind_session', '绑定或切换至指定会话。', { session_id: text, ...expected }, ['session_id', 'expected_binding_version'], true,
    a => client.bind({ session_id: a.session_id as string, ...v(a) }), pick(...bindingFields));
  add('qi_unbind_session', '解除绑定，原会话继续工作。', expected, ['expected_binding_version'], true,
    a => client.unbind(v(a)), pick(...bindingFields));
  add('qi_submit_task', '向已确认的绑定会话提交任务。accepted 仅表示已受理，简短确认后结束本轮，不跟查任务。', { instruction, ...expected },
    ['instruction', 'expected_binding_version'], true, a => client.submitTask({ instruction: a.instruction as string, ...v(a) }),
    pick('task_id', 'session_id', 'binding_version', 'status'));
  add('qi_list_tasks', '查询当前绑定会话的任务，用于核对工作状态。', {}, [], false,
    () => client.listTasks(), d => list(d, taskFields));
  add('qi_get_task', '查询指定任务经确认的进展。', { task_id: text }, ['task_id'], false,
    a => client.getTask(a.task_id as string), pick(...taskFields));
  add('qi_guide_task', '向指定任务引导或排队。遇到 STEER_UNSAFE 时须重新确认。',
    { task_id: text, instruction, delivery: { enum: ['steer', 'queue'] }, ...expected },
    ['task_id', 'instruction', 'delivery', 'expected_binding_version'], true,
    a => client.guideTask(a.task_id as string, { instruction: a.instruction as string, delivery: a.delivery as 'steer' | 'queue', ...v(a) }),
    pick('task_id', 'session_id', 'status', 'guidance_id', 'delivery', 'task_status', 'binding_version'));
  add('qi_cancel_task', '用户明确要求停止指定工作时请求精准取消，cancel_requested 表示等待确认。',
    { task_id: text, reason: text, ...expected }, ['task_id', 'expected_binding_version'], true,
    a => client.cancelTask(a.task_id as string, { reason: a.reason as string | undefined, ...v(a) }), pick('task_id', 'status'));
  add('qi_handover_summary', '读取指定会话有记录支持的交接摘要。', { session_id: text }, ['session_id'], false,
    a => client.handoverSummary(a.session_id as string), d => project(d, ['session_id', 'generated_at', 'goal'],
      ['completed', 'in_progress', 'remaining', 'pending_decisions', 'unknowns']));
  add('qi_get_reporting_mode', '查询当前汇报模式。', {}, [], false, () => client.getReportingMode(), pick('mode', 'revision'));
  add('qi_set_reporting_mode', '切换关键进展的汇报频率。', { mode: { enum: ['brief', 'detailed'] } }, ['mode'], true,
    a => client.setReportingMode(a.mode as 'brief' | 'detailed'), pick('mode', 'revision'));

  return { registry,
    // Trusted host only: explicit recovery of the original operation after an ambiguous transport outcome.
    async retryUncertain(callId: string, signal?: AbortSignal) {
      const entry = effects.get(callId);
      if (!entry) throw new Error('Unknown DSH operation');
      const previous = entry.result;
      const result = await previous;
      if (result.kind === 'success' || result.kind === 'plugin') return result;
      if (entry.result === previous) entry.result = entry.op.send(signal);
      return entry.result;
    }
  };
}
