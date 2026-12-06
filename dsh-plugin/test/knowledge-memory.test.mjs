import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createKnowledgeMemoryClient, createKnowledgeMemoryTools } from '../lib/knowledge-memory.mjs';

const knowledge = 'qi_knowledge_search';
const memory = 'qi_memory_search';

function agent(id, parentSession) {
  const tools = new Map();
  return {
    session: { id, header: parentSession ? { origin: 'subagent', parentSession } : {} },
    tools,
    ctx: { tools: { register(definition) {
      assert.ok(!tools.has(definition.name));
      tools.set(definition.name, definition);
      return () => tools.delete(definition.name);
    } } },
  };
}

function fixture(client = createKnowledgeMemoryClient('stub')) {
  let binding = { session_id: null, binding_version: 0 };
  const live = new Map();
  const tools = createKnowledgeMemoryTools({ client, binding: () => binding, agents: () => ({ list: () => [...live.values()] }) });
  return {
    tools,
    bind(id, notify = true) {
      binding = { session_id: id, binding_version: binding.binding_version + 1 };
      if (notify) tools.reconcile();
    },
    add(item) { live.set(item.session.id, item); tools.agentCreated({ agent: item }); return item; },
    remove(item) { live.delete(item.session.id); tools.agentDisposed({ agent: item }); },
  };
}

test('no configuration neither registers tools nor touches the host registry', () => {
  for (const mode of [undefined, '', 'https://example.test']) {
    const client = createKnowledgeMemoryClient(mode);
    assert.equal(client, undefined);
    assert.equal(createKnowledgeMemoryTools({ client, binding: assert.fail, agents: assert.fail }), undefined);
  }
});

test('binds both stub tools to one session and direct children, then revokes them on switch and unbind', async () => {
  const f = fixture();
  const a = f.add(agent('a'));
  const b = f.add(agent('b'));
  assert.equal(a.tools.size + b.tools.size, 0);
  f.bind('a');
  const child = f.add(agent('child', 'a'));
  const nested = f.add(agent('nested', 'child'));
  assert.deepEqual([...a.tools.keys()], [knowledge, memory]);
  assert.deepEqual([...child.tools.keys()], [knowledge, memory]);
  assert.equal(nested.tools.size + b.tools.size, 0);
  const stale = child.tools.get(memory);
  assert.match(await stale.execute({ query: '偏好' }, { agent: child }), /演示偏好/);
  assert.match(await a.tools.get(knowledge).execute({ query: '资料' }, { agent: a }), /小七测试资料/);
  await assert.rejects(stale.execute({ query: '偏好' }, { agent: a }), /只允许/);
  await assert.rejects(stale.execute({ query: '  ' }, { agent: child }), /查询内容无效/);

  f.bind('b');
  assert.equal(a.tools.size + child.tools.size + nested.tools.size, 0);
  assert.equal(b.tools.size, 2);
  await assert.rejects(stale.execute({ query: '偏好' }, { agent: child }), /只允许/);
  f.bind('a');
  assert.equal(child.tools.size, 2);
  await assert.rejects(stale.execute({ query: '偏好' }, { agent: child }), /只允许/);
  f.bind(null);
  assert.equal(a.tools.size + b.tools.size + child.tools.size, 0);
  f.tools.close();
});

test('rebuild and unload drop the exact Agent registrations and disable retained callbacks', async () => {
  const f = fixture();
  f.bind('a');
  const first = f.add(agent('a'));
  const firstTool = first.tools.get(memory);
  f.remove(first);
  assert.equal(first.tools.size, 0);
  const rebuilt = f.add(agent('a'));
  const rebuiltTool = rebuilt.tools.get(memory);
  await assert.rejects(firstTool.execute({ query: '偏好' }, { agent: rebuilt }), /只允许/);
  assert.match(await rebuiltTool.execute({ query: '偏好' }, { agent: rebuilt }), /演示偏好/);
  f.tools.close();
  assert.equal(rebuilt.tools.size, 0);
  await assert.rejects(rebuiltTool.execute({ query: '偏好' }, { agent: rebuilt }), /只允许/);
  f.tools.reconcile();
  assert.equal(rebuilt.tools.size, 0);
});

test('checks persisted binding at call time and discards a late reply even if the client ignores abort', async () => {
  let callSignal;
  let receivedQuery;
  const response = Promise.withResolvers();
  const f = fixture({ searchMemory(query, { signal }) { receivedQuery = query; callSignal = signal; return response.promise; } });
  const a = f.add(agent('a'));
  f.bind('a');
  const registered = a.tools.get(memory);
  const pending = registered.execute({ query: ' 偏好 ' }, { agent: a });
  assert.equal(receivedQuery, '偏好');
  f.bind(null, false);
  await assert.rejects(registered.execute({ query: '偏好' }, { agent: a }), /只允许/);
  f.tools.reconcile();
  assert.equal(callSignal.aborted, true);
  response.resolve('must not leak');
  await assert.rejects(pending, /只允许/);
  f.tools.close();
});

test('a failed service call returns a bounded message without forwarding error details', async () => {
  const f = fixture({ async searchMemory() { throw new Error('private service details'); } });
  const a = f.add(agent('a'));
  f.bind('a');
  await assert.rejects(a.tools.get(memory).execute({ query: '偏好' }, { agent: a }),
    { message: '知识与记忆服务暂不可用。' });
  f.tools.close();
});
