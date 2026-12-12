// DSH 0.2.1-rc.3 model-tool scope probe (N10). Runs inside the isolated M0 fixture host only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const probe = 'qi_n10_probe';
const gate = 'qi_n10_gate';
const globalProbe = 'qi_n10_global';
const content = (text) => [{ type: 'text', text }];
const rpcId = (event) => event.type === 'user/message' ? event.data.source?.rpcId : undefined;
const resultText = (message) => (message?.content ?? []).map((block) => block.text ?? '').join('').slice(0, 160);

export async function verifyToolScope({ ctx, api, cwd, watch, until, signal, setScript, textResponse, toolResponse }) {
  const result = {};
  const create = async () => (await api.create({ cwd, sessionId: randomUUID() })).sessionId;
  const A = await create();
  const B = await create();
  const agentA = (await api.resolveAgent(A)).agent;
  const agentB = (await api.resolveAgent(B)).agent;
  result.agentScopedRegister = typeof agentA?.ctx?.tools?.register === 'function';
  if (!result.agentScopedRegister) return result;

  // Model side: per-session plans; requests record which tools each session was offered.
  const requests = [];
  const plans = new Map();
  const childPlan = [];
  const callSession = new Map();
  setScript(async function* (options) {
    const names = (options.tools ?? []).map((tool) => tool.name);
    requests.push({ sessionId: options.sessionId, purpose: options.purpose, names, tools: options.tools ?? [] });
    if (options.purpose !== undefined) { yield* textResponse(); return; }
    const plan = plans.get(options.sessionId) ?? childPlan;
    const action = plan.shift() ?? 'text';
    const id = `qi-n10-${randomUUID()}`;
    callSession.set(id, options.sessionId);
    if (action === 'text') { yield* textResponse(); return; }
    const call = action === 'subagent'
      ? { id, name: 'subagent', arguments: JSON.stringify({ description: 'N10 child', prompt: 'N10 child task' }) }
      : { id, name: action, arguments: action === gate ? '{}' : '{"query":"n10"}' };
    yield* toolResponse([call]);
  });

  const executions = [];
  const definition = (name) => ({
    name,
    description: 'Synthetic read-only probe for the isolated N10 test',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => content(value) },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const agent = exec.agent;
      executions.push({
        name, callId: exec.callId, hasAgent: agent !== undefined, sessionId: agent?.session?.id,
        agentKeys: agent ? Object.keys(agent).sort().slice(0, 30) : [],
        headerParent: agent?.session?.header?.parentSession,
        origin: agent?.session?.header?.origin,
      });
      return 'qi n10 probe result';
    },
  });
  let gateEntered = false;
  let gateReleased = true;
  const offGate = ctx.tools.register({
    name: gate,
    description: 'Synthetic gated tool for the isolated N10 test',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => content(value) },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      gateEntered = true;
      while (!gateReleased) await delay(5, undefined, { signal: exec.signal });
      return 'gate released';
    },
  });

  // Child agents: observe their creation and tool results; optionally share the probe with children of B.
  const created = [];
  const childEvents = [];
  const childDisposers = [];
  let shareWithChildrenOf;
  const offCreated = ctx.on('agent/created', ({ agent }) => {
    const header = agent?.session?.header;
    created.push({ sessionId: agent?.session?.id, origin: header?.origin, parent: header?.parentSession });
    if (shareWithChildrenOf !== undefined && header?.parentSession === shareWithChildrenOf) {
      childDisposers.push(agent.ctx.tools.register(definition(probe)));
    }
  }, { global: true });
  const offChildEvents = ctx.on('session/event', (session, event) => {
    if ([A, B].includes(session.id) || !['tool/call', 'tool/result'].includes(event.type)) return;
    childEvents.push({ sessionId: session.id, type: event.type, name: event.data.name,
      isError: event.data.message?.isError === true, text: resultText(event.data.message) });
  }, { global: true });

  const liveA = await watch(api, { kind: 'session', sessionId: A });
  const liveB = await watch(api, { kind: 'session', sessionId: B });
  const lives = new Map([[A, liveA], [B, liveB]]);
  const begin = async (sessionId, plan, text = 'N10 turn') => {
    plans.set(sessionId, [...plan]);
    const live = lives.get(sessionId);
    const requestId = randomUUID();
    assert.deepEqual(await api.prompt({ requestId, sessionId, mode: 'queue', content: content(text) }, signal()), { accepted: true });
    return async () => {
      const message = await live.wait((event) => rpcId(event) === requestId, 'N10 user/message');
      let number;
      for (const event of live.events) {
        if (event.type === 'turn/start') number = event.data.turn;
        if (event === message) break;
      }
      const end = await live.wait((event) => event.type === 'turn/end' && event.data.turn === number, 'N10 turn/end');
      return { number, reason: end.data.reason.kind };
    };
  };
  const turn = async (...args) => (await begin(...args))();
  const offered = (sessionId, name) => requests.filter((entry) => entry.sessionId === sessionId && entry.purpose === undefined)
    .map((entry) => entry.names.includes(name));
  const outcome = (sessionId, name) => {
    const live = lives.get(sessionId);
    const call = [...live.events].reverse().find((event) => event.type === 'tool/call' && event.data.name === name)
      ?? [...live.events].reverse().find((event) => event.type === 'tool/call' && callSession.get(event.data.callId) === sessionId);
    const done = call && live.events.find((event) => event.type === 'tool/result' && event.data.message?.toolCallId === call.data.callId);
    return { executed: executions.some((entry) => entry.callId === call?.data.callId),
      isError: done?.data.message?.isError === true, text: resultText(done?.data.message) };
  };
  const idle = () => until(() => agentA.status === 'idle' && agentB.status === 'idle', 'N10 agents idle');

  try {
    // 1. Before any registration.
    await turn(A, ['text']);
    result.beforeRegistration = { offeredToA: offered(A, probe).at(-1) };

    // 2. Scoped to A: A is offered the tool and the call carries A's agent.
    let disposeA = agentA.ctx.tools.register(definition(probe));
    result.disposerReturned = typeof disposeA === 'function';
    const first = await turn(A, [probe, 'text']);
    const executedA = executions.at(-1);
    result.scopedToA = {
      offeredToA: offered(A, probe).at(-1), turnReason: first.reason, outcome: outcome(A, probe),
      hasAgent: executedA?.hasAgent, callerIsA: executedA?.sessionId === A,
    };

    // 3. B is not offered the tool; a forced call by name does not execute it.
    const forced = await turn(B, [probe, 'text']);
    result.otherSession = { offeredToB: offered(B, probe).at(-1), turnReason: forced.reason, outcome: outcome(B, probe) };

    // 4. Revoke during A's turn: the next step no longer offers it and a call does not execute.
    gateEntered = false;
    gateReleased = false;
    const before = executions.length;
    const beforeRequests = requests.length;
    const revoked = await begin(A, [gate, probe, 'text'], 'N10 revoke');
    await until(() => gateEntered, 'N10 gate running');
    disposeA();
    disposeA = undefined;
    gateReleased = true;
    const revokedTurn = await revoked();
    const afterRevoke = requests.slice(beforeRequests).filter((entry) => entry.sessionId === A && entry.purpose === undefined);
    result.revokeMidTurn = {
      offeredBeforeRevoke: afterRevoke[0]?.names.includes(probe),
      offeredNextStep: afterRevoke[1]?.names.includes(probe),
      executedAfterRevoke: executions.length > before,
      turnReason: revokedTurn.reason,
      outcome: outcome(A, probe),
    };
    await idle();

    // 5. Switch to B.
    const disposeB = agentB.ctx.tools.register(definition(probe));
    await turn(B, [probe, 'text']);
    const executedB = executions.at(-1);
    await turn(A, [probe, 'text']);
    result.switchToB = { callerIsB: executedB?.sessionId === B, offeredToB: offered(B, probe).at(-1),
      offeredToA: offered(A, probe).at(-1), aOutcome: outcome(A, probe) };

    // 6. Subagent of the scoped session: inheritance and caller identity.
    const subagentOffered = requests.some((entry) => entry.sessionId === B && entry.names.includes('subagent'));
    result.subagent = { toolAvailable: subagentOffered };
    if (subagentOffered) {
      const delegate = async (share) => {
        shareWithChildrenOf = share ? B : undefined;
        childPlan.length = 0;
        childPlan.push(probe, 'text');
        const count = executions.length;
        const requestCount = requests.length;
        const createdCount = created.length;
        const eventCount = childEvents.length;
        const parentTurn = await turn(B, ['subagent', 'text'], 'N10 delegate');
        await until(() => childPlan.length === 0, 'N10 child calls');
        await until(() => childEvents.slice(eventCount).some((event) => event.type === 'tool/result'), 'N10 child tool result');
        const child = created.slice(createdCount).find((entry) => entry.parent === B);
        const childRequest = requests.slice(requestCount).find((entry) => entry.purpose === undefined && entry.sessionId === child?.sessionId);
        const childResult = childEvents.slice(eventCount).find((event) => event.sessionId === child?.sessionId && event.type === 'tool/result');
        const childExec = executions.slice(count).at(0);
        return {
          parentTurnReason: parentTurn.reason,
          childCreated: child !== undefined, childOrigin: child?.origin, childParentIsB: child?.parent === B,
          childOfferedProbe: childRequest?.names.includes(probe),
          childOutcome: childResult && { isError: childResult.isError, text: childResult.text },
          childExecuted: childExec !== undefined,
          callerIsChild: childExec !== undefined && childExec.sessionId === child?.sessionId,
          callerHeaderParentIsB: childExec?.headerParent === B,
        };
      };
      result.subagent = { toolAvailable: true, inherited: await delegate(false) };
      await delay(300);
      result.subagent.sharedOnCreate = await delegate(true);
      shareWithChildrenOf = undefined;
      await delay(300);
    }
    disposeB();
    await idle();

    // 7. Alternative: global registration with a monotonic guard.
    const offGlobal = ctx.tools.register(definition(globalProbe));
    const offGuard = ctx.tools.guard((exec) => exec.name === globalProbe && exec.agent?.session?.id !== A
      ? 'Qi knowledge tools are available only in the bound session' : undefined);
    await turn(B, [globalProbe, 'text']);
    const schema = requests.filter((entry) => entry.sessionId === B).at(-1)?.tools.find((tool) => tool.name === globalProbe);
    result.globalWithGuard = {
      offeredToB: offered(B, globalProbe).at(-1), bOutcome: outcome(B, globalProbe),
      schemaChars: schema ? JSON.stringify(schema).length : undefined,
    };
    await turn(A, [globalProbe, 'text']);
    result.globalWithGuard.aOutcome = outcome(A, globalProbe);
    offGuard();
    offGlobal();

    result.sameAgentObjectAfterTurns = (await api.resolveAgent(A)).agent === agentA;
    return result;
  } finally {
    gateReleased = true;
    setScript(undefined);
    offGate?.();
    offCreated?.();
    offChildEvents?.();
    for (const dispose of childDisposers) dispose();
    await liveA.close();
    await liveB.close();
  }
}
