// Disposable M4 profile only. Protocol experiment based on the owner stream described in
// 8025443, docs/protocols/DSH_VOICE_INTERACTIONS_DRAFT.md. No general tool approvals.
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { ApiError, requireInput } from './protocol.mjs';

const text = value => typeof value === 'string' && value.trim() && value.length <= 220 &&
  !/[\p{C}]|Bearer\s|password|secret|token|api.?key|sk-|[\\\/]/iu.test(value);

function presentation(frame) {
  const request = frame.request;
  if (frame.event === 'approval/request' && request?.toolName === 'qi_m4_approve') {
    return { kind: 'approval', approval_scope: 'once', tool_name: request.toolName,
      action_summary: '在隔离测试工作区追加一条合成验收记录，只执行一次，不影响其他文件' };
  }
  if (frame.event !== 'user-questions/request' || request?.questions?.length !== 1) return;
  const [q] = request.questions;
  if (!q || q.intent || q.multiSelect || !text(q.question) || !text(q.id) || !Array.isArray(q.options)) return;
  const labels = q.options.map(option => option?.label);
  if (!labels.length || labels.length > 6 || !labels.every(text) || new Set(labels).size !== labels.length) return;
  return { kind: 'question', questions: [{ id: q.id, question: q.question, options: labels.map(label => ({ label })) }] };
}

function answer(item, body) {
  requireInput(body.kind === item.kind);
  if (item.kind === 'approval') {
    requireInput(body.answers === undefined && ['allow_once', 'deny'].includes(body.decision));
    return body.decision === 'allow_once' ? 'allowed-once' : 'rejected';
  }
  const [question] = item.questions;
  requireInput(body.decision === undefined && Array.isArray(body.answers) && body.answers.length === 1);
  const value = body.answers[0];
  requireInput(value?.id === question.id && Object.keys(value).length === 2 &&
    Array.isArray(value.selected) && value.selected.length === 1 &&
    question.options.some(({ label }) => label === value.selected[0]));
  return { answers: [{ id: question.id, selected: value.selected }] };
}

export function interactionLab(ctx, store, env = process.env) {
  if (env.QI_DSH_M4 !== '1' || !env.QI_DSH_M0_ROOT ||
      resolve(env.QI_DSH_M0_ROOT, 'home') !== env.DSH_HOME || env.QI_DSH_DATA_DIR) return;
  let channel;
  let closed = false;
  const entries = new Map();
  function stop() {
    entries.clear();
    channel?.abort.abort();
    channel = undefined;
  }

  async function observe(stream) {
    try {
      const connection = ctx.get('connection');
      const gateway = ctx.get('typertGateway');
      stream.peer = connection.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' });
      stream.handler = connection.createSharedFetchHandler('/api');
      const frames = await gateway.wireStream.open('$events', { args: {} }, (async function* () {})(),
        stream.peer, stream.abort.signal);
      for await (const frame of frames) {
        if (channel !== stream || stream.abort.signal.aborted) return;
        if (frame.type === 'ready') {
          stream.client = frame.clientId;
          stream.ready.resolve();
        } else if (frame.type === 'cancel') {
          entries.delete(frame.eventId);
        } else if (frame.type === 'waterfall' && frame.agentId === stream.session_id && frame.eventId &&
                   !stream.seen.has(frame.eventId)) {
          stream.seen.add(frame.eventId);
          const details = presentation(frame);
          if (details) entries.set(frame.eventId, { interaction_id: randomUUID(), ...details });
        }
      }
    } catch {
      // Do not forward native errors or payloads.
    } finally {
      if (channel === stream) stop();
      stream.ready.resolve();
      await stream.peer?.dispose();
    }
  }

  async function list() {
    const binding = store.binding();
    if (!binding.session_id) throw new ApiError('NO_BOUND_SESSION');
    if (!channel || channel.binding_version !== binding.binding_version) {
      stop();
      channel = { ...binding, ready: Promise.withResolvers(), abort: new AbortController(), seen: new Set() };
      void observe(channel).catch(() => {});
    }
    const stream = channel;
    if (!stream) throw new ApiError('INTERACTION_UNAVAILABLE');
    await Promise.race([stream.ready.promise, new Promise(resolve => setTimeout(resolve, 2000).unref())]);
    await tick();
    if (closed || channel !== stream || !stream.client) throw new ApiError('INTERACTION_UNAVAILABLE');
    return { session_id: binding.session_id, binding_version: binding.binding_version, items: [...entries.values()] };
  }

  async function respond(id, body) {
    const snapshot = await list();
    if (body.expected_binding_version !== snapshot.binding_version) throw new ApiError('BINDING_VERSION_CONFLICT');
    const entry = [...entries].find(([, item]) => item.interaction_id === id);
    if (!entry) throw new ApiError('INTERACTION_STALE');
    const [eventId, item] = entry;
    const value = answer(item, body);
    const { peer, handler, client: clientId } = channel;
    // Never reopen a dispatched item on timeout, even with a different idempotency key.
    entries.delete(eventId);
    const rpcId = randomUUID();
    try {
      const result = await handler.fetch(new Request('http://localhost/api/$events/result', {
        method: 'POST', signal: AbortSignal.timeout(4000), headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', method: '$events/result', rpcId,
          payload: { args: { eventId, clientId, outcome: { kind: 'result', value } } } }),
      }), peer);
      const reply = await result.json();
      if (!result.ok || reply.rpcId !== rpcId || reply.type !== 'server-response' || reply.result?.ok !== true) {
        throw new Error();
      }
    } catch { throw new ApiError('INTERACTION_UNAVAILABLE'); }
    return { accepted: true, status: 'submitted', interaction_id: id, session_id: snapshot.session_id,
      binding_version: snapshot.binding_version };
  }
  return { list, respond, stop, close() { closed = true; stop(); } };
}
