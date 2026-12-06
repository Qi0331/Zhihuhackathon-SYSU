import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { openPluginStore } from '../src/host/store.js';
import { createInteractionBridge } from '../src/host/interactions.js';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function nativeHost(initial = []) {
  const pending = new Map(initial.map(frame => [frame.eventId, frame]));
  const streams = [];
  const peers = [];
  const sent = [];
  const host = {
    streams, peers, sent, pending, beforeOpen: null, onFetch: null,
    emit(frame) {
      if (frame.type === 'waterfall') pending.set(frame.eventId, frame);
      if (frame.type === 'cancel') pending.delete(frame.eventId);
      for (const stream of streams) if (!stream.closed) stream.push(frame);
    },
    connection: {
      createPeer(options) {
        assert.deepEqual(options, { principal: { kind: 'owner' }, interactions: 'answer' });
        const peer = { disposed: false, async dispose() { this.disposed = true; } };
        peers.push(peer);
        return peer;
      },
      createSharedFetchHandler(channel) {
        assert.equal(channel, '/api');
        return { async fetch(request, peer) {
          assert.equal(new URL(request.url).pathname, '/api/$events/result');
          assert.equal(request.method, 'POST');
          const envelope = await request.json();
          assert.equal(envelope.type, 'client-request');
          assert.equal(envelope.method, '$events/result');
          assert.equal(typeof envelope.rpcId, 'string');
          assert.equal(envelope.payload.args.clientId, streams.find(stream => stream.peer === peer)?.clientId);
          sent.push({ peer, envelope });
          if (host.onFetch) await host.onFetch(envelope.payload.args);
          return new Response(JSON.stringify({ type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: null } }), {
            headers: { 'content-type': 'application/json' },
          });
        } };
      },
    },
    typertGateway: { wireStream: { async open(endpoint, payload, uplink, peer, signal) {
      assert.equal(endpoint, '$events');
      assert.deepEqual(payload, { args: {} });
      assert.equal((await uplink[Symbol.asyncIterator]().next()).done, true);
      if (host.beforeOpen) await host.beforeOpen();
      const queue = [];
      let wake = deferred();
      const stream = {
        clientId: `client-${streams.length + 1}`, peer, closed: false,
        push(frame) { queue.push(frame); wake.resolve(); },
        async *[Symbol.asyncIterator]() {
          try {
            while (!signal.aborted) {
              if (queue.length) yield queue.shift();
              else { await wake.promise; wake = deferred(); }
            }
          } finally { stream.closed = true; }
        },
      };
      signal.addEventListener('abort', () => { stream.closed = true; wake.resolve(); }, { once: true });
      streams.push(stream);
      stream.push({ type: 'ready', clientId: stream.clientId, host: {} });
      for (const frame of pending.values()) stream.push(frame);
      return stream;
    } } },
  };
  return host;
}

function question(eventId = 'native-question', agentId = 'bound', overrides = {}) {
  return { type: 'waterfall', event: 'user-questions/request', eventId, agentId,
    request: { questions: [{ id: 'color', question: '选择颜色', options: [{ label: '蓝色', description: '清晰' }, { label: '红色' }], ...overrides }] } };
}

function fixture(t, initial = [question()]) {
  const store = openPluginStore(':memory:');
  store.bindSession('bound');
  const host = nativeHost(initial);
  const bridge = createInteractionBridge({ ...host, store });
  t.after(async () => { await bridge.dispose(); store.close(); });
  return { store, host, bridge };
}

async function reply(env, answers = [{ id: 'color', selected: ['蓝色'] }]) {
  const list = await env.bridge.list();
  return { interactionId: list.items[0].interaction_id, expectedBindingVersion: list.binding_version, kind: 'question', answers };
}

test('missing native capabilities are explicitly unavailable', async (t) => {
  const store = openPluginStore(':memory:');
  const bridge = createInteractionBridge({ store });
  t.after(() => store.close());
  await bridge.ready;
  assert.equal(bridge.available, false);
  await assert.rejects(bridge.list(), { code: 'INTERACTION_UNAVAILABLE' });
  await bridge.dispose();
});

test('replays only bound pending questions with local opaque identities and safe projection', async (t) => {
  const env = fixture(t, [question(), question('private-other', 'other')]);
  const list = await env.bridge.list();
  assert.equal(env.bridge.available, true);
  assert.equal(list.session_id, 'bound');
  assert.equal(list.binding_version, 1);
  assert.equal(list.items.length, 1);
  const item = list.items[0];
  assert.equal(item.kind, 'question');
  assert.equal(item.session_id, list.session_id);
  assert.notEqual(item.interaction_id, 'native-question');
  assert.deepEqual(item.questions, [{ id: 'color', question: '选择颜色', options: [{ label: '蓝色', description: '清晰' }, { label: '红色' }], multi_select: false }]);
  assert.equal(JSON.stringify(list).includes('native-question'), false);
  assert.equal(env.host.sent.length, 0);
});

test('submits structured answers on the same peer without claiming native adoption', async (t) => {
  const env = fixture(t);
  const input = await reply(env);
  // The native owner cancels deliveries as part of accepting a result, before RPC returns.
  env.host.onFetch = async ({ eventId }) => { env.host.emit({ type: 'cancel', eventId }); await tick(); };
  assert.deepEqual(await env.bridge.respond(input), {
    accepted: true, interaction_id: input.interactionId, session_id: 'bound', binding_version: 1, status: 'submitted',
  });
  assert.deepEqual(env.host.sent[0].envelope.payload.args.outcome, { kind: 'result', value: { answers: input.answers } });
  assert.equal((await env.bridge.list()).items.length, 0);
  await assert.rejects(env.bridge.respond(input), { code: 'INTERACTION_STALE' });
});

for (const [name, answers] of [
  ['missing question', []],
  ['unknown question', [{ id: 'other', selected: ['蓝色'] }]],
  ['duplicate question', [{ id: 'color', selected: ['蓝色'] }, { id: 'color', selected: [] }]],
  ['unknown option', [{ id: 'color', selected: ['绿色'] }]],
  ['multiple options in single select', [{ id: 'color', selected: ['蓝色', '红色'] }]],
  ['duplicate options', [{ id: 'color', selected: ['蓝色', '蓝色'] }]],
  ['choice and free text in single select', [{ id: 'color', selected: ['蓝色'], custom: '紫色' }]],
]) test(`rejects ${name} before native dispatch`, async (t) => {
  const env = fixture(t);
  await assert.rejects(env.bridge.respond(await reply(env, answers)), { code: 'INVALID_ARGUMENT' });
  assert.equal(env.host.sent.length, 0);
});

test('allows native free text and multi-select answer batches', async (t) => {
  const frame = question(undefined, undefined, { multiSelect: true });
  frame.request.questions.push({ id: 'note', question: '补充说明' });
  const env = fixture(t, [frame]);
  const answers = [{ id: 'color', selected: ['蓝色', '红色'], custom: '也考虑紫色' }, { id: 'note', selected: [], custom: '按用户说明执行' }];
  await env.bridge.respond(await reply(env, answers));
  assert.deepEqual(env.host.sent[0].envelope.payload.args.outcome.value, { answers });
});

test('native approval exposes a bounded redacted summary and grants only once', async (t) => {
  const env = fixture(t, [{ type: 'waterfall', event: 'approval/request', eventId: 'approval-native', agentId: 'bound',
    request: { toolName: 'bash', reason: '允许操作 token=secret-value Authorization: Bearer secret-bearer', args: { api_key: 'hidden-secret' } } }]);
  const list = await env.bridge.list();
  assert.equal(list.items[0].approval_scope, 'once');
  assert.equal(list.items[0].tool_name, 'bash');
  assert.equal(JSON.stringify(list).includes('secret'), false);
  const input = { interactionId: list.items[0].interaction_id, expectedBindingVersion: 1, kind: 'approval' };
  await assert.rejects(env.bridge.respond({ ...input, decision: 'always' }), { code: 'INVALID_ARGUMENT' });
  await env.bridge.respond({ ...input, decision: 'allow_once' });
  assert.equal(env.host.sent[0].envelope.payload.args.outcome.value, 'allowed-once');
});

test('approval-style questions retain exact scope and reject persistent or custom grants', async (t) => {
  const env = fixture(t, [question('cua', 'bound', { id: 'access', question: '允许控制此应用吗？', detail: '读取、截图和控制',
    options: [{ label: 'Allow for this session' }, { label: 'Deny' }, { label: 'Always allow' }],
    intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny', always: 'Always allow' },
  })]);
  const list = await env.bridge.list();
  assert.equal(list.items[0].approval_scope, 'session');
  assert.equal(list.items[0].questions[0].intent.kind, 'approval');
  assert.equal(list.items[0].questions[0].detail, '读取、截图和控制');
  for (const answer of [{ id: 'access', selected: ['Always allow'] }, { id: 'access', selected: [], custom: '允许' }]) {
    await assert.rejects(env.bridge.respond(await reply(env, [answer])), { code: 'INVALID_ARGUMENT' });
  }
  await env.bridge.respond(await reply(env, [{ id: 'access', selected: ['Allow for this session'] }]));
  assert.deepEqual(env.host.sent[0].envelope.payload.args.outcome.value.answers[0].selected, ['Allow for this session']);
});

test('cancellation and an incorrect kind cannot answer a former pending interaction', async (t) => {
  const env = fixture(t);
  const input = await reply(env);
  await assert.rejects(env.bridge.respond({ ...input, kind: 'approval', decision: 'allow_once' }), { code: 'INVALID_ARGUMENT' });
  env.host.emit({ type: 'cancel', eventId: 'native-question' });
  await tick();
  await assert.rejects(env.bridge.respond(input), { code: 'INTERACTION_STALE' });
  assert.equal(env.host.sent.length, 0);
});

test('binding changes discard old deliveries even after switching back', async (t) => {
  const env = fixture(t, [question(), question('other-question', 'other')]);
  const old = await reply(env);
  env.store.bindSession('other');
  assert.equal((await env.bridge.list()).items.length, 1);
  env.store.bindSession('bound');
  const current = await env.bridge.list();
  assert.equal(current.binding_version, 3);
  assert.notEqual(current.items[0].interaction_id, old.interactionId);
  await assert.rejects(env.bridge.respond({ ...old, expectedBindingVersion: 3 }), { code: 'INTERACTION_STALE' });
  await assert.rejects(env.bridge.respond(old), { code: 'BINDING_VERSION_CONFLICT' });
  assert.equal(env.host.sent.length, 0);
});

test('competing replies atomically claim an interaction before asynchronous dispatch', async (t) => {
  const env = fixture(t);
  const input = await reply(env);
  const entered = deferred();
  const release = deferred();
  env.host.onFetch = async () => { entered.resolve(); await release.promise; };
  const first = env.bridge.respond(input);
  await entered.promise;
  await assert.rejects(env.bridge.respond(input), { code: 'INTERACTION_BUSY' });
  release.resolve();
  await first;
  assert.equal(env.host.sent.length, 1);
});

test('a binding switch while opening the stream is rechecked before listing', async (t) => {
  const env = fixture(t, [question(), question('other-question', 'other')]);
  const gate = deferred();
  env.host.beforeOpen = () => gate.promise;
  env.store.bindSession('other');
  const listing = env.bridge.list();
  await tick();
  env.store.bindSession('bound');
  gate.resolve();
  const list = await listing;
  assert.equal(list.session_id, 'bound');
  assert.equal(list.binding_version, 3);
});

test('cancel arriving before dispatch and caller abort prevent sending', async (t) => {
  const env = fixture(t);
  const input = await reply(env);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(env.bridge.respond(input, controller.signal));
  const answering = env.bridge.respond(input);
  env.host.emit({ type: 'cancel', eventId: 'native-question' });
  await assert.rejects(answering, { code: 'INTERACTION_STALE' });
  assert.equal(env.host.sent.length, 0);
});

test('dispose clears pending requests and releases the owned peer without replying', async (t) => {
  const env = fixture(t);
  await env.bridge.list();
  await env.bridge.dispose();
  assert.equal(env.bridge.available, false);
  assert.equal(env.host.streams.every(stream => stream.closed), true);
  assert.equal(env.host.peers.every(peer => peer.disposed), true);
  assert.equal(env.host.sent.length, 0);
  await assert.rejects(env.bridge.list(), { code: 'INTERACTION_UNAVAILABLE' });
});

test('binding change after dispatch reports submission to the original session', async (t) => {
  const env = fixture(t);
  const input = await reply(env);
  env.host.onFetch = async () => { env.store.bindSession('other'); };
  assert.deepEqual(await env.bridge.respond(input), {
    accepted: true, interaction_id: input.interactionId, session_id: 'bound', binding_version: 1,
    status: 'submitted', binding_changed: true,
  });
  assert.equal(env.host.sent.length, 1);
});

test('an uncertain native transport failure hides its details and keeps the claim', async (t) => {
  const env = fixture(t);
  const input = await reply(env);
  env.host.onFetch = async () => { throw new Error('native transport token=private-value'); };
  await assert.rejects(env.bridge.respond(input), failure => {
    assert.equal(failure.code, 'INTERACTION_UNAVAILABLE');
    assert.equal(failure.message.includes('private-value'), false);
    return true;
  });
  await assert.rejects(env.bridge.respond(input), { code: 'INTERACTION_BUSY' });
  assert.equal(env.host.sent.length, 1);
});

test('unknown approval scope is preserved and an explicit deny never grants permission', async (t) => {
  const env = fixture(t, [question('approval', 'bound', {
    options: [{ label: '授权指定操作' }, { label: '拒绝' }],
    intent: { kind: 'approval', approve: '授权指定操作', reject: '拒绝' },
  })]);
  const list = await env.bridge.list();
  assert.equal(list.items[0].approval_scope, 'unknown');
  await env.bridge.respond(await reply(env, [{ id: 'color', selected: ['拒绝'] }]));
  assert.deepEqual(env.host.sent[0].envelope.payload.args.outcome.value.answers[0].selected, ['拒绝']);
});

test('unbound sessions and malformed native questions are not presented or answered', async (t) => {
  const env = fixture(t, [question('malformed', 'bound', { options: [{ label: 'same' }, { label: 'same' }] })]);
  assert.deepEqual((await env.bridge.list()).items, []);
  env.store.unbindSession();
  assert.deepEqual(await env.bridge.list(), { session_id: null, binding_version: 2, items: [] });
  assert.equal(env.host.sent.length, 0);
});
