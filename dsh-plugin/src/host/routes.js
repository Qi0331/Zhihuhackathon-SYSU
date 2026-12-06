import {
  assertLocalAndAuthorized,
  canonicalJsonHash,
  extractIdempotencyKey,
  extractRequestId,
  MAX_INSTRUCTION_CHARS,
  PluginApiError,
  readJsonBody,
  sendError,
  sendJson,
  sendSuccess,
} from './auth.js';
import {
  API_PREFIX,
  API_VERSION,
  PLUGIN_VERSION,
  SYNC_CURSOR_FIELD,
} from './config.js';
import { generateHandoverSummary } from './handover.js';
import { VALID_TASK_STATUSES } from './store.js';

function isNonNegativeSafeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function decodePathSegment(raw) {
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new PluginApiError(400, 'INVALID_ARGUMENT', '路径参数编码无效', false);
  }
  if (!decoded || decoded === '.' || decoded === '..' || decoded.includes('/')) {
    throw new PluginApiError(400, 'INVALID_ARGUMENT', '路径标识无效', false);
  }
  return decoded;
}

function extractTitle(summary) {
  const projected = summary?.projections?.values?.title;
  if (typeof projected === 'string' && projected.trim()) return projected.trim();
  if (projected && typeof projected === 'object' && typeof projected.title === 'string' && projected.title.trim()) {
    return projected.title.trim();
  }
  if (typeof summary?.title === 'string' && summary.title.trim()) return summary.title.trim();
  return undefined;
}

function toIsoTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(0).toISOString();
}

function formatSessionItem(summary, boundSessionId, pendingInput) {
  const title = extractTitle(summary);
  return {
    session_id: summary.sessionId,
    ...(title !== undefined ? { title } : {}),
    updated_at: toIsoTimestamp(summary.updatedAt),
    running: Boolean(summary.running),
    agent_available: Boolean(summary.agentAvailable),
    blank: Boolean(summary.blank),
    is_bound: Boolean(boundSessionId && summary.sessionId === boundSessionId),
    ...(pendingInput !== undefined ? { pending_input: Boolean(pendingInput) } : {}),
  };
}

function buildCapabilities({ sessionController, interactions }) {
  const hasController = Boolean(sessionController);
  return {
    api_version: API_VERSION,
    sessions: {
      list: hasController && typeof sessionController.list === 'function',
      search: hasController && typeof sessionController.search === 'function',
      create: hasController && typeof sessionController.create === 'function',
      bind: true,
      handover_summary: hasController && typeof sessionController.events === 'function',
    },
    tasks: {
      submit: hasController && typeof sessionController.prompt === 'function',
      status: hasController && typeof sessionController.state === 'function',
      guidance: hasController && typeof sessionController.prompt === 'function',
      exact_cancel: hasController
        && typeof sessionController.updateQueue === 'function'
        && typeof sessionController.cancel === 'function',
    },
    events: {
      sse: true,
      replay: true,
      levels: true,
    },
    reporting_mode: true,
    interactions: {
      list: Boolean(interactions?.available),
      answer_question: Boolean(interactions?.available),
      decide_approval: Boolean(interactions?.available),
    },
  };
}

export function createApiHandler({
  sessionController,
  store,
  options,
  sse,
  taskTracker,
  focus,
  sessionAuth,
  interactions,
}) {
  const inFlightRequests = new Map();

  async function findVisibleSession(sessionId, signal) {
    if (!sessionController) {
      throw new PluginApiError(503, 'DSH_UNAVAILABLE', 'DSH SessionController 暂不可用', true);
    }
    const listVal = await sessionController.list({}, signal);
    const items = Array.isArray(listVal?.items) ? listVal.items : [];
    const found = items.find((item) => item.sessionId === sessionId && item.origin !== 'subagent');
    if (!found) {
      throw new PluginApiError(404, 'SESSION_NOT_FOUND', '指定的 DSH 会话不存在', false);
    }
    return found;
  }

  async function executeWithIdempotency(req, res, requestId, subPath, body, handler) {
    const idemKey = extractIdempotencyKey(req);
    const method = (req.method || 'POST').toUpperCase();
    const bodyHash = canonicalJsonHash(body);

    const cached = store.checkIdempotency(idemKey, method, subPath, bodyHash);
    if (cached) {
      sendJson(res, cached.status, { ...cached.envelope, request_id: requestId });
      return;
    }

    let pending = inFlightRequests.get(idemKey);
    if (pending) {
      if (pending.method !== method || pending.path !== subPath || pending.bodyHash !== bodyHash) {
        throw new PluginApiError(409, 'IDEMPOTENCY_CONFLICT', '同一幂等键对应了不同的请求内容', false);
      }
    } else {
      // Defer execution until the in-flight entry is installed, including handlers
      // that complete or throw synchronously. Every waiter consumes this one promise.
      const promise = Promise.resolve().then(async () => {
        try {
          const result = await handler();
          const status = result.status ?? 200;
          const envelope = { request_id: requestId, data: result.data };
          store.saveIdempotency(idemKey, method, subPath, bodyHash, status, envelope);
          return { status, envelope };
        } catch (error) {
          if (error instanceof PluginApiError && error.status < 500 && error.code !== 'BINDING_VERSION_CONFLICT') {
            const envelope = {
              request_id: requestId,
              error: { code: error.code, message: error.message, retryable: error.retryable },
            };
            store.saveIdempotency(idemKey, method, subPath, bodyHash, error.status, envelope);
          }
          throw error;
        } finally {
          inFlightRequests.delete(idemKey);
        }
      });
      pending = { method, path: subPath, bodyHash, promise };
      inFlightRequests.set(idemKey, pending);
    }

    const result = await pending.promise;
    sendJson(res, result.status, { ...result.envelope, request_id: requestId });
  }

  return async function handleApiRequest(req, res) {
    const requestId = extractRequestId(req);
    const controller = new AbortController();
    // Listen on `res` close (only when response hasn't ended): in Node.js, `req` emits 'close'
    // immediately after its request body is consumed, which would prematurely abort downstream signals.
    const onAbort = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once('close', onAbort);

    try {
      assertLocalAndAuthorized(req, options);

      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname.replace(/\/+$/, '') || '/';
      if (pathname !== API_PREFIX && !pathname.startsWith(`${API_PREFIX}/`)) {
        sendError(res, 404, requestId, 'INVALID_ARGUMENT', '未知接口路径', false);
        return;
      }
      const subPath = pathname.slice(API_PREFIX.length) || '/';
      const method = (req.method || 'GET').toUpperCase();
      const signal = controller.signal;

      // ── SSE Stream ──────────────────────────────────────────────────────
      if (method === 'GET' && subPath === '/events') {
        res.removeListener('close', onAbort);
        sse.handleStream(req, res);
        return;
      }

      // ── Health / Capabilities / Sync ───────────────────────────────────
      if (method === 'GET' && subPath === '/health') {
        const available = Boolean(sessionController);
        sendSuccess(res, 200, requestId, {
          status: available ? 'ok' : 'degraded',
          plugin_version: PLUGIN_VERSION,
          api_version: API_VERSION,
        });
        return;
      }

      if (method === 'GET' && subPath === '/capabilities') {
        sendSuccess(res, 200, requestId, buildCapabilities({ sessionController, interactions }));
        return;
      }

      if (method === 'GET' && subPath === '/sync') {
        for (let attempt = 0; attempt < 3; attempt++) {
          signal.throwIfAborted();
          const binding = store.getBinding();
          const candidates = store.listSyncTasks(binding.session_id);
          await Promise.all(candidates.map((task) => taskTracker.reconcileTaskWithState(task, signal)));
          signal.throwIfAborted();
          const currentBinding = store.getBinding();
          if (currentBinding.binding_version !== binding.binding_version
            || currentBinding.session_id !== binding.session_id) continue;

          // Read all snapshot fields without another await: tasks/events may have
          // changed during reconciliation, so its input array is not the snapshot.
          const tasks = store.listSyncTasks(currentBinding.session_id).map(store.toPublicTask);
          const mode = store.getReportingMode();
          sendSuccess(res, 200, requestId, {
            [SYNC_CURSOR_FIELD]: store.getLatestEventId(),
            binding: currentBinding,
            binding_version: currentBinding.binding_version,
            reporting_mode: mode,
            tasks,
            capabilities: buildCapabilities({ sessionController, interactions }),
            options: options.snapshot(),
            desktop_probe: focus?.getDiagnostics?.() ?? null,
          });
          return;
        }
        throw new PluginApiError(409, 'BINDING_VERSION_CONFLICT', '同步期间绑定持续变化，请重试状态同步', true);
      }

      // Native questions and approvals are separate from prompt steering.
      if (method === 'GET' && subPath === '/interactions') {
        if (typeof interactions?.list !== 'function') throw new PluginApiError(503, 'INTERACTION_UNAVAILABLE', '原生交互通道暂不可用', true);
        sendSuccess(res, 200, requestId, await interactions.list(signal));
        return;
      }
      const interactionMatch = /^\/interactions\/([^/]+)\/response$/.exec(subPath);
      if (method === 'POST' && interactionMatch) {
        const interactionId = decodePathSegment(interactionMatch[1]);
        const body = await readJsonBody(req);
        if (!body || !isNonNegativeSafeInt(body.expected_binding_version) || !['question', 'approval'].includes(body.kind)) {
          throw new PluginApiError(400, 'INVALID_ARGUMENT', '答复需要交互类型和有效绑定版本', false);
        }
        await executeWithIdempotency(req, res, requestId, subPath, body, async () => {
          if (typeof interactions?.respond !== 'function') throw new PluginApiError(503, 'INTERACTION_UNAVAILABLE', '原生交互通道暂不可用', true);
          const data = await interactions.respond({ interactionId, expectedBindingVersion: body.expected_binding_version,
            kind: body.kind, answers: body.answers, decision: body.decision }, signal);
          return { status: 202, data };
        });
        return;
      }

      // ── Reporting Mode ─────────────────────────────────────────────────
      if (method === 'GET' && subPath === '/reporting-mode') {
        sendSuccess(res, 200, requestId, store.getReportingMode());
        return;
      }

      if (method === 'PUT' && subPath === '/reporting-mode') {
        const body = await readJsonBody(req);
        if (!body || (body.mode !== 'brief' && body.mode !== 'detailed')) {
          throw new PluginApiError(400, 'INVALID_ARGUMENT', 'mode 必填且仅允许 brief 或 detailed', false);
        }
        await executeWithIdempotency(req, res, requestId, subPath, body, async () => {
          const updated = store.setReportingMode(body.mode);
          return { status: 200, data: updated };
        });
        return;
      }

      // ── Binding ────────────────────────────────────────────────────────
      if (method === 'GET' && subPath === '/binding') {
        sendSuccess(res, 200, requestId, store.getBinding());
        return;
      }

      if (method === 'PUT' && subPath === '/binding') {
        const body = await readJsonBody(req);
        if (!body || typeof body.session_id !== 'string' || !body.session_id.trim()) {
          throw new PluginApiError(400, 'INVALID_ARGUMENT', 'session_id 为必填非空字符串', false);
        }
        if (!isNonNegativeSafeInt(body.expected_binding_version)) {
          throw new PluginApiError(400, 'INVALID_ARGUMENT', 'expected_binding_version 为必填非负整数', false);
        }
        await executeWithIdempotency(req, res, requestId, subPath, body, async () => {
          const targetId = body.session_id.trim();
          await findVisibleSession(targetId, signal);
          const result = store.bindSession(targetId, { expectedVersion: body.expected_binding_version });
          if (result.changed) {
            sessionAuth.onBindingChanged(result.previous_session_id, result.session_id);
            sse.publish({
              type: 'session.bound',
              session_id: result.session_id,
              task_id: null,
              level: null,
              notify: false,
              summary: '已切换当前绑定会话',
              is_current_binding_at_event: true,
              binding_version_at_event: result.binding_version,
            });
          }
          focus.requestOpenSession(result.session_id);
          return {
            status: 200,
            data: {
              previous_session_id: result.previous_session_id,
              session_id: result.session_id,
              binding_version: result.binding_version,
              bound: true,
            },
          };
        });
        return;
      }

      if (method === 'POST' && subPath === '/binding/unbind') {
        const body = await readJsonBody(req);
        if (!body || !isNonNegativeSafeInt(body.expected_binding_version)) {
          throw new PluginApiError(400, 'INVALID_ARGUMENT', 'expected_binding_version 为必填非负整数', false);
        }
        await executeWithIdempotency(req, res, requestId, subPath, body, async () => {
          const result = store.unbindSession({ expectedVersion: body.expected_binding_version });
          if (result.changed) {
            sessionAuth.onBindingChanged(result.previous_session_id, null);
            if (result.previous_session_id) {
              sse.publish({
                type: 'session.unbound',
                session_id: result.previous_session_id,
                task_id: null,
                level: null,
                notify: false,
                summary: '已解除当前工作会话绑定，原会话不受影响',
                is_current_binding_at_event: false,
                binding_version_at_event: result.binding_version,
              });
            }
          }
          return {
            status: 200,
            data: {
              previous_session_id: result.previous_session_id,
              binding_version: result.binding_version,
              bound: false,
            },
          };
        });
        return;
      }

      // ── Sessions ───────────────────────────────────────────────────────
      if (method === 'GET' && subPath === '/sessions') {
        if (!sessionController) {
          throw new PluginApiError(503, 'DSH_UNAVAILABLE', 'DSH SessionController 暂不可用', true);
        }
        const rawLimit = url.searchParams.get('limit');
        let limit = 20;
        if (rawLimit !== null) {
          const parsed = Number(rawLimit);
          if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 20) {
            throw new PluginApiError(400, 'INVALID_ARGUMENT', 'limit 必须是 1 到 20 之间的整数', false);
          }
          limit = parsed;
        }
        const query = url.searchParams.get('query')?.trim() || '';
        const binding = store.getBinding();
        const listVal = await sessionController.list({}, signal);
        const visible = (Array.isArray(listVal?.items) ? listVal.items : [])
          .filter((item) => item.origin !== 'subagent');

        if (query) {
          const byId = new Map(visible.map((item) => [item.sessionId, item]));
          let matched = [];
          let hasMore = false;
          if (typeof sessionController.search === 'function') {
            try {
              const searchVal = await sessionController.search({ query }, signal);
              const hits = Array.isArray(searchVal?.items) ? searchVal.items : [];
              for (const hit of hits) {
                const summary = byId.get(hit.sessionId);
                if (summary && !matched.some((m) => m.sessionId === summary.sessionId)) {
                  matched.push(summary);
                }
              }
              hasMore = Boolean(searchVal?.hasMore) || matched.length > limit;
            } catch {
              // Fall back to metadata title match if full-text search index is disabled in DSH.
              const lower = query.toLowerCase();
              matched = visible.filter((item) => {
                const title = extractTitle(item);
                return Boolean(title && title.toLowerCase().includes(lower));
              });
              hasMore = matched.length > limit;
            }
          }
          // Supplement with title matches when search returned fewer than limit.
          if (matched.length < limit) {
            const lower = query.toLowerCase();
            for (const item of visible) {
              if (matched.some((m) => m.sessionId === item.sessionId)) continue;
              const title = extractTitle(item);
              if (title && title.toLowerCase().includes(lower)) {
                matched.push(item);
              }
            }
          }
          const sliced = matched.slice(0, limit);
          sendSuccess(res, 200, requestId, {
            items: sliced.map((s) => formatSessionItem(s, binding.session_id)),
            has_more: hasMore || matched.length > limit,
          });
          return;
        }

        const sorted = [...visible].sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
        const sliced = sorted.slice(0, limit);
        sendSuccess(res, 200, requestId, {
          items: sliced.map((s) => formatSessionItem(s, binding.session_id)),
          has_more: sorted.length > limit,
        });
        return;
      }

      if (method === 'POST' && subPath === '/sessions') {
        if (!sessionController) {
          throw new PluginApiError(503, 'DSH_UNAVAILABLE', 'DSH SessionController 暂不可用', true);
        }
        const body = (await readJsonBody(req)) ?? {};
        const hasWorkspace = body.workspace_id !== undefined;
        const hasCwd = body.cwd !== undefined;
        if (hasWorkspace && hasCwd) {
          throw new PluginApiError(400, 'INVALID_ARGUMENT', 'workspace_id 与 cwd 互斥，只能传其一', false);
        }
        if (hasWorkspace && (typeof body.workspace_id !== 'string' || !body.workspace_id.trim())) {
          throw new PluginApiError(400, 'INVALID_ARGUMENT', 'workspace_id 必须为非空字符串', false);
        }
        if (hasCwd && (typeof body.cwd !== 'string' || !body.cwd.trim())) {
          throw new PluginApiError(400, 'INVALID_ARGUMENT', 'cwd 必须为非空字符串', false);
        }
        const bindAfterCreate = body.bind_after_create !== false;
        if (bindAfterCreate && !isNonNegativeSafeInt(body.expected_binding_version)) {
          throw new PluginApiError(400, 'INVALID_ARGUMENT', 'bind_after_create=true 时必须提供 expected_binding_version', false);
        }

        await executeWithIdempotency(req, res, requestId, subPath, body, async () => {
          const createReq = {
            ...(hasWorkspace ? { workspaceId: body.workspace_id.trim() } : {}),
            ...(hasCwd ? { cwd: body.cwd.trim() } : {}),
          };
          let created;
          try {
            created = await sessionController.create(createReq);
          } catch (error) {
            const code = error && typeof error === 'object' ? error.code : undefined;
            if (code === 'workspace/not-found') {
              throw new PluginApiError(400, 'INVALID_ARGUMENT', '指定的 workspace_id 不存在', false);
            }
            throw new PluginApiError(503, 'DSH_UNAVAILABLE', '创建 DSH 会话失败', true);
          }

          const newSessionId = created.sessionId;
          if (!bindAfterCreate) {
            return {
              status: 201,
              data: {
                session_id: newSessionId,
                created: true,
                bound: false,
                binding_version: store.getBinding().binding_version,
              },
            };
          }

          try {
            const bound = store.bindSession(newSessionId, { expectedVersion: body.expected_binding_version });
            if (bound.changed) {
              sessionAuth.onBindingChanged(bound.previous_session_id, bound.session_id);
              sse.publish({
                type: 'session.bound',
                session_id: bound.session_id,
                task_id: null,
                level: null,
                notify: false,
                summary: '已创建并绑定新的工作会话',
                is_current_binding_at_event: true,
                binding_version_at_event: bound.binding_version,
              });
            }
            focus.requestOpenSession(newSessionId);
            return {
              status: 201,
              data: {
                session_id: newSessionId,
                created: true,
                bound: true,
                binding_version: bound.binding_version,
              },
            };
          } catch {
            // Partial success per V1.0 §4.2: return created session_id with bound=false.
            return {
              status: 201,
              data: {
                session_id: newSessionId,
                created: true,
                bound: false,
                binding_version: store.getBinding().binding_version,
              },
            };
          }
        });
        return;
      }

      const handoverMatch = /^\/sessions\/([^/]+)\/handover-summary$/.exec(subPath);
      if (method === 'POST' && handoverMatch) {
        const sessionId = decodePathSegment(handoverMatch[1]);
        await findVisibleSession(sessionId, signal);
        const summary = await generateHandoverSummary(sessionController, sessionId, signal);
        sendSuccess(res, 200, requestId, summary);
        return;
      }

      const sessionMatch = /^\/sessions\/([^/]+)$/.exec(subPath);
      if (method === 'GET' && sessionMatch) {
        const sessionId = decodePathSegment(sessionMatch[1]);
        const summary = await findVisibleSession(sessionId, signal);
        const binding = store.getBinding();
        let pendingInput;
        try {
          const state = await sessionController.state({ sessionId }, signal);
          pendingInput = Array.isArray(state?.pendingInput) && state.pendingInput.length > 0;
        } catch {
          pendingInput = undefined;
        }
        sendSuccess(res, 200, requestId, formatSessionItem(summary, binding.session_id, pendingInput));
        return;
      }

      // ── Tasks ──────────────────────────────────────────────────────────
      if (method === 'POST' && subPath === '/tasks') {
        const body = await readJsonBody(req);
        if (!body || typeof body.instruction !== 'string' || !body.instruction.trim()) {
          throw new PluginApiError(400, 'INVALID_ARGUMENT', 'instruction 必须为非空字符串', false);
        }
        if (Array.from(body.instruction).length > MAX_INSTRUCTION_CHARS) {
          throw new PluginApiError(400, 'INVALID_ARGUMENT', `instruction 不能超过 ${MAX_INSTRUCTION_CHARS} 个字符`, false);
        }
        if (!isNonNegativeSafeInt(body.expected_binding_version)) {
          throw new PluginApiError(400, 'INVALID_ARGUMENT', 'expected_binding_version 为必填非负整数', false);
        }
        await executeWithIdempotency(req, res, requestId, subPath, body, async () => {
          const data = await taskTracker.submitTask({
            instruction: body.instruction,
            expectedBindingVersion: body.expected_binding_version,
          }, signal);
          return { status: 202, data };
        });
        return;
      }

      if (method === 'GET' && subPath === '/tasks') {
        const statusParam = url.searchParams.get('status')?.trim() || undefined;
        if (statusParam && !VALID_TASK_STATUSES.has(statusParam)) {
          throw new PluginApiError(400, 'INVALID_ARGUMENT', '无效的任务状态过滤参数', false);
        }
        const rawLimit = url.searchParams.get('limit');
        let limit = 50;
        if (rawLimit !== null) {
          const parsed = Number(rawLimit);
          if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 200) {
            throw new PluginApiError(400, 'INVALID_ARGUMENT', 'limit 必须是 1 到 200 之间的整数', false);
          }
          limit = parsed;
        }
        const binding = store.getBinding();
        const sessionParam = url.searchParams.get('session_id')?.trim() || undefined;
        let targetSessionId = sessionParam;
        if (targetSessionId) {
          if (targetSessionId !== binding.session_id) {
            await findVisibleSession(targetSessionId, signal);
          }
        } else {
          if (!binding.bound || !binding.session_id) {
            sendSuccess(res, 200, requestId, { items: [] });
            return;
          }
          targetSessionId = binding.session_id;
        }
        const tasks = store.listTasks({
          session_id: targetSessionId,
          status: statusParam,
          limit,
        });
        const reconciled = await Promise.all(
          tasks.map((t) => taskTracker.reconcileTaskWithState(t, signal)),
        );
        sendSuccess(res, 200, requestId, {
          items: reconciled.map(store.toPublicTask),
        });
        return;
      }

      const guidanceMatch = /^\/tasks\/([^/]+)\/guidance$/.exec(subPath);
      if (method === 'POST' && guidanceMatch) {
        const taskId = decodePathSegment(guidanceMatch[1]);
        const body = await readJsonBody(req);
        if (!body || typeof body.instruction !== 'string' || !body.instruction.trim()) {
          throw new PluginApiError(400, 'INVALID_ARGUMENT', 'instruction 必须为非空字符串', false);
        }
        if (Array.from(body.instruction).length > MAX_INSTRUCTION_CHARS) {
          throw new PluginApiError(400, 'INVALID_ARGUMENT', `instruction 不能超过 ${MAX_INSTRUCTION_CHARS} 个字符`, false);
        }
        const delivery = body.delivery === undefined ? 'steer' : body.delivery;
        if (delivery !== 'steer' && delivery !== 'queue') {
          throw new PluginApiError(400, 'INVALID_ARGUMENT', 'delivery 仅允许 steer 或 queue', false);
        }
        if (!isNonNegativeSafeInt(body.expected_binding_version)) {
          throw new PluginApiError(400, 'INVALID_ARGUMENT', 'expected_binding_version 为必填非负整数', false);
        }
        await executeWithIdempotency(req, res, requestId, subPath, body, async () => {
          const data = await taskTracker.guideTask({
            taskId,
            instruction: body.instruction,
            delivery,
            expectedBindingVersion: body.expected_binding_version,
          }, signal);
          return { status: 202, data };
        });
        return;
      }

      const cancelMatch = /^\/tasks\/([^/]+)\/cancel$/.exec(subPath);
      if (method === 'POST' && cancelMatch) {
        const taskId = decodePathSegment(cancelMatch[1]);
        const body = await readJsonBody(req);
        if (!body || !isNonNegativeSafeInt(body.expected_binding_version)) {
          throw new PluginApiError(400, 'INVALID_ARGUMENT', 'expected_binding_version 为必填非负整数', false);
        }
        if (body.reason !== undefined && typeof body.reason !== 'string') {
          throw new PluginApiError(400, 'INVALID_ARGUMENT', 'reason 必须为字符串', false);
        }
        await executeWithIdempotency(req, res, requestId, subPath, body, async () => {
          const data = await taskTracker.cancelTask({
            taskId,
            expectedBindingVersion: body.expected_binding_version,
            reason: body.reason,
          }, signal);
          return { status: 202, data };
        });
        return;
      }

      const taskMatch = /^\/tasks\/([^/]+)$/.exec(subPath);
      if (method === 'GET' && taskMatch) {
        const taskId = decodePathSegment(taskMatch[1]);
        const existing = store.getTask(taskId);
        if (!existing) {
          throw new PluginApiError(404, 'TASK_NOT_FOUND', '指定的插件任务不存在', false);
        }
        const fresh = await taskTracker.reconcileTaskWithState(existing, signal);
        sendSuccess(res, 200, requestId, store.toPublicTask(fresh));
        return;
      }

      sendError(res, 404, requestId, 'INVALID_ARGUMENT', `未找到路由：${method} ${subPath}`, false);
    } catch (error) {
      if (error instanceof PluginApiError) {
        sendError(res, error.status, requestId, error.code, error.message, error.retryable);
        return;
      }
      sendError(res, 500, requestId, 'INTERNAL_ERROR', '插件内部处理异常', false);
    } finally {
      res.removeListener('close', onAbort);
    }
  };
}
