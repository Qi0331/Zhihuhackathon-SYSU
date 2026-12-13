import { randomUUID } from 'node:crypto';
import { createFollowers } from './followers.mjs';
import { eventStreams } from './event-stream.mjs';
import { ApiError, bindingView, fingerprint, nativeError, requireInput, statuses, taskView, visibleTask } from './protocol.mjs';

const now = () => new Date().toISOString();
const deadline = () => AbortSignal.timeout(5000);
const id = (value) => typeof value === 'string' && value.length > 0;
const version = (value) => Number.isSafeInteger(value) && value >= 0;
const notificationTypes = new Set(['task.needs_user', 'task.completed', 'task.failed', 'task.cancelled']);
const unsupported = new Set(['POST /sessions', 'POST /sessions/:id/handover-summary', 'POST /tasks/:id/guidance', 'POST /tasks/:id/cancel']);

function fields(body, allowed) {
  requireInput(body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).every((key) => allowed.includes(key)));
}

function numberParam(query, name, fallback, max) {
  const values = query.getAll(name);
  if (!values.length) return fallback;
  const number = Number(values[0]);
  requireInput(values.length === 1 && /^[0-9]+$/.test(values[0]) && Number.isInteger(number) && number >= 1 && number <= max);
  return number;
}

function optionalParam(query, name) {
  const values = query.getAll(name);
  requireInput(values.length <= 1 && (!values.length || values[0].trim().length > 0));
  return values[0];
}

function isoDate(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new ApiError('DSH_UNAVAILABLE');
  return date.toISOString();
}

function sessionView(item, boundId) {
  const title = item.projections?.values?.title;
  return {
    session_id: item.sessionId,
    ...(typeof title === 'string' && title.trim() ? { title: [...title].slice(0, 2000).join('') } : {}),
    updated_at: isoDate(item.updatedAt),
    running: item.running,
    agent_available: item.agentAvailable,
    blank: item.blank,
    is_bound: item.sessionId === boundId,
  };
}

function acceptedView(task) {
  return { task_id: task.task_id, session_id: task.session_id, binding_version: task.binding_version_at_submit, status: 'accepted' };
}

export function createService({ store, controller, cursorField = 'event_cursor', followerOptions, streamOptions }) {
  if (typeof cursorField !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(cursorField) ||
      ['binding', 'binding_version', 'reporting_mode', 'tasks', 'capabilities', '__proto__', 'constructor', 'prototype'].includes(cursorField)) {
    throw new Error('Invalid sync cursor field');
  }

  const streams = eventStreams(store, streamOptions);
  let command = Promise.resolve();
  let searchProbe;
  let closed = false;
  let maintenanceFailed = false;

  function emit(type, sessionId, task, summary, seq) {
    const binding = store.binding();
    const needsUser = type === 'task.needs_user';
    const hasTask = task && type.startsWith('task.');
    store.append({
      type, occurred_at: now(), session_id: sessionId, task_id: hasTask ? task.task_id : null,
      level: needsUser ? 'L2' : null, notify: notificationTypes.has(type), summary,
      is_current_binding_at_event: binding.session_id === sessionId,
      binding_version_at_event: binding.binding_version,
      ...(hasTask ? { binding_version_at_submit: task.binding_version_at_submit } : {}),
    }, seq, store.reporting().revision);
  }

  function accept(task, seq) {
    if (task.status !== 'submitting') return task;
    task.status = 'accepted';
    task.updated_at = now();
    store.saveTask(task);
    const entry = store.request(task.idempotency_key);
    if (entry?.taskId === task.task_id) store.saveRequest(task.idempotency_key, { ...entry, response: { data: acceptedView(task) } });
    emit('task.accepted', task.session_id, task, 'DSH 已接受任务。', seq);
    return task;
  }

  const followers = createFollowers({ store, controller, emit, accept, ...followerOptions });
  followers.reconcile();
  function prune() {
    try { store.transaction(() => store.prune()); maintenanceFailed = false; }
    catch { maintenanceFailed = true; }
  }
  prune();
  const maintenance = setInterval(prune, 60 * 60 * 1000);
  maintenance.unref();

  function api() {
    if (closed) throw new ApiError('DSH_UNAVAILABLE');
    const current = controller();
    if (!current) throw new ApiError('DSH_UNAVAILABLE');
    return current;
  }

  async function list(signal = deadline()) {
    try {
      const result = await api().list({}, signal);
      if (!Array.isArray(result?.items)) throw new ApiError('DSH_UNAVAILABLE');
      return result.items;
    } catch (error) { throw nativeError(error); }
  }

  async function search(query) {
    try {
      const result = await api().search({ query }, deadline());
      if (!Array.isArray(result?.items) || typeof result.hasMore !== 'boolean') throw new ApiError('DSH_UNAVAILABLE');
      return result;
    } catch (error) {
      // rc.3 reports disabled session-query as gateway/internal with this cause.
      if (error?.cause?.code === 'SESSION_QUERY_SEARCH_DISABLED' || error?.message?.includes('session search is disabled')) {
        throw new ApiError('CAPABILITY_UNAVAILABLE');
      }
      throw nativeError(error);
    }
  }

  function searchAvailable() {
    const current = api();
    if (!searchProbe || searchProbe.controller !== current || Date.now() > searchProbe.until) {
      searchProbe = { controller: current, until: Date.now() + 30000,
        result: search('qi-dsh-native-search-availability').then(() => true, () => false) };
    }
    return searchProbe.result;
  }

  async function capabilities() {
    const host = api();
    const canFollow = ['follow', 'page', 'projections'].every((name) => typeof host[name] === 'function');
    const canList = typeof host.list === 'function';
    return {
      api_version: '1.0',
      sessions: { list: canList, search: canList && await searchAvailable(), bind: canList && canFollow,
        create: false, handover_summary: false },
      tasks: { submit: canList && canFollow && typeof host.prompt === 'function', status: canList,
        guidance: false, exact_cancel: false },
      events: { sse: true, replay: true, levels: false },
      reporting_mode: true,
    };
  }

  async function session(sessionId, errorCode = 'SESSION_NOT_FOUND') {
    const item = (await list()).find((row) => row.sessionId === sessionId);
    if (!item) throw new ApiError(errorCode);
    return item;
  }

  function checkBinding(expected) {
    const binding = store.binding();
    if (expected !== binding.binding_version) throw new ApiError('BINDING_VERSION_CONFLICT');
    return binding;
  }

  function serialize(work) {
    const result = command.then(() => {
      if (closed) throw new ApiError('DSH_UNAVAILABLE');
      return work();
    });
    command = result.catch(() => {});
    return result;
  }

  function idempotent(key, route, body, operation) {
    requireInput(typeof key === 'string' && /^[!-~]{1,256}$/.test(key));
    const tag = fingerprint(route, body);
    // Persist only the hash of the key and payload, never the instructions.
    const keyId = fingerprint('idempotency-key', key);
    return serialize(async () => {
      let entry = store.request(keyId);
      if (entry && entry.fingerprint !== tag) throw new ApiError('IDEMPOTENCY_CONFLICT');
      if (entry?.response?.error) throw new ApiError(entry.response.error);
      if (entry?.response) return entry.response.data;
      if (!entry) {
        entry = { fingerprint: tag };
        store.transaction(() => store.saveRequest(keyId, entry));
      }
      try { return await operation(keyId, entry); }
      catch (error) {
        if (error instanceof ApiError && !error.detail.retryable && !closed) {
          const current = store.request(keyId);
          if (current?.response?.data) return current.response.data;
          store.transaction(() => store.saveRequest(keyId, { ...current, response: { error: error.detail.code } }));
        }
        throw error;
      }
    });
  }

  async function changeBinding(sessionId, expected, key, entry) {
    const previous = checkBinding(expected);
    if (sessionId !== null) {
      const target = await session(sessionId);
      // The ordinary-session address is the supported host path in M1.
      if (target.parentSessionId && target.origin === 'subagent') throw new ApiError('CAPABILITY_UNAVAILABLE');
    }
    if (closed) throw new ApiError('DSH_UNAVAILABLE');
    const data = store.transaction(() => {
      if (previous.session_id !== sessionId) {
        store.setBinding({ session_id: sessionId, binding_version: previous.binding_version + 1, updated_at: now() });
        if (previous.session_id !== null) emit('session.unbound', previous.session_id, null, '已解除原 DSH 会话绑定。');
        if (sessionId !== null) emit('session.bound', sessionId, null, '已绑定 DSH 会话。');
      }
      const data = { previous_session_id: previous.session_id, ...bindingView(store.binding()) };
      store.saveRequest(key, { ...entry, response: { data } });
      return data;
    });
    followers.reconcile();
    return data;
  }

  async function submit(body, key, entry) {
    const host = api();
    let task = entry.taskId ? store.task(entry.taskId) : undefined;
    if (task && task.status !== 'submitting') return acceptedView(task);
    if (task) {
      // Recover the original session before comparing the current binding. An
      // accepted request still owes its replay even if the user has switched.
      await session(task.session_id);
      let projection;
      try { projection = await host.projections({ sessionId: task.session_id }, deadline()); }
      catch (error) { throw nativeError(error); }
      if (projection?.kind !== 'sequenced' || !Number.isSafeInteger(projection.asOfSeq)) throw new ApiError('DSH_UNAVAILABLE');
      const baseline = await followers.readyCursor(task.session_id, projection.asOfSeq);
      if (closed) throw new ApiError('DSH_UNAVAILABLE');
      task = store.task(task.task_id);
      if (task.status !== 'submitting') return acceptedView(task);
      if (baseline < task.baseline_seq) throw new ApiError('DSH_UNAVAILABLE');
      const binding = checkBinding(body.expected_binding_version);
      if (task.session_id !== binding.session_id) throw new ApiError('BINDING_VERSION_CONFLICT');
    } else {
      const binding = checkBinding(body.expected_binding_version);
      if (binding.session_id === null) throw new ApiError('NO_BOUND_SESSION');
      await session(binding.session_id);
      const baseline = await followers.readyCursor(binding.session_id);
      if (closed) throw new ApiError('DSH_UNAVAILABLE');
      const time = now();
      task = { task_id: `qi-task-${randomUUID()}`, request_id: `qi-req-${randomUUID()}`, session_id: binding.session_id,
        binding_version_at_submit: binding.binding_version, status: 'submitting', created_at: time, updated_at: time,
        idempotency_key: key, baseline_seq: baseline };
      store.transaction(() => {
        store.saveTask(task);
        store.saveRequest(key, { ...entry, taskId: task.task_id });
      });
    }
    try {
      const result = await host.prompt({ requestId: task.request_id, sessionId: task.session_id, mode: 'queue',
        content: [{ type: 'text', text: body.instruction }] }, deadline());
      if (result?.accepted !== true || closed) throw new ApiError('DSH_UNAVAILABLE');
    } catch (error) {
      if (closed) throw new ApiError('DSH_UNAVAILABLE');
      const current = store.task(task.task_id);
      if (current.status !== 'submitting') return acceptedView(current);
      const failure = nativeError(error);
      if (!failure.detail.retryable) {
        store.transaction(() => {
          store.saveTask({ ...current, status: 'rejected', updated_at: now() });
          store.saveRequest(key, { ...entry, taskId: task.task_id, response: { error: failure.detail.code } });
        });
        followers.reconcile();
      }
      throw failure;
    }
    return store.transaction(() => acceptedView(accept(store.task(task.task_id))));
  }

  function setMode(mode, key, entry) {
    return store.transaction(() => {
      const previous = store.reporting();
      const data = mode === previous.mode ? previous : { mode, revision: previous.revision + 1 };
      if (data !== previous) store.setReporting(data);
      store.saveRequest(key, { ...entry, response: { data } });
      return data;
    });
  }

  return {
    streams,
    observeQuestion: (request) => followers.observe(request),
    async status() {
      try {
        if (!['list', 'prompt', 'follow', 'page', 'projections'].every((method) => typeof api()[method] === 'function')) return 'unavailable';
        await list(AbortSignal.timeout(2000));
        store.binding();
        return followers.degraded() || maintenanceFailed ? 'degraded' : 'ok';
      } catch { return 'unavailable'; }
    },
    async route({ method, path, sessionId, taskId, query, body, key }) {
      const route = `${method} ${path}`;
      if (unsupported.has(route)) throw new ApiError('CAPABILITY_UNAVAILABLE');
      switch (route) {
        case 'GET /capabilities': return capabilities();
        case 'GET /sync': {
          const caps = await capabilities();
          const visible = new Set((await list()).map((item) => item.sessionId));
          const binding = bindingView(store.binding());
          return { binding, binding_version: binding.binding_version, reporting_mode: store.reporting(),
            tasks: store.activeTasks().filter((task) => visibleTask(task) && visible.has(task.session_id)).map(taskView),
            [cursorField]: store.cursor(), capabilities: caps };
        }
        case 'GET /sessions': {
          const limit = numberParam(query, 'limit', 20, 20);
          const filter = optionalParam(query, 'query');
          requireInput(filter === undefined || [...filter].length <= 16000);
          const items = await list();
          if (!filter) {
            const bound = store.binding().session_id;
            return { items: items.slice(0, limit).map((item) => sessionView(item, bound)), has_more: items.length > limit };
          }
          const found = await search(filter);
          const visible = new Map(items.map((item) => [item.sessionId, item]));
          const matches = [...new Set(found.items.map((item) => item.sessionId))].flatMap((id) => visible.get(id) ?? []);
          const bound = store.binding().session_id;
          return { items: matches.slice(0, limit).map((item) => sessionView(item, bound)), has_more: found.hasMore || matches.length > limit };
        }
        case 'GET /sessions/:id': {
          const item = await session(sessionId);
          return { ...sessionView(item, store.binding().session_id), pending_input: followers.pending(sessionId) };
        }
        case 'GET /binding': return bindingView(store.binding());
        case 'PUT /binding':
          fields(body, ['session_id', 'expected_binding_version']);
          requireInput(id(body.session_id) && version(body.expected_binding_version));
          return idempotent(key, route, body, (keyId, entry) => changeBinding(body.session_id, body.expected_binding_version, keyId, entry));
        case 'POST /binding/unbind':
          fields(body, ['expected_binding_version']);
          requireInput(version(body.expected_binding_version));
          return idempotent(key, route, body, (keyId, entry) => changeBinding(null, body.expected_binding_version, keyId, entry));
        case 'POST /tasks':
          fields(body, ['instruction', 'expected_binding_version']);
          requireInput(typeof body.instruction === 'string' && body.instruction.trim() && [...body.instruction].length <= 16000 &&
            version(body.expected_binding_version));
          return idempotent(key, route, body, (keyId, entry) => submit(body, keyId, entry));
        case 'GET /tasks/:id': {
          const task = store.task(taskId);
          if (!task || !visibleTask(task)) throw new ApiError('TASK_NOT_FOUND');
          await session(task.session_id, 'TASK_NOT_FOUND');
          return taskView(store.task(taskId));
        }
        case 'GET /tasks': {
          const limit = numberParam(query, 'limit', 20, 100);
          const status = optionalParam(query, 'status');
          requireInput(status === undefined || statuses.has(status));
          const explicit = optionalParam(query, 'session_id');
          const target = explicit ?? store.binding().session_id;
          if (target === null) return { items: [] };
          await session(target);
          if (!explicit && store.binding().session_id !== target) throw new ApiError('BINDING_VERSION_CONFLICT');
          return { items: store.tasks(target, status, limit).map(taskView) };
        }
        case 'GET /reporting-mode': return store.reporting();
        case 'PUT /reporting-mode':
          fields(body, ['mode']);
          requireInput(['brief', 'detailed'].includes(body.mode));
          return idempotent(key, route, body, (keyId, entry) => setMode(body.mode, keyId, entry));
        default: throw new ApiError('INVALID_ARGUMENT');
      }
    },
    close() {
      closed = true;
      clearInterval(maintenance);
      followers.close();
      streams.close();
      store.close();
    },
  };
}
