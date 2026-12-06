import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export async function pendingApprovalsAtOpen(api, address, watch) {
  const reader = await watch(api, address, { maxMessages: 1 });
  try {
    const { cursor, records } = reader.snapshot;
    let events = records.map(({ event }) => event);
    const boundary = () => events.findLastIndex((event) => ['turn/start', 'turn/end'].includes(event.type));
    while (boundary() < 0 && events[0]?.seq > 0) {
      const beforeSeq = events[0].seq;
      const page = await api.page({ address, throughSeq: cursor, beforeSeq, maxMessages: 1 }, AbortSignal.timeout(8000));
      const backfill = page.records.map(({ event }) => event);
      assert.equal(backfill.at(-1)?.seq, beforeSeq - 1);
      events = [...backfill, ...events];
    }
    const start = boundary();
    if (events[start]?.type !== 'turn/start') return [];
    const active = new Set();
    for (const { type, data } of events.slice(start + 1)) {
      if (type === 'approval/asked') active.add(data.id);
      if (type === 'approval/decided') active.delete(data.id);
    }
    return [...active];
  } finally {
    await reader.close();
  }
}

async function measure(read) {
  for (let i = 0; i < 20; i++) await read();
  const elapsed = [];
  for (let i = 0; i < 200; i++) {
    const start = performance.now();
    await read();
    elapsed.push(performance.now() - start);
  }
  elapsed.sort((a, b) => a - b);
  const ms = (fraction) => Number(elapsed[Math.ceil(elapsed.length * fraction) - 1].toFixed(4));
  return { samples: elapsed.length, p50Ms: ms(0.5), p95Ms: ms(0.95) };
}

export async function verifyQuestions({ ctx, api, cwd, watch, until, signal, legacy, ask }) {
  const { sessionId } = await api.create({ cwd, sessionId: randomUUID(), agentPreset: 'qi-m0-timed-questions' });
  assert.notEqual(sessionId, legacy.address.sessionId);
  const timed = { kind: 'session', sessionId };
  const { agent: timedAgent } = await api.resolveAgent(sessionId);
  const gates = new Map();
  const active = new Map();
  let legacyRequests = 0;
  const answer = (id) => ({ answers: [{ id, selected: [], custom: 'fixture reply' }] });
  const args = (id, extra) => ({ questions: [{ id, question: 'Fixture choice?' }], ...extra });
  const resultFor = (id) => (event) => event.type === 'tool/result' && event.data.message.toolCallId === id;
  const callFor = (id) => (event) => event.type === 'tool/call' && event.data.callId === id;

  const answerer = ctx.on('user-questions/request', async (request, next) => {
    const id = request.questions[0]?.id;
    const gate = gates.get(id);
    if (!gate || request.agent?.session.id !== gate.address.sessionId) return next();
    while (!gate.release) await delay(5, undefined, { signal: request.signal });
    return answer(id);
  }, { global: true, prepend: true });
  // Verify that a pass-through observer sees the legacy reply lifetime,
  // including abort, without taking the answerer's place.
  const observer = ctx.on('user-questions/request', async (request, next) => {
    const address = request.agent?.session.id;
    if (address === legacy.address.sessionId) legacyRequests++;
    const gate = gates.get(request.questions[0]?.id);
    if (!gate || address !== gate.address.sessionId) return next();
    active.set(address, { callId: request.wait?.callId });
    try { return await next(); }
    finally { active.delete(address); }
  }, { global: true, prepend: true });

  async function questionsAt(address, throughSeq = -1) {
    const projection = await api.projections({ sessionId: address.sessionId }, signal());
    assert.equal(projection.kind, 'sequenced');
    assert.ok(projection.asOfSeq >= throughSeq);
    assert.ok(Array.isArray(projection.values.userQuestions?.active));
    return projection.values.userQuestions.active.map(({ callId, state }) => ({ callId, state }));
  }

  async function start(reader, address, id, extra) {
    const gate = { address, release: false };
    gates.set(id, gate);
    assert.deepEqual(await ask(address.sessionId, id, args(id, extra)), { accepted: true });
    await reader.wait(callFor(id), 'native ask_user_question tool/call');
    await until(() => active.get(address.sessionId), 'native user-questions/request');
    return gate;
  }

  const legacyWatch = await watch(api, legacy.address);
  let timedWatch;
  try {
    await until(() => legacy.agent.status === 'idle', 'legacy agent idle');
    const legacyId = 'qi-n8-legacy';
    const legacyGate = await start(legacyWatch, legacy.address, legacyId);
    assert.equal(active.get(legacy.address.sessionId).callId, undefined);
    assert.deepEqual(await questionsAt(legacy.address), []);
    const legacyAttach = await watch(api, legacy.address);
    try {
      assert.deepEqual(legacyAttach.snapshot.projections.values.userQuestions.active, []);
      assert.ok(legacyAttach.snapshot.records.some(({ event }) => callFor(legacyId)(event)));
      assert.equal(legacyAttach.snapshot.records.some(({ event }) => resultFor(legacyId)(event)), false);
      assert.ok(active.has(legacy.address.sessionId));
    } finally { await legacyAttach.close(); }
    const blockingRead = await measure(() => api.projections({ sessionId: legacy.address.sessionId }, signal()));
    legacyGate.release = true;
    const legacyResult = await legacyWatch.wait(resultFor(legacyId), 'legacy question answer');
    assert.equal(legacyResult.data.message.isError, false);
    await until(() => legacy.agent.status === 'idle', 'legacy answer turn finished');
    assert.equal(active.has(legacy.address.sessionId), false);
    assert.equal(legacyRequests, 1);

    const badId = 'qi-n8-invalid';
    const badGate = { address: legacy.address, release: true };
    gates.set(badId, badGate);
    assert.deepEqual(await ask(legacy.address.sessionId, badId, { questions: [] }), { accepted: true });
    await legacyWatch.wait(callFor(badId), 'invalid question tool/call');
    assert.equal((await legacyWatch.wait(resultFor(badId), 'invalid question tool/result')).data.message.isError, true);
    await until(() => legacy.agent.status === 'idle', 'invalid question turn finished');
    assert.equal(active.has(legacy.address.sessionId), false);
    assert.equal(legacyRequests, 1);

    const abortId = 'qi-n8-abort';
    await start(legacyWatch, legacy.address, abortId);
    assert.deepEqual(await api.cancel({ sessionId: legacy.address.sessionId }), { accepted: true });
    await until(() => !active.has(legacy.address.sessionId), 'legacy observer clears on abort');
    const aborted = await legacyWatch.wait((event) => event.seq > legacyWatch.events.find(callFor(abortId)).seq &&
      event.type === 'turn/end', 'abort while waiting for a question');
    assert.equal(aborted.data.reason.kind, 'aborted');

    timedWatch = await watch(api, timed);
    const openId = 'qi-n8-timed-answer';
    const timedGate = await start(timedWatch, timed, openId, { timeout: 10 });
    assert.equal(active.get(timed.sessionId).callId, openId);
    assert.equal(active.has(legacy.address.sessionId), false);
    const fresh = await watch(api, timed);
    try {
      assert.equal(fresh.snapshot.projections.asOfSeq, fresh.snapshot.cursor);
      assert.deepEqual(fresh.snapshot.projections.values.userQuestions.active.map(({ callId, state }) => ({ callId, state })),
        [{ callId: openId, state: 'open' }]);
    } finally { await fresh.close(); }
    timedGate.release = true;
    const timedResult = await timedWatch.wait(resultFor(openId), 'timed foreground answer');
    assert.equal(timedResult.data.message.isError, false);
    assert.deepEqual(await questionsAt(timed, timedResult.seq), []);
    await until(() => timedAgent.status === 'idle', 'timed answer turn finished');

    const continuedId = 'qi-n8-timed-continued';
    await start(timedWatch, timed, continuedId, { timeout: 1 });
    await timedWatch.close();
    await until(() => timedAgent.status === 'idle', 'timed question allows turn to finish');
    assert.equal(active.has(timed.sessionId), false);
    timedWatch = await watch(api, timed);
    assert.deepEqual(timedWatch.snapshot.projections.values.userQuestions.active.map(({ callId, state }) => ({ callId, state })),
      [{ callId: continuedId, state: 'continued' }]);
    assert.deepEqual(await questionsAt(timed), [{ callId: continuedId, state: 'continued' }]);
    assert.equal(ctx.userQuestions.answer(timedAgent, continuedId, answer(continuedId)), true);
    const lateReply = await timedWatch.wait(({ type, data }) => type === 'user/message' && data.source.kind === 'user-question-reply' &&
      data.source.callId === continuedId, 'admitted late answer');
    assert.deepEqual(await questionsAt(timed, lateReply.seq), []);
    await until(() => timedAgent.status === 'idle', 'late answer turn finished');

    const idleRead = await measure(() => api.projections({ sessionId: timed.sessionId }, signal()));
    const listRead = await measure(() => api.list({}, signal()));
    return {
      legacyProjectionEmptyWhileWaiting: true, legacyPassThroughLifetimes: ['answer', 'abort'],
      invalidCallDoesNotOpenRequest: true, timedSnapshotOpen: true, timedForegroundAnswerClears: true,
      timedContinuedRecoveredAfterTurnEnd: true, admittedLateAnswerClears: true,
      readCost: { projectionsDuringLegacyWait: blockingRead, projectionsWhenIdle: idleRead, listWhenIdle: listRead },
    };
  } finally {
    for (const gate of gates.values()) gate.release = true;
    await timedWatch?.close();
    await legacyWatch.close();
    observer();
    answerer();
  }
}
