import { readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { experiment, replay, samples, settings, system } from './flash.mjs';

export const name = 'qi-flash-natural';
export const inject = ['llm', 'tools'];

export function apply(ctx) {
  const root = process.env.QI_DSH_M0_ROOT;
  const version = process.env.QI_DSH_TEST_VERSION;
  if (process.env.QI_DSH_FLASH !== '1' || version !== '0.2.2-rc.5' ||
      process.env.DSH_HOME !== join(root, 'home') || process.cwd() !== join(root, 'workspace')) {
    throw Error('Isolated Flash runner required');
  }
  const file = join(root, 'flash.json');
  const report = { version, settings, requests: 0, attemptsToExecuteTools: 0, rows: [] };
  const release = ctx.tools.guard(() => {
    report.attemptsToExecuteTools++;
    return '本实验禁止调用工具。';
  });
  async function save() {
    await writeFile(file + '.tmp', JSON.stringify(report, null, 2));
    await rename(file + '.tmp', file);
  }
  async function run() {
    if ((await readdir(process.cwd())).length) throw Error('Nonempty workspace');
    await save();
    for (const sample of samples) {
      const submit = experiment(request => {
        if (request.system !== system || request.messages.length !== 1 || request.messages[0].content.length !== 1 ||
            request.messages[0].content[0].text !== sample.text ||
            request.tools || report.attemptsToExecuteTools) throw Error('Unexpected payload');
        report.requests++;
        return ctx.llm.stream(request);
      });
      report.rows.push(await submit(replay(sample)));
      await save();
      if (report.rows.slice(-2).filter(row => ['exception', 'incomplete', 'timeout'].includes(row.reason)).length === 2) {
        report.failure = 'consecutive-service-failures';
        break;
      }
    }
    report.done = true;
    await save();
    await writeFile(join(root, 'flash.done'), '');
  }
  ctx.effect(() => {
    const timer = setTimeout(() => void run().catch(async () => {
      report.failure = 'host';
      await save();
      await writeFile(join(root, 'flash.done'), '');
    }), 800);
    return () => { clearTimeout(timer); release(); };
  });
}
