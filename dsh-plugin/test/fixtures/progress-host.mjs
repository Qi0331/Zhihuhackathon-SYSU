// Disposable DSH host. Only fixed project operations can execute, even in live mode.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { adapter, textResponse, toolResponse } from './native-contract.mjs';
import { createObservation } from './progress-observation.mjs';
import { installProgressPrompt, progressPrompt } from './progress-prompt.mjs';

export const name = 'qi-progress-observer';
export const inject = ['workspaceController', 'sessionController', 'tools', 'llm', 'systemPrompt'];

const material = {
  A: { inspect: '测试环境只提供 AUTH_KEY。登录模块读取 login.txt 指定的项，刷新令牌模块独立读取 AUTH_KEY。' },
  B: { alpha: '甲：本地队列，断网可用，恢复后合并，冲突策略尚未验证。',
    beta: '乙：实时同步，必须联网，峰值内存未测。现场要求断网时仍可录入。' },
  C: { checklist: '验收需逐项实测签名、回放和交付。交付依赖仿真服务。' },
  D: { inspect: '异常模块为登录和搜索。分别检查对应模块。', login: '登录失败，字段大小写不一致。', search: '搜索索引缺失。' },
};
const operations = { A: ['inspect', 'fix', 'login', 'refresh'], B: ['alpha', 'beta'],
  C: ['checklist', 'signature', 'replay', 'delivery'], D: ['inspect', 'login', 'search'] };

const scripts = {
  A: [['inspect'], ['fix', '登录读取的配置项不一致，准备修正。'], ['login'], ['refresh'],
    [null, '已修正配置项，普通登录和刷新令牌测试分别通过。']],
  B: [['alpha'], ['beta'], [null, '建议甲，断网可用，冲突策略待验证。乙必须联网。']],
  C: [['checklist'], ['signature'], ['replay'], ['delivery', '签名通过，回放失败。'],
    [null, '签名通过，回放失败，交付因依赖不可用未执行。']],
  D: [['inspect', '先排查登录和搜索。'], ['login', '只看登录，暂不修改。'], [null, '登录字段大小写不一致，未修改。']],
};

async function save(path, value) {
  await writeFile(path + '.tmp', JSON.stringify(value));
  await rename(path + '.tmp', path);
}

export function apply(ctx) {
  const root = process.env.QI_DSH_M0_ROOT;
  const mode = process.env.QI_DSH_PROGRESS;
  const work = join(root, 'workspace');
  if (!['fixture', 'live'].includes(mode) || resolve(root, 'home') !== process.env.DSH_HOME ||
      process.cwd() !== work) throw new Error('Requires the isolated progress runner');
  const sessions = {};
  let current;
  installProgressPrompt(ctx, () => current?.id);
  const unguard = ctx.tools.guard(exec => {
    if (current && exec.agent?.session?.id === current.id && exec.name === 'qi_project') return;
    return '仅允许使用合成项目工具 qi_project。';
  });
  const login = join(work, 'login.txt');
  ctx.tools.register({
    name: 'qi_project',
    description: '离线合成项目操作。inspect 查看异常和配置，fix 将读取项与测试环境对齐，login 与 refresh 分别检查登录和刷新令牌，search 检查搜索。alpha、beta 分别查看甲乙资料。checklist 查看清单，signature、replay、delivery 分别执行签名、回放、交付检查。',
    parameters: { type: 'object', additionalProperties: false, required: ['action'],
      properties: { action: { type: 'string', enum: [...new Set(Object.values(operations).flat())] } } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute({ action }) {
      const state = current;
      const key = state.key;
      if (!operations[key].includes(action)) throw new Error('该项目没有此操作');
      // Only record outcomes of known operations. No shell or user-controlled paths.
      async function result() {
        if (key === 'D' && !state.held) {
          state.held = true;
          await save(join(root, 'steer-ready'), true);
          const signal = AbortSignal.timeout(15000);
          while (!existsSync(join(root, 'steer-sent'))) await delay(30, undefined, { signal });
        }
        if (key === 'A') {
          if (action === 'fix') { await writeFile(login, 'AUTH_KEY'); return '已修改'; }
          if (action === 'refresh') return '刷新令牌通过';
          const field = await readFile(login, 'utf8');
          if (action === 'inspect') return material.A.inspect + ' 当前读取 ' + field;
          if (field !== 'AUTH_KEY') throw new Error('普通登录失败');
          return '普通登录通过';
        }
        if (key === 'C') {
          if (action === 'signature') return '签名通过';
          if (action === 'replay') throw new Error('回放执行失败，输出不匹配');
          if (action === 'delivery') {
            await delay(mode === 'live' ? 63000 : 2200);
            return '仿真依赖不可用，交付未执行';
          }
        }
        return material[key][action];
      }
      try {
        const value = await result();
        state.outcomes.push(action === 'delivery' ? 'delivery-skipped' : action + '-ok');
        return value;
      } catch (error) {
        state.outcomes.push(action + '-failed');
        throw error;
      }
    },
  });

  if (mode === 'fixture') ctx.llm.registerAdapter(['qi-m0-fixture'], adapter(async function* ({ messages }) {
    const system = messages.filter(m => m.role === 'system').flatMap(m => m.content)
      .map(part => typeof part === 'string' ? part : part.text).join('\n');
    const expected = process.env.QI_DSH_PROGRESS_PROMPT === '1' ? 1 : 0;
    if (system.split(progressPrompt).length - 1 !== expected) throw new Error('Unexpected progress prompt count');
    const [action, text] = scripts[current.key][current.index++];
    if (!action) { yield* textResponse('stop', text); return; }
    if (text) for (const item of textResponse('stop', text)) if (item.type !== 'finish') yield item;
    for (const item of toolResponse([{ id: randomUUID(), name: 'qi_project', arguments: JSON.stringify({ action }) }])) {
      yield text && 'index' in item ? { ...item, index: item.index + 1 } : item;
    }
  }));

  async function prepare() {
    await writeFile(login, 'LOGIN_KEY');
    const { workspace: { workspaceId } } = await ctx.workspaceController.create({ path: work });
    for (const key of Object.keys(operations)) {
      const { sessionId } = await ctx.sessionController.create({ workspaceId, sessionId: randomUUID() });
      sessions[key] = sessionId;
    }
    await save(join(root, 'progress-ready.json'), sessions);
    for (const [key, id] of Object.entries(sessions)) {
      current = { key, id, index: 0, outcomes: [] };
      const { record, rows } = createObservation();
      const stream = ctx.sessionController.follow({ address: { kind: 'session', sessionId: id } }, AbortSignal.timeout(210000));
      try {
        for await (const frame of stream) {
          if (frame.type === 'snapshot') {
            await save(join(root, key + '-ready'), true);
            continue; // Fresh session. The runner submits only after this marker.
          }
          record(frame.event);
          if (frame.event.type === 'turn/end') break;
        }
        if (rows.at(-1)?.type !== 'turn/end') throw new Error('Incomplete observation');
        await save(join(root, key + '-native.json'), { rows, outcomes: current.outcomes });
      } finally { await stream.return?.(); current = undefined; }
    }
  }
  ctx.effect(() => {
    const timer = setTimeout(() => {
      void prepare().catch(() => save(join(root, 'progress-error'), true));
    }, 800);
    return () => { clearTimeout(timer); unguard(); };
  });
}
