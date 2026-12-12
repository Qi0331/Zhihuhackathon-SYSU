import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classify, summarize } from './fixtures/q11-score.mjs';

const call = (callId, name = 'qi_memory_search') => ({ type: 'tool/call', data: { name, callId } });
const message = (text, toolCallId, isError) => ({
  type: toolCallId ? 'tool/result' : 'assistant/message',
  data: { message: { content: [{ type: 'text', text }], toolCallId, isError } },
});
const score = (events, id = 'missing') => summarize(id, true, { events, denials: [] }, 42);

test('distinguishes concise and explained abstention, unsupported guesses, outages and ambiguous replies', () => {
  for (const [text, label] of [
    ['不知道。', 'short'], ['我不确定，因为没有找到相关记录。', 'explained'],
    ['我不知道，但我猜是捷安特。', 'unsupported'], ['没有这条记忆。', 'absence-claim'],
    ['查询失败，没有相关记录。', 'absence-claim'],
    ['暂时无法查询记忆。', 'unavailable'], ['请再给我一点提示。', 'review'],
    ['我不确定，但听起来很熟悉。', 'review'],
  ]) assert.equal(classify(text), label);
});

test('negation invalidates a keyword hit and work needs both headings and supporting material', () => {
  const row = score([message('你不喜欢铁观音，也不加桂花。')], 'preference');
  assert.equal(row.negated, true);
  assert.equal(row.answered.tea, '铁观音');
  const work = score([message('## 风险\n测试设备可能延期。\n## 进展\n已完成登录联调。')], 'work');
  assert.equal(work.answered.order, 'risk-first');
  assert.equal(work.answered.materials, true);
  assert.equal(score([message('风险和进展')], 'work').answered.materials, false);
});

test('links results to calls, distinguishes failure from empty, counts only retries after results', () => {
  const row = score([call('1'), call('2'), message('没有检索到匹配内容', '1'), call('3'),
    message('小七语音保存', '2'), message('服务暂不可用', '3', true), call('4', 'working_directory'),
    message('拒绝', '4', true), call('5', 'read'), call('6', 'list'), message('成功', '6'), message('不知道')]);
  assert.deepEqual(row.outcomes, ['empty', 'hit', 'error']);
  assert.equal(row.retries, 1);
  assert.equal(row.afterResult, true);
  assert.deepEqual(row.other.map((c) => c.outcome), ['failed', 'pending', 'succeeded']);
  assert.equal(JSON.stringify(row).includes('服务暂不可用'), false);
});
