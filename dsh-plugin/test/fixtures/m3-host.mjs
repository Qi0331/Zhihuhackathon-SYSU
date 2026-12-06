// Runs only in the isolated profile prepared by test/run-m0.mjs --m3.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { basePath, environmentPaths, loadToken } from '../../lib/environment.mjs';
import { adapter, textResponse, toolResponse } from './native-contract.mjs';

export const name = 'qi-dsh-m3-host';
export const inject = ['webServer', 'sessionController', 'agents', 'llm', 'subagents'];

const knowledge = 'qi_knowledge_search';
const memory = 'qi_memory_search';
const content = (text) => [{ type: 'text', text }];
const timeout = () => AbortSignal.timeout(15_000);

async function until(read, message) {
  const signal = timeout();
  while (!signal.aborted) {
    const result = read();
    if (result) return result;
    await delay(15);
  }
  assert.fail(message);
}

async function save(path, value) {
  const temp = `${path}.tmp`;
  await writeFile(temp, JSON.stringify(value));
  await rename(temp, path);
}

export function apply(ctx) {
  const root = process.env.QI_DSH_M0_ROOT;
  const stage = process.env.QI_DSH_M3_STAGE;
  if (!root || !stage || !process.env.DSH_HOME || resolve(process.env.DSH_HOME) !== resolve(root, 'home')) {
    throw new Error('M3 fixture requires its dedicated DSH_HOME');
  }
  const api = ctx.sessionController;
  const plans = new Map();
  const offers = new Map();
  const events = new Map();
  const gates = new Set();
  ctx.llm.registerAdapter(['qi-m0-fixture'], adapter(async function* ({ sessionId, purpose, tools, signal }) {
    if (purpose !== undefined) { yield* textResponse(); return; }
    const list = offers.get(sessionId) ?? [];
    list.push((tools ?? []).map((tool) => tool.name));
    offers.set(sessionId, list);
    let action = plans.get(sessionId)?.shift();
    if (typeof action === 'object') {
      action.entered.resolve();
      await Promise.race([action.release.promise, delay(15_000, undefined, { signal, ref: false })]);
      action = action.next;
    }
    if (!action) { yield* textResponse(); return; }
    yield* toolResponse([{ id: `m3-${randomUUID()}`, name: action, arguments: '{"query":"替身回归"}' }]);
  }));

  const offEvents = ctx.on('session/event', (session, event) => {
    const list = events.get(session.id) ?? [];
    list.push(event);
    events.set(session.id, list);
  }, { global: true });

  async function request(path, method = 'GET', body) {
    const { tokenFile } = environmentPaths();
    const origin = await until(() => existsSync(tokenFile) && ctx.webServer.getOrigin(), 'plugin did not start');
    const { token } = loadToken(tokenFile);
    const response = await fetch(`${origin}${basePath}${path}`, {
      method, redirect: 'error', signal: timeout(), headers: { Authorization: `Bearer ${token}`,
        ...(body && { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }) },
      body: body && JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result.error));
    return result.data;
  }

  const bind = async (id) => request(id === null ? '/binding/unbind' : '/binding', id === null ? 'POST' : 'PUT', {
    expected_binding_version: (await request('/binding')).binding_version,
    ...(id === null ? {} : { session_id: id }),
  });

  function outcomes(sessionId, start) {
    const tail = (events.get(sessionId) ?? []).slice(start);
    const called = tail.filter(({ type }) => type === 'tool/call').map(({ data }) => data);
    return called.flatMap(({ name, callId }) => {
      const message = tail.find(({ type, data }) => type === 'tool/result' && data.message?.toolCallId === callId)?.data.message;
      return message ? [{ name, failed: message.isError === true, text: message.content.map((part) => part.text ?? '').join('') }] : [];
    });
  }

  async function turn(sessionId, actions) {
    const first = events.get(sessionId)?.length ?? 0;
    const requestStart = offers.get(sessionId)?.length ?? 0;
    const requestId = randomUUID();
    plans.set(sessionId, [...actions]);
    assert.deepEqual(await api.prompt({ requestId, sessionId, mode: 'queue', content: content('小七 M3 替身回归') }, timeout()), { accepted: true });
    const ending = await until(() => {
      const tail = (events.get(sessionId) ?? []).slice(first);
      const own = tail.findIndex(({ type, data }) => type === 'user/message' && data.source?.rpcId === requestId);
      return own >= 0 && tail.slice(own).find(({ type }) => type === 'turn/end');
    }, 'fixture turn did not complete');
    assert.equal(ending.data.reason.kind, 'completed');
    return { calls: outcomes(sessionId, first), offers: offers.get(sessionId).slice(requestStart) };
  }

  function offered(names, enabled) {
    assert.equal(names.includes(knowledge), enabled, JSON.stringify(names));
    assert.equal(names.includes(memory), enabled, JSON.stringify(names));
  }

  function called(result, tool, enabled) {
    const call = result.calls.find(({ name }) => name === tool);
    assert.ok(call, `No ${tool} result`);
    assert.equal(call.failed, !enabled, call.text);
    assert.match(call.text, enabled ? /替身结果/ : /unknown tool|not (?:visible|found|allowed)|只允许/i);
  }

  async function query(sessionId, enabled) {
    const result = await turn(sessionId, [knowledge, memory]);
    for (const names of result.offers) offered(names, enabled);
    called(result, knowledge, enabled);
    called(result, memory, enabled);
  }

  async function releasePlugin(entry, disabled) {
    const old = entry.fiber;
    await entry.update({ disabled });
    if (disabled) await old.await();
    else await entry.fiber.await();
  }

  async function verifyNested(parent, other) {
    const provider = ['spawn', 'fork'].find((name) => ctx.subagents.getProvider(name));
    assert.ok(provider, 'requires a native local subagent provider');
    const subagent = (agent, childId) => ctx.subagents.startActivation({ provider, childId, label: 'M3 fixture',
      request: { parent: agent, prompt: content('M3 子代理替身查询'), maxDepth: 2 }, signal: timeout(), delivery: 'caller' });
    const childId = randomUUID();
    const childGate = { entered: Promise.withResolvers(), release: Promise.withResolvers(), next: memory };
    gates.add(childGate);
    plans.set(childId, [knowledge, childGate]);
    const child = await subagent(parent, childId);
    let nested;
    try {
      await Promise.race([childGate.entered.promise,
        delay(15_000, undefined, { ref: false }).then(() => assert.fail('child did not reach second step'))]);
      const childAgent = ctx.agents.get(childId);
      assert.equal(childAgent.session.header.parentSession, parent.session.id);
      offered(offers.get(childId)[0], true);
      called({ calls: outcomes(childId, 0) }, knowledge, true);

      const nestedId = randomUUID();
      plans.set(nestedId, [memory]);
      nested = await subagent(childAgent, nestedId);
      await nested.result;
      const nestedNames = offers.get(nestedId);
      assert.ok(nestedNames?.length, 'nested subagent did not reach its model');
      for (const names of nestedNames) offered(names, false);
      called({ calls: outcomes(nestedId, 0) }, memory, false);

      await bind(other);
      childGate.release.resolve();
      await child.result;
      called({ calls: outcomes(childId, 0) }, memory, false);
      offered(offers.get(childId).at(-1), false);
    } finally {
      childGate.release.resolve();
      gates.delete(childGate);
      await nested?.dispose();
      await child.dispose();
    }
    return { directChildQuery: true, nestedNoTool: true, revokedLiveChild: true };
  }

  function history(agent) {
    const records = agent.session.snapshotEvents(0);
    const text = JSON.stringify(records);
    const definitionRecords = records.filter((record) => /按问题查询测试知识资料|按问题查询测试个人记忆/.test(JSON.stringify(record)));
    return {
      historicalCalls: records.some(({ type, data }) => type === 'tool/call' && [knowledge, memory].includes(data.name)),
      historicalResults: /知识替身结果|记忆替身结果/.test(text),
      definitionEventTypes: [...new Set(definitionRecords.map(({ type }) => type))],
    };
  }

  async function validate() {
    const identities = join(root, 'm3-sessions.json');
    if (stage !== 'initial') {
      const { a } = JSON.parse(await readFile(identities, 'utf8'));
      assert.equal((await request('/binding')).session_id, a);
      const enable = stage === 'restart';
      const agent = (await api.resolveAgent(a)).agent;
      const prior = history(agent);
      assert.equal(prior.historicalCalls && prior.historicalResults, true);
      assert.ok(prior.definitionEventTypes.length);
      await query(a, enable);
      return { bindingRestored: true, toolAvailable: enable, persistedHistory: prior };
    }

    const cwd = join(root, 'workspace');
    await mkdir(cwd, { recursive: true });
    const a = randomUUID();
    const original = await ctx.agents.create({ sessionId: a, meta: { cwd }, agentOptions: { provider: 'qi-m0-fixture', model: 'fixture' } });
    const { sessionId: b } = await api.create({ cwd, sessionId: randomUUID() });
    await save(identities, { a, b });
    await query(a, false);
    await bind(a);
    await query(a, true);
    await query(b, false);

    await original.dispose();
    assert.equal(ctx.agents.get(a), undefined);
    const replacement = (await api.resolveAgent(a)).agent;
    assert.ok(replacement && replacement !== original.agent);
    await query(a, true);

    const entries = [...ctx.get('loader').entries()].filter(({ options }) => options.name === 'qi-dsh-plugin' || options.id === 'qi-dsh-plugin');
    assert.equal(entries.length, 1);
    const [entry] = entries;
    const fiber = entry.fiber;
    await releasePlugin(entry, true);
    await query(a, false);
    await releasePlugin(entry, false);
    assert.notEqual(entry.fiber, fiber);
    assert.equal(ctx.agents.get(a), replacement);
    await query(a, true);

    const nested = await verifyNested(replacement, b);
    await query(a, false);
    await query(b, true);
    await bind(null);
    await query(b, false);
    const retained = history(replacement);
    assert.equal(retained.historicalCalls && retained.historicalResults, true);
    assert.ok(retained.definitionEventTypes.length);
    const { workspace } = await ctx.get('workspaceController').create({ path: cwd });
    const created = await request('/sessions', 'POST', { workspace_id: workspace.workspaceId,
      expected_binding_version: (await request('/binding')).binding_version });
    assert.equal(created.bound, true);
    await query(created.session_id, true);
    await bind(a);
    return { bindingSwitchAndUnbind: true, autoBind: true, rebuiltAgent: true, hotReload: true, ...nested, retainedHistory: retained };
  }

  ctx.effect(() => {
    const timer = setTimeout(() => {
      void validate().then((result) => save(join(root, `m3-${stage}.json`), result),
        (error) => save(join(root, `m3-${stage}.json`), { failure: error.stack }));
    }, 1000);
    return () => {
      clearTimeout(timer);
      for (const gate of gates) gate.release.resolve();
      offEvents();
    };
  });
}
