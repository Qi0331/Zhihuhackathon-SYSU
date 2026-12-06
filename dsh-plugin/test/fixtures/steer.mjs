// DSH 0.2.1-rc.3 steer probe. Runs inside the isolated M0 fixture host only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const toolName = 'qi_steer_wait';
const content = (text) => [{ type: 'text', text }];
const rpcId = (event) => event.type === 'user/message' ? event.data.source?.rpcId : undefined;

function stats(values) {
  if (values.length === 0) return { samples: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (fraction) => Number(sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)].toFixed(4));
  return { samples: sorted.length, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: at(1) };
}

export async function verifySteer({ ctx, api, cwd, watch, until, signal, setScript, textResponse, toolResponse }) {
  const { sessionId } = await api.create({ cwd, sessionId: randomUUID() });
  const address = { kind: 'session', sessionId };
  const { agent } = await api.resolveAgent(sessionId);
  const result = {};

  // Model behaviour per call: 'text' ends the step, 'hold' waits for release, 'tool' calls the gated tool.
  const calls = [];
  let modelCalls = 0;
  let holds = 0;
  let releasedHolds = 0;
  setScript(async function* ({ signal: cancelled }) {
    const kind = calls.shift() ?? 'text';
    modelCalls++;
    if (kind === 'hold') {
      const index = ++holds;
      while (releasedHolds < index) await delay(5, undefined, { signal: cancelled });
    }
    if (kind === 'tool') {
      yield* toolResponse([{ id: `qi-steer-${randomUUID()}`, name: toolName, arguments: '{}' }]);
      return;
    }
    yield* textResponse();
  });

  let toolEntered = false;
  let toolReleased = true;
  ctx.tools.register({
    name: toolName,
    description: 'Synthetic gated tool for the isolated steer probe',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => content(value) },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      toolEntered = true;
      while (!toolReleased) await delay(5, undefined, { signal: exec.signal });
      return 'steer probe tool result';
    },
  });

  // Hold one turn at its stopping boundary, after the host found no pending steering input.
  let stopArmed = false;
  let stoppingTurn;
  let stopReleased = true;
  const offStopping = ctx.on('agent/turn-stopping', async ({ agent: stopping, turn }) => {
    // Other probe sessions are idle while armed; the payload agent narrows it further when present.
    if (!stopArmed || (stopping && stopping.session?.id !== sessionId)) return;
    stopArmed = false;
    stoppingTurn = turn;
    while (!stopReleased) await delay(5);
  }, { global: true });

  // Host-side timings: when a session event is appended, and when a steer enters the inbox.
  const appendedAt = new Map();
  const splicedAt = new Map();
  const offEvents = ctx.on('session/event', (session, event) => {
    if (session.id !== sessionId) return;
    appendedAt.set(event.seq, performance.now());
    if (event.type === 'agent/inbox/spliced' && event.data.target === 'next-step') {
      for (const message of event.data.inserted ?? []) {
        if (message.source?.rpcId) splicedAt.set(message.source.rpcId, performance.now());
      }
    }
  }, { global: true });

  const live = await watch(api, address);
  const send = async (text, mode) => {
    const requestId = randomUUID();
    assert.deepEqual(await api.prompt({ requestId, sessionId, mode, content: content(text) }, signal()), { accepted: true });
    return requestId;
  };
  function placement(id) {
    let turn;
    let step;
    for (const event of live.events) {
      if (event.type === 'turn/start') { turn = event.data.turn; step = undefined; }
      if (event.type === 'step/start') step = event.data.step;
      if (rpcId(event) === id) return { turn, step, seq: event.seq };
    }
    return undefined;
  }
  const placed = async (id) => { await live.wait((event) => rpcId(event) === id, `user/message ${id}`); return placement(id); };
  const turnEnd = (turn) => live.wait((event) => event.type === 'turn/end' && event.data.turn === turn, `turn/end ${turn}`);
  const stepsIn = (turn) => {
    let current;
    let count = 0;
    for (const event of live.events) {
      if (event.type === 'turn/start') current = event.data.turn;
      if (current === turn && event.type === 'step/start') count++;
    }
    return count;
  };
  const rpcIdsIn = (turn) => {
    let current;
    const ids = [];
    for (const event of live.events) {
      if (event.type === 'turn/start') current = event.data.turn;
      if (current === turn && rpcId(event)) ids.push(rpcId(event));
    }
    return ids;
  };
  const idle = () => until(() => agent.status === 'idle', 'steer probe agent idle');

  try {
    // 1. Steer while a tool runs: joins the same turn at the next step.
    calls.push('tool', 'text');
    toolEntered = false;
    toolReleased = false;
    const toolTask = await send('steer probe: task with a running tool', 'queue');
    await until(() => toolEntered, 'gated tool running');
    const toolGuide = await send('steer probe: guidance during tool', 'steer');
    toolReleased = true;
    const toolTaskAt = await placed(toolTask);
    const toolGuideAt = await placed(toolGuide);
    assert.equal(toolGuideAt.turn, toolTaskAt.turn);
    assert.equal(toolGuideAt.step, toolTaskAt.step + 1);
    assert.equal((await turnEnd(toolTaskAt.turn)).data.reason.kind, 'completed');
    result.duringToolJoinsNextStep = true;
    await idle();

    // 2. Steer during what would be the final model call: the turn takes one more step.
    calls.push('hold', 'text');
    const beforeFinal = modelCalls;
    const finalTask = await send('steer probe: task whose only call is final', 'queue');
    await until(() => modelCalls > beforeFinal, 'final model call running');
    const finalGuide = await send('steer probe: guidance during final call', 'steer');
    releasedHolds++;
    const finalTaskAt = await placed(finalTask);
    const finalGuideAt = await placed(finalGuide);
    assert.equal(finalGuideAt.turn, finalTaskAt.turn);
    assert.equal(finalGuideAt.step, finalTaskAt.step + 1);
    assert.equal((await turnEnd(finalTaskAt.turn)).data.reason.kind, 'completed');
    assert.equal(stepsIn(finalTaskAt.turn), 2);
    result.duringFinalModelCallExtendsTurn = true;
    await idle();

    // 3. Steer while the turn is at its stopping boundary: the host re-checks and continues the turn.
    calls.push('text', 'text');
    stoppingTurn = undefined;
    stopReleased = false;
    stopArmed = true;
    const stopTask = await send('steer probe: task held at turn stopping', 'queue');
    await until(() => stoppingTurn !== undefined, 'turn stopping boundary');
    const stopGuide = await send('steer probe: guidance at turn stopping', 'steer');
    stopReleased = true;
    const stopTaskAt = await placed(stopTask);
    const stopGuideAt = await placed(stopGuide);
    assert.equal(stopTaskAt.turn, stoppingTurn);
    assert.equal(stopGuideAt.turn, stopTaskAt.turn);
    assert.equal(stopGuideAt.step, stopTaskAt.step + 1);
    assert.equal((await turnEnd(stopTaskAt.turn)).data.reason.kind, 'completed');
    result.atTurnStoppingExtendsTurn = true;
    await idle();

    // 4. Steer while idle: the host accepts it and opens a turn holding only that message.
    calls.push('text');
    const idleGuide = await send('steer probe: guidance while idle', 'steer');
    const idleGuideAt = await placed(idleGuide);
    assert.equal(idleGuideAt.step, 1);
    assert.deepEqual(rpcIdsIn(idleGuideAt.turn), [idleGuide]);
    assert.equal((await turnEnd(idleGuideAt.turn)).data.reason.kind, 'completed');
    result.idleStartsOwnTurn = true;
    await idle();

    // 5. Consequence of the race: target turn ended and a queued turn started before the steer landed.
    calls.push('hold', 'hold', 'text');
    const beforeRace = modelCalls;
    const target = await send('steer probe: target task', 'queue');
    await until(() => modelCalls > beforeRace, 'target model call running');
    const other = await send('steer probe: other queued work', 'queue');
    const queued = await api.projections({ sessionId }, signal());
    assert.deepEqual(queued.values.inbox['next-turn'].map((message) => message.source.rpcId), [other]);
    releasedHolds++;
    const targetAt = await placed(target);
    await turnEnd(targetAt.turn);
    const otherAt = await placed(other);
    await until(() => modelCalls > beforeRace + 1, 'other model call running');
    const lateGuide = await send('steer probe: guidance meant for the finished target', 'steer');
    releasedHolds++;
    const lateGuideAt = await placed(lateGuide);
    assert.notEqual(lateGuideAt.turn, targetAt.turn);
    assert.equal(lateGuideAt.turn, otherAt.turn);
    assert.equal((await turnEnd(otherAt.turn)).data.reason.kind, 'completed');
    result.afterTargetEndedJoinsQueuedTurn = true;
    result.queuedItemVisibleBeforeSteer = true;
    await idle();

    // 6. Window: steer admission time while a turn runs, and follow lag for turn boundaries.
    calls.push('tool', 'text');
    toolEntered = false;
    toolReleased = false;
    const burstTask = await send('steer probe: admission timing', 'queue');
    await until(() => toolEntered, 'timing tool running');
    const toInbox = [];
    const toResolve = [];
    const burst = [];
    let notYetSpliced = 0;
    for (let i = 0; i < 220; i++) {
      const requestId = randomUUID();
      const start = performance.now();
      assert.deepEqual(await api.prompt({ requestId, sessionId, mode: 'steer', content: content(`timing ${i}`) }, signal()),
        { accepted: true });
      const resolved = performance.now();
      burst.push(requestId);
      if (i < 20) continue;
      if (splicedAt.has(requestId)) toInbox.push(splicedAt.get(requestId) - start);
      else notYetSpliced++;
      toResolve.push(resolved - start);
    }
    toolReleased = true;
    const burstTaskAt = await placed(burstTask);
    await turnEnd(burstTaskAt.turn);
    const burstAt = burst.map((id) => placement(id));
    assert.ok(burstAt.every((at) => at?.turn === burstTaskAt.turn && at.step === burstTaskAt.step + 1));
    const lag = live.events.filter((event) => ['turn/start', 'turn/end'].includes(event.type) && appendedAt.has(event.seq))
      .map((event) => live.receivedAt.get(event.seq) - appendedAt.get(event.seq));
    result.admission = { toInbox: stats(toInbox), toResolve: stats(toResolve), notYetSplicedAtResolve: notYetSpliced };
    result.followLagTurnBoundary = stats(lag);
    result.burst = { messages: burst.length, sameTurn: true, sameStep: true };
    return result;
  } finally {
    toolReleased = stopReleased = true;
    releasedHolds = Number.MAX_SAFE_INTEGER;
    stopArmed = false;
    setScript(undefined);
    offStopping?.();
    offEvents?.();
    await live.close();
  }
}
