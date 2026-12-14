import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ApiError, terminal } from './protocol.mjs';
import { acknowledgeGuidance, cancelView, guidanceEntries, waitingGuidance } from './task-control.mjs';
import { discardProgressText, evaluateProgress, flushProgress, progressSource } from './progress.mjs';
import { publicText } from './flash.mjs';
import { finalExcerpt } from './result-excerpt.mjs';

const closedTurn = (event) => event.type === 'turn/start' || event.type === 'turn/end';
const invalidatesReply = new Set(['turn/start', 'step/start', 'user/message', 'assistant/message', 'tool/call',
  'tool/result', 'tool/ptc-dispatch', 'approval/asked', 'approval/decided']);
const contextSources = new Set(['agent-instructions', 'runtime-context', 'skill-catalog', 'time-context']);
const timestamp = () => new Date().toISOString();
const terminalEffects = {
  completed: ['completed', '这轮工作已结束，暂时没有可确认的结果说明。'],
  aborted: ['cancelled', 'DSH 已停止该任务。'],
  blocked: ['failed', 'DSH 拒绝了任务轮次的执行。'],
  error: ['failed', 'DSH 执行任务时出错，请在电脑查看详情。'],
  'max-tokens': ['failed', 'DSH 输出达到上限，任务结果可能不完整。'],
};
const toolCategories = new Map([
  ['bash', '命令执行'], ['pwsh', '命令执行'], ['terminal', '命令执行'],
  ['read_file', '文件读取'], ['write_file', '文件写入'], ['edit_file', '文件编辑'],
  ['web_search', '联网检索'], ['ask_user_question', '用户提问'],
]);
const getCategory = (name) => toolCategories.get(name) ?? '工具调用';

function normalizeQueueEntry(message) {
  return { id: message.id, requestId: message.source?.rpcId };
}

function normalizedProjection(values) {
  const nextTurn = values?.inbox?.['next-turn'];
  const nextStep = values?.inbox?.['next-step'];
  const questions = values?.userQuestions?.active;
  return {
    queue: Array.isArray(nextTurn) && Array.isArray(nextStep)
      ? { 'next-turn': nextTurn.map(normalizeQueueEntry), 'next-step': nextStep.map(normalizeQueueEntry) } : null,
    questions: Array.isArray(questions) ? questions.filter((item) => typeof item.callId === 'string')
      .map(({ callId, state }) => ({ callId, state })) : null,
  };
}

// Cordis calls this middleware before the actual answerer. Its return value and
// rejection come from next(), and observational errors stay inside the plugin.
export async function observeQuestion(request, next, observe) {
  let release;
  try { release = observe(request); } catch { /* keep the answer path independent */ }
  try { return await next(); }
  finally { try { release?.(); } catch { /* keep the answer path independent */ } }
}

export function createFollowers({ store, controller, emit, accept, isGuiding, experience, summarize, retryMs = 500 }) {
  const slots = new Map();
  let disposed = false;

  function taskAt(sessionId, requestId) {
    if (typeof requestId !== 'string') return undefined;
    const task = requestId.startsWith('qi-guide-')
      ? store.sessionActiveTasks(sessionId).find((task) => task.guidance?.[requestId]) : store.taskForRequest(requestId);
    return task?.session_id === sessionId && task.status !== 'rejected' && !terminal.has(task.status) ? task : undefined;
  }

  function finishTask(task, reply) {
    if (waitingGuidance(task) || guidanceEntries(task).some(({ phase }) => phase === 'running')) return false;
    if (!task.last_outcome) return false;
    const { kind, seq } = task.last_outcome;
    const effect = Object.hasOwn(terminalEffects, kind) ? terminalEffects[kind] : undefined;
    if (effect) {
      const [next, fallback] = effect;
      const summary = next === 'completed' && reply ? reply : fallback;
      status(task, next, `task.${next}`, summary, seq);
    } else status(task, 'unknown', 'session.state_changed', '暂时无法确认 DSH 任务的结束状态。', seq);
    return true;
  }

  function status(task, next, event, summary, seq) {
    if (!task || task.status === next || terminal.has(task.status)) return;
    task.status = next;
    task.updated_at = timestamp();
    if (next === 'running') task.started_at ??= task.updated_at;
    if (next === 'completed' || next === 'cancelled') task.result_summary = summary;
    if (next === 'failed') task.error_summary = summary;
    store.saveTask(task);
    if (event) emit(event, task.session_id, task, summary, seq);
    // Wait for the task + follower transaction to commit, then re-read the terminal evidence.
    if (experience && terminal.has(next)) queueMicrotask(async () => {
      if (disposed) return;
      try {
        const saved = store.task(task.task_id);
        if (saved?.status === next) await experience.terminalTask(saved);
      } catch { /* Optional review never changes task delivery. */ }
    });
  }

  function queued(sessionId, entry, seq) {
    let task = taskAt(sessionId, entry.requestId);
    if (!task) return;
    const guide = task.guidance?.[entry.requestId];
    if (guide) {
      if (guide.phase !== 'pending') return;
      if (guide.queueItem !== entry.id) {
        guide.queueItem = entry.id;
        store.saveTask(task);
      }
      acknowledgeGuidance(store, task, guide);
      return;
    }
    if (!['submitting', 'accepted', 'queued', 'unknown'].includes(task.status)) return;
    task = accept(task, seq);
    if (task.turn_start !== undefined) return;
    task.queue_item_id = entry.id;
    store.saveTask(task);
    status(task, 'queued', 'task.queued', '任务已进入 DSH 队列。', seq);
  }

  function removedItem(slot, item, cancelled, seq) {
    const task = taskAt(slot.id, item.requestId);
    if (!task) return;
    const cancel = task.cancellation;
    const targeted = cancel?.items.some((target) => target.id === item.id && target.requestId === item.requestId);
    const guide = task.guidance?.[item.requestId];
    if (cancelled) {
      if (guide) guide.phase = 'removed';
      else task.original_removed = true;
    }
    if (targeted) {
      if (cancelled) {
        if (cancel.removed.length === 0) {
          status(task, 'cancel_requested', 'task.cancel_requested', '已请求移除该任务的排队项。', seq);
        }
        cancel.removed.push(item.id);
      } else cancel.lost.push(item.id);
      if (cancel.removed.length + cancel.lost.length === cancel.items.length) {
        delete task.cancellation;
        if (cancel.removed.length) {
          const entry = store.request(cancel.key);
          store.saveRequest(cancel.key, { ...entry, response: { data: cancelView(task) } });
        }
        if (!cancel.lost.length) status(task, 'cancelled', 'task.cancelled', '已从 DSH 队列移除该任务。', seq);
        else if (cancel.removed.length) {
          status(task, 'unknown', 'task.cancel_failed', '只移除了部分排队项，其余已离开队列。', seq);
        }
      }
    }
    if (targeted || cancelled) {
      store.saveTask(task);
      if (cancelled && !targeted && !task.cancellation && !waitingGuidance(task) &&
          !guidanceEntries(task).some(({ phase }) => phase === 'running') && !finishTask(task) && task.original_removed) {
        status(task, 'cancelled', 'task.cancelled', 'DSH 已移除该任务的排队项。', seq);
      }
    }
    return task;
  }

  function misplaced(task, guide, seq) {
    guide.phase = 'removed';
    store.saveTask(task);
    emit('session.state_changed', task.session_id, null, '一条插话进入了其他工作所在的轮次，未计入原任务。', seq);
    finishTask(task);
  }

  function observeReply(slot, turn, { seq, data }) {
    const content = data.message?.content;
    if (!turn?.taskId || data.interrupted || !Array.isArray(content) ||
        !content.some(part => part?.type === 'text' && typeof part.text === 'string' && part.text.trim())) return;
    turn.answered = true; // Existing experience evidence, independent of excerpt eligibility.
    if (store.hasKnowledge(slot.id)) return;
    if (!turn.exclusive || turn.uncertainSource || data.turn !== turn.number || data.step !== turn.step ||
        !Number.isSafeInteger(turn.step) || Object.keys(turn.tools).length || Object.keys(turn.approvals).length) return;
    const binding = store.binding();
    if (binding.session_id !== slot.id) return;
    const prose = summarize && publicText(content);
    const summary = (prose && finalExcerpt([{ type: 'text', text: prose }])) || finalExcerpt(content);
    if (prose || summary) slot.reply = { summary, prose, seq, step: turn.step, taskId: turn.taskId, version: binding.binding_version };
  }

  function ownsReply(slot, turn, task, seq, reply) {
    const binding = store.binding();
    return reply && turn.exclusive && !turn.uncertainSource && reply.taskId === task.task_id &&
      task.turn_start === turn.seq && task.user_seq < reply.seq && reply.seq < seq && reply.step === turn.step &&
      binding.session_id === slot.id && binding.binding_version === reply.version &&
      reply.version === task.binding_version_at_submit;
  }

  // Only the live, normally completed turn may wait for a bounded rewrite.
  // Never run the model inside persist(), during history replay or on a pending question.
  async function prepareCompletion(slot, { data, seq }, signal) {
    const { turn } = slot.state;
    const reply = slot.reply;
    if (!reply?.prose || data.reason?.kind !== 'completed' || !turn?.taskId || data.turn !== turn.number ||
        waits(slot).size || turn.progress?.failures) return;
    const current = () => {
      const task = store.task(turn.taskId);
      return slot.state.turn === turn && slot.reply === reply && task?.status === 'running' &&
        !waitingGuidance(task) && ownsReply(slot, turn, task, seq, reply);
    };
    if (!current()) return;
    const text = await summarize(reply.prose, signal);
    if (text && !signal.aborted && current()) reply.summary = text;
  }

  function applyEvent(slot, event) {
    const { seq, type, data } = event;
    const { id, state } = slot;
    const turn = state.turn;
    // A candidate lives only in this follower, never in its SQLite checkpoint.
    // Any later work, input or replacement message disqualifies it as a final answer.
    if (invalidatesReply.has(type)) slot.reply = undefined;
    switch (type) {
      case 'turn/start':
        state.turn = { number: data.turn, seq, exclusive: true, tools: {}, approvals: {}, claimed: [], guides: [] };
        break;
      case 'agent/inbox/spliced': {
        if (!['next-turn', 'next-step'].includes(data.target) || !Array.isArray(data.inserted)) break;
        const inserted = data.inserted.map(normalizeQueueEntry);
        for (const item of inserted) queued(id, item, seq);
        const queue = state.queue?.[data.target];
        if (queue && Number.isSafeInteger(data.start)) {
          const removeCount = data.removedCount ?? 0;
          if (data.start < 0 || data.start + removeCount > queue.length) state.queue = null;
          else {
            const removed = queue.splice(data.start, removeCount, ...inserted);
            for (const item of removed) {
              const cancelled = data.outcome === 'canceled';
              const task = removedItem(slot, item, cancelled, seq);
              if (turn && !cancelled && task) turn.claimed.push(task.task_id);
            }
          }
        }
        break;
      }
      case 'user/message': {
        if (!turn) break;
        const source = data.source;
        if (source?.kind === 'user-question-reply') {
          state.questions = state.questions?.filter((item) => item.callId !== source.callId) ?? null;
        }
        if (['user', 'retry', 'user-question-reply'].includes(source?.kind)) {
          let task = taskAt(id, source.rpcId);
          const guide = task?.guidance?.[source.rpcId];
          if (!task || (turn.taskId && task.task_id !== turn.taskId)) {
            turn.exclusive = false;
            delete turn.progress;
            if (guide) { acknowledgeGuidance(store, task, guide); misplaced(task, guide, seq); }
            break;
          }
          task = accept(task, seq);
          if (guide) {
            delete turn.progress;
            if (!turn.exclusive && !turn.original) {
              acknowledgeGuidance(store, task, guide);
              misplaced(task, guide, seq);
              break;
            }
            guide.phase = 'running';
            (turn.guides ??= []).push(guide.id);
          } else {
            if (task.turn_start !== undefined && task.turn_start !== turn.seq && !task.turn_end) break;
            if (task.request_id === source.rpcId) {
              turn.original = true;
              if (source.kind === 'user' && turn.exclusive) {
                experience?.observeGoal(task, data.content ?? data.message?.content);
              }
            }
          }
          turn.taskId = task.task_id;
          task.turn_start = turn.seq;
          task.user_seq = seq;
          store.saveTask(task);
          if (!task.started_at) status(task, 'running', 'task.started', 'DSH 已开始执行任务。', seq);
          else status(task, 'running');
          if (guide) acknowledgeGuidance(store, task, guide);
        } else if (!contextSources.has(source?.kind)) {
          turn.uncertainSource = true;
          discardProgressText(turn.progress);
        }
        break;
      }
      case 'assistant/message':
        observeReply(slot, turn, event);
        break;
      case 'step/start':
      case 'step/end':
        if (turn?.number === data.turn) turn.step = data.step;
        break;
      case 'tool/call':
        if (turn?.number === data.turn && typeof data.callId === 'string') {
          turn.tools[`call:${data.callId}`] = { category: getCategory(data.name), ask: data.name === 'ask_user_question', since: event.time };
        }
        break;
      case 'tool/result':
        if (turn?.number === data.turn) delete turn.tools[`call:${data.message?.toolCallId}`];
        break;
      case 'approval/asked':
        if (turn && typeof data.id === 'string') {
          turn.approvals[`approval:${data.id}`] = { seq, callId: data.callId };
        }
        break;
      case 'approval/decided':
        if (turn) delete turn.approvals[`approval:${data.id}`];
        state.reported = state.reported.filter((id) => id !== `approval:${data.id}`);
        break;
      case 'turn/end': {
        const reply = slot.reply;
        slot.reply = undefined;
        if (turn?.number !== data.turn) break;
        const task = turn.taskId ? store.task(turn.taskId) : undefined;
        if (task && !terminal.has(task.status)) {
          const original = turn.original || (turn.original === undefined && !turn.guides?.length && !task.turn_end);
          if (original) task.turn_end = seq;
          if (!turn.exclusive) task.experience_ambiguous = true;
          if (original || turn.exclusive) task.last_outcome = { kind: data.reason?.kind, seq, answered: Boolean(turn.answered) };
          for (const guideId of turn.guides ?? []) {
            const guide = task.guidance[guideId];
            if (turn.exclusive || original) guide.phase = 'done';
            else {
              guide.phase = 'removed';
              emit('session.state_changed', id, null, '一条插话进入了其他工作所在的轮次，未计入原任务。', seq);
            }
          }
          store.saveTask(task);
          const usable = ownsReply(slot, turn, task, seq, reply);
          if (!finishTask(task, usable ? reply.summary : undefined)) status(task, 'queued', 'task.queued', '任务还有引导等待处理。', seq);
        }
        for (const id of new Set(turn.claimed)) {
          if (id !== turn.taskId) status(store.task(id), 'unknown', 'session.state_changed', '暂时无法确认排队任务的执行状态。', seq);
        }
        state.reported = state.reported.filter((id) => id.startsWith('question:'));
        state.turn = null;
        break;
      }
    }
    if (turn?.exclusive && turn.taskId && state.turn === turn &&
        ['step/start', 'tool/call', 'tool/result', 'assistant/message'].includes(type)) {
      const binding = store.binding();
      if (binding.session_id !== id) delete turn.progress;
      else if (type !== 'assistant/message' || (!turn.uncertainSource && !store.hasKnowledge(id))) evaluateProgress(turn, event, binding.binding_version,
        summarize && type === 'assistant/message' && !data.interrupted ? publicText(data.message?.content, true) : undefined);
    }
    state.cursor = seq;
    state.anchor = { type, time: event.time };
  }

  function applyProjection(slot, values) {
    Object.assign(slot.state, normalizedProjection(values));
    if (slot.state.questions) {
      const activeIds = new Set(slot.state.questions.map((item) => `question:${item.callId}`));
      slot.state.reported = slot.state.reported.filter((id) => !id.startsWith('question:') || activeIds.has(id) ||
        slot.liveQuestions.has(id) || slot.state.turn?.tools[`call:${id.slice('question:'.length)}`]?.ask);
    }
    for (const queue of Object.values(slot.state.queue ?? {})) {
      for (const item of queue) queued(slot.id, item, slot.state.cursor);
    }
    // A missing item is not proof of consumption. Once the original turn has
    // closed, a previously queued item with no user/message remains unknown.
    if (!slot.state.turn && slot.state.queue) {
      const pending = new Set(Object.values(slot.state.queue).flat().map((item) => item.requestId));
      for (const task of store.sessionActiveTasks(slot.id)) {
        if (task.status === 'queued' && !task.cancellation && !pending.has(task.request_id) && !waitingGuidance(task)) {
          status(task, 'unknown', 'session.state_changed', '暂时无法确认排队任务的执行状态。', slot.state.cursor);
        }
      }
    }
  }

  function reconcileGuidance(slot) {
    for (const task of store.sessionActiveTasks(slot.id)) {
      const unsent = guidanceEntries(task).filter((guide) => guide.phase === 'pending' &&
        !isGuiding(guide.id) && !store.request(guide.key)?.response);
      if (!unsent.length) continue;
      for (const guide of unsent) guide.phase = 'unsent';
      store.saveTask(task);
      finishTask(task);
    }
  }

  function waits(slot) {
    const { state } = slot;
    const pending = new Map();
    if (state.turn) {
      for (const [id, item] of Object.entries(state.turn.approvals)) {
        const tool = state.turn.tools[`call:${item.callId}`];
        pending.set(id, { blocking: true, seq: item.seq, summary: tool
          ? `有一项${tool.category}需要在电脑上审批。` : 'DSH 有一项操作需要在电脑上审批。' });
      }
      for (const [id, item] of slot.liveQuestions) {
        if (item.seq > state.cursor || item.seq < state.turn.seq) continue;
        pending.set(id, { blocking: true, seq: item.seq, summary: 'DSH 有一个问题需要在电脑上回答。' });
      }
    }
    for (const item of state.questions ?? []) {
      const id = `question:${item.callId}`;
      if (item.state === 'continued' && !pending.has(id)) {
        pending.set(id, { blocking: false, seq: state.cursor, summary: 'DSH 还有一个问题可以在电脑上补答。' });
      }
    }
    return pending;
  }

  function publishWaiting(slot) {
    const { state } = slot;
    const task = state.turn?.taskId ? store.task(state.turn.taskId) : undefined;
    const attributed = state.turn?.exclusive ? task : undefined;
    const pending = waits(slot);
    const blocking = [...pending.values()].some((item) => item.blocking);
    const coversForeground = !state.turn || (slot.coverageStart !== undefined && state.turn.seq > slot.coverageStart);
    const phase = !state.turn ? 'idle' : blocking ? 'waiting_user' : Object.keys(state.turn.tools).length ? 'tool' : 'model';
    if (state.activity?.phase !== phase) state.activity = { phase, since: timestamp() };
    if (task?.status === 'unknown' && task.turn_start === state.turn?.seq && (blocking || coversForeground)) status(task, 'running');
    if (attributed?.status === 'running' && blocking) status(attributed, 'waiting_user');
    if (task?.status === 'waiting_user' && (!attributed || !blocking)) {
      if (coversForeground || !attributed) status(task, 'running');
      else status(task, 'unknown', 'session.state_changed', '暂时无法确认 DSH 会话中的待处理输入。', state.cursor);
    }
    for (const [id, item] of pending) {
      if (state.reported.includes(id)) continue;
      emit('task.needs_user', slot.id, item.blocking ? attributed : undefined, item.summary, item.seq);
      state.reported.push(id);
    }
    state.reported = state.reported.filter((id) => !id.startsWith('request:') || pending.has(id));
  }

  function publishProgress(slot, readyReport, rewritten) {
    const { turn, cursor } = slot.state;
    if (!turn?.exclusive || !turn.taskId || !turn.progress || slot.finishing) return;
    const binding = store.binding();
    if (binding.session_id !== slot.id || turn.progress.bindingVersion !== binding.binding_version) {
      delete turn.progress;
      return;
    }
    const task = store.task(turn.taskId);
    if (!task || task.status !== 'running' || task.turn_start !== turn.seq || task.session_id !== slot.id) return;
    if (waitingGuidance(task)) {
      delete turn.progress;
      return;
    }
    if (slot.reply || (readyReport && turn.progress.pending !== readyReport)) return;
    const report = flushProgress(turn, task.last_progress_at, Date.now(), pending => {
      const prose = progressSource(pending);
      if (readyReport || !summarize || !prose || turn.progress.failures || turn.uncertainSource ||
          task.binding_version_at_submit !== binding.binding_version ||
          (pending.importance !== 'high' && store.reporting().mode !== 'detailed')) return false;
      if (slot.rewriting === pending) return true;
      slot.rewriting = pending;
      const { signal } = slot.connection;
      const step = turn.step;
      queueMicrotask(async () => {
        try {
          if (signal.aborted || slot.state.turn !== turn || turn.progress?.pending !== pending) return;
          const text = await summarize(prose, signal);
          if (signal.aborted || slot.state.turn !== turn || turn.progress?.pending !== pending ||
              !progressSource(pending)) return;
          persist(slot, () => {
            if (step !== turn.step) discardProgressText(turn.progress);
            else publishProgress(slot, pending, text);
          });
        } catch { slot.connection?.abort(); }
        finally { if (slot.rewriting === pending) slot.rewriting = undefined; }
      });
      return true;
    });
    if (!report) return;
    const speech = report === readyReport && rewritten
      ? rewritten + (report.importance === 'high' ? 'DSH 已从检查转入修改。' : '') : undefined;
    const summary = speech && [...speech].length <= 2000 ? speech : report.summary;
    if (!summary) return;
    task.last_progress_at = Date.now();
    store.saveTask(task);
    emit('task.progress', slot.id, task, summary, cursor, report.importance);
  }

  function persist(slot, action) {
    try {
      store.transaction(() => {
        action();
        store.saveFollower(slot.id, slot.state);
      });
    } catch (error) {
      slot.reply = undefined;
      slot.state = store.follower(slot.id) ?? { turn: null, queue: null, questions: null, reported: [] };
      throw error;
    }
  }

  function queueWaiting(slot) {
    if (slot.waitingUpdate) return;
    slot.waitingUpdate = setImmediate(() => {
      slot.waitingUpdate = null;
      if (!slot.ready || slot.stopping.signal.aborted) return;
      try { persist(slot, () => publishWaiting(slot)); }
      catch { slot.connection?.abort(); }
    });
  }

  async function attach(slot, snapshot, api, address, signal) {
    if (snapshot?.type !== 'snapshot' || !Number.isSafeInteger(snapshot.cursor) || snapshot.cursor < -1) throw Error('Invalid snapshot');
    const previous = slot.state.cursor;
    if (previous !== undefined && previous > snapshot.cursor) throw Error('Host cursor regressed');
    let events = snapshot.records.map(({ event }) => event);
    if (previous >= 0 && slot.state.anchor) {
      let anchor = events.find((event) => event.seq === previous);
      if (!anchor) {
        const page = await api.page({ address, throughSeq: previous, maxMessages: 1 }, signal);
        anchor = page.records.at(-1)?.event;
      }
      if (anchor?.seq !== previous || anchor.type !== slot.state.anchor.type || anchor.time !== slot.state.anchor.time) {
        throw Error('Host event prefix changed');
      }
    }
    const needsHistory = () => previous === undefined
      ? events[0]?.seq > 0 && !events.some(closedTurn)
      : snapshot.cursor > previous && (events[0]?.seq ?? snapshot.cursor + 1) > previous + 1;
    while (needsHistory()) {
      const beforeSeq = events[0]?.seq ?? snapshot.cursor + 1;
      const page = await api.page({ address, throughSeq: snapshot.cursor, beforeSeq, maxMessages: 80 }, signal);
      const older = page.records.map(({ event }) => event);
      if (older.at(-1)?.seq !== beforeSeq - 1) throw Error('History gap');
      events = [...older, ...events];
    }
    if (previous !== undefined) events = events.filter((event) => event.seq > previous);
    else {
      const boundary = events.findLastIndex(closedTurn);
      if (boundary >= 0) events = events.slice(boundary);
    }
    const firstSeq = previous === undefined ? (events[0]?.seq ?? snapshot.cursor + 1) : previous + 1;
    if (events.length !== snapshot.cursor + 1 - firstSeq || events.some((event, index) => event.seq !== firstSeq + index)) {
      throw Error('History gap');
    }
    signal.throwIfAborted();
    slot.coverageStart ??= snapshot.cursor;
    persist(slot, () => {
      for (const event of events) applyEvent(slot, event);
      slot.state.cursor = snapshot.cursor;
      if (snapshot.projections?.asOfSeq === snapshot.cursor) {
        applyProjection(slot, snapshot.projections.values);
        if (slot.state.queue) reconcileGuidance(slot);
      }
      else { slot.state.queue = null; slot.state.questions = null; }
      publishWaiting(slot);
    });
    slot.ready = true;
  }

  function refresh(slot, api) {
    slot.wantProjection = true;
    if (slot.refreshing) return;
    slot.refreshing = true;
    const connection = slot.connection;
    void (async () => {
      try {
        while (slot.wantProjection && !connection.signal.aborted) {
          slot.wantProjection = false;
          const signal = AbortSignal.any([connection.signal, AbortSignal.timeout(5000)]);
          const projection = await api.projections({ sessionId: slot.id }, signal);
          signal.throwIfAborted();
          slot.projection = projection?.kind === 'sequenced' ? projection : null;
          applyRefresh(slot);
        }
      } catch { connection.abort(); }
      finally {
        slot.refreshing = false;
        if (slot.wantProjection && slot.ready && slot.connection !== connection) refresh(slot, controller());
      }
    })();
  }

  function applyRefresh(slot) {
    const projection = slot.projection;
    if (!projection || projection.asOfSeq > slot.state.cursor) return;
    slot.projection = null;
    if (projection.asOfSeq !== slot.state.cursor) return;
    persist(slot, () => applyProjection(slot, projection.values));
    queueWaiting(slot);
  }

  async function follow(slot) {
    const address = { kind: 'session', sessionId: slot.id };
    while (!slot.stopping.signal.aborted) {
      slot.connection = new AbortController();
      slot.projection = null;
      const signal = AbortSignal.any([slot.stopping.signal, slot.connection.signal]);
      let stream;
      let opening;
      try {
        const api = controller();
        if (typeof api?.follow !== 'function' || typeof api?.page !== 'function') throw Error('Host unavailable');
        stream = api.follow({ address }, signal);
        opening = setTimeout(() => slot.connection.abort(), 5000);
        opening.unref();
        const { value } = await stream.next();
        await attach(slot, value, api, address, signal);
        clearTimeout(opening);
        reconcile();
        for await (const message of stream) {
          if (signal.aborted) break;
          if (message.type !== 'event' || message.event.seq !== slot.state.cursor + 1) throw Error('Event gap');
          const { type, data } = message.event;
          const refreshNeeded = ['turn/end', 'agent/inbox/spliced', 'tool/ptc-dispatch'].includes(type) ||
            (type === 'tool/result' && slot.state.turn?.tools[`call:${data.message?.toolCallId}`]?.ask) ||
            (type === 'user/message' && data.source?.kind === 'user-question-reply');
          if (summarize && type === 'turn/end') {
            slot.finishing = true;
            try { await prepareCompletion(slot, message.event, signal); }
            finally { slot.finishing = false; }
            if (signal.aborted) break;
          }
          persist(slot, () => applyEvent(slot, message.event));
          applyRefresh(slot);
          if (refreshNeeded) refresh(slot, api);
          queueWaiting(slot);
          if (type === 'turn/end') reconcile();
        }
      } catch { /* recover from the durable checkpoint */ }
      finally {
        clearTimeout(opening);
        slot.ready = false;
        slot.connection.abort();
        try { await stream?.return?.(); } catch { /* closed by host */ }
      }
      if (!slot.stopping.signal.aborted) {
        try {
          store.transaction(() => {
            for (const task of store.sessionActiveTasks(slot.id)) {
              if (['accepted', 'queued', 'running', 'waiting_user'].includes(task.status)) {
                status(task, 'unknown', 'session.state_changed', 'DSH 会话暂时无法同步。', slot.state.cursor);
              }
            }
          });
        } catch { /* health remains degraded until recovery */ }
        await delay(retryMs, undefined, { signal: slot.stopping.signal }).catch(() => {});
      }
    }
  }

  function stop(slot) {
    slot.stopping.abort();
    clearImmediate(slot.waitingUpdate);
    slot.liveQuestions.clear();
    slots.delete(slot.id);
  }

  function reconcile() {
    if (disposed) return;
    const desired = new Set(store.liveSessions());
    const bound = store.binding().session_id;
    if (bound) desired.add(bound);
    for (const slot of slots.values()) if (!desired.has(slot.id)) stop(slot);
    for (const id of desired) {
      if (slots.has(id)) continue;
      const state = store.follower(id) ?? { turn: null, queue: null, questions: null, reported: [] };
      const slot = { id, state, stopping: new AbortController(), ready: false, liveQuestions: new Map() };
      slots.set(id, slot);
      void follow(slot);
    }
  }

  const progressTimer = setInterval(() => {
    for (const slot of slots.values()) {
      if (!slot.ready || !slot.state.turn?.progress) continue;
      try { persist(slot, () => publishProgress(slot)); }
      catch { slot.connection?.abort(); }
    }
  }, 1000);
  progressTimer.unref();

  return {
    reconcile,
    finishTask,
    degraded: () => [...slots.values()].some((slot) => !slot.ready),
    current(id, seq) {
      const slot = slots.get(id);
      return slot?.ready && !slot.connection.signal.aborted && slot.state.cursor === seq ? slot.state : undefined;
    },
    async readyCursor(id, throughSeq = -1) {
      const slot = slots.get(id);
      if (!slot) throw new ApiError('DSH_UNAVAILABLE');
      const signal = AbortSignal.any([slot.stopping.signal, AbortSignal.timeout(2500)]);
      while (!slot.ready || slot.state.cursor < throughSeq) {
        try { await delay(20, undefined, { signal }); } catch { throw new ApiError('DSH_UNAVAILABLE'); }
      }
      return slot.state.cursor;
    },
    pending(id) {
      const slot = slots.get(id);
      if (!slot?.ready) return undefined;
      if (waits(slot).size) return true;
      if (slot.state.questions === null) return undefined;
      if (!slot.state.turn || slot.state.turn.seq > slot.coverageStart) return false;
      return undefined;
    },
    observe(request) {
      const session = request.agent?.session;
      const slot = slots.get(session?.id);
      if (!slot || !Number.isSafeInteger(session.seq)) return;
      const key = request.wait?.callId ? `question:${request.wait.callId}` : `request:${randomUUID()}`;
      slot.liveQuestions.set(key, { seq: session.seq - 1 });
      queueWaiting(slot);
      return () => {
        slot.liveQuestions.delete(key);
        queueWaiting(slot);
      };
    },
    close() {
      disposed = true;
      clearInterval(progressTimer);
      for (const slot of slots.values()) stop(slot);
    },
  };
}
