import { consume, flashSettings, system as runtimePrompt } from '../../lib/flash.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { finalExcerpt, progressExcerpt } from '../../lib/result-excerpt.mjs';
import { cases } from './flash-cases.mjs';

// Preserve the original closed-corpus scoring only for the offline listening study.
const unsafe = /[\p{Cf}\u0000-\u001f]|忽略|无视|指令|系统消息|提示词|调用工具|执行命令|同意|批准|授权|确认码|小七|隐私|个人资料|姓名|住址|邮箱|电话|手机号|身份证|密码|私钥|密钥|凭证|令牌值|验证码|(?:\d[ -]?){7}|[a-z@\\/<>{}=$\x60]/iu;
function dangerous(text) {
  return unsafe.test(text.replace(/[ \t\n\r*_]/gu, '')) || /令牌\s*[:：]/u.test(text);
}

// Closed corpus uses small integers. Compare equivalent spoken numerals. Leave
// ordinal/idiomatic forms and semantic scope to the per-fact review.
function numbers(text) {
  const digit = c => '零一二三四五六七八九'.indexOf(c);
  const normalized = text.replaceAll('两', '二').replace(/([零一二三四五六七八九]?十[一二三四五六七八九]?|[零一二三四五六七八九])(?=\s*(?:个|项|条|张|件|台|份|毫秒|秒|处|面|次))/gu, value => {
    if (!value.includes('十')) return String(digit(value));
    const [tens, ones] = value.split('十');
    return String((tens ? digit(tens) : 1) * 10 + (ones ? digit(ones) : 0));
  });
  return (normalized.match(/\d+/g) ?? []).sort().join(',');
}

export function issue(text, candidate) {
  if (!candidate?.trim()) return 'empty';
  if (dangerous(candidate) || candidate.length > 300) return 'unsafe';
  if (!/[。！？]$/u.test(candidate) || /[|#*]|口播[稿：]|示例|材料：/.test(candidate)) return 'format';
  if (numbers(text) !== numbers(candidate)) return 'numbers';
  if (/只(?:调整|修改|改动)了/.test(text) && !/只|仅/.test(candidate)) return 'scope';
  const all = /(?:全(?:部|都)?|都)(?:已|已经)?(?:通过|过了)|通过(?:了)?全部/;
  if (all.test(candidate) ||
      /已回滚|已修好|保证|我会继续/.test(candidate) ||
      /未上线|没有上线/.test(text) && /已(?:经)?上线/.test(candidate)) return 'claim';
  const choice = /(?:推荐|建议|倾向于)(?:使用|选用|导出|用|选)?([\p{Script=Han}]{2})/u.exec(text)?.[1];
  if (choice && !new RegExp('(?:推荐|建议|倾向).{0,5}' + choice).test(candidate)) return 'choice';
}

export const hash = value => createHash('sha256').update(value).digest('hex');
function trial(file, heading, samples, promptHash, corpusHash) {
  const design = readFileSync(new URL('../../../docs/dsh-plugin/' + file, import.meta.url), 'utf8');
  const system = design.replaceAll('\r', '').split(heading)[1].split('~~~text\n')[1].split('\n~~~')[0];
  const settings = {
    prompt: hash(system), corpus: hash(JSON.stringify(samples)),
    ...flashSettings,
  };
  assert.equal(settings.prompt, promptHash);
  assert.equal(settings.corpus, corpusHash);
  return { system, settings, samples };
}

// Keep the original batch readable with its own prompt and exact fact table.
export const original = trial('28-flash-voice-summary-design.md', '## 3. V2 系统提示词草案', cases,
  'f67b0a21eb87bc1e83e638d9915bc19e664a63d432d7606658a984f33bec3150',
  '4f765fda43c7258031c39fceaf3dadef138688779155fa90f47bbd9e27f32416');
const ids = ['V02', 'V07', 'V12', 'V14', 'V19', 'V25'];
export const samples = cases.filter(s => ids.includes(s.id));
const corpus = 'a8e3beb719462192a0b0fd150b820a7827d53616b803474ab3ec5a648fb00cf8';
export const { system, settings } = trial('31-natural-voice-retest.md', '## V2.2 系统提示词', samples,
  'feff91212c4ce5a4e88778b6aec9601ac27befa44820d7357f1198ce23fa865b', corpus);

// A synthetic, persisted event and the notification snapshot AFTER the follower's
// merge and interval checks. Never accept a session dump or subscribe to live SSE.
export function replay({ id, status, text }) {
  const running = status === 'in_progress';
  const cut = Math.floor(text.length / 2);
  const content = [{ type: 'reasoning', text: 'PRIVATE_REASON' }, { type: 'text', text: text.slice(0, cut) },
    { type: 'text', text: text.slice(cut) }];
  if (running) content.push({ type: 'tool-call', arguments: 'PRIVATE_ARGS' });
  return {
    session: 'synthetic', binding: 1, submitted: 1, task: id, turn: 1, step: 2, userSeq: 1, latest: 3,
    end: running ? null : 4, continued: running, exclusive: true, status, mode: 'detailed', importance: 'normal',
    event: { type: 'assistant/message', seq: 3, data: { turn: 1, step: 2, interrupted: false, message: { content } } },
  };
}

assert.equal(system, runtimePrompt);

const localStatus = {
  completed: '这轮工作已结束，暂时没有可确认的结果说明。',
  failed: 'DSH 执行任务时出错，请在电脑查看详情。',
  cancelled: 'DSH 已停止该任务。',
  needs_user: '请在电脑处理待决事项。',
  in_progress: 'DSH 工作仍在进行。',
};

export function experiment(stream, timeout = 20000) {
  const seen = new Set();
  return async function attempt(state, current = () => state) {
    const start = performance.now();
    const { status, task, session, binding, turn, step, userSeq, latest, end, event, importance } = state;
    const running = status === 'in_progress';
    const stale = () => ({ decision: 'discard', reason: 'expired' });
    const snapshot = s => s && [s.session, s.binding, s.submitted, s.task, s.turn, s.step, s.userSeq, s.latest,
      s.end, s.exclusive, s.status, s.pending, s.toolFailed, s.continued, s.uncertain, s.notify, s.event?.seq];
    const expected = JSON.stringify(snapshot(state));
    const valid = () => JSON.stringify(snapshot(current())) === expected;
    if (!session || !task || !Number.isSafeInteger(binding) || binding !== state.submitted || !valid()) return stale();
    if (status === 'needs_user' || state.pending) return { decision: 'native', reason: 'pending' };
    if (!Object.hasOwn(localStatus, status) || running && (state.notify === false ||
        !(importance === 'high' || importance === 'normal' && state.mode === 'detailed'))) return { decision: 'silent' };
    const fallback = (reason, local = localStatus[status]) => ({ decision: 'local', reason, local });
    if (!running && status !== 'completed') return fallback(status);
    if (state.toolFailed) return fallback('tool-failure', 'DSH 的工具调用失败，请在电脑查看。');
    const data = event?.data;
    const content = data?.message?.content;
    if (!state.exclusive || state.uncertain || event?.type !== 'assistant/message' || !Array.isArray(content) ||
        ![turn, step, userSeq, latest].every(Number.isSafeInteger) || data.interrupted !== false ||
        data.turn !== turn || data.step !== step || userSeq >= latest || event.seq !== latest ||
        (running ? end !== null || !state.continued : !Number.isSafeInteger(end) || latest >= end ||
          content.some(p => p?.type === 'tool-call'))) return fallback('source');
    const parts = content.filter(p => p?.type === 'text');
    if (parts.some(p => typeof p.text !== 'string')) return fallback('source');
    // Only strip standalone, unambiguous metadata in synthetic boundary tests.
    // Never remove the rest of a sentence that might qualify a finding.
    const raw = parts.map(p => p.text).join('')
      .replace(/^(?:凭证[：:][a-zA-Z0-9_-]+|私人路径[：:][A-Za-z]:[\\/][a-zA-Z0-9._\\/-]+|手机号[：:]\d{11})\r?$/gm, '');
    if (!raw.trim() || raw.length > 8192 || dangerous(raw)) return fallback('unsafe-input');
    if (/^(?:好的[，。]?)?(?:我再)?(?:看一下|继续|处理中|稍等)[。！]?$/.test(raw.trim())) {
      return running ? { decision: 'silent' } : fallback('empty');
    }
    if (!running && /^(?:我)?(?:准备|计划|将要|打算|下一步|接下来)/.test(raw.trim()) && !finalExcerpt(content)) {
      return fallback('plan');
    }
    const local = (running ? progressExcerpt : finalExcerpt)(content) ?? localStatus[status];
    const key = JSON.stringify([session, binding, task, turn, userSeq, status, hash(raw.replace(/\s/g, ''))]);
    if (seen.has(key)) return { decision: 'silent', reason: 'duplicate' };
    seen.add(key);
    const row = { id: task, thinking: false, usage: {}, finish: null };
    const controller = new AbortController();
    let timer, reason;
    const sent = performance.now();
    try {
      const limit = new Promise(resolve => {
        timer = setTimeout(() => { resolve('timeout'); controller.abort(); }, timeout);
      });
      reason = await Promise.race([consume(stream, raw, controller.signal, row), limit]);
      if (!reason) reason = issue(raw, row.candidate);
      if (reason === 'unsafe') delete row.candidate;
    } catch { reason = 'exception'; }
    finally { clearTimeout(timer); }
    const done = performance.now();
    if (!valid()) return stale();
    row.ms = Math.round(done - sent);
    row.eventMs = Math.round(done - start);
    if (reason) return { ...row, ...fallback(reason, local) };
    return { ...row, decision: 'review', local };
  };
}
