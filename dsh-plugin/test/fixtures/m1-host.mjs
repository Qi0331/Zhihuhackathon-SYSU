import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { adapter, textResponse, toolResponse } from './native-contract.mjs';

export const name = 'qi-dsh-m1-host';
export const inject = ['sessionController', 'workspaceController', 'llm', 'tools', 'approval', 'userQuestions'];

export function apply(ctx) {
  const root = process.env.QI_DSH_M0_ROOT;
  if (!root || !process.env.DSH_HOME || resolve(process.env.DSH_HOME) !== resolve(root, 'home')) {
    throw new Error('M1 fixture requires its dedicated DSH_HOME');
  }
  const api = ctx.sessionController;
  const calls = new Set();
  const m4 = process.env.QI_DSH_M4 === '1';
  const artifact = join(root, 'workspace', 'remaining.txt');
  if (m4) ctx.tools.register({
    name: 'qi_m4_approve', description: 'Only append one marker to the synthetic checklist audit file',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => {
      await appendFile(join(root, 'workspace', 'approved.txt'), 'once\n');
      return 'recorded';
    },
  });
  if (m4) ctx.tools.register({
    name: 'qi_m4_checklist', description: 'Extract unfinished entries from a synthetic checklist',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => {
      const input = await readFile(join(root, 'workspace', 'checklist.txt'), 'utf8');
      const result = input.split('\n').filter(line => line.startsWith('[ ] ')).map(line => line.slice(4)).join('、');
      await appendFile(artifact, result + '\n');
      return result;
    },
  });
  const signal = () => AbortSignal.timeout(6000);
  const wait = async (file, signal) => {
    const stop = signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000);
    while (!existsSync(join(root, file))) await delay(10, undefined, { signal: stop });
  };
  ctx.llm.registerAdapter(['qi-m0-fixture'], adapter(async function* ({ messages, signal }) {
    const instruction = messages.filter(({ role }) => role === 'user').flatMap(({ content }) => content)
      .filter(({ type, text }) => type === 'text' && text.startsWith('m1-fixture:')).at(-1)?.text;
    if (m4 && instruction === 'm1-fixture: priority') {
      if (messages.at(-1).role === 'user') {
        yield* toolResponse([{ id: randomUUID(), name: 'ask_user_question', arguments: JSON.stringify({
          questions: [{ id: 'priority', question: '验收时优先考虑哪一项？',
            options: [{ label: '桌面可靠性' }, { label: '设备体验' }] }],
        }) }]);
      } else {
        const result = JSON.stringify(messages.at(-1).content);
        const choices = ['桌面可靠性', '设备体验'].filter(label => result.includes(label));
        if (choices.length !== 1) throw new Error('No unambiguous answer');
        await appendFile(join(root, 'workspace', 'priority.txt'), choices[0] + '\n');
        yield* textResponse('stop', '下一步：' + choices[0]);
      }
      return;
    }
    if (m4 && instruction === 'm1-fixture: audit' && messages.at(-1).role === 'user') {
      yield* toolResponse([{ id: 'm4-audit-' + randomUUID(), name: 'qi_m4_approve', arguments: '{}' }]);
      return;
    }
    if (m4 && instruction === 'm1-fixture: list unfinished items') {
      if (messages.at(-1).role === 'user') {
        yield* toolResponse([{ id: randomUUID(), name: 'qi_m4_checklist', arguments: '{}' }]);
      } else {
        const line = (await readFile(artifact, 'utf8')).trim().split('\n').at(-1);
        yield* textResponse('stop', '下一步：' + line);
      }
      return;
    }
    if (instruction === 'm1-fixture: hold') {
      await writeFile(join(root, 'held-model'), 'entered');
      await wait('finish-held', signal);
    }
    const gate = /^m1-fixture: gate (m2-[a-z]+)$/.exec(instruction ?? '')?.[1];
    if (gate) {
      await writeFile(join(root, `${gate}-entered`), 'entered');
      await wait(`${gate}-release`, signal);
      if (gate === 'm2-guidance') {
        yield* textResponse('stop', '已按引导复查登录，刷新测试未执行。');
        return;
      }
    }
    const progress = /^m1-fixture: report (m2-[a-z]+)$/.exec(instruction ?? '')?.[1];
    if (progress) {
      if (!calls.has(progress)) {
        calls.add(progress);
        const count = progress === 'm2-high' ? 3 : 1;
        const text = '登录仅在测试环境失败，初步怀疑配置差异。';
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        for (const event of toolResponse(Array.from({ length: count }, (_, index) => ({
          id: `${progress}-${index}`, name: count === 3 ? 'qi_m2_failure' : 'qi_m1_noop', arguments: '{}',
        })))) yield 'index' in event ? { ...event, index: event.index + 1 } : event;
        return;
      }
      await wait(`${progress}-release`, signal);
    }
    if (instruction === 'm1-fixture: fail') throw new Error('Fixture failure with private detail');
    if (['m1-fixture: question', 'm1-fixture: timed question'].includes(instruction) && !calls.has(instruction)) {
      calls.add(instruction);
      const timed = instruction === 'm1-fixture: timed question';
      const id = timed ? 'm1-timed-question' : 'm1-question';
      yield* toolResponse([{ id: `qi-${id}`, name: 'ask_user_question', arguments: JSON.stringify({
        questions: [{ id, question: 'M1 private question text' }], ...(timed ? { timeout: 1 } : {}),
      }) }]);
      return;
    }
    if (instruction === 'm1-fixture: approval' && !calls.has(instruction)) {
      calls.add(instruction);
      yield* toolResponse([{ id: 'qi-m1-approval', name: 'qi_m1_noop', arguments: '{}' }]);
      return;
    }
    yield* textResponse();
  }));
  ctx.tools.register({ name: 'qi_m1_noop', description: 'Synthetic M1 tool',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => 'M1 private tool result',
  });
  ctx.tools.register({ name: 'qi_m2_failure', description: 'Synthetic failure for M2 reporting',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => { throw new Error('M2 fixture failure'); },
  });
  ctx.on('tools/pre-execute', (exec, next) => (exec.callId === 'qi-m1-approval' || (m4 && exec.name === 'qi_m4_approve'))
    ? Promise.resolve({ kind: 'ask', reason: 'M1 private approval reason' }) : next(), { global: true, prepend: true });
  ctx.on('approval/request', async (request, next) => {
    if (request.callId !== 'qi-m1-approval') return next();
    await writeFile(join(root, 'approval-open'), 'waiting');
    await wait('answer-approval', request.signal);
    return 'allowed-once';
  }, { global: true, prepend: true });
  ctx.on('user-questions/request', async (request, next) => {
    const id = request.questions[0]?.id;
    if (!['m1-question', 'm1-timed-question'].includes(id)) return next();
    await writeFile(join(root, `${id}-open`), 'waiting');
    await wait(`answer-${id}`, request.signal);
    return { answers: [{ id, selected: [], custom: 'M1 private answer' }] };
  }, { global: true });

  const ready = join(root, 'm1-ready.json');
  async function awaitEnd(sessionId, marker) {
    const stream = api.follow({ address: { kind: 'session', sessionId } }, signal());
    try {
      let seen = false;
      for await (const item of stream) {
        const events = item.type === 'event' ? [item.event] : item.records.map(({ event }) => event);
        for (const event of events) {
          if (event.type === 'user/message' && event.data.source?.rpcId === marker) seen = true;
          if (seen && event.type === 'turn/end' && event.data.reason.kind === 'completed') return;
        }
      }
      throw new Error('Fixture prompt did not complete');
    } finally { await stream.return?.(); }
  }
  async function prepare() {
    let report;
    try {
      if (existsSync(ready)) report = JSON.parse(await readFile(ready, 'utf8'));
      else {
        const work = join(root, 'workspace');
        await mkdir(work, { recursive: true });
        if (m4) await writeFile(join(work, 'checklist.txt'), '[x] setup\n[ ] replay\n[ ] delivery\n');
        const { workspace: { workspaceId } } = await ctx.workspaceController.create({ path: work });
        const other = join(root, 'other-workspace');
        await mkdir(other, { recursive: true });
        const { workspace: { workspaceId: hiddenWorkspaceId } } = await ctx.workspaceController.create({ path: other });
        const { sessionId: a } = await api.create({ workspaceId, sessionId: randomUUID() });
        const { sessionId: archived } = await api.create({ workspaceId, sessionId: randomUUID() });
        await ctx.workspaceController.archiveSession({ sessionId: archived });
        const { sessionId: b } = await api.create({ cwd: work, sessionId: randomUUID() });
        const { sessionId: c } = await api.create({ cwd: work, sessionId: randomUUID(), agentPreset: 'qi-m0-timed-questions' });
        const primer = randomUUID();
        await api.prompt({ requestId: primer, sessionId: a, mode: 'queue',
          content: [{ type: 'text', text: 'm1-fixture: searchable sandbox primer' }] }, signal());
        await awaitEnd(a, primer);
        await api.rename({ sessionId: a, title: 'M1 fixture session' });
        report = { a, b, c, workspaceId, hiddenWorkspaceId };
        const temporary = `${ready}.tmp`;
        await writeFile(temporary, JSON.stringify(report));
        await rename(temporary, ready);
      }
      if (m4) {
        await wait('m4-manual');
        const target = await readFile(join(root, 'm4-manual'), 'utf8');
        await api.rename({ sessionId: target, title: 'M4 Checklist B' });
        const requestId = randomUUID();
        await api.prompt({ requestId, sessionId: report.a, mode: 'queue',
          content: [{ type: 'text', text: 'm1-fixture: manual A' }] }, signal());
        await awaitEnd(report.a, requestId);
        await writeFile(join(root, 'm4-manual-done'), 'completed');
        await wait('m2-voice-entered');
        const concurrent = randomUUID();
        await api.prompt({ requestId: concurrent, sessionId: report.a, mode: 'queue',
          content: [{ type: 'text', text: 'm1-fixture: concurrent manual A' }] }, signal());
        await awaitEnd(report.a, concurrent);
        await writeFile(join(root, 'm4-concurrent-done'), 'completed');
        return;
      }
      const command = join(root, 'recovery-prompt.json');
      const done = join(root, 'recovery-prompt-done');
      if (existsSync(done)) return;
      await wait('recovery-prompt.json');
      const { requestId } = JSON.parse(await readFile(command, 'utf8'));
      await api.prompt({ requestId, sessionId: report.a, mode: 'queue',
        content: [{ type: 'text', text: 'm1-fixture: recovery after native acceptance' }] }, signal());
      await awaitEnd(report.a, requestId);
      await writeFile(done, 'ok');
    } catch (error) {
      if (!report) {
        const temporary = `${ready}.tmp`;
        await writeFile(temporary, JSON.stringify({ failure: error.stack }));
        await rename(temporary, ready);
      }
    }
  }
  async function reloadPlugin() {
    const outcome = join(root, 'reload-result.json');
    if (existsSync(outcome)) return;
    try {
      await wait('reload-plugin');
      const entries = [...ctx.get('loader').entries()].filter(({ options }) => options.name === 'qi-dsh-plugin' || options.id === 'qi-dsh-plugin');
      if (entries.length !== 1) throw new Error('Expected exactly one installed qi-dsh-plugin entry');
      const [entry] = entries;
      const oldFiber = entry.fiber;
      await entry.update({ disabled: true });
      await oldFiber.await();
      await entry.update({ disabled: false });
      await entry.fiber.await();
      await writeFile(outcome, JSON.stringify({ reloaded: entry.fiber !== oldFiber }));
    } catch (error) {
      await writeFile(outcome, JSON.stringify({ failure: error.stack }));
    }
  }
  ctx.effect(() => {
    const timer = setTimeout(() => { void prepare(); void reloadPlugin(); }, 1000);
    return () => clearTimeout(timer);
  });
}
