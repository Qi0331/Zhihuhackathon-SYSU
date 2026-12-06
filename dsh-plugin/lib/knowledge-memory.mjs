export function createKnowledgeMemoryClient(mode) {
  if (mode !== 'stub') return undefined;
  return {
    async searchKnowledge(_query, { signal }) {
      signal.throwIfAborted();
      return '知识替身结果：演示文档的标题是「小七测试资料」。';
    },
    async searchMemory(_query, { signal }) {
      signal.throwIfAborted();
      return '记忆替身结果：演示偏好是先说结论。';
    },
  };
}

const toolSpecs = [
  ['qi_knowledge_search', '按问题查询测试知识资料。', 'searchKnowledge'],
  ['qi_memory_search', '按问题查询测试个人记忆。', 'searchMemory'],
];
const queryLimit = 2000;
const denied = '知识与记忆工具只允许当前绑定会话及其直接子代理使用。';
const unavailable = '知识与记忆服务暂不可用。';

function eligible(agent, sessionId) {
  const session = agent?.session;
  if (!sessionId || !session?.id || !session.header) return false;
  if (session.header.origin === 'subagent') return session.id !== sessionId && session.header.parentSession === sessionId;
  return session.id === sessionId;
}

export function createKnowledgeMemoryTools({ client, binding, agents, warn = () => {} }) {
  if (!client) return undefined;
  const registrations = new Map();
  let closed = false;

  function report(message) {
    try { warn(message); } catch { /* Keep diagnostics out of host lifecycle events. */ }
  }

  function revoke(registration) {
    registrations.delete(registration.sessionId);
    registration.controller.abort();
    for (const dispose of registration.disposers.reverse()) {
      try { dispose(); } catch { report('小七知识与记忆工具撤销失败，调用权限已失效。'); }
    }
  }

  function authorize(registration, caller) {
    if (closed || registrations.get(registration.sessionId) !== registration || caller !== registration.agent) return false;
    try {
      const current = binding();
      return current.binding_version === registration.version && eligible(caller, current.session_id);
    } catch { return false; }
  }

  function definition([name, description, method], registration) {
    return {
      name, description,
      parameters: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: queryLimit } },
        required: ['query'], additionalProperties: false },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const caller = exec?.agent;
        if (!authorize(registration, caller)) throw new Error(denied);
        const query = args?.query;
        if (typeof query !== 'string' || !query.trim() || [...query].length > queryLimit) throw new Error('查询内容无效。');

        const revoked = registration.controller.signal;
        const signal = exec.signal ? AbortSignal.any([revoked, exec.signal]) : revoked;
        let result;
        try {
          signal.throwIfAborted();
          result = await client[method](query.trim(), { signal });
        } catch {
          if (!authorize(registration, caller)) throw new Error(denied);
          throw new Error(unavailable);
        }
        if (!authorize(registration, caller)) throw new Error(denied);
        if (signal.aborted || typeof result !== 'string') throw new Error(unavailable);
        return result;
      },
    };
  }

  function register(agent, version) {
    const sessionId = agent.session.id;
    const registration = { agent, sessionId, version, controller: new AbortController(), disposers: [] };
    registrations.set(sessionId, registration);
    try {
      for (const spec of toolSpecs) registration.disposers.push(agent.ctx.tools.register(definition(spec, registration)));
    } catch {
      revoke(registration);
      report('小七知识与记忆工具注册失败。');
    }
  }

  function reconcile(changedAgent) {
    if (closed) return;
    try {
      const current = binding();
      if (changedAgent && !eligible(changedAgent, current.session_id)) return;
      const live = current.session_id ? agents()?.list() ?? [] : [];
      const root = live.find((agent) => agent.session?.id === current.session_id && eligible(agent, current.session_id));
      const desired = new Map(root ? live.filter((agent) => eligible(agent, current.session_id))
        .map((agent) => [agent.session.id, agent]) : []);
      for (const registration of registrations.values()) {
        if (registration.version !== current.binding_version || desired.get(registration.sessionId) !== registration.agent) {
          revoke(registration);
        }
      }
      for (const [sessionId, agent] of desired) {
        if (!registrations.has(sessionId)) register(agent, current.binding_version);
      }
    } catch {
      for (const registration of registrations.values()) revoke(registration);
      report('小七暂时无法核对知识与记忆工具的会话作用域。');
    }
  }

  return {
    reconcile,
    agentCreated({ agent }) {
      if (agent) reconcile(agent);
    },
    agentDisposed({ agent }) {
      if (agent) reconcile(agent);
    },
    close() {
      closed = true;
      for (const registration of registrations.values()) revoke(registration);
    },
  };
}
