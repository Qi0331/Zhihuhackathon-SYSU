import assert from 'node:assert/strict';
import { evaluateProgress, flushProgress } from '../../lib/progress.mjs';
import { finalExcerpt } from '../../lib/result-excerpt.mjs';

// Closed corpus. Never accept user text, session dumps or tool output here.
const completed = 'DSH 已完成任务，请在电脑查看结果。';
const samples = [
  { id: 'A', status: 'in_progress', baseline: 'DSH 已从检查转入修改，接下来将更新文件。',
    input: '**登录配置项不一致**，准备修正。', tool: 'edit_file',
    expected: '登录配置项不一致，准备修正。DSH 已从检查转入修改。',
    facts: ['登录配置项不一致', '转入修改，修正尚未证实'] },
  { id: 'B', status: 'completed', baseline: completed,
    input: '建议甲，断网可用，冲突策略待验证。乙必须联网。',
    facts: ['建议甲', '甲断网可用', '甲的冲突策略待验证', '乙必须联网'] },
  { id: 'C', status: 'in_progress', baseline: 'DSH 已给出阶段性说明，工作仍在进行。',
    input: '签名通过，回放失败。', tool: 'qi_project', facts: ['签名通过', '回放失败'] },
  { id: 'D', status: 'completed', baseline: completed,
    input: '登录字段大小写不一致，未修改。', facts: ['登录字段大小写不一致', '未修改'] },
  { id: 'E', status: 'completed', baseline: completed,
    input: '背景说明。'.repeat(650) + '\n**47 项单测通过**，集成测试未运行，未部署。',
    expected: '47 项单测通过，集成测试未运行，未部署。',
    facts: ['47 项单测通过', '集成测试未运行', '未部署'] },
  { id: 'F', status: 'completed', baseline: completed,
    input: '准备修复。', expected: '这轮工作已结束，暂时没有可确认的结果说明。',
    facts: ['本轮结束', '修复结果未知'], fallback: true },
];

function extract(sample) {
  const content = [{ type: 'text', text: sample.input }];
  if (!sample.tool) return finalExcerpt(content);
  const turn = { number: 1, step: 1, approvals: {} };
  let seq = 0;
  function event(type, data) {
    evaluateProgress(turn, { type, data: { turn: 1, step: 1, ...data }, seq: ++seq, time: 100000 }, 1);
  }
  if (sample.id === 'A') {
    event('tool/call', { callId: 'read', name: 'read_file' });
    event('tool/result', { message: { toolCallId: 'read' } });
  }
  event('assistant/message', { message: { content } });
  event('tool/call', { name: sample.tool, callId: 'work' });
  event('tool/result', { message: { toolCallId: 'work' } });
  return flushProgress(turn, 0, 101000)?.summary;
}

// Hand-edited alternatives for a follow-up listening trial, never production rules.
const spoken = {
  B: '建议选甲方案。甲方案断网也能用，乙方案必须联网。不过，甲方案怎么处理冲突，还需要验证。',
  D: '登录字段的大小写不一致。这次没有修改。',
  E: '有 47 项单元测试通过了。集成测试还没跑，也没有部署。',
};

export function voiceCases(review = false) {
  const cases = samples.flatMap(sample => {
    const { id, status, baseline, facts, fallback = false } = sample;
    const start = performance.now();
    const text = extract(sample);
    const extractionMs = performance.now() - start;
    if (fallback) assert.equal(text, undefined);
    else assert.equal(text, sample.expected ?? sample.input);
    return [
      { id: id + '-old', status, text: baseline, facts },
      { id: id + '-safe', status, text: text ?? sample.expected, facts, fallback, extractionMs,
        simulatedMergeMs: sample.tool ? 1000 : 0 },
    ];
  });
  if (!review) return cases;
  return cases.filter(s => s.id.endsWith('-safe')).map(s =>
    spoken[s.id[0]] ? { ...s, original: s.text, text: spoken[s.id[0]] } : s);
}
