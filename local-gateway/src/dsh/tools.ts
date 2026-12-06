import { MossToolRegistry, type JsonSchema, type ToolCallContext } from '../moss/tools.js';
import type { createDshClient, DshOperation, DshResult, QuestionAnswer } from './client.js';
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

function freezeInput(value: unknown, seen = new WeakSet<object>()): void {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  for (const child of Object.values(value)) freezeInput(child, seen);
  Object.freeze(value);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (record(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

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

function projectInteractions(data: unknown) {
  if (!record(data) || !Array.isArray(data.items)) throw new Error('Unsupported interactions response');
  return {
    ...project(data, ['session_id', 'binding_version']),
    items: data.items.map(item => {
      const out = project(item, ['interaction_id', 'session_id', 'kind', 'tool_name', 'reason', 'action_summary', 'approval_scope']);
      if (record(item) && Array.isArray(item.questions)) {
        out.questions = item.questions.map(question => {
          const projected = project(question, ['id', 'question', 'header', 'detail', 'multi_select']);
          if (record(question)) {
            if (Array.isArray(question.options)) projected.options = question.options.map(option => project(option, ['label', 'description']));
            if (record(question.intent)) projected.intent = project(question.intent, ['kind', 'approve', 'reject']);
          }
          return projected;
        });
      }
      return out;
    }),
  };
}

function output(result: DshResult, effect: boolean, select: Projection) {
  if (result.kind === 'success') return { ok: true, data: select(result.data) };
  if (result.kind === 'plugin') return { ok: false, code: result.code, retryable: result.retryable };
  return { ok: false, code: effect ? 'OUTCOME_UNKNOWN' : 'QUERY_FAILED', reason: result.kind };
}

// Keep this instance for the lifetime of one trusted voice session, including reconnects.
export function createDshTools(client: Client, authorize: Permission) {
  const registry = new MossToolRegistry();
  const effects = new Map<string, { fingerprint: string; op: DshOperation; result: Promise<DshResult> }>();
  function add(name: string, description: string, properties: Record<string, JsonSchema>, required: string[],
    effect: boolean, prepare: (args: Args) => DshOperation, select: Projection) {
    registry.register({
      name, description, executionMode: effect ? 'async_effect' : 'async_query', readOnly: !effect,
      parameters: { type: 'object', properties, required, additionalProperties: false }
    }, async (args, context) => {
      freezeInput(args);
      if (await authorize(name, args, context) !== true) return { ok: false, code: 'PERMISSION_DENIED' };
      if (context.signal.aborted) return { ok: false, code: 'CALL_ABORTED' };
      if (!effect) return output(await prepare(args).send(context.signal), false, select);
      const fingerprint = JSON.stringify([name, canonical(args)]);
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

  add('qi_list_sessions', '列出或检索可接管的会话。', { query: text, limit: { type: 'integer', minimum: 1, maximum: 20 } }, [], false,
    a => client.listSessions({ query: a.query as string | undefined, limit: a.limit as number | undefined }), d => list(d, sessionFields));
  add('qi_get_session', '查询指定会话的公开状态。', { session_id: text }, ['session_id'], false,
    a => client.getSession(a.session_id as string), pick(...sessionFields));
  add('qi_get_binding', '查询当前绑定及版本；写操作使用用户作出决定时的版本。', {}, [], false,
    () => client.getBinding(), pick(...bindingFields));
  add('qi_create_session', '在授权工作区创建并绑定会话，检查返回的 created 和 bound。', { workspace_id: text, ...expected },
    ['workspace_id', 'expected_binding_version'], true,
    a => client.createSession({ workspace_id: a.workspace_id as string, bind_after_create: true, ...v(a) }), pick('created', ...bindingFields));
  add('qi_bind_session', '绑定或切换至指定会话。', { session_id: text, ...expected }, ['session_id', 'expected_binding_version'], true,
    a => client.bind({ session_id: a.session_id as string, ...v(a) }), pick(...bindingFields));
  add('qi_unbind_session', '解除绑定，原会话继续工作。', expected, ['expected_binding_version'], true,
    a => client.unbind(v(a)), pick(...bindingFields));
  add('qi_list_interactions', '查询当前绑定会话等待用户答复的问题和审批，保留原生权限范围。', {}, [], false,
    () => client.listInteractions(), projectInteractions);
  add('qi_answer_question', '回答指定原生问题；权限问题须复述实际范围并由用户明确选择。submitted 仅表示已提交。',
    { interaction_id: text, ...expected, answers: {
      type: 'array', minItems: 1, items: {
        type: 'object', properties: { id: text, selected: { type: 'array', items: text }, custom: text },
        required: ['id', 'selected'], additionalProperties: false,
      },
    } }, ['interaction_id', 'expected_binding_version', 'answers'], true,
    a => client.respondToInteraction(a.interaction_id as string, { ...v(a), kind: 'question', answers: a.answers as QuestionAnswer[] }),
    pick('accepted', 'interaction_id', 'session_id', 'binding_version', 'status', 'binding_changed'));
  add('qi_decide_approval', '对当前原生审批明确允许一次或拒绝，不扩大权限；submitted 不代表操作完成。',
    { interaction_id: text, ...expected, decision: { enum: ['allow_once', 'deny'] } },
    ['interaction_id', 'expected_binding_version', 'decision'], true,
    a => client.respondToInteraction(a.interaction_id as string, { ...v(a), kind: 'approval', decision: a.decision as 'allow_once' | 'deny' }),
    pick('accepted', 'interaction_id', 'session_id', 'binding_version', 'status', 'binding_changed'));
  add('qi_submit_task', '向已确认的绑定会话提交任务，accepted 表示已受理。', { instruction, ...expected },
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
    pick('task_id', 'session_id', 'status'));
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
