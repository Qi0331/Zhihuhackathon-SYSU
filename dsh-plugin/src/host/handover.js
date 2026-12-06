import { extractPublicText, sanitizeSummary } from './event-classifier.js';

function unwrapEvent(record) {
  if (!record || typeof record !== 'object') return null;
  if (record.type === 'event' && record.event && typeof record.event === 'object') {
    return record.event;
  }
  return record;
}

function safeParseJson(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function basenameSafe(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  const parts = rawPath.replace(/\\/g, '/').replace(/\/+$/, '').split('/');
  return parts[parts.length - 1] || '';
}

function dedupePush(list, item, limit = 8) {
  const clean = sanitizeSummary(item, 220);
  if (!clean) return;
  if (!list.includes(clean) && list.length < limit) {
    list.push(clean);
  }
}

/**
 * Generate a strictly evidence-backed handover summary from persisted DSH session events and live state.
 * Never guesses work from the title and never marks planned/todo items as completed.
 */
export async function generateHandoverSummary(sessionController, sessionId, signal) {
  const [pageResult, stateResult] = await Promise.allSettled([
    sessionController.events({ address: { kind: 'session', sessionId }, maxMessages: 60 }, signal),
    sessionController.state({ sessionId }, signal),
  ]);

  const page = pageResult.status === 'fulfilled' ? pageResult.value : null;
  const state = stateResult.status === 'fulfilled' ? stateResult.value : null;

  const records = Array.isArray(page?.records) ? page.records : [];
  const events = records.map(unwrapEvent).filter(Boolean);

  let goal = '';
  const completed = [];
  const inProgress = [];
  const remaining = [];
  const pendingDecisions = [];
  const unknowns = [];

  const pendingCalls = new Map();
  let openTurn = null;
  let lastAssistantConclusion = '';
  let latestTodos = null;

  for (const ev of events) {
    const type = ev.type;
    const data = ev.data || {};

    if (type === 'turn/start') {
      openTurn = data.turn ?? true;
    } else if (type === 'turn/end') {
      openTurn = null;
      pendingCalls.clear();
    } else if (type === 'user/message') {
      const sourceKind = data.source?.kind;
      if (sourceKind === 'user' || sourceKind === undefined) {
        const text = extractPublicText(data.content);
        if (text) goal = sanitizeSummary(text, 280);
      }
    } else if (type === 'tool/call') {
      pendingCalls.set(data.callId, {
        name: String(data.name || 'tool'),
        args: safeParseJson(data.arguments) || {},
      });
      if (/todo/i.test(String(data.name || ''))) {
        const parsed = safeParseJson(data.arguments);
        if (Array.isArray(parsed?.todos)) latestTodos = parsed.todos;
      }
    } else if (type === 'tool/result') {
      const msg = data.message || {};
      const callId = msg.toolCallId;
      const callInfo = pendingCalls.get(callId);
      pendingCalls.delete(callId);
      const toolName = callInfo?.name || msg.toolName || 'tool';
      const args = callInfo?.args || {};
      const isError = Boolean(msg.isError || data.error);

      if (!isError) {
        if (/edit|write|patch|str_replace/i.test(toolName)) {
          const target = basenameSafe(args.path || args.file_path || args.filePath || args.Path);
          dedupePush(completed, target ? `已修改文件 ${target}` : `已完成 ${toolName} 文件修改`);
        } else if (/bash|pwsh|shell|terminal|run_command/i.test(toolName)) {
          const cmd = sanitizeSummary(String(args.command || args.cmd || args.CommandLine || ''), 80);
          dedupePush(completed, cmd ? `已执行命令：${cmd}` : '已完成终端命令执行');
        }
      } else {
        const reason = data.error?.reason ? `（${sanitizeSummary(data.error.reason, 100)}）` : '';
        dedupePush(remaining, `待排查 ${toolName} 执行异常${reason}`);
      }
    } else if (type === 'assistant/message') {
      const text = extractPublicText(data.message?.content);
      if (text) lastAssistantConclusion = sanitizeSummary(text, 260);
    } else if (type === 'approval/asked') {
      dedupePush(
        pendingDecisions,
        `待审批 ${data.toolName || '工具'}${data.reason ? `：${sanitizeSummary(data.reason, 120)}` : ''}`,
      );
    } else if (type === 'approval/decided') {
      // Clear resolved approval entries if already decided in history.
      pendingDecisions.length = 0;
    }
  }

  if (lastAssistantConclusion && openTurn === null) {
    dedupePush(completed, `最近一轮结果：${lastAssistantConclusion}`);
  }

  // Extract explicit remaining items from todo lists without misclassifying them as completed.
  if (Array.isArray(latestTodos)) {
    for (const todo of latestTodos) {
      if (!todo || typeof todo !== 'object') continue;
      const content = sanitizeSummary(String(todo.content || todo.title || ''), 160);
      if (!content) continue;
      if (todo.status === 'in_progress') {
        dedupePush(inProgress, content);
      } else if (todo.status === 'pending') {
        dedupePush(remaining, content);
      }
    }
  }

  // Reflect live running / queued / pending-input state from SessionState.
  if (state?.running) {
    if (pendingCalls.size > 0) {
      for (const call of pendingCalls.values()) {
        dedupePush(inProgress, `正在执行工具 ${call.name}`);
      }
    } else if (inProgress.length === 0) {
      dedupePush(inProgress, '当前轮次正在运行中');
    }
  }

  if (Array.isArray(state?.queue) && state.queue.length > 0) {
    dedupePush(remaining, `会话队列中还有 ${state.queue.length} 条待执行指令`);
  }

  if (Array.isArray(state?.pendingInput) && state.pendingInput.length > 0) {
    for (const kind of state.pendingInput) {
      if (kind === 'approval') dedupePush(pendingDecisions, '存在待用户确认的工具权限审批');
      else if (kind === 'question') dedupePush(pendingDecisions, '存在待用户回答的模型提问');
      else dedupePush(pendingDecisions, '存在待用户处理的交互请求');
    }
  }

  if (!goal) {
    if (events.length === 0) {
      dedupePush(unknowns, '该会话尚无持久化对话记录，无法确认具体任务目标');
    } else {
      dedupePush(unknowns, '未能从近期记录中提取明确的用户任务目标');
    }
  }
  if (!page) {
    dedupePush(unknowns, '未能读取到会话历史事件页，摘要仅反映当前可用状态');
  }
  if (!state) {
    dedupePush(unknowns, '未能读取到会话实时状态，无法确认是否存在运行中轮次或待处理决策');
  }

  const cursor = typeof state?.cursor === 'number'
    ? state.cursor
    : typeof page?.cursor === 'number'
      ? page.cursor
      : undefined;

  return {
    session_id: sessionId,
    generated_at: new Date().toISOString(),
    goal,
    completed,
    in_progress: inProgress,
    remaining,
    pending_decisions: pendingDecisions,
    unknowns,
    ...(cursor !== undefined ? { source_cursor: cursor } : {}),
  };
}
