import { truncateUnicode } from './auth.js';

export const MANDATORY_NOTIFY_EVENTS = new Set([
  'task.needs_user',
  'task.completed',
  'task.failed',
  'task.cancelled',
]);

const READ_ONLY_TOOL_PATTERNS = [
  /^read_/i,
  /^list_/i,
  /^fs_read/i,
  /^fs_list/i,
  /^fs_search/i,
  /^grep/i,
  /^glob/i,
  /^find_/i,
  /^search/i,
  /^session_query/i,
  /^working_directory/i,
  /^workspace_dependencies/i,
  /^skill/i,
];

const EDIT_TOOL_PATTERNS = [
  /edit/i,
  /write/i,
  /patch/i,
  /str_replace/i,
  /create_file/i,
  /delete_file/i,
];

const SHELL_TOOL_PATTERNS = [
  /bash/i,
  /pwsh/i,
  /shell/i,
  /terminal/i,
  /run_command/i,
  /exec/i,
];

const VERIFY_CMD_PATTERNS = [
  /\b(test|pytest|vitest|jest|mocha|unittest|cargo\s+test|go\s+test|npm\s+test|pnpm\s+test)\b/i,
  /\b(build|compile|tsc|typecheck|lint|eslint|ruff|mypy|idf\.py\s+build)\b/i,
  /\b(curl|http|health|deploy|migrate)\b/i,
];

const QUESTION_TOOL_PATTERNS = [
  /^ask_user/i,
  /^user_question/i,
];

const TODO_TOOL_PATTERNS = [
  /todo/i,
  /plan/i,
];

/**
 * Extract only public text blocks from DSH ContentBlock arrays.
 * Strictly ignores thinking/reasoning blocks so raw chain-of-thought is never sent to MOSS.
 */
export function extractPublicText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      const text = block.text.trim();
      if (text) parts.push(text);
    }
  }
  return parts.join('\n').trim();
}

export function sanitizeSummary(text, maxChars = 400) {
  if (typeof text !== 'string') return '';
  // Collapse whitespace and strip accidental absolute home paths for privacy hygiene.
  const cleaned = text
    .replace(/(?:\/Users\/[^/\s]+|\/home\/[^/\s]+|[A-Z]:\\Users\\[^\\\s]+)/g, '<home>')
    .replace(/\s+/g, ' ')
    .trim();
  return truncateUnicode(cleaned, Math.min(maxChars, 2000));
}

function safeParseArgs(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object') return rawArgs;
  if (typeof rawArgs !== 'string' || !rawArgs.trim()) return {};
  try {
    const parsed = JSON.parse(rawArgs);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function basenameLike(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return '';
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = normalized.split('/');
  return parts[parts.length - 1] || '';
}

function describeToolTarget(toolName, args) {
  const pathCandidate = args.path || args.file_path || args.filePath || args.target_file || args.Path;
  if (typeof pathCandidate === 'string' && pathCandidate.trim()) {
    return basenameLike(pathCandidate);
  }
  const cmdCandidate = args.command || args.cmd || args.CommandLine;
  if (typeof cmdCandidate === 'string' && cmdCandidate.trim()) {
    return sanitizeSummary(cmdCandidate, 80);
  }
  return toolName;
}

/**
 * Compute notify flag strictly according to V1.1 / V1.0 rules:
 * - L0 never notifies.
 * - L2 and mandatory terminal/needs_user events always notify regardless of mode.
 * - L1 brief vs detailed ONLY alters importance threshold (frequency), never single-message verbosity.
 */
export function computeNotify({ type, level, importance = 'normal', reportingMode = 'brief' }) {
  if (MANDATORY_NOTIFY_EVENTS.has(type) || level === 'L2') return true;
  if (level === 'L0' || level === null || level === undefined) return false;
  if (level === 'L1') {
    if (reportingMode === 'detailed') return true;
    return importance === 'high';
  }
  return false;
}

export function classifyToolCall({ toolName, rawArguments }) {
  const name = String(toolName || 'unknown');
  const args = safeParseArgs(rawArguments);

  if (QUESTION_TOOL_PATTERNS.some((re) => re.test(name))) {
    const firstQuestion = Array.isArray(args.questions) && args.questions[0]?.question
      ? sanitizeSummary(String(args.questions[0].question), 240)
      : '工作会话提出了需要你确认的问题';
    return {
      emit: true,
      type: 'task.needs_user',
      level: 'L2',
      importance: 'high',
      summary: `需要用户决策：${firstQuestion}`,
    };
  }

  return { emit: false, level: 'L0' };
}

export function classifyToolResult({ toolName, rawArguments, isError, errorReason, reportingMode }) {
  const name = String(toolName || 'unknown');
  const args = safeParseArgs(rawArguments);
  const target = describeToolTarget(name, args);

  if (QUESTION_TOOL_PATTERNS.some((re) => re.test(name))) {
    return { emit: false, level: 'L0' };
  }

  if (isError) {
    const detail = errorReason ? `：${sanitizeSummary(errorReason, 160)}` : '';
    return {
      emit: true,
      type: 'task.progress',
      level: 'L1',
      importance: 'high',
      notify: computeNotify({ type: 'task.progress', level: 'L1', importance: 'high', reportingMode }),
      summary: `执行 ${name}（${target}）遇到异常${detail}`,
    };
  }

  if (SHELL_TOOL_PATTERNS.some((re) => re.test(name))) {
    const cmd = String(args.command || args.cmd || args.CommandLine || '');
    const isVerify = VERIFY_CMD_PATTERNS.some((re) => re.test(cmd));
    const importance = isVerify ? 'high' : 'normal';
    const label = isVerify ? '验证命令执行通过' : '命令执行完成';
    return {
      emit: true,
      type: 'task.progress',
      level: 'L1',
      importance,
      notify: computeNotify({ type: 'task.progress', level: 'L1', importance, reportingMode }),
      summary: `${label}：${target}`,
    };
  }

  if (EDIT_TOOL_PATTERNS.some((re) => re.test(name))) {
    return {
      emit: true,
      type: 'task.progress',
      level: 'L1',
      importance: 'normal',
      notify: computeNotify({ type: 'task.progress', level: 'L1', importance: 'normal', reportingMode }),
      summary: `已更新文件：${target}`,
    };
  }

  if (TODO_TOOL_PATTERNS.some((re) => re.test(name))) {
    return {
      emit: true,
      type: 'task.progress',
      level: 'L1',
      importance: 'normal',
      notify: computeNotify({ type: 'task.progress', level: 'L1', importance: 'normal', reportingMode }),
      summary: '已更新当前任务计划与进度清单',
    };
  }

  if (READ_ONLY_TOOL_PATTERNS.some((re) => re.test(name))) {
    return { emit: false, level: 'L0' };
  }

  return { emit: false, level: 'L0' };
}

export function classifyApprovalAsked({ toolName, reason }) {
  const detail = reason ? `（${sanitizeSummary(reason, 180)}）` : '';
  return {
    emit: true,
    type: 'task.needs_user',
    level: 'L2',
    importance: 'high',
    notify: true,
    summary: `需要用户审批工具权限：${toolName || '未知工具'}${detail}`,
  };
}

export function classifyAssistantMilestone({ text, hasFollowingToolCalls, reportingMode }) {
  const clean = sanitizeSummary(text, 240);
  if (!clean || clean.length < 12) return { emit: false, level: 'L0' };
  // Only report intermediate assistant statements when the agent is continuing with tools
  // (final assistant response is reported on turn/end to avoid duplicate announcements).
  if (!hasFollowingToolCalls) return { emit: false, level: 'L0' };
  const isDiagnostic = /(发现|定位|原因|修复|报错|失败|异常|通过|完成|结论|确认)/u.test(clean);
  const importance = isDiagnostic ? 'high' : 'normal';
  return {
    emit: true,
    type: 'task.progress',
    level: 'L1',
    importance,
    notify: computeNotify({ type: 'task.progress', level: 'L1', importance, reportingMode }),
    summary: clean,
  };
}

export function classifyTurnEnd({ reasonKind, errorMessage, lastAssistantText, editsCount, errorsCount }) {
  if (reasonKind === 'aborted') {
    return {
      status: 'cancelled',
      type: 'task.cancelled',
      level: 'L1',
      notify: true,
      summary: '当前任务已确认取消并停止执行',
    };
  }
  if (reasonKind === 'error' || reasonKind === 'blocked') {
    const detail = errorMessage ? `：${sanitizeSummary(errorMessage, 220)}` : '';
    return {
      status: 'failed',
      type: 'task.failed',
      level: 'L2',
      notify: true,
      summary: `任务执行失败${detail}`,
    };
  }
  const assistantSummary = sanitizeSummary(lastAssistantText, 320);
  let summary = assistantSummary;
  if (!summary) {
    if (editsCount > 0) {
      summary = `本轮任务已完成，共完成 ${editsCount} 处文件更新${errorsCount > 0 ? `（过程中出现 ${errorsCount} 次异常）` : ''}`;
    } else {
      summary = '本轮任务已完成';
    }
  }
  return {
    status: 'completed',
    type: 'task.completed',
    level: 'L1',
    notify: true,
    summary,
  };
}
