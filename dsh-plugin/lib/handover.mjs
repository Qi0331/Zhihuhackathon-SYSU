import { ApiError, nativeError } from './protocol.mjs';

const toolNames = new Map([
  ['bash', '命令'], ['pwsh', '命令'], ['terminal', '命令'],
  ['read_file', '文件读取'], ['write_file', '文件写入'], ['edit_file', '文件编辑'],
  ['web_search', '检索'],
]);

function excerpt(value) {
  const text = typeof value === 'string' ? value : Array.isArray(value)
    ? value.filter((part) => part.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n') : '';
  return text.replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/`[^`]*`/g, ' ')
    .replace(/(?:\b[A-Za-z]:[\\/]|(?:^|\s)\/)[^\s，。；]+/g, ' [路径已省略] ')
    .replace(/\b(?:Bearer\s+\S+|[\w-]*(?:token|api[-_ ]?key|password|secret)\s*[:=]\s*\S+)/gi, '[凭证已省略]');
}

export async function summarize({ host, sessionId, store, pending }) {
  const signal = AbortSignal.timeout(5000);
  let stream, snapshot;
  try {
    stream = host.follow({ address: { kind: 'session', sessionId }, maxMessages: 80 }, signal);
    ({ value: snapshot } = await stream.next());
  }
  catch (error) { throw nativeError(error); }
  finally { await stream?.return?.(); }
  if (snapshot?.type !== 'snapshot' || !Array.isArray(snapshot.records)) throw new ApiError('DSH_UNAVAILABLE');

  const unknowns = [];
  let goal = '', turn = null, lastAssistant = '', completedTurns = 0;
  for (const { event: { type, data } } of snapshot.records) {
    switch (type) {
      case 'turn/start': turn = { number: data.turn, calls: new Map(), approvals: new Set() }; break;
      case 'turn/end':
        if (turn?.number === data.turn && data.reason?.kind === 'completed') completedTurns++;
        turn = null;
        break;
      case 'user/message': {
        if (data.source?.kind !== 'user') break;
        const instruction = excerpt(data.content ?? data.message?.content).trim();
        if (instruction) { goal = instruction; lastAssistant = ''; }
        break;
      }
      case 'assistant/message':
        if (!data.interrupted) {
          const text = excerpt(data.message?.content).trim();
          if (text) lastAssistant = text;
        }
        break;
      case 'tool/call':
        if (turn?.number === data.turn) turn.calls.set(data.callId, data.name);
        break;
      case 'tool/result': turn?.calls.delete(data.message?.toolCallId); break;
      case 'approval/asked': turn?.approvals.add(data.id); break;
      case 'approval/decided': turn?.approvals.delete(data.id); break;
    }
  }

  // Direct children can return evidence to their parent outside this snapshot.
  if (store.hasKnowledge(sessionId)) {
    lastAssistant = '';
    unknowns.push('会话含授权资料，助手原文请在 DSH 中查看。');
  }
  const tasks = store.tasks(sessionId, undefined, 20);
  const completed = completedTurns ? [`最近的会话记录中有 ${completedTurns} 轮正常结束。`] : [];
  const completedTasks = tasks.filter((task) => task.status === 'completed').length;
  if (completedTasks) completed.push(`最近的任务记录中有 ${completedTasks} 个小七任务已完成。`);
  const inProgress = [];
  const categories = new Set([...turn?.calls.values() ?? []].filter((name) => name !== 'ask_user_question')
    .map((name) => toolNames.get(name) ?? '工具调用'));
  if (categories.size) inProgress.push(`当前轮有待返回的工具结果（${[...categories].join('、')}）。`);
  else if (turn) inProgress.push('DSH 正在处理当前轮。');
  else if (tasks.some((task) => task.status === 'queued')) inProgress.push('有小七任务在排队。');

  const lines = lastAssistant.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const remaining = lines.flatMap((line) => {
    const explicit = /^(?:接下来|下一步|后续计划|Next steps?\b)[:：\s]*(.*)/i.exec(line)?.[1];
    return explicit ? [explicit] : [];
  }).slice(0, 3);
  const decisions = [];
  if (turn?.approvals.size) decisions.push('有一项操作需要在 DSH 中审批。');
  if (pending && !decisions.length) decisions.push('DSH 有待处理输入，请到电脑查看。');
  if (!pending && [...turn?.calls.values() ?? []].includes('ask_user_question')) {
    decisions.push('可能有一个问题在等你回答，请到电脑上查看。');
  }
  const lastLine = lines.at(-1);
  if (lastLine && /[？?]$/.test(lastLine) && /(?:请|你|您|是否|would you|should I|do you)/i.test(lastLine)) decisions.push(lastLine);
  if (!goal) unknowns.push('可用会话记录中没有足够信息确认目标。');
  if (!completed.length) unknowns.push('可用记录中没有已完成工作的证据。');
  if (!remaining.length) unknowns.push('可用记录中没有明确的后续计划。');
  if (snapshot.records[0]?.event.seq > 0) unknowns.push('更早的会话记录不在本次摘要覆盖范围内。');

  const clamp = (value, limit) => [...value.trim()].slice(0, limit).join('');
  const concise = (values) => values.slice(0, 4).map((value) => clamp(value, 135));
  return { session_id: sessionId, generated_at: new Date().toISOString(), goal: clamp(goal, 420),
    completed: concise(completed), in_progress: concise(inProgress), remaining: concise(remaining),
    pending_decisions: concise(decisions), unknowns: concise(unknowns),
    ...(Number.isSafeInteger(snapshot.cursor) && snapshot.cursor >= 0 ? { source_cursor: snapshot.cursor } : {}) };
}
