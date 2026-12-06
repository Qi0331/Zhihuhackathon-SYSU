import { MossToolRegistry } from '../dist/moss/tools.js';

const denied = code => ({ ok: false, code });
const fixed = value => {
  const copy = structuredClone(value);
  const freeze = item => {
    if (item && typeof item === 'object') { Object.values(item).forEach(freeze); Object.freeze(item); }
  };
  freeze(copy); return copy;
};

// Model arguments are proposals; authorization evidence is supplied by the host.
export function createVoiceTools({ registry: base, gate, isActive, onPrepared = () => {} }) {
  const entries = base.snapshot().handlers;
  const registry = new MossToolRegistry();
  const observed = new Map();
  const invoke = (name, args, ctx) => entries.get(name).handler(args, ctx);
  const current = ctx => isActive() && !ctx.signal.aborted && gate.isCurrent(ctx.inputEvidence);
  const key = (data, item) => `${data.binding_version}:${item.interaction_id}`;
  async function pending(args, ctx) {
    const result = await invoke('qi_list_interactions', {}, ctx);
    if (!result.ok) return result;
    const item = result.data.items.find(i => i.interaction_id === args.interaction_id);
    if (!item || result.data.binding_version !== args.expected_binding_version) return denied('INTERACTION_STALE');
    return { ok: true, data: result.data, item };
  }
  async function task(args, ctx) {
    const binding = await invoke('qi_get_binding', {}, ctx);
    if (!binding.ok || !binding.data.bound || binding.data.binding_version !== args.expected_binding_version) return denied('BINDING_VERSION_CONFLICT');
    const result = await invoke('qi_get_task', { task_id: args.task_id }, ctx);
    if (!result.ok) return result;
    if (result.data.session_id !== binding.data.session_id || ['completed', 'failed', 'cancelled'].includes(result.data.status)) return denied('TASK_NOT_CANCELLABLE');
    return result;
  }
  function stage(name, args, ctx, summary, check) {
    if (!current(ctx)) return denied('NO_INPUT_EVIDENCE');
    const frozen = fixed(args);
    const result = gate.prepare({ kind: name, target: frozen.interaction_id ?? frozen.task_id, summary,
      execute: async confirmationCtx => {
        if (!confirmationCtx?.signal) return denied('CALL_ABORTED');
        const signal = AbortSignal.any([ctx.signal, confirmationCtx.signal]);
        const executionCtx = { ...ctx, signal };
        if (!isActive() || signal.aborted) return denied('CALL_ABORTED');
        const valid = await check(frozen, executionCtx);
        if (!valid.ok) return valid;
        if (!isActive() || signal.aborted) return denied('CALL_ABORTED');
        return invoke(name, frozen, executionCtx);
      },
    }, ctx.inputEvidence);
    if (result.confirmation_required) onPrepared(result, ctx.inputEvidence.epoch);
    return result;
  }
  for (const [name, entry] of entries) {
    registry.register(entry.definition, async (args, ctx) => {
      args = fixed(args);
      if (name === 'qi_list_interactions') {
        const result = await entry.handler(args, ctx);
        if (result.ok) {
          const active = new Set();
          for (const item of result.data.items) {
            const id = key(result.data, item); active.add(id);
            if (!observed.has(id)) observed.set(id, { epoch: ctx.inputEvidence?.epoch, sequence: ctx.inputEvidence?.sequence ?? 0 });
          }
          for (const id of observed.keys()) if (!active.has(id)) observed.delete(id);
        }
        return result;
      }
      if (!['qi_answer_question', 'qi_decide_approval', 'qi_cancel_task'].includes(name)) return entry.handler(args, ctx);
      if (!current(ctx)) return denied('NO_INPUT_EVIDENCE');
      if (name === 'qi_cancel_task') {
        const result = await task(args, ctx);
        if (!result.ok) return result;
        return stage(name, args, ctx, `将取消当前副任务 ${args.task_id}，任务当前状态为 ${result.data.status}`, task);
      }
      const result = await pending(args, ctx);
      if (!result.ok) return result;
      const prior = observed.get(key(result.data, result.item));
      if (!prior || (prior.epoch !== undefined && prior.epoch !== ctx.inputEvidence.epoch)
        || ctx.inputEvidence.sequence <= prior.sequence) return denied('NEW_INPUT_REQUIRED');
      const { item } = result;
      const permission = item.kind === 'approval' || item.questions?.some(q => q.intent?.kind === 'approval' || q.intent?.kind === 'permission');
      if (!permission) return current(ctx) ? entry.handler(args, ctx) : denied('NO_INPUT_EVIDENCE');
      const details = item.kind === 'approval'
        ? `${item.tool_name ?? '操作'}：${item.action_summary ?? item.reason ?? '未提供操作说明'}；选择${args.decision === 'allow_once' ? '允许一次' : '拒绝'}`
        : item.questions.map(q => `${q.question} ${q.detail ?? ''}；选择 ${(args.answers?.find(a => a.id === q.id)?.selected ?? []).join('、')}`).join('；');
      const scope = item.approval_scope === 'session' ? '本会话范围' : item.approval_scope === 'once' ? '仅本次' : '按上述原生选项范围';
      const original = JSON.stringify(item);
      return stage(name, args, ctx, `${details}；权限范围：${scope}`, async (saved, originalCtx) => {
        const fresh = await pending(saved, originalCtx);
        if (fresh.ok && JSON.stringify(fresh.item) !== original) return denied('INTERACTION_STALE');
        return fresh;
      });
    });
  }
  registry.register({ name: 'qi_confirm_action', description: '审批或取消工具返回 confirmation_required 后，完整读出 prompt 并等待用户新一轮口述确认短码或拒绝，再调用本工具。不得自行生成用户确认。',
    executionMode: 'async_effect', readOnly: false,
    parameters: { type: 'object', properties: { confirmation_id: { type: 'string', minLength: 1 }, decision: { enum: ['confirm', 'reject'] } }, required: ['confirmation_id', 'decision'], additionalProperties: false },
  }, (args, ctx) => current(ctx) ? gate.confirm(args, ctx.inputEvidence, ctx) : denied('NO_INPUT_EVIDENCE'));
  return { registry, clear() { observed.clear(); gate.clear(); } };
}
