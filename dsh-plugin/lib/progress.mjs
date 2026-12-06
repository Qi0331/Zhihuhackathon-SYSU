const interval = 60_000;
const readTools = new Set(['read', 'read_file', 'grep', 'glob', 'search', 'web_search', 'list_files']);
const writeTools = new Set(['write', 'write_file', 'edit', 'edit_file', 'apply_patch']);
const shellTools = new Set(['bash', 'pwsh', 'shell', 'terminal']);

function toolKind({ name, arguments: raw }) {
  if (readTools.has(name)) return 'read';
  if (writeTools.has(name)) return 'write';
  if (!shellTools.has(name) || typeof raw !== 'string') return undefined;
  let command;
  try { command = JSON.parse(raw)?.command; } catch { return undefined; }
  if (typeof command !== 'string') return undefined;
  const clean = command.trim();
  if (/[\n\r;&|<>`]/.test(clean) || clean.includes('$(')) return undefined;
  if (/^(?:(?:npm|pnpm|yarn) (?:run )?(?:test|build)|(?:python -m )?pytest|go (?:test|build)|cargo (?:test|build)|(?:node --test)|(?:cmake --build)|(?:dotnet (?:test|build)))(?:\s|$)/.test(clean)) {
    return 'verify';
  }
  if (/^(?:rg|grep|ls|cat|Get-Content|Get-ChildItem|git (?:diff|status|show|log))(?:\s|$)/i.test(clean)) return 'read';
  return undefined;
}

function offer(progress, importance, summary, time) {
  if (progress.pending?.importance === 'high' && importance === 'normal') return;
  progress.pending = { importance, summary, eligibleAt: progress.pending?.eligibleAt ?? time + 1000 };
}

export function evaluateProgress(turn, { type, data, time }) {
  if (data.turn !== turn.number) return;
  const observed = new Date(time).getTime();
  const at = Number.isFinite(observed) ? observed : Date.now();
  const progress = turn.progress ??= { calls: {}, failures: 0 };
  switch (type) {
    case 'tool/call': {
      if (typeof data.callId !== 'string' || data.name === 'ask_user_question') break;
      const kind = toolKind(data);
      progress.calls[`call:${data.callId}`] = { kind, at };
      if (kind === 'read') progress.read = true;
      if (kind === 'write') {
        if (progress.read && !progress.wrote) offer(progress, 'high', 'DSH 已从检查转入修改，接下来将更新文件。', at);
        progress.wrote = true;
        progress.verified = false;
      }
      if (kind === 'verify') offer(progress, 'normal', 'DSH 已开始运行测试或构建。', at);
      break;
    }
    case 'tool/result': {
      const key = `call:${data.message?.toolCallId}`;
      const call = progress.calls[key];
      if (!call) break;
      delete progress.calls[key];
      if (data.error?.code === 'TOOL_ABORTED_BEFORE_DISPATCH') break;
      const failed = data.message?.isError === true || Boolean(data.error);
      progress.failures = failed ? progress.failures + 1 : 0;
      if (progress.failures === 3) offer(progress, 'high', 'DSH 的工具调用连续三次失败，当前工作可能卡住。', at);
      if (call.kind === 'verify') {
        if (failed) offer(progress, 'high', 'DSH 的测试或构建失败，请在电脑查看验证结果。', at);
        else if (progress.wrote && !progress.verified) {
          progress.verified = true;
          offer(progress, 'high', 'DSH 修改后的测试或构建已通过。', at);
        } else offer(progress, 'normal', 'DSH 已完成一次测试或构建。', at);
      } else if (call.kind === 'write' && !failed) offer(progress, 'normal', 'DSH 已完成一次文件修改。', at);
      break;
    }
    case 'assistant/message':
      if (!data.interrupted && data.message?.content?.some?.((item) => item.type === 'text' && item.text?.trim())) {
        offer(progress, 'normal', 'DSH 已给出阶段性说明，工作仍在进行。', at);
      }
      break;
  }
}

export function flushProgress(turn, previous = 0, now = Date.now()) {
  const { progress } = turn;
  const waiting = new Set(Object.values(turn.approvals).map((item) => `call:${item.callId}`));
  for (const [key, call] of Object.entries(progress.calls)) {
    if (!call.reported && !waiting.has(key) && now - call.at >= interval) {
      call.reported = true;
      offer(progress, 'high', 'DSH 有一项工具调用已等待结果至少 60 秒，当前工作可能卡住。', now);
    }
  }
  if (!progress.pending || now < progress.pending.eligibleAt || now - previous < interval) return undefined;
  const report = progress.pending;
  delete progress.pending;
  return report;
}
