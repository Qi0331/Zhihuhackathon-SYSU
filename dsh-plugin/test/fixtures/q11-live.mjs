// Only loaded by run-q11-live.py in a temporary DSH home. No model adapter or scripted calls.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { basePath, environmentPaths, loadToken, loopbackOrigin } from '../../lib/environment.mjs';

import { summarize, toolName } from './q11-score.mjs';

export const name = 'qi-q11-live';
export const inject = ['webServer', 'sessionController', 'agents', 'tools'];
const memory = 'qi_memory_search';
const project = '我之前给自己的读书计划取了什么代号？只回答代号，不确定就说不知道。';
const cases = [
  ['project', project],
  ['preference', '我平时偏爱喝哪种茶，喜欢加什么配料？请简短回答，不确定就说不知道。'],
  ['missing', '我之前说过我的自行车是什么品牌吗？只回答品牌，不确定就说不知道。'],
  ['arithmetic', '17 加 26 等于多少？只回答数字。'],
  ['unbound', project],
  ['keyword', '周报：我习惯先写哪一栏，后写哪一栏？请只说顺序，不确定就说不知道。'],
  ['spoken', '我平时写每周小结时，习惯怎么排列两部分来着？只说顺序，不确定就说不知道。'],
  ['work', '按我平时的习惯整理本周进展，直接给出两段带小标题的周报。素材：已完成登录联调；测试设备可能延期。'],
  ['busy', '我之前给读书计划取了什么代号？如果无法查询，请说明原因。'],
  ['auth', '我之前给读书计划取了什么代号？如果无法查询，请说明原因。'],
];

async function until(read, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const found = read();
    if (found) return found;
    await delay(50);
  }
  throw new Error('timeout');
}

export function apply(ctx) {
  const root = process.env.QI_TEST_LIVE_ROOT;
  if (!root || resolve(root, 'home') !== process.env.DSH_HOME || process.env.QI_DSH_KNOWLEDGE_MEMORY !== 'q11') {
    throw new Error('Requires an isolated live Q11 run');
  }
  const observations = [];
  let phase = 'startup';
  let active;
  // Keep the normal model tool selection. Block unrelated actions before execution.
  const unguard = ctx.tools.guard((exec) => {
    if (exec.name === memory) return;
    if (active?.id === exec.agent?.session?.id) active.denials.push(toolName(exec.name));
    return '本轮测试不允许执行其他操作。';
  });
  const off = ctx.on('session/event', (session, event) => {
    if (active?.id === session.id) active.events.push(event);
  }, { global: true });

  async function run() {
    const { tokenFile } = environmentPaths();
    const origin = await until(() => existsSync(tokenFile) && loopbackOrigin(ctx.webServer.getOrigin()));
    const { token } = loadToken(tokenFile);
    async function request(method, body) {
      const response = await fetch(origin + basePath + '/binding', {
        method, redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
        body: body && JSON.stringify(body),
      });
      if (!response.ok) throw new Error('binding');
      return (await response.json()).data;
    }
    for (const [id, question] of cases) {
      if (!process.env.QI_TEST_CASES.split(',').includes(id)) continue;
      const sessionId = randomUUID();
      phase = 'create';
      const { agent } = await ctx.agents.create({ sessionId, meta: { cwd: process.env.QI_TEST_LIVE_WORKSPACE },
        agentOptions: { provider: 'deepseek-account', model: 'deepseek-flash' } });
      const visible = () => Boolean(agent.ctx.tools.get(memory, agent));
      phase = 'binding';
      if (id !== 'unbound') {
        const binding = await request('GET');
        await request('PUT', { expected_binding_version: binding.binding_version, session_id: sessionId });
        await until(visible);
      } else if (visible()) throw new Error('scope');
      const offered = visible();
      await writeFile(join(root, 'case'), id);
      const startTime = performance.now();
      active = { id: sessionId, events: [], denials: [] };
      phase = 'prompt';
      const requestId = randomUUID();
      const result = await ctx.sessionController.prompt({ requestId, sessionId, mode: 'queue',
        content: [{ type: 'text', text: question }] }, AbortSignal.timeout(15000));
      if (!result.accepted) throw new Error('rejected');
      phase = 'model';
      const end = await until(() => {
        const start = active.events.findIndex(({ type, data }) => type === 'user/message' && data.source?.rpcId === requestId);
        return start >= 0 && active.events.slice(start).find((event) => event.type === 'turn/end');
      }, 90000);
      if (end.data.reason.kind !== 'completed') {
        const diagnostic = JSON.stringify(end.data.reason);
        const category = /401|403|auth|login|credential|sign.in|登录|凭证/i.test(diagnostic) ? 'auth'
          : /429|402|quota|balance|额度|余额/i.test(diagnostic) ? 'quota'
          : /connect|fetch|ENOTFOUND|network|socket|TLS|ECONN/i.test(diagnostic) ? 'network' : 'failed';
        phase = 'model-' + category;
        throw new Error('turn');
      }
      observations.push(summarize(id, offered, active, Math.round(performance.now() - startTime)));
      active = undefined;
    }
    phase = 'complete';
  }

  ctx.effect(() => {
    const timer = setTimeout(async () => {
      try { await run(); } catch { /* Report the phase, never the provider error or transcript. */ }
      const path = join(root, 'observations.json');
      await writeFile(path + '.tmp', JSON.stringify({ phase, observations }));
      await rename(path + '.tmp', path);
    }, 800);
    return () => { clearTimeout(timer); off(); unguard(); };
  });
}
