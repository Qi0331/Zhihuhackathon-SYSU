// Load only in the isolated profile created for M0.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { controllerMethods } from '../../lib/environment.mjs';
import { pendingApprovalsAtOpen, verifyQuestions } from './pending-input.mjs';
import { verifySteer } from './steer.mjs';
import { verifyWorkspaces } from './workspace.mjs';
import { verifyToolScope } from './tools-n10.mjs';

export const name = 'qi-dsh-m0-native-contract';
export const inject = ['webServer', 'sessionController', 'remoteAccess', 'llm', 'tools', 'approval', 'userQuestions'];

const provider = 'qi-m0-fixture';
const model = 'fixture';
const toolName = 'qi_m0_noop';
const signal = () => AbortSignal.timeout(8000);
const content = (text) => [{ type: 'text', text }];
const rpcId = (event) => event.type === 'user/message' ? event.data.source?.rpcId : undefined;

async function until(check, label) {
  const timeout = signal();
  while (!timeout.aborted) {
    const value = check();
    if (value) return value;
    await delay(5);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

async function watch(api, address, request = {}) {
  const abort = new AbortController();
  const stream = api.follow({ address, ...request }, AbortSignal.any([abort.signal, AbortSignal.timeout(60000)]));
  const first = await stream.next();
  assert.equal(first.value?.type, 'snapshot');
  const events = [];
  const receivedAt = new Map();
  let failure;
  const drained = (async () => {
    try {
      for await (const frame of stream) {
        assert.equal(frame.type, 'event');
        receivedAt.set(frame.event.seq, performance.now());
        events.push(frame.event);
      }
    } catch (error) {
      if (!abort.signal.aborted) failure = error;
    }
  })();
  return {
    snapshot: first.value,
    events,
    receivedAt,
    wait: (predicate, label) => until(() => {
      if (failure) throw failure;
      return events.find(predicate);
    }, label),
    async close() { abort.abort(); await drained; },
  };
}

export function adapter(script) {
  const info = { provider, id: model, name: model };
  return {
    providerInfo: () => ({ id: provider, name: provider }),
    providerRetryPolicy: () => undefined,
    imageRequestPricing: () => undefined,
    listModels: async () => [info],
    resolveModel: async () => info,
    async prepareCall() { return { model: info, stream: script }; },
  };
}

export function* textResponse(reason = 'stop', text = 'fixture response') {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text };
  yield { type: 'block-end', index: 0, block: { type: 'text', text } };
  yield { type: 'finish', reason: { kind: reason } };
}

export function* toolResponse(calls) {
  for (const [index, { id, name, arguments: args }] of calls.entries()) {
    yield { type: 'block-start', index, blockType: 'tool-call' };
    yield { type: 'tool-call-delta', index, id, name, argumentsDelta: args };
    yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: args } };
  }
  yield { type: 'finish', reason: { kind: 'tool-calls' } };
}

async function run(ctx, root, result) {
  const api = ctx.sessionController;
  const cwd = join(root, 'workspace');
  await mkdir(cwd, { recursive: true });
  const before = await api.list({}, signal());
  assert.deepEqual(before.items, [], 'The probe requires an empty DSH_HOME');
  for (const method of controllerMethods) assert.equal(typeof api[method], 'function', method);
  const methods = [...controllerMethods, 'state', 'observeState', 'wait', 'events', 'observeEvent'];
  result.N1 = { version: process.env.QI_DSH_TEST_VERSION,
    present: methods.filter((method) => typeof api[method] === 'function'),
    absent: methods.filter((method) => typeof api[method] !== 'function') };

  const { sessionId } = await api.create({ cwd, sessionId: randomUUID() });
  const address = { kind: 'session', sessionId };
  const prompt = async (text, mode = 'queue', requestId = randomUUID()) => {
    assert.deepEqual(await api.prompt({ requestId, sessionId, mode, content: content(text) }, signal()), { accepted: true });
    return requestId;
  };
  const { agent } = await api.resolveAgent(sessionId);
  assert.ok(agent);
  const control = api.control(signal());
  try {
    const { value } = await control.next();
    assert.equal(value.type, 'baseline');
    assert.ok(Object.hasOwn(value.value.projections, sessionId));
    assert.equal((await api.projections({ sessionId }, signal())).kind, 'sequenced');
  } finally {
    await control.return();
  }
  const wanted = { kind: 'session', id: sessionId };
  assert.equal(ctx.invocation, undefined);
  assert.equal(ctx.remoteAccess.allows(wanted), true);
  assert.ok((await api.list({}, signal())).items.some((item) => item.sessionId === sessionId));

  const live = await watch(api, address);
  const startTimes = new Map();
  ctx.on('session/event', (session, event) => {
    if (session.id === sessionId && ['tool/call', 'tool/result'].includes(event.type)) {
      startTimes.set(event.seq, performance.now());
    }
  }, { global: true });

  let response = 'hold';
  let scripted;
  let modelEntered = false;
  let releaseModel = false;
  let approvalAt;
  let approve = false;
  let firstToolEntered = false;
  let releaseFirstTool = false;
  let secondToolFinished = false;
  let questionCall;

  ctx.llm.registerAdapter([provider], adapter(async function* (options) {
    if (scripted) {
      yield* scripted(options);
      return;
    }
    const { signal: cancelled } = options;
    const current = response;
    if (current !== 'error') response = 'text';
    if (current === 'hold' || current === 'cancel') {
      modelEntered = true;
      while (!releaseModel) await delay(5, undefined, { signal: cancelled });
    }
    if (current === 'error') throw new Error('fixture model failure');
    if (current === 'tools') {
      yield* toolResponse(['qi-m0-first', 'qi-m0-second'].map((id) => ({ id, name: toolName, arguments: '{}' })));
      return;
    }
    if (current === 'question') {
      yield* toolResponse([questionCall]);
      return;
    }
    yield* textResponse(current === 'max-tokens' ? 'max-tokens' : 'stop');
  }));
  ctx.tools.register({
    name: toolName,
    description: 'Synthetic no-op for the isolated M0 contract test',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => content(value) },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      if (exec.callId === 'qi-m0-first') {
        firstToolEntered = true;
        while (!releaseFirstTool) await delay(5, undefined, { signal: exec.signal });
      } else {
        secondToolFinished = true;
      }
      return 'fixture tool result';
    },
  });
  // Ask the real approval service for a synthetic tool. Only the answerer is simulated.
  ctx.on('tools/pre-execute', (exec, next) => exec.agent?.session.id === sessionId && exec.callId === 'qi-m0-first'
    ? Promise.resolve({ kind: 'ask', reason: 'M0 fixture' }) : next(), { global: true, prepend: true });
  ctx.on('approval/request', async (request, next) => {
    if (request.agent.session.id !== sessionId || request.callId !== 'qi-m0-first') return next();
    approvalAt = performance.now();
    while (!approve) await delay(5, undefined, { signal: request.signal });
    return 'allowed-once';
  }, { global: true, prepend: true });

  function associations() {
    const found = new Map();
    let turn;
    let step;
    for (const event of live.events) {
      if (event.type === 'turn/start') turn = event.data.turn;
      if (event.type === 'step/start') step = event.data.step;
      if (rpcId(event)) found.set(rpcId(event), { turn, step, event });
      if (event.type === 'turn/end') turn = undefined;
    }
    return found;
  }
  async function ended(id, reason) {
    await live.wait((event) => rpcId(event) === id, 'user/message');
    const { turn } = associations().get(id);
    const end = await live.wait((event) => event.type === 'turn/end' && event.data.turn === turn, `turn/end ${reason}`);
    assert.equal(end.data.reason.kind, reason);
    return end;
  }

  try {
    const first = await prompt('qi-m0 searchable content');
    await until(() => modelEntered, 'first model call');
    const queuedA = await prompt('queued A');
    const queuedB = await prompt('queued B');
    await prompt('duplicate A', 'queue', queuedA);
    const removed = await prompt('remove this queued message');
    const projection = await api.projections({ sessionId }, signal());
    assert.deepEqual(projection.values.inbox['next-turn'].map((message) => message.source.rpcId),
      [queuedA, queuedB, removed]);
    const pending = agent.inbox.nextTurn.find((message) => message.source.rpcId === removed);
    assert.deepEqual(await api.updateQueue({ sessionId, itemId: pending.id, action: { kind: 'remove' } }), { accepted: true });
    const steerA = await prompt('steering A', 'steer');
    const steerB = await prompt('steering B', 'steer');
    releaseModel = true;
    await ended(queuedB, 'completed');
    const mapping = associations();
    assert.deepEqual([first, queuedA, queuedB].map((id) => mapping.get(id).turn), [1, 2, 3]);
    assert.equal(mapping.get(steerA).turn, 1);
    assert.equal(mapping.get(steerB).turn, 1);
    assert.equal(mapping.get(steerA).step, mapping.get(steerB).step);
    assert.ok(mapping.get(steerB).event.seq > mapping.get(steerA).event.seq);
    assert.equal(live.events.filter((event) => rpcId(event) === queuedA).length, 1);
    assert.equal(mapping.has(removed), false);
    assert.equal(mapping.get(first).event.data.source.principal, undefined);
    const search = await api.search({ query: 'qi-m0 searchable content' }, signal());
    assert.ok(search.items.some((item) => item.sessionId === sessionId));
    result.N2 = { directAllow: true, list: true, search: true, promptSourceHasPrincipal: false };
    result.N4 = { queueTurns: [1, 2, 3], steerMessagesInSharedStep: 2, duplicateMessages: 1, removed: true,
      inboxProjectionHasRpcIds: true };

    const previous = await watch(api, address, { maxMessages: 1 });
    const lastProcessed = previous.snapshot.cursor;
    await previous.close();
    response = 'tools';
    const toolsId = await prompt('call the fixture tools');
    await until(() => approvalAt, 'real approval service');
    const firstCall = await live.wait((event) => event.type === 'tool/call' && event.data.callId === 'qi-m0-first', 'first tool/call');
    const approval = await live.wait((event) => event.type === 'approval/asked' && event.data.callId === 'qi-m0-first', 'approval/asked');
    assert.ok(approval.seq > firstCall.seq);
    assert.ok(startTimes.get(firstCall.seq) <= approvalAt);
    assert.equal(firstToolEntered, false);
    assert.equal(live.events.some((event) => event.type === 'tool/result' && event.data.message.toolCallId === 'qi-m0-first'), false);
    assert.deepEqual(await pendingApprovalsAtOpen(api, address, watch), [approval.data.id]);
    approve = true;
    await until(() => firstToolEntered && secondToolFinished, 'parallel tool bodies');
    assert.deepEqual(await pendingApprovalsAtOpen(api, address, watch), []);
    assert.equal(live.events.some((event) => event.type === 'tool/result'), false);
    releaseFirstTool = true;
    await ended(toolsId, 'completed');
    const tools = live.events.filter((event) => ['tool/call', 'tool/result'].includes(event.type));
    const decision = live.events.find((event) => event.type === 'approval/decided' && event.data.id === approval.data.id);
    assert.equal(decision?.data.outcome, 'allowed-once');
    result.N8 = { approvalOpenOnAttach: true, approvalClearedOnReconnectBeforeToolResult: true };
    assert.deepEqual(tools.filter((event) => event.type === 'tool/result').map((event) => event.data.message.toolCallId),
      ['qi-m0-first', 'qi-m0-second']);
    result.N11 = { approvalAfterCall: true, approvalHasCallId: true, modelOrderDespiteReverseCompletion: true,
      followMs: tools.map((event) => Math.round((live.receivedAt.get(event.seq) - startTimes.get(event.seq)) * 100) / 100) };

    // pass an unknown afterSeq to the in-process method to verify it does not resume there
    const resumed = await watch(api, address, { afterSeq: lastProcessed, maxMessages: 1 });
    try {
      const { cursor, records, hasMore } = resumed.snapshot;
      assert.ok(cursor > lastProcessed);
      assert.ok(hasMore);
      const snapshot = records.map(({ event }) => event);
      let cut = snapshot[0].seq;
      let gap = [...snapshot];
      let pages = 0;
      while (cut > lastProcessed + 1) {
        const page = await api.page({ address, throughSeq: cursor, beforeSeq: cut, maxMessages: 1 }, signal());
        // Some hosts also return a page cursor. Only the original snapshot bounds recovery.
        result.N1.pageCursor = Object.hasOwn(page, 'cursor');
        const events = page.records.map(({ event }) => event);
        assert.ok(events.length > 0 && events[0].seq < cut);
        assert.equal(events.at(-1).seq + 1, cut);
        gap = [...events, ...gap];
        cut = events[0].seq;
        pages++;
      }
      assert.deepEqual(gap.filter((event) => event.seq > lastProcessed).map((event) => event.seq),
        Array.from({ length: cursor - lastProcessed }, (_, index) => lastProcessed + index + 1));
      const resumedId = await prompt('first event after new snapshot');
      await resumed.wait((event) => rpcId(event) === resumedId, 'new durable event');
      assert.equal(resumed.events[0].seq, cursor + 1);
      await ended(resumedId, 'completed');
      result.N5 = { snapshotOnReconnect: true, pages, contiguous: true, liveStartsAfterCursor: true };
    } finally {
      await resumed.close();
    }

    if (typeof api.state === 'function' && typeof api.events === 'function') {
      const state = await api.state({ sessionId }, signal());
      const history = await api.events({ address, maxMessages: 60 }, signal());
      assert.equal(typeof state.running, 'boolean');
      assert.ok(history.records.some(({ event }) => event.type === 'turn/end'));
      result.N1.referenceReads = true;
    }

    // Only in this disposable session: test whether a stale target protects
    // a different, manually started round. Never call native cancel in production.
    const original = await prompt('original round');
    await ended(original, 'completed');
    response = 'cancel';
    modelEntered = false;
    releaseModel = false;
    const cancelled = await prompt('cancel active sandbox turn');
    await until(() => modelEntered, 'model call to cancel');
    const preserved = await prompt('preserve next queued turn');
    const oldTurn = associations().get(original).turn;
    await live.wait((event) => rpcId(event) === cancelled, 'replacement manual round');
    assert.notEqual(associations().get(cancelled).turn, oldTurn);
    assert.deepEqual(await api.cancel({ sessionId, requestId: original, turn: oldTurn, expectedTurn: oldTurn }), { accepted: true });
    await ended(cancelled, 'aborted');
    result.N1.staleCancelAbortedReplacement = true;
    await until(() => agent.status === 'idle', 'agent idle after cancel');
    const cancelledProjection = await api.projections({ sessionId }, signal());
    assert.ok(cancelledProjection.values.inbox['next-turn'].some((message) => message.source.rpcId === preserved));
    const wake = await prompt('wake after cancelling active turn');
    await ended(preserved, 'completed');
    await ended(wake, 'completed');

    response = 'max-tokens';
    await ended(await prompt('request max-tokens finish'), 'max-tokens');
    response = 'error';
    await ended(await prompt('request synthetic model failure'), 'error');

    ctx.on('agent/pre-step', ({ messages }, next) => messages.some((message) =>
      message.content?.some((block) => block.text === 'request synthetic pre-step rejection'))
      ? Promise.resolve({ kind: 'reject' }) : next(), { global: true, prepend: true });
    const blocked = await prompt('request synthetic pre-step rejection');
    await live.wait((event) => event.type === 'turn/end' && event.data.reason.kind === 'blocked', 'pre-step rejection');
    assert.equal(associations().has(blocked), false);
    result.N3 = { reasons: ['completed', 'aborted', 'max-tokens', 'error', 'blocked'],
      blockedBeforeUserMessage: true, cancelledPreservedQueuedTurn: true, preservedTurnNeededNewPrompt: true };

    Object.assign(result.N8, await verifyQuestions({ ctx, api, cwd, watch, until, signal, legacy: { address, agent },
      async ask(sessionId, id, args) {
        questionCall = { id, name: 'ask_user_question', arguments: JSON.stringify(args) };
        response = 'question';
        return api.prompt({ requestId: randomUUID(), sessionId, mode: 'queue', content: content('N8 fixture request') }, signal());
      },
    }));

    result.STEER = await verifySteer({ ctx, api, cwd, watch, until, signal, textResponse, toolResponse,
      setScript(script) { scripted = script; } });
    result.N7 = await verifyWorkspaces({ ctx, api, root, watch, signal, textResponse,
      setScript(script) { scripted = script; } });
    result.N10 = await verifyToolScope({ ctx, api, cwd, watch, until, signal, textResponse, toolResponse,
      setScript(script) { scripted = script; } });
  } finally {
    approve = releaseFirstTool = releaseModel = true;
    await live.close();
  }
}

export function apply(ctx) {
  const root = process.env.QI_DSH_M0_ROOT;
  if (!root || !process.env.DSH_HOME || resolve(process.env.DSH_HOME) !== resolve(root, 'home')) {
    throw new Error('M0 fixture requires its dedicated DSH_HOME');
  }
  ctx.effect(() => {
    // Wait for the rest of the profile to mount before exercising its services.
    const timer = setTimeout(async () => {
      const result = {};
      try { await run(ctx, root, result); }
      catch (error) { result.failure = error.stack; }
      const temporary = join(root, 'native-contract.tmp');
      await writeFile(temporary, `${JSON.stringify(result, null, 2)}\n`);
      await rename(temporary, join(root, 'native-contract.json'));
    }, 1000);
    return () => clearTimeout(timer);
  });
}
