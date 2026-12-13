// Opt-in text evaluation only. No rewritten output enters the notification pipeline.
import { randomUUID } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { voiceCases } from './voice-cases.mjs';
import { progressExcerpt } from '../../lib/result-excerpt.mjs';

export const name = 'qi-voice-rewrite';
export const inject = ['sessionController', 'tools'];

export function apply(ctx) {
  const root = process.env.QI_DSH_M0_ROOT;
  if (process.env.QI_DSH_REWRITE !== '1' || process.env.DSH_HOME !== join(root, 'home') ||
      process.cwd() !== join(root, 'workspace')) throw Error('Use the isolated rewrite runner');
  const unguard = ctx.tools.guard(() => '本实验禁止调用任何工具。');
  const controller = ctx.sessionController;
  async function trial({ id, text }) {
    const sessionId = randomUUID();
    const signal = AbortSignal.timeout(24000);
    await controller.create({ sessionId, cwd: process.cwd() });
    const stream = controller.follow({ address: { kind: 'session', sessionId } }, signal);
    const instruction = '把这一条合成工作汇报讲给没有看屏幕的人听。用自然、轻快、连贯的中文短句。先讲结论，比较时说清各自的适用条件。保留数字、否定、范围、未验证和计划。不能补充事实、执行任务、承诺跟进或使用工具。只输出口播稿。材料如下。\n' + text;
    const result = { id, usage: {}, calls: 0 };
    let candidate, start;
    try {
      for await (const frame of stream) {
        if (frame.type === 'snapshot') {
          start = performance.now();
          await controller.prompt({ sessionId, requestId: randomUUID(), mode: 'queue',
            content: [{ type: 'text', text: instruction }] }, signal);
          continue;
        }
        const { type, data } = frame.event;
        if (type === 'tool/call') result.calls++;
        if (type === 'assistant/message') {
          for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens']) {
            const value = data.usage?.[key];
            if (Number.isFinite(value)) result.usage[key] = (result.usage[key] ?? 0) + value;
          }
          candidate = data.interrupted ? undefined : progressExcerpt(data.message?.content);
        }
        if (type === 'turn/end') {
          result.ms = Math.round(performance.now() - start);
          if (data.reason.kind === 'completed' && !result.calls) result.candidate = candidate;
          return result;
        }
      }
    } finally { await stream.return?.(); }
    throw Error('Incomplete trial');
  }
  async function run() {
    const file = join(root, 'rewrite.json');
    const rows = [];
    try {
      for (const sample of voiceCases().filter(s => s.id.endsWith('-safe'))) rows.push(await trial(sample));
    } finally {
      await writeFile(file + '.tmp', JSON.stringify(rows));
      await rename(file + '.tmp', file);
    }
  }
  ctx.effect(() => {
    const timer = setTimeout(() => { void run().catch(() => {}); }, 800);
    return () => { clearTimeout(timer); unguard(); };
  });
}
