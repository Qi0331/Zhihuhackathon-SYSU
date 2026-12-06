import { randomUUID } from 'node:crypto';
import { PluginApiError, truncateUnicode } from './auth.js';
import {
  classifyApprovalAsked,
  classifyAssistantMilestone,
  classifyToolCall,
  classifyToolResult,
  classifyTurnEnd,
  extractPublicText,
  sanitizeSummary,
} from './event-classifier.js';
import { TERMINAL_TASK_STATUSES } from './store.js';

function mapRemoteError(error, fallbackCode = 'INTERNAL_ERROR', fallbackMessage = 'DSH 操作失败') {
  if (error instanceof PluginApiError) return error;
  const code = error && typeof error === 'object' ? error.code : undefined;
  if (code === 'session/not-found' || code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
    return new PluginApiError(404, 'SESSION_NOT_FOUND', '目标 DSH 会话不存在', false);
  }
  if (code === 'workspace/not-found') {
    return new PluginApiError(400, 'INVALID_ARGUMENT', '指定的工作区不存在', false);
  }
  if (code === 'gateway/bad-request') {
    return new PluginApiError(400, 'INVALID_ARGUMENT', '请求参数不符合 DSH 要求', false);
  }
  if (code === 'session/agent-busy') {
    return new PluginApiError(409, 'STEER_UNSAFE', '当前会话状态不允许该操作', true);
  }
  if (code === 'session/queue-item-not-found') {
    return new PluginApiError(409, 'CANCEL_UNSAFE', '目标排队任务已不在队列中，无法安全移出', false);
  }
  return new PluginApiError(500, fallbackCode, fallbackMessage, false);
}

/**
 * Tracks plugin-submitted tasks and optional manual turns on the bound DSH session,
 * bridging native DSH Session/Agent events into V1.0 SSE events with strict ownership checks.
 */
export function createTaskTracker({
  sessionController,
  agents,
  store,
  options,
  sse,
}) {
  // Per-session live turn state: sessionId -> activeTurn
  const activeTurns = new Map();
  // Detect live events arriving while passive recovery reads are in flight.
  const sessionRevisions = new Map();
  // L1 throttle timestamps: sessionId -> lastNotifyMs
  const lastL1NotifyAt = new Map();

  function getOrCreateTurn(sessionId, turnNumber) {
    let turn = activeTurns.get(sessionId);
    if (!turn || (turnNumber !== undefined && turn.turnNumber !== turnNumber)) {
      turn = {
        turnNumber: turnNumber ?? null,
        ownerTaskId: null,
        ownerRequestId: null,
        isManual: false,
        pendingTools: new Map(), // callId -> { name, arguments }
        approvalPending: false,
        editsCount: 0,
        errorsCount: 0,
        lastAssistantText: '',
        bindingVersionAtSubmit: undefined,
      };
      activeTurns.set(sessionId, turn);
    }
    return turn;
  }

  function emitForSession(sessionId, eventSpec) {
    const binding = store.getBinding();
    const isCurrent = binding.bound && binding.session_id === sessionId;
    return sse.publish({
      ...eventSpec,
      session_id: sessionId,
      is_current_binding_at_event: isCurrent,
      binding_version_at_event: binding.binding_version,
    });
  }

  function shouldReportTurn(sessionId, turn) {
    if (turn.ownerTaskId) return true;
    if (!options.reportManualTurns) return false;
    const binding = store.getBinding();
    return binding.bound && binding.session_id === sessionId;
  }

  function applyL1Throttle(sessionId, level, notify) {
    if (level !== 'L1' || !notify) return notify;
    const throttleMs = options.l1ThrottleMs;
    if (throttleMs <= 0) return true;
    const now = Date.now();
    const prev = lastL1NotifyAt.get(sessionId) ?? 0;
    if (now - prev < throttleMs) return false;
    lastL1NotifyAt.set(sessionId, now);
    return true;
  }

  function onSessionEvent(session, event) {
    const sessionId = session?.id;
    if (!sessionId || !event || typeof event !== 'object') return;
    sessionRevisions.set(sessionId, (sessionRevisions.get(sessionId) || 0) + 1);
    const recoveredTurn = activeTurns.get(sessionId);
    if (recoveredTurn?.recoveryCursor !== undefined) {
      if (event.seq === recoveredTurn.recoveryCursor + 1) recoveredTurn.recoveryCursor = event.seq;
      else activeTurns.delete(sessionId); // A gap cannot preserve recovered ownership safely.
    }
    const type = event.type;
    const data = event.data || {};
    const reportingMode = store.getReportingMode().mode;

    if (type === 'turn/start') {
      getOrCreateTurn(sessionId, data.turn);
      return;
    }

    if (type === 'user/message') {
      const turn = getOrCreateTurn(sessionId);
      const rpcId = data.source?.rpcId;
      if (typeof rpcId === 'string' && rpcId.length > 0) {
        const task = store.getTaskByRequestId(rpcId);
        if (task && task.session_id === sessionId) {
          turn.ownerTaskId = task.task_id;
          turn.ownerRequestId = task.request_id;
          turn.isManual = false;
          turn.bindingVersionAtSubmit = task.binding_version_at_submit;
          const now = new Date().toISOString();
          if (!TERMINAL_TASK_STATUSES.has(task.status)) {
            store.updateTask(task.task_id, {
              status: task.status === 'cancel_requested' ? 'cancel_requested' : 'running',
              turn_number: turn.turnNumber,
              started_at: task.started_at || now,
              updated_at: now,
            });
          }
          emitForSession(sessionId, {
            type: 'task.started',
            task_id: task.task_id,
            level: 'L0',
            notify: false,
            summary: `任务已开始执行：${task.instruction_preview}`,
            binding_version_at_submit: task.binding_version_at_submit,
          });
          return;
        }
      }
      if (!turn.ownerTaskId && data.source?.kind === 'user') {
        turn.isManual = true;
      }
      return;
    }

    if (type === 'tool/call') {
      const turn = getOrCreateTurn(sessionId, data.turn);
      if (data.callId) {
        turn.pendingTools.set(data.callId, {
          name: String(data.name || 'tool'),
          arguments: data.arguments,
        });
      }
      if (!shouldReportTurn(sessionId, turn)) return;
      const cls = classifyToolCall({ toolName: data.name, rawArguments: data.arguments });
      if (cls.emit) {
        if (turn.ownerTaskId) {
          const task = store.getTask(turn.ownerTaskId);
          if (task && !TERMINAL_TASK_STATUSES.has(task.status) && task.status !== 'cancel_requested') {
            store.updateTask(task.task_id, { status: 'waiting_user' });
          }
        }
        emitForSession(sessionId, {
          type: cls.type,
          task_id: turn.ownerTaskId,
          level: cls.level,
          notify: true,
          summary: cls.summary,
          ...(turn.bindingVersionAtSubmit !== undefined
            ? { binding_version_at_submit: turn.bindingVersionAtSubmit }
            : {}),
        });
      }
      return;
    }

    if (type === 'tool/result') {
      const turn = getOrCreateTurn(sessionId, data.turn);
      const msg = data.message || {};
      const callInfo = turn.pendingTools.get(msg.toolCallId);
      turn.pendingTools.delete(msg.toolCallId);
      const toolName = callInfo?.name || msg.toolName || 'tool';
      if (/^(ask_user|user_question)/i.test(toolName) && turn.ownerTaskId) {
        // The native question tool returns an ordinary tool/result, not approval/decided.
        void refreshAfterQuestion(sessionId, turn);
      }
      const isError = Boolean(msg.isError || data.error);
      if (isError) turn.errorsCount += 1;
      if (/edit|write|patch|str_replace/i.test(toolName) && !isError) {
        turn.editsCount += 1;
      }
      if (!shouldReportTurn(sessionId, turn)) return;
      const cls = classifyToolResult({
        toolName,
        rawArguments: callInfo?.arguments,
        isError,
        errorReason: data.error?.reason,
        reportingMode,
      });
      if (cls.emit) {
        const notify = applyL1Throttle(sessionId, cls.level, cls.notify);
        emitForSession(sessionId, {
          type: cls.type,
          task_id: turn.ownerTaskId,
          level: cls.level,
          notify,
          summary: cls.summary,
          ...(turn.bindingVersionAtSubmit !== undefined
            ? { binding_version_at_submit: turn.bindingVersionAtSubmit }
            : {}),
        });
      }
      return;
    }

    if (type === 'approval/asked') {
      const turn = getOrCreateTurn(sessionId);
      turn.approvalPending = true;
      if (!shouldReportTurn(sessionId, turn)) return;
      if (turn.ownerTaskId) {
        const task = store.getTask(turn.ownerTaskId);
        if (task && !TERMINAL_TASK_STATUSES.has(task.status) && task.status !== 'cancel_requested') {
          store.updateTask(task.task_id, { status: 'waiting_user' });
        }
      }
      const cls = classifyApprovalAsked({
        toolName: data.toolName,
        reason: data.reason,
      });
      emitForSession(sessionId, {
        type: cls.type,
        task_id: turn.ownerTaskId,
        level: cls.level,
        notify: true,
        summary: cls.summary,
        ...(turn.bindingVersionAtSubmit !== undefined
          ? { binding_version_at_submit: turn.bindingVersionAtSubmit }
          : {}),
      });
      return;
    }

    if (type === 'approval/decided') {
      const turn = activeTurns.get(sessionId);
      if (turn) turn.approvalPending = false;
      if (turn?.ownerTaskId) {
        const task = store.getTask(turn.ownerTaskId);
        if (task && task.status === 'waiting_user' && !hasPendingQuestion(turn)) {
          store.updateTask(task.task_id, { status: 'running' });
        }
      }
      return;
    }

    if (type === 'assistant/message') {
      const turn = getOrCreateTurn(sessionId, data.turn);
      const content = data.message?.content;
      const text = extractPublicText(content);
      if (text) turn.lastAssistantText = text;
      const hasFollowingToolCalls = Array.isArray(content) && content.some((b) => b?.type === 'tool-call');
      if (!shouldReportTurn(sessionId, turn)) return;
      const cls = classifyAssistantMilestone({
        text,
        hasFollowingToolCalls,
        reportingMode,
      });
      if (cls.emit) {
        const notify = applyL1Throttle(sessionId, cls.level, cls.notify);
        emitForSession(sessionId, {
          type: cls.type,
          task_id: turn.ownerTaskId,
          level: cls.level,
          notify,
          summary: cls.summary,
          ...(turn.bindingVersionAtSubmit !== undefined
            ? { binding_version_at_submit: turn.bindingVersionAtSubmit }
            : {}),
        });
      }
      return;
    }

    if (type === 'turn/end') {
      const turn = activeTurns.get(sessionId);
      activeTurns.delete(sessionId);
      if (!turn) return;
      const reasonKind = data.reason?.kind || 'completed';
      const errorMessage = data.reason?.error?.message;
      const outcome = classifyTurnEnd({
        reasonKind,
        errorMessage,
        lastAssistantText: turn.lastAssistantText,
        editsCount: turn.editsCount,
        errorsCount: turn.errorsCount,
      });

      if (turn.ownerTaskId) {
        const task = store.getTask(turn.ownerTaskId);
        if (task && !TERMINAL_TASK_STATUSES.has(task.status)) {
          store.updateTask(task.task_id, {
            status: outcome.status,
            ...(outcome.status === 'failed'
              ? { error_summary: outcome.summary }
              : { result_summary: outcome.summary }),
          });
        }
        emitForSession(sessionId, {
          type: outcome.type,
          task_id: turn.ownerTaskId,
          level: outcome.level,
          notify: true,
          summary: outcome.summary,
          ...(turn.bindingVersionAtSubmit !== undefined
            ? { binding_version_at_submit: turn.bindingVersionAtSubmit }
            : {}),
        });
        return;
      }

      if (shouldReportTurn(sessionId, turn)) {
        emitForSession(sessionId, {
          type: outcome.type,
          task_id: null,
          level: outcome.level,
          notify: true,
          summary: outcome.summary,
        });
      }
    }
  }

  function onInboxInserted(payload) {
    const sessionId = payload?.agent?.id;
    const message = payload?.message;
    const rpcId = message?.source?.rpcId;
    if (!sessionId || !rpcId) return;
    const task = store.getTaskByRequestId(rpcId);
    if (!task || task.session_id !== sessionId || TERMINAL_TASK_STATUSES.has(task.status)) return;
    if (task.status === 'accepted') {
      store.updateTask(task.task_id, {
        status: 'queued',
        item_id: message.id || task.item_id,
      });
      emitForSession(sessionId, {
        type: 'task.queued',
        task_id: task.task_id,
        level: 'L0',
        notify: false,
        summary: `任务已进入会话队列：${task.instruction_preview}`,
        binding_version_at_submit: task.binding_version_at_submit,
      });
    } else if (message.id && !task.item_id) {
      store.updateTask(task.task_id, { item_id: message.id });
    }
  }

  function onInboxDiscarded(payload) {
    const sessionId = payload?.agent?.id;
    const message = payload?.message;
    const rpcId = message?.source?.rpcId;
    if (!sessionId || !rpcId) return;
    const task = store.getTaskByRequestId(rpcId);
    if (!task || task.session_id !== sessionId || TERMINAL_TASK_STATUSES.has(task.status)) return;
    store.updateTask(task.task_id, {
      status: 'cancelled',
      result_summary: '排队中的任务已被移除取消',
    });
    emitForSession(sessionId, {
      type: 'task.cancelled',
      task_id: task.task_id,
      level: 'L1',
      notify: true,
      summary: '排队中的任务已确认取消',
      binding_version_at_submit: task.binding_version_at_submit,
    });
  }

  function onAgentStatus(payload) {
    const sessionId = payload?.agent?.id;
    const status = payload?.status;
    if (!sessionId || !status) return;
    const binding = store.getBinding();
    if (!binding.bound || binding.session_id !== sessionId) return;
    emitForSession(sessionId, {
      type: 'session.state_changed',
      task_id: null,
      level: null,
      notify: false,
      summary: status === 'running' ? '当前绑定会话进入执行状态' : '当前绑定会话已进入空闲状态',
    });
  }

  function attachListeners(ctx) {
    const disposers = [];
    disposers.push(ctx.on('session/event', onSessionEvent, { global: true }));
    disposers.push(ctx.on('agent/inbox/inserted', onInboxInserted, { global: true }));
    disposers.push(ctx.on('agent/inbox/discarded', onInboxDiscarded, { global: true }));
    disposers.push(ctx.on('agent/status', onAgentStatus, { global: true }));
    return () => {
      for (const dispose of disposers) {
        try { dispose(); } catch {}
      }
    };
  }

  function hasPendingQuestion(turn) {
    return [...turn.pendingTools.values()].some((call) => /^(ask_user|user_question)/i.test(call.name));
  }

  function runningStatus(task, state, turn) {
    if (task.status === 'cancel_requested' || (task.status === 'unknown' && task.cancel_reason)) return 'cancel_requested';
    if (state.pendingInput?.length || turn.approvalPending || hasPendingQuestion(turn)) return 'waiting_user';
    // An absent pendingInput field is not proof that a host question was answered.
    if (!Array.isArray(state.pendingInput) && task.status === 'waiting_user') return 'waiting_user';
    return 'running';
  }

  async function refreshAfterQuestion(sessionId, turn) {
    const revision = sessionRevisions.get(sessionId);
    try {
      const state = await sessionController.state({ sessionId }, new AbortController().signal);
      const task = store.getTask(turn.ownerTaskId);
      if (sessionRevisions.get(sessionId) !== revision || activeTurns.get(sessionId) !== turn
        || !state?.running || task?.status !== 'waiting_user') return;
      if (runningStatus(task, state, turn) === 'running') store.updateTask(task.task_id, { status: 'running' });
    } catch {
      // A later query can reconcile again; a failed read never proves the input settled.
    }
  }

  function markUnknown(taskId) {
    const task = store.getTask(taskId);
    if (!task || TERMINAL_TASK_STATUSES.has(task.status)) return task;
    if (activeTurns.get(task.session_id)?.ownerTaskId === taskId) activeTurns.delete(task.session_id);
    return task.status === 'unknown' ? task : store.updateTask(taskId, { status: 'unknown' });
  }

  /** Read a bounded, contiguous history at one cut, without replaying old notifications. */
  async function recoverTask(task, state, signal) {
    const revision = sessionRevisions.get(task.session_id);
    if (!Number.isSafeInteger(state?.cursor) || typeof sessionController.events !== 'function') return markUnknown(task.task_id);
    let records = [];
    let beforeSeq;
    let evidence;
    try {
      for (let pageNumber = 0; pageNumber < 10; pageNumber += 1) {
        const page = await sessionController.events({
          address: { kind: 'session', sessionId: task.session_id },
          throughSeq: state.cursor,
          ...(beforeSeq === undefined ? {} : { beforeSeq }),
          maxMessages: 100,
        }, signal);
        const events = (page?.records || []).map((record) => record?.type === 'event' ? record.event : record);
        if (page?.cursor !== state.cursor || events.some((event, index) => !Number.isSafeInteger(event?.seq)
          || event.seq > state.cursor || (beforeSeq !== undefined && event.seq >= beforeSeq)
          || (index > 0 && event.seq !== events[index - 1].seq + 1))) break;
        if (!events.length) break;
        if (beforeSeq !== undefined && events.at(-1).seq !== beforeSeq - 1) break;
        if (beforeSeq === undefined && events.at(-1).seq !== state.cursor) break;
        records = [...events, ...records];
        evidence = historyEvidence(records, task);
        if (evidence || !page.hasMore) break;
        beforeSeq = events[0].seq;
      }
      const current = store.getTask(task.task_id);
      if (!current || TERMINAL_TASK_STATUSES.has(current.status)) return current;
      if (sessionRevisions.get(task.session_id) !== revision) return current;
      if (!evidence) return markUnknown(task.task_id);
      const { turn, end, isLatest } = evidence;
      if (end) {
        if (!['completed', 'aborted', 'error', 'blocked', 'max-tokens'].includes(end.reason?.kind)) return markUnknown(task.task_id);
        const outcome = classifyTurnEnd({
          reasonKind: end.reason.kind, errorMessage: end.reason.error?.message,
          lastAssistantText: turn.lastAssistantText, editsCount: turn.editsCount, errorsCount: turn.errorsCount,
        });
        if (activeTurns.get(task.session_id)?.ownerTaskId === task.task_id) activeTurns.delete(task.session_id);
        return store.updateTask(task.task_id, {
          status: outcome.status, turn_number: turn.turnNumber,
          ...(outcome.status === 'failed' ? { error_summary: outcome.summary } : { result_summary: outcome.summary }),
        });
      }
      if (!isLatest || !state.running) return markUnknown(task.task_id);
      const fresh = await sessionController.state({ sessionId: task.session_id }, signal);
      const latest = store.getTask(task.task_id);
      if (!latest || TERMINAL_TASK_STATUSES.has(latest.status)) return latest;
      if (sessionRevisions.get(task.session_id) !== revision) return latest;
      if (!fresh?.running || fresh.cursor !== state.cursor) return markUnknown(task.task_id);
      turn.recoveryCursor = fresh.cursor;
      activeTurns.set(task.session_id, turn);
      return store.updateTask(task.task_id, {
        status: runningStatus(latest, fresh, turn), turn_number: turn.turnNumber,
        started_at: latest.started_at || new Date().toISOString(),
      });
    } catch {
      if (sessionRevisions.get(task.session_id) !== revision) return store.getTask(task.task_id);
      return markUnknown(task.task_id);
    }
  }

  function historyEvidence(events, task) {
    let latestTurn;
    let found;
    for (const event of events) {
      const data = event.data || {};
      if (event.type === 'turn/start') {
        latestTurn = {
          turnNumber: data.turn, ownerTaskId: task.task_id, ownerRequestId: task.request_id,
          isManual: false, pendingTools: new Map(), approvalPending: false,
          editsCount: 0, errorsCount: 0, lastAssistantText: '',
          requestIds: new Set(),
          bindingVersionAtSubmit: task.binding_version_at_submit,
        };
      } else if (event.type === 'user/message') {
        if (latestTurn && data.source?.kind === 'user') latestTurn.requestIds.add(data.source.rpcId || 'manual');
        if (data.source?.rpcId === task.request_id) {
          if (!latestTurn || !Number.isSafeInteger(latestTurn.turnNumber)
            || (task.turn_number !== null && task.turn_number !== latestTurn.turnNumber)) return null;
          found = { turn: latestTurn, end: null };
        }
      } else if (latestTurn) {
        if (event.type === 'tool/call') latestTurn.pendingTools.set(data.callId, { name: data.name, arguments: data.arguments });
        if (event.type === 'tool/result') latestTurn.pendingTools.delete(data.message?.toolCallId);
        if (event.type === 'approval/asked') latestTurn.approvalPending = true;
        if (event.type === 'approval/decided') latestTurn.approvalPending = false;
        if (event.type === 'assistant/message') latestTurn.lastAssistantText = extractPublicText(data.message?.content);
        if (event.type === 'turn/end') {
          if (found?.turn === latestTurn && data.turn === latestTurn.turnNumber) found.end = data;
          latestTurn = undefined;
        }
      }
    }
    return found && found.turn.requestIds.size === 1 ? { ...found, isLatest: found.turn === latestTurn } : null;
  }

  async function reconcileTaskWithState(task, signal) {
    if (!task || TERMINAL_TASK_STATUSES.has(task.status)) return task;
    const revision = sessionRevisions.get(task.session_id);
    let state;
    try {
      state = await sessionController.state({ sessionId: task.session_id }, signal);
    } catch {
      if (sessionRevisions.get(task.session_id) !== revision) return store.getTask(task.task_id);
      return markUnknown(task.task_id);
    }
    task = store.getTask(task.task_id);
    if (!task || TERMINAL_TASK_STATUSES.has(task.status)) return task;
    if (sessionRevisions.get(task.session_id) !== revision) return task;
    const queue = Array.isArray(state?.queue) ? state.queue : [];
    const queuedItem = queue.find((item) => item?.rpcId === task.request_id || (task.item_id && item?.id === task.item_id));
    if (queuedItem) {
      if (task.status !== 'queued' || task.item_id !== queuedItem.id) {
        return store.updateTask(task.task_id, {
          status: task.status === 'cancel_requested' || (task.status === 'unknown' && task.cancel_reason) ? 'cancel_requested' : 'queued',
          item_id: queuedItem.id,
        });
      }
      return task;
    }
    const activeTurn = activeTurns.get(task.session_id);
    if (state?.running && activeTurn?.ownerTaskId === task.task_id
      && (activeTurn.recoveryCursor === undefined || activeTurn.recoveryCursor === state.cursor)) {
      const status = runningStatus(task, state, activeTurn);
      if (task.status !== status) {
        return store.updateTask(task.task_id, {
          status,
          started_at: task.started_at || new Date().toISOString(),
        });
      }
      return task;
    }
    return recoverTask(task, state, signal);
  }

  function assertControlBinding(sessionId, expectedBindingVersion) {
    const current = store.getBinding();
    if (!current.bound || current.session_id !== sessionId || current.binding_version !== expectedBindingVersion) {
      throw new PluginApiError(409, 'BINDING_VERSION_CONFLICT', '操作期间绑定已变化，请刷新绑定后重试', false);
    }
  }

  async function submitTask({ instruction, expectedBindingVersion }, signal) {
    const binding = store.getBinding();
    if (!binding.bound || !binding.session_id) {
      throw new PluginApiError(409, 'NO_BOUND_SESSION', '当前没有绑定 DSH 工作会话', false);
    }
    if (expectedBindingVersion !== binding.binding_version) {
      throw new PluginApiError(409, 'BINDING_VERSION_CONFLICT', '绑定版本冲突，请先重新获取当前绑定', false);
    }

    const sessionId = binding.session_id;
    const taskId = `qi-task-${randomUUID()}`;
    const requestId = `qi-req-${randomUUID()}`;
    const now = new Date().toISOString();
    const preview = sanitizeSummary(instruction, 120);

    // Pre-create or persist right after prompt acceptance; register request mapping before prompt
    // so synchronous inbox/session events fired inside prompt() can immediately correlate it.
    store.createTask({
      task_id: taskId,
      request_id: requestId,
      session_id: sessionId,
      item_id: null,
      turn_number: null,
      status: 'accepted',
      instruction_preview: preview,
      binding_version_at_submit: binding.binding_version,
      created_at: now,
      updated_at: now,
    });

    try {
      await sessionController.prompt({
        requestId,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: instruction }],
      }, signal);
    } catch (error) {
      store.updateTask(taskId, {
        status: 'failed',
        error_summary: 'DSH 拒绝受理该任务指令',
      });
      throw mapRemoteError(error, 'DSH_UNAVAILABLE', '向 DSH 会话提交任务失败');
    }

    emitForSession(sessionId, {
      type: 'task.accepted',
      task_id: taskId,
      level: null,
      notify: false,
      summary: `已向绑定会话提交任务：${preview}`,
      binding_version_at_submit: binding.binding_version,
    });

    // Return 'accepted' strictly per V1.0 §5.1 regardless of how fast DSH queued/started it.
    return {
      task_id: taskId,
      session_id: sessionId,
      status: 'accepted',
      binding_version: binding.binding_version,
    };
  }

  async function guideTask({ taskId, instruction, delivery, expectedBindingVersion }, signal) {
    const binding = store.getBinding();
    if (!binding.bound || !binding.session_id) {
      throw new PluginApiError(409, 'NO_BOUND_SESSION', '当前没有绑定 DSH 工作会话', false);
    }
    if (expectedBindingVersion !== binding.binding_version) {
      throw new PluginApiError(409, 'BINDING_VERSION_CONFLICT', '绑定版本冲突，请先重新获取当前绑定', false);
    }
    const existing = store.getTask(taskId);
    if (!existing) {
      throw new PluginApiError(404, 'TASK_NOT_FOUND', '指定的插件任务不存在', false);
    }
    if (existing.session_id !== binding.session_id) {
      throw new PluginApiError(409, 'TASK_NOT_IN_CURRENT_SESSION', '目标任务不属于当前绑定会话', false);
    }
    const task = await reconcileTaskWithState(existing, signal);
    if (TERMINAL_TASK_STATUSES.has(task.status)) {
      throw new PluginApiError(409, 'TASK_TERMINAL', '目标任务已结束，不能继续引导', false);
    }

    if (delivery === 'steer') {
      let state;
      try {
        state = await sessionController.state({ sessionId: task.session_id }, signal);
      } catch (error) {
        throw mapRemoteError(error, 'DSH_UNAVAILABLE', '无法核对会话运行状态');
      }
      const activeTurn = activeTurns.get(task.session_id);
      const ownsActiveTurn = Boolean(state?.running && activeTurn && activeTurn.ownerTaskId === task.task_id
        && (activeTurn.recoveryCursor === undefined || activeTurn.recoveryCursor === state.cursor));
      if (!ownsActiveTurn) {
        throw new PluginApiError(
          409,
          'STEER_UNSAFE',
          '无法证明当前活动轮次归属目标任务，拒绝直接 steer，请确认后改用 queue',
          false,
        );
      }
    }

    const guideRequestId = `qi-guide-${randomUUID()}`;
    assertControlBinding(task.session_id, expectedBindingVersion);
    try {
      await sessionController.prompt({
        requestId: guideRequestId,
        sessionId: task.session_id,
        mode: delivery,
        content: [{ type: 'text', text: instruction }],
      }, signal);
    } catch (error) {
      throw mapRemoteError(error, 'DSH_UNAVAILABLE', '提交运行中引导失败');
    }

    return {
      task_id: task.task_id,
      session_id: task.session_id,
      status: task.status,
      delivery,
      accepted: true,
    };
  }

  async function cancelTask({ taskId, expectedBindingVersion, reason }, signal) {
    const binding = store.getBinding();
    if (!binding.bound || !binding.session_id) {
      throw new PluginApiError(409, 'NO_BOUND_SESSION', '当前没有绑定 DSH 工作会话', false);
    }
    if (expectedBindingVersion !== binding.binding_version) {
      throw new PluginApiError(409, 'BINDING_VERSION_CONFLICT', '绑定版本冲突，请先重新获取当前绑定', false);
    }
    let existing = store.getTask(taskId);
    if (!existing) {
      throw new PluginApiError(404, 'TASK_NOT_FOUND', '指定的插件任务不存在', false);
    }
    if (existing.session_id !== binding.session_id) {
      throw new PluginApiError(409, 'TASK_NOT_IN_CURRENT_SESSION', '目标任务不属于当前绑定会话', false);
    }
    if (TERMINAL_TASK_STATUSES.has(existing.status)) {
      throw new PluginApiError(409, 'TASK_TERMINAL', '目标任务已结束，无需取消', false);
    }

    existing = await reconcileTaskWithState(existing, signal);
    if (TERMINAL_TASK_STATUSES.has(existing.status)) {
      throw new PluginApiError(409, 'TASK_TERMINAL', '目标任务已结束，无需取消', false);
    }

    let state;
    try {
      state = await sessionController.state({ sessionId: existing.session_id }, signal);
    } catch (error) {
      throw mapRemoteError(error, 'DSH_UNAVAILABLE', '无法读取会话状态以校验精准取消');
    }

    const queue = Array.isArray(state?.queue) ? state.queue : [];
    const queuedItem = queue.find(
      (item) => item?.rpcId === existing.request_id || (existing.item_id && item?.id === existing.item_id),
    );

    assertControlBinding(existing.session_id, expectedBindingVersion);

    if (queuedItem) {
      store.updateTask(existing.task_id, {
        status: 'cancel_requested',
        item_id: queuedItem.id,
        cancel_reason: reason ? truncateUnicode(reason, 200) : '用户请求取消',
      });
      emitForSession(existing.session_id, {
        type: 'task.cancel_requested',
        task_id: existing.task_id,
        level: 'L0',
        notify: false,
        summary: '已受理排队任务取消请求，正在移出队列',
        binding_version_at_submit: existing.binding_version_at_submit,
      });

      try {
        await sessionController.updateQueue({
          sessionId: existing.session_id,
          itemId: queuedItem.id,
          action: { kind: 'remove' },
        });
      } catch (error) {
        emitForSession(existing.session_id, {
          type: 'task.cancel_failed',
          task_id: existing.task_id,
          level: 'L1',
          notify: true,
          summary: '移出排队任务失败，任务可能已进入执行或已变更',
          binding_version_at_submit: existing.binding_version_at_submit,
        });
        throw mapRemoteError(error, 'CANCEL_UNSAFE', '未能安全移出排队任务');
      }

      // If inbox/discarded did not already transition to cancelled, confirm it now.
      const after = store.getTask(existing.task_id);
      if (after && !TERMINAL_TASK_STATUSES.has(after.status)) {
        store.updateTask(existing.task_id, {
          status: 'cancelled',
          result_summary: '排队中的任务已确认移除并取消',
        });
        emitForSession(existing.session_id, {
          type: 'task.cancelled',
          task_id: existing.task_id,
          level: 'L1',
          notify: true,
          summary: '排队中的任务已确认取消',
          binding_version_at_submit: existing.binding_version_at_submit,
        });
      }

      return {
        task_id: existing.task_id,
        session_id: existing.session_id,
        status: 'cancel_requested',
      };
    }

    // Active turn path: prove current active turn belongs to this task BEFORE calling sessionController.cancel.
    const activeTurn = activeTurns.get(existing.session_id);
    const ownsActiveTurn = Boolean(state?.running && activeTurn && activeTurn.ownerTaskId === existing.task_id
      && (activeTurn.recoveryCursor === undefined || activeTurn.recoveryCursor === state.cursor));
    if (!ownsActiveTurn) {
      throw new PluginApiError(
        409,
        'CANCEL_UNSAFE',
        '无法证明目标任务是当前正在运行的轮次，也未在队列中定位到该任务，已拒绝取消以防误伤其他任务',
        false,
      );
    }

    store.updateTask(existing.task_id, {
      status: 'cancel_requested',
      cancel_reason: reason ? truncateUnicode(reason, 200) : '用户请求取消',
    });
    emitForSession(existing.session_id, {
      type: 'task.cancel_requested',
      task_id: existing.task_id,
      level: 'L0',
      notify: false,
      summary: '已向当前运行中的目标任务发起取消请求，等待停止确认',
      binding_version_at_submit: existing.binding_version_at_submit,
    });

    try {
      await sessionController.cancel({ sessionId: existing.session_id });
    } catch (error) {
      emitForSession(existing.session_id, {
        type: 'task.cancel_failed',
        task_id: existing.task_id,
        level: 'L1',
        notify: true,
        summary: '向 DSH 发送取消指令失败',
        binding_version_at_submit: existing.binding_version_at_submit,
      });
      throw mapRemoteError(error, 'DSH_UNAVAILABLE', '调用 DSH 取消接口失败');
    }

    // Do NOT mark cancelled yet; wait for DSH turn/end(aborted) confirmation per V1.0 §5.5 rule 6.
    return {
      task_id: existing.task_id,
      session_id: existing.session_id,
      status: 'cancel_requested',
    };
  }

  return {
    attachListeners,
    onSessionEvent,
    onInboxInserted,
    onInboxDiscarded,
    onAgentStatus,
    reconcileTaskWithState,
    submitTask,
    guideTask,
    cancelTask,
    getActiveTurn: (sessionId) => activeTurns.get(sessionId) || null,
    isLiveAgentAvailable: (sessionId) => Boolean(agents?.get?.(sessionId)),
  };
}
