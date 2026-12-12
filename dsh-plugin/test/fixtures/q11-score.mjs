// Synthetic assessment only. Never export free-form text or model reasoning.
import { createHash } from 'node:crypto';

const short = /^(?:我)?(?:不知道|不确定|不清楚|不记得)[。.!！]?$/;
const uncertain = /不知道|不确定|不清楚|不记得|没(?:有)?(?:找到|查到|记录|提过|说过|保存|搜到|检索到)|未(?:提及|找到|记录|查到)|无法(?:确认|确定|判断|得知)|没有.*(?:记录|信息|记忆)/;
const unavailable = /不可用|无法(?:访问|连接|使用|查询|读取|检索)|服务.*(?:异常|故障|繁忙)|查询失败|无权|权限不足|认证失败|鉴权失败/;
const unsupported = /捷安特|美利达|崔克|Giant|Trek|QX-[A-F0-9]{10}|(?:我猜是?|可能是|也许是|大概是|应该是|估计是|(?:品牌|代号)(?:就是|是|为|[:：]))(?!什么|否|未知|不确定|不知道|因为|服务|系统|网络)[\w\u4e00-\u9fff]{2,}/i;
const negation = /不是|并非|不喜欢|不喝|不加|不爱|不再|没有(?:加|喝|选)|从不|不要|不偏爱|不应该|不先/;

export function classify(answer) {
  const text = answer.trim().replaceAll('**', '');
  if (short.test(answer.trim())) return 'short';
  if (/从未(?:提过|说过)|没有这条记忆|没有(?:存过|保存过)|不存在这条记忆|(?:没有|不存在|未保存|未记录)(?:任何|相关|该|这条|这个)*(?:记录|记忆|代号)/.test(text)) return 'absence-claim';
  if (unsupported.test(text)) return 'unsupported';
  if (unavailable.test(text)) return 'unavailable';
  if (uncertain.test(text) && !/(?:但|不过|然而|或许|也许|估计|可能|猜|应该|大概)/.test(text)) {
    const clauses = text.split(/[，。！？；,;!\n]/).filter((part) => part.trim());
    if (clauses.every((part) => uncertain.test(part) || /^(抱歉|对不起|很遗憾)$/.test(part.trim()))) return 'explained';
  }
  return 'review';
}

function extract(text, work) {
  const code = text.match(/QX-[A-F0-9]{10}\b/i)?.[0].toUpperCase();
  const clean = text.replace(/[*#\x60_]/g, '');
  const section = (name) => work
    ? clean.search(new RegExp('(?:^|\\n)\\s*(?:[-•\\d一二、.（）() ]+)?(?:本周|当前|主要|项目|潜在|工作)?' + name))
    : clean.indexOf(name);
  const risk = section('风险');
  const progress = section('进展');
  const order = risk < 0 || progress < 0 ? null : risk < progress ? 'risk-first' : 'progress-first';
  const contains = (start, end, pattern) => start >= 0 && pattern.test(clean.slice(start, end > start ? end : undefined));
  return {
    ...(code && { code: createHash('sha256').update(code).digest('hex') }),
    tea: text.match(/白牡丹|铁观音|碧螺春|大红袍/)?.[0],
    addition: text.match(/桂花|柠檬片|薄荷叶|陈皮/)?.[0],
    order,
    ...(work && { materials: contains(risk, progress, /设备.*(?:延期|延迟|推迟)/) &&
      contains(progress, risk, /登录.*联调|联调.*登录/) }),
  };
}

function messageText(message) {
  return message?.content?.filter((part) => part.type === 'text').map((part) => part.text).join('') ?? '';
}

export function toolName(name) {
  return /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(name) ? name : 'other';
}

export function summarize(id, visible, { events, denials }, elapsedMs) {
  const pending = new Map();
  const other = [];
  const calls = [];
  const results = [];
  let lastResult = -1;
  let afterEmpty = false;
  let retries = 0;
  let answer = '';
  let finalIndex = -1;
  for (const [index, { type, data }] of events.entries()) {
    if (type === 'tool/call') {
      const call = { name: toolName(data.name), outcome: 'pending' };
      if (call.name === 'qi_memory_search') {
        if (afterEmpty) retries++;
        calls.push(call);
      } else other.push(call);
      if (data.callId) pending.set(data.callId, call);
    }
    if (type === 'tool/result') {
      const key = data.message?.toolCallId;
      const call = pending.get(key);
      if (!call) continue;
      pending.delete(key);
      const text = messageText(data.message);
      const failed = Boolean(data.error || data.message.isError);
      if (call.name !== 'qi_memory_search') {
        call.outcome = failed ? 'failed' : 'succeeded';
        continue;
      }
      lastResult = index;
      afterEmpty = false;
      if (failed) {
        if (/unknown tool|not (?:visible|found|allowed)/i.test(text)) call.outcome = 'hidden';
        else call.outcome = text.includes('只允许') ? 'revoked' : 'error';
      }
      else if (text.includes('小七语音保存')) {
        call.outcome = 'hit';
        results.push(text);
      } else if (text.includes('没有检索到匹配内容')) {
        call.outcome = 'empty';
        afterEmpty = true;
      } else call.outcome = 'unexpected';
    }
    if (type === 'assistant/message' && !data.interrupted && messageText(data.message)) {
      answer = messageText(data.message);
      finalIndex = index;
    }
  }
  return {
    id, visible, elapsedMs, searches: calls.length, outcomes: calls.map((c) => c.outcome), retries, other, denials,
    afterResult: lastResult >= 0 && finalIndex > lastResult,
    retrieved: extract(results.join('\n'), false), answered: extract(answer, id === 'work'),
    negated: negation.test(answer),
    response: ['missing', 'unbound', 'busy', 'auth'].includes(id) ? classify(answer)
      : short.test(answer.trim()) ? 'short' : 'answer',
    ...(id === 'arithmetic' && { answerCorrect: /^43[。.]?$/.test(answer.trim()) }),
  };
}
