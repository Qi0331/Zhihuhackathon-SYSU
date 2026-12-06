import { randomUUID } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { PluginApiError } from './auth.js';

const error = (status, code, message) => new PluginApiError(status, code, message, false);
const unavailable = () => error(503, 'INTERACTION_UNAVAILABLE', '原生交互通道不可用，请稍后重新查询');
const stale = () => error(409, 'INTERACTION_STALE', '该待答事项已失效，请重新查询');
const invalid = () => error(400, 'INVALID_ARGUMENT', '答复必须匹配原问题、选项与允许的权限范围');
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const bounded = (value, max = 500) => typeof value === 'string' && value.length > 0 && value.length <= max;
const sameBinding = (a, b) => a.session_id === b.session_id && a.binding_version === b.binding_version;

// Native requests can contain tool arguments and transport metadata. Only copy
// presentation fields, with common credential values removed before publication.
function safeText(value, max = 2000) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:api[_-]?key|access[_-]?token|token|password|secret|authorization)\s*[=:]\s*["']?[^\s,;"']+/gi, '[redacted]')
    .replace(/\bsk-[a-z0-9_-]{8,}/gi, '[redacted]')
    .slice(0, max);
}

function projectQuestion(value) {
  if (!record(value) || !bounded(value.id, 200) || !bounded(value.question, 8000)) return null;
  if (value.multiSelect !== undefined && typeof value.multiSelect !== 'boolean') return null;
  const choices = value.options ?? [];
  if (!Array.isArray(choices) || choices.length > 50) return null;
  const options = [];
  for (const option of choices) {
    if (!record(option) || !bounded(option.label) || safeText(option.label) !== option.label
      || options.some(existing => existing.label === option.label)) return null;
    options.push({ label: option.label, ...(typeof option.description === 'string' ? { description: safeText(option.description, 1000) } : {}) });
  }
  const question = {
    id: value.id, question: safeText(value.question, 8000), options, multi_select: value.multiSelect === true,
    ...(typeof value.header === 'string' ? { header: safeText(value.header, 200) } : {}),
    ...(typeof value.detail === 'string' ? { detail: safeText(value.detail, 8000) } : {}),
  };
  let persistentLabel;
  if (value.intent !== undefined) {
    const intent = value.intent;
    if (!record(intent) || !['approval', 'plan-review'].includes(intent.kind)
      || !options.some(option => option.label === intent.approve)) return null;
    question.intent = { kind: intent.kind, approve: intent.approve };
    if (intent.kind === 'approval') {
      if (question.multi_select || !options.some(option => option.label === intent.reject)
        || intent.approve === intent.reject) return null;
      question.intent.reject = intent.reject;
      persistentLabel = intent.always;
      if (persistentLabel !== undefined) {
        if (!bounded(persistentLabel) || persistentLabel === intent.approve || persistentLabel === intent.reject) return null;
        question.options = options.filter(option => option.label !== persistentLabel);
      }
    }
  }
  return { question, persistentLabel };
}

function projectRequest(frame) {
  if (!record(frame.request)) return null;
  if (frame.event === 'approval/request') {
    if (!bounded(frame.request.toolName, 200)) return null;
    const toolName = safeText(frame.request.toolName, 200);
    const reason = safeText(frame.request.reason);
    return { kind: 'approval', tool_name: toolName, reason,
      action_summary: `${toolName}${reason ? `：${reason}` : '：请求本次操作许可'}`, approval_scope: 'once' };
  }
  if (frame.event !== 'user-questions/request' || !Array.isArray(frame.request.questions)
    || frame.request.questions.length < 1 || frame.request.questions.length > 20) return null;
  const projected = frame.request.questions.map(projectQuestion);
  if (projected.some(item => item === null)) return null;
  const questions = projected.map(item => item.question);
  if (new Set(questions.map(item => item.id)).size !== questions.length) return null;
  const approval = questions.find(item => item.intent?.kind === 'approval');
  if (approval && questions.length !== 1) return null;
  return { kind: 'question', questions,
    ...(approval ? { approval_scope: approval.intent.approve === 'Allow for this session' ? 'session' : 'unknown' } : {}) };
}

function answerValue(item, input) {
  if (input.kind !== item.kind) throw invalid();
  if (item.kind === 'approval') {
    if (input.answers !== undefined || !['allow_once', 'deny'].includes(input.decision)) throw invalid();
    return input.decision === 'allow_once' ? 'allowed-once' : 'rejected';
  }
  if (input.decision !== undefined || !Array.isArray(input.answers) || input.answers.length !== item.questions.length) throw invalid();
  const seen = new Set();
  const answers = input.answers.map(answer => {
    if (!record(answer) || !bounded(answer.id, 200) || seen.has(answer.id) || !Array.isArray(answer.selected)
      || !answer.selected.every(label => bounded(label)) || new Set(answer.selected).size !== answer.selected.length
      || (answer.custom !== undefined && (typeof answer.custom !== 'string' || answer.custom.length > 8000))) throw invalid();
    seen.add(answer.id);
    const question = item.questions.find(value => value.id === answer.id);
    if (!question || !answer.selected.every(label => question.options.some(option => option.label === label))) throw invalid();
    const hasCustom = typeof answer.custom === 'string' && answer.custom.trim() !== '';
    if (!question.multi_select && (answer.selected.length > 1 || (answer.selected.length > 0 && hasCustom))) throw invalid();
    if (question.intent?.kind === 'approval' && (hasCustom || answer.selected.length !== 1
      || ![question.intent.approve, question.intent.reject].includes(answer.selected[0]))) throw invalid();
    return { id: answer.id, selected: [...answer.selected], ...(answer.custom !== undefined ? { custom: answer.custom } : {}) };
  });
  return { answers };
}

/** Adapt the existing DSH owner event channel; no private service maps or HTTP sockets. */
export function createInteractionBridge({ connection, typertGateway, store }) {
  const capable = typeof connection?.createPeer === 'function'
    && typeof connection?.createSharedFetchHandler === 'function'
    && typeof typertGateway?.wireStream?.open === 'function';
  const entries = new Map();
  const generations = new Set();
  let current;
  let disposed = false;
  let disposal;

  function invalidate(generation) {
    for (const [id, entry] of entries) if (entry.generation === generation) entries.delete(id);
  }

  function retire(generation) {
    if (!generation) return;
    invalidate(generation);
    generation.controller.abort();
    generation.opened.resolve();
    generation.release ??= Promise.resolve().then(() => generation.peer?.dispose()).catch(() => {});
  }

  function consume(generation, frame) {
    if (disposed || current !== generation || generation.controller.signal.aborted) return;
    if (!sameBinding(generation.binding, store.getBinding())) { invalidate(generation); return; }
    if (frame?.type === 'ready' && bounded(frame.clientId, 500)) {
      generation.clientId = frame.clientId;
      generation.opened.resolve();
      return;
    }
    if (frame?.type === 'cancel') {
      for (const [id, entry] of entries) if (entry.generation === generation && entry.eventId === frame.eventId) entries.delete(id);
      return;
    }
    if (frame?.type !== 'waterfall' || frame.agentId !== generation.binding.session_id
      || !bounded(frame.eventId, 500) || !generation.clientId) return;
    // A repeated delivery in one generation never makes a submitted request answerable again.
    if (generation.seen.has(frame.eventId)) return;
    generation.seen.add(frame.eventId);
    const publicItem = projectRequest(frame);
    if (!publicItem) return;
    const id = `interaction-${randomUUID()}`;
    entries.set(id, { generation, eventId: frame.eventId, claimed: false,
      item: { interaction_id: id, session_id: generation.binding.session_id, ...publicItem } });
  }

  function start(binding) {
    retire(current);
    const generation = { binding, controller: new AbortController(), opened: Promise.withResolvers(), seen: new Set(), failed: false };
    current = generation;
    generations.add(generation);
    generation.done = (async () => {
      try {
        generation.peer = connection.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' });
        const stream = await typertGateway.wireStream.open('$events', { args: {} }, (async function* () {})(), generation.peer, generation.controller.signal);
        for await (const frame of stream) consume(generation, frame);
        if (!generation.controller.signal.aborted) throw unavailable();
      } catch {
        if (!generation.controller.signal.aborted) generation.failed = true;
      } finally {
        generation.opened.resolve();
        invalidate(generation);
        retire(generation);
        await generation.release;
        generations.delete(generation);
      }
    })();
    return generation;
  }

  async function settleReady(generation, signal) {
    if (!signal) await generation.opened.promise;
    else {
      signal.throwIfAborted();
      let abort;
      try {
        await Promise.race([generation.opened.promise, new Promise((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
        })]);
      } finally { signal.removeEventListener('abort', abort); }
    }
    // The in-process native stream queues its existing pending deliveries before
    // yielding ready. Let that buffered queue drain, without waiting for a new event.
    await nextTurn(undefined, signal ? { signal } : undefined);
  }

  async function ensureBinding(signal) {
    for (;;) {
      signal?.throwIfAborted();
      if (!capable || disposed) throw unavailable();
      const binding = store.getBinding();
      if (!binding.bound) { retire(current); current = undefined; return { binding }; }
      const generation = !current || !sameBinding(current.binding, binding) || current.failed
        ? start(binding) : current;
      await settleReady(generation, signal);
      if (disposed) throw unavailable();
      if (!sameBinding(binding, store.getBinding()) || generation !== current) continue;
      if (generation.failed || !generation.clientId || generation.controller.signal.aborted) throw unavailable();
      return { binding, generation };
    }
  }

  function assertBinding(expected, binding) {
    const latest = store.getBinding();
    if (!Number.isSafeInteger(expected) || expected < 0) throw invalid();
    if (latest.binding_version !== expected || !sameBinding(binding, latest)) {
      throw error(409, 'BINDING_VERSION_CONFLICT', '绑定版本已变化，请重新查询待答事项');
    }
    if (!latest.bound) throw error(409, 'NO_BOUND_SESSION', '当前没有绑定会话');
  }

  const bridge = {
    get available() { return capable && !disposed && !current?.failed; },
    ready: undefined,
    async list(signal) {
      const { binding } = await ensureBinding(signal);
      return { session_id: binding.session_id, binding_version: binding.binding_version,
        items: [...entries.values()].filter(entry => !entry.claimed && sameBinding(entry.generation.binding, binding))
          .map(entry => structuredClone(entry.item)) };
    },
    async respond(input, signal) {
      if (!record(input) || !bounded(input.interactionId, 200)) throw invalid();
      const originalBinding = store.getBinding();
      assertBinding(input.expectedBindingVersion, originalBinding);
      const { binding, generation } = await ensureBinding(signal);
      assertBinding(input.expectedBindingVersion, originalBinding);
      const entry = entries.get(input.interactionId);
      if (!entry || entry.generation !== generation) throw stale();
      if (entry.claimed) throw error(409, 'INTERACTION_BUSY', '该事项已有答复正在提交，请查询后续状态');
      const value = answerValue(entry.item, input);
      entry.claimed = true;
      let dispatched = false;
      try {
        await nextTurn(undefined, signal ? { signal } : undefined);
        signal?.throwIfAborted();
        assertBinding(input.expectedBindingVersion, binding);
        if (disposed || current !== generation || generation.controller.signal.aborted) throw unavailable();
        if (entries.get(input.interactionId) !== entry) throw stale();
        const handler = connection.createSharedFetchHandler('/api');
        const rpcId = randomUUID();
        const request = new Request('http://localhost/api/$events/result', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          ...(signal ? { signal } : {}),
          body: JSON.stringify({ type: 'client-request', rpcId, method: '$events/result',
            payload: { args: { clientId: generation.clientId, eventId: entry.eventId, outcome: { kind: 'result', value } } } }),
        });
        dispatched = true;
        const response = await handler.fetch(request, generation.peer);
        const result = await response.json();
        if (!response.ok || result?.type !== 'server-response' || result.rpcId !== rpcId || result.result?.ok !== true) throw unavailable();
        // Native settlement itself broadcasts cancel before the RPC returns.
        // Success means submitted, including a competing native answer's no-op.
        return { accepted: true, interaction_id: input.interactionId, session_id: binding.session_id,
          binding_version: binding.binding_version, status: 'submitted',
          ...(!sameBinding(binding, store.getBinding()) ? { binding_changed: true } : {}) };
      } catch (failure) {
        // Errors after dispatch can be ambiguous and may include private native
        // transport details. Keep the claim and expose only a fixed safe error.
        if (dispatched) throw unavailable();
        throw failure;
      } finally {
        // After dispatch an uncertain result must never authorize a second answer.
        if (!dispatched && entries.get(input.interactionId) === entry) entry.claimed = false;
      }
    },
    dispose() {
      if (disposal) return disposal;
      disposed = true;
      entries.clear();
      for (const generation of generations) retire(generation);
      disposal = Promise.allSettled([...generations].map(generation => generation.done)).then(() => {});
      return disposal;
    },
  };
  // Missing/temporarily unavailable native capability is represented by available
  // and list errors, never an unhandled initialization rejection.
  bridge.ready = capable ? ensureBinding().then(() => {}, () => {}) : Promise.resolve();
  return bridge;
}
