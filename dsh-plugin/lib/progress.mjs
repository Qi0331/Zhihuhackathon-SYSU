import { createHash } from 'node:crypto';
import { progressExcerpt } from './result-excerpt.mjs';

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

// Text alone may be the final answer. Keep only a cleaned, in-memory draft
// until a subsequent call or step proves that work continued.
const drafts = new WeakMap();
// Full public prose is transient. SQLite only sees the original local fallback.
const sources = new WeakMap();
export const progressSource = report => report?.digest && sources.get(report);
const changeStatus = 'DSH 已从检查转入修改。';

// Unattributable context invalidates prose, but does not undo tool outcomes.
export function discardProgressText(progress) {
  if (!progress) return;
  drafts.delete(progress);
  if (!progress.pending?.digest) return;
  if (progress.pending.importance === 'high') {
    progress.pending.summary = changeStatus;
    delete progress.pending.digest;
  } else delete progress.pending;
}

function offer(progress, importance, summary, time, source = {}, prose) {
  if (progress.pending?.importance === 'high' && importance === 'normal') return;
  progress.pending = { importance, summary, eligibleAt: progress.pending?.eligibleAt ?? time + 1000, ...source };
  if (prose && source.digest) sources.set(progress.pending, prose);
}

function offerNote(progress, note, callKey) {
  if (!note || note.digest === progress.lastDigest || note.digest === progress.pending?.digest) return;
  offer(progress, 'normal', note.text, note.at, { digest: note.digest, callKey }, note.prose);
}

function takeNote(progress, step, seq) {
  const note = drafts.get(progress);
  drafts.delete(progress);
  if (!note || note.step !== step || !Number.isSafeInteger(seq) || note.seq >= seq) return;
  return note;
}

function changeExplanation(note) {
  if (!note || /已(?:经)?(?:修复|修正|修改|改好|解决|完成)|未修改|不(?:要|再)?改|只读|暂不/.test(note.text)) return;
  if (/读错|配置(?:项)?(?:错误|不一致|不匹配|有误)/.test(note.text) ||
      /(?:^|[。，,]|接下来|下一步|准备|正在|计划|需要|将|先)(?:修改|修复|修正|改动|更改|改为|写入|更新|改正)/.test(note.text)) {
    return note.text;
  }
}

export function evaluateProgress(turn, { type, data, time, seq }, bindingVersion, prose) {
  if (data.turn !== turn.number) return;
  const observed = new Date(time).getTime();
  const at = Number.isFinite(observed) ? observed : Date.now();
  if (turn.progress?.bindingVersion !== bindingVersion) delete turn.progress;
  const progress = turn.progress ??= { calls: {}, failures: 0, bindingVersion };
  const step = data.step;
  const currentStep = Number.isSafeInteger(step) && step === turn.step;
  if (!currentStep) drafts.delete(progress);
  switch (type) {
    case 'step/start': {
      const note = drafts.get(progress);
      drafts.delete(progress);
      if (note && note.step < step && Number.isSafeInteger(seq) && note.seq < seq) offerNote(progress, note);
      break;
    }
    case 'tool/call': {
      const note = takeNote(progress, step, seq);
      if (typeof data.callId !== 'string' || data.name === 'ask_user_question') break;
      const kind = toolKind(data);
      const callKey = `call:${data.callId}`;
      progress.calls[callKey] = { kind, at };
      if (kind === 'read') progress.read = true;
      if (kind === 'write') {
        const text = changeExplanation(note);
        if (progress.read && !progress.wrote) {
          const include = text && text.length + changeStatus.length <= 2000;
          const digest = (include || note?.prose) ? note.digest : undefined;
          offer(progress, 'high', include ? text + changeStatus : changeStatus, at,
            { callKey, digest }, note?.prose);
        } else if (text || note?.prose) offerNote(progress, { ...note, text }, callKey);
        progress.wrote = true;
      } else if (kind === 'verify') {
        progress.calls[callKey].afterWrite = progress.unverifiedWrite;
        const verifying = note?.text && /测试|验证|构建|复测/.test(note.text) && !/通过|成功|失败|完成/.test(note.text);
        if (verifying) {
          offerNote(progress, note, callKey);
        } else offer(progress, 'normal', 'DSH 已开始运行测试或构建。', at,
          { callKey, digest: note?.prose ? note.digest : undefined }, note?.prose);
      } else {
        offerNote(progress, note, callKey);
      }
      break;
    }
    case 'tool/result': {
      const key = `call:${data.message?.toolCallId}`;
      const call = progress.calls[key];
      if (!call) break;
      delete progress.calls[key];
      const pending = progress.pending;
      const related = pending?.callKey === key;
      if (related && (pending.waiting || data.error?.code === 'TOOL_ABORTED_BEFORE_DISPATCH')) delete progress.pending;
      if (data.error?.code === 'TOOL_ABORTED_BEFORE_DISPATCH') break;
      const failed = data.message?.isError === true || Boolean(data.error);
      if (failed && related && !pending.waiting) {
        if (call.kind === 'write') offer(progress, pending.importance, 'DSH 本次文件修改失败，请在电脑核对。', at);
        else if (call.kind !== 'verify') delete progress.pending;
      } else if (failed && pending?.digest) {
        // A later failure in a batch can contradict an earlier optimistic note.
        discardProgressText(progress);
      }
      progress.failures = failed ? progress.failures + 1 : 0;
      if (progress.failures === 3) offer(progress, 'high', 'DSH 的工具调用连续三次失败，当前工作可能卡住。', at);
      if (call.kind === 'verify') {
        if (failed) offer(progress, 'high', 'DSH 的测试或构建失败，请在电脑查看验证结果。', at);
        else if (call.afterWrite && call.afterWrite === progress.unverifiedWrite) {
          delete progress.unverifiedWrite;
          offer(progress, 'high', 'DSH 修改后的测试或构建已通过。', at);
        } else offer(progress, 'normal', 'DSH 已完成一次测试或构建。', at);
      } else if (call.kind === 'write' && !failed) {
        progress.unverifiedWrite = key;
        if (related && pending.digest) pending.summary ??= 'DSH 已完成一次文件修改。';
        else offer(progress, 'normal', 'DSH 已完成一次文件修改。', at);
      }
      break;
    }
    case 'assistant/message':
      drafts.delete(progress);
      if (!currentStep || data.interrupted || !Number.isSafeInteger(seq)) break;
      const text = progressExcerpt(data.message?.content);
      if (prose || text) {
        const digest = createHash('sha256').update((prose || text).replace(/\s/g, '')).digest('hex');
        drafts.set(progress, { text, digest, step, seq, at, prose });
      }
      break;
  }
}

export function flushProgress(turn, previous = 0, now = Date.now(), defer) {
  const { progress } = turn;
  const waiting = new Set(Object.values(turn.approvals).map((item) => `call:${item.callId}`));
  for (const [key, call] of Object.entries(progress.calls)) {
    if (!call.reported && !waiting.has(key) && now - call.at >= interval) {
      call.reported = true;
      offer(progress, 'high', 'DSH 有一项工具调用已等待结果至少 60 秒，当前工作可能卡住。', now,
        { callKey: key, waiting: true });
    }
  }
  if (!progress.pending || now < progress.pending.eligibleAt || now - previous < interval) return undefined;
  const report = progress.pending;
  if (defer?.(report)) return;
  if (report.digest) progress.lastDigest = report.digest;
  delete progress.pending;
  return report;
}
