// Opt-in work model runs. Only a fixed output file in a disposable workspace.
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { installProgressPrompt } from './progress-prompt.mjs';

export const name = 'qi-m4-model';
export const inject = ['workspaceController', 'sessionController', 'tools', 'systemPrompt'];

export function apply(ctx) {
  const root = process.env.QI_DSH_M0_ROOT;
  const work = join(root, 'workspace');
  if (process.env.QI_DSH_M4_MODEL !== '1' || resolve(root, 'home') !== process.env.DSH_HOME ||
      process.cwd() !== work) throw new Error('Requires a disposable M4 workspace');

  const choices = ['桌面可靠性', '设备体验'];
  let sessionId;
  installProgressPrompt(ctx, () => sessionId);
  const dialogue = process.env.QI_DSH_DIALOGUE === '1';
  const trace = stage => appendFileSync(join(root, 'tool-stages.txt'), stage + '\n');
  const unguard = ctx.tools.guard(exec => {
    if (dialogue) {
      trace(exec.name === 'qi_save_and_test' ? 'save requested' : 'other tool blocked');
      if (sessionId && exec.agent?.session?.id === sessionId && exec.name === 'qi_save_and_test') return;
      return '请只用 qi_save_and_test 编写并测试这个函数。';
    }
    if (sessionId && exec.agent?.session?.id === sessionId &&
        ['ask_user_question', 'qi_m4_save'].includes(exec.name)) return;
    return '本次测试禁止使用其他工具。';
  });
  if (dialogue) ctx.tools.register({
    name: 'qi_save_and_test',
    description: '编写、保存并运行本项目的整数判断函数。提交完整 JavaScript 源码，格式为 export function isEven(n) { return 表达式; }。表达式只用 n、整数常量、括号和算术、比较或位运算符。不写注释。自动保存并执行测试。完成后用一句中文说明实现的功能和实际通过数量，不附代码或路径。',
    parameters: { type: 'object', additionalProperties: false, required: ['source'],
      properties: { source: { type: 'string' } } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute({ source }) {
      // Never evaluate arbitrary JS inside the logged-in host. Only permit a single
      // arithmetic predicate, without calls, property access, strings or statements.
      const expr = typeof source === 'string' && source.length <= 256 &&
        /^export\s+function\s+isEven\s*\(\s*n\s*\)\s*\{\s*return[ \t]+([n0-9 \t()%&|^~!<>=+*-]+);?\s*\}$/.exec(source.trim())?.[1];
      if (!expr || /(?:\*\*|(?:n|\d|\))\s*\()/.test(expr)) {
        trace('invalid format');
        return '格式不符，请只提交约定格式的完整函数。';
      }
      trace('running tests');
      const cases = [[0, true], [1, false], [2, true], [-3, false], [-4, true], [99, false], [100, true]];
      const actual = runInNewContext(source.trim().slice(6) + '\ninputs.map(isEven)',
        { inputs: cases.map(([n]) => n) }, { timeout: 200, contextCodeGeneration: { strings: false, wasm: false } });
      const checks = cases.map(([n, expected], i) => ({ n, expected, actual: actual[i] }));
      if (!checks.every(t => t.actual === t.expected)) return '有测试失败，请修正后重试。';
      await writeFile(join(work, 'isEven.mjs'), source.trim() + '\n', { flag: 'wx' });
      await writeFile(join(work, 'checks.json'), JSON.stringify(checks), { flag: 'wx' });
      return '代码已保存，7 项测试全部通过，包括零、正整数和负整数。请只用一句中文汇报功能和测试结果，不附任何代码、英文标识符或文件名。';
    },
  });
  else ctx.tools.register({
    name: 'qi_m4_save', description: '将已选择的优先级和未完成事项一次性写入验收清单',
    parameters: { type: 'object', additionalProperties: false, required: ['priority', 'remaining'],
      properties: { priority: { type: 'string', enum: choices },
        remaining: { type: 'array', items: { type: 'string' } } } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute({ priority, remaining }) {
      if (!choices.includes(priority) || !Array.isArray(remaining) || remaining.length > 3 ||
          !remaining.every(item => ['setup', 'replay', 'delivery'].includes(item))) throw new Error('Invalid checklist');
      await writeFile(join(work, 'result.json'), JSON.stringify({ priority, remaining }), { flag: 'wx' });
      return '已保存';
    },
  });

  async function prepare() {
    const { workspace: { workspaceId } } = await ctx.workspaceController.create({ path: work });
    const { sessionId: b } = await ctx.sessionController.create({ workspaceId, sessionId: randomUUID() });
    sessionId = b;
    const ready = join(root, 'm1-ready.json');
    await writeFile(ready + '.tmp', JSON.stringify({ b, workspaceId }));
    await rename(ready + '.tmp', ready);
  }
  ctx.effect(() => {
    const timer = setTimeout(() => { void prepare(); }, 1000);
    return () => { clearTimeout(timer); unguard(); };
  });
}
