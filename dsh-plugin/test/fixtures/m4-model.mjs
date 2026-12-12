// Opt-in synthetic work model run. No filesystem tools, command execution or Q11.
import { randomUUID } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const name = 'qi-m4-model';
export const inject = ['workspaceController', 'sessionController', 'tools'];

export function apply(ctx) {
  const root = process.env.QI_DSH_M0_ROOT;
  const work = join(root, 'workspace');
  if (process.env.QI_DSH_M4_MODEL !== '1' || resolve(root, 'home') !== process.env.DSH_HOME ||
      process.cwd() !== work) throw new Error('Requires a disposable M4 workspace');

  const choices = ['桌面可靠性', '设备体验'];
  let sessionId;
  const unguard = ctx.tools.guard(exec => {
    if (sessionId && exec.agent?.session?.id === sessionId &&
        ['ask_user_question', 'qi_m4_save'].includes(exec.name)) return;
    return '本次测试禁止使用其他工具。';
  });
  ctx.tools.register({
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
