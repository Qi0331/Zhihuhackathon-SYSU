import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { createFollowers } from './followers.mjs';
import { eventStreams } from './event-stream.mjs';
import { ApiError, bindingView, fingerprint, nativeError, requireInput, statuses, taskView, terminal, visibleTask } from './protocol.mjs';
import { summarize } from './handover.mjs';
import { acknowledgeGuidance, guidanceEntries } from './task-control.mjs';

const now = () => new Date().toISOString();
const deadline = () => AbortSignal.timeout(5000);
const id = (value) => typeof value === 'string' && value.length > 0;
const version = (value) => Number.isSafeInteger(value) && value >= 0;
const notificationTypes = new Set(['task.needs_user', 'task.completed', 'task.failed', 'task.cancelled']);
const instruction = (value) => typeof value === 'string' && value.trim() && [...value].length <= 16000;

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

function sessionView(item, boundId, workspaceId) {
  const title = item.projections?.values?.title;
  return {
    session_id: item.sessionId,
    ...(typeof title === 'string' && title.trim() ? { title: [...title].slice(0, 2000).join('') } : {}),
    updated_at: isoDate(item.updatedAt),
    running: item.running,
    agent_available: item.agentAvailable,
    blank: item.blank,
    is_bound: item.sessionId === boundId,
    ...(workspaceId ? { workspace_id: workspaceId } : {}),
  };
}

function acceptedView(task) {
  return { task_id: task.task_id, session_id: task.session_id, binding_version: task.binding_version_at_submit, status: 'accepted' };
}

export function createService({ store, controller, workspaceController = () => undefined, allowCwd = false,
  desktop, onBindingChange, followerOptions, streamOptions, lab }) {
  const streams = eventStreams(store, streamOptions);
  let command = Promise.resolve();
  let searchProbe;
  let inFlightGuidance;
  let closed = false;
  let reportManual = true;
  let maintenanceFailed = false;

  function emit(type, sessionId, task, summary, seq, importance) {
    const binding = store.binding();
    const reporting = store.reporting();
    const needsUser = type === 'task.needs_user';
    const hasTask = task && type.startsWith('task.');
    if (desktop && !reportManual && needsUser && !hasTask) return;
    store.append({
      type, occurred_at: now(), session_id: sessionId, task_id: hasTask ? task.task_id : null,
      level: importance ? 'L1' : needsUser ? 'L2' : null,
      notify: notificationTypes.has(type) || (importance === 'high' || (importance === 'normal' && reporting.mode === 'detailed')), summary,
      is_current_binding_at_event: binding.session_id === sessionId,
      binding_version_at_event: binding.binding_version,
      ...(hasTask ? { binding_version_at_submit: task.binding_version_at_submit } : {}),
    }, seq, reporting.revision);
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

  const followers = createFollowers({ store, controller, emit, accept, isGuiding: (id) => inFlightGuidance === id, ...followerOptions });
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
      if (!desktop) return result.items;
      const { items, archivedSessionIds } = await readWorkspaces();
      const allowed = new Set(items.flatMap(row => row.sessionIds));
      return result.items.filter(row => allowed.has(row.sessionId) && !archivedSessionIds.includes(row.sessionId));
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

  function canTrack(host) {
    return ['list', 'follow', 'page', 'projections'].every((name) => typeof host[name] === 'function');
  }

  function requireTracking(host, method) {
    if (!canTrack(host) || (method && typeof host[method] !== 'function')) throw new ApiError('CAPABILITY_UNAVAILABLE');
  }

  async function capabilities() {
    const host = api();
    const canFollow = canTrack(host);
    const canList = typeof host.list === 'function';
    return {
      api_version: '1.0',
      ...(lab ? { interaction_lab: true } : {}),
      sessions: { list: canList, search: canList && await searchAvailable(), bind: canFollow,
        create: canFollow && typeof host.create === 'function', handover_summary: canFollow,
        workspaces: Boolean(await readWorkspaces().catch(() => undefined)) },
      tasks: { submit: canFollow && typeof host.prompt === 'function', status: canList,
        guidance: canFollow && typeof host.prompt === 'function', exact_cancel: false },
      events: { sse: true, replay: true, levels: canFollow },
      reporting_mode: true,
    };
  }

  async function session(sessionId, errorCode = 'SESSION_NOT_FOUND') {
    const item = (await list()).find((row) => row.sessionId === sessionId);
    if (!item) throw new ApiError(errorCode);
    return item;
  }

  async function readWorkspaces() {
    const host = workspaceController();
    if (typeof host?.follow !== 'function') throw new ApiError('DSH_UNAVAILABLE');
    let stream;
    try {
      stream = host.follow(deadline());
      const { value } = await stream.next();
      if (value?.type !== 'baseline' || !Array.isArray(value.value?.items) || !Array.isArray(value.value.archivedSessionIds)) {
        throw new ApiError('DSH_UNAVAILABLE');
      }
      if (desktop) {
        if (!desktop.workspace) throw new ApiError('DSH_UNAVAILABLE');
        return { ...value.value, items: value.value.items.filter(row => row.workspaceId === desktop.workspace) };
      }
      return value.value;
    } catch (error) { throw nativeError(error); }
    finally { await stream?.return?.(); }
  }

  function workspace(snapshot, workspaceId) {
    const found = snapshot.items.find((item) => item.workspaceId === workspaceId);
    if (!found) throw new ApiError('WORKSPACE_NOT_FOUND');
    return found;
  }

  function workspaceIds(snapshot) {
    return new Map((snapshot?.items ?? []).flatMap((item) => item.sessionIds.map((id) => [id, item.workspaceId])));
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
      requireTracking(api());
      const target = await session(sessionId);
      // The ordinary-session address is the supported host path in M1.
      if (target.parentSessionId && target.origin === 'subagent') throw new ApiError('CAPABILITY_UNAVAILABLE');
    }
    if (closed) throw new ApiError('DSH_UNAVAILABLE');
    const data = store.transaction(() => {
      setBinding(sessionId, previous);
      const data = { previous_session_id: previous.session_id, ...bindingView(store.binding()) };
      store.saveRequest(key, { ...entry, response: { data } });
      return data;
    });
    onBindingChange?.();
    followers.reconcile();
    return data;
  }

  function setBinding(sessionId, previous) {
    if (previous.session_id === sessionId) return;
    store.setBinding({ session_id: sessionId, binding_version: previous.binding_version + 1, updated_at: now() });
    lab?.stop();
    if (previous.session_id !== null) emit('session.unbound', previous.session_id, null, '已解除原 DSH 会话绑定。');
    if (sessionId !== null) emit('session.bound', sessionId, null, '已绑定 DSH 会话。');
  }

  async function createSession(body, key, entry) {
    const host = api();
    requireTracking(host, 'create');
    const sessionId = entry.sessionId ?? randomUUID();
    const existing = entry.sessionId && (await list()).some((item) => item.sessionId === sessionId);
    const bind = body.bind_after_create ?? true;
    if (!existing && body.workspace_id) workspace(await readWorkspaces(), body.workspace_id);
    const previous = store.binding();
    const canBind = bind && body.expected_binding_version === previous.binding_version;
    if (!existing && bind && !canBind) throw new ApiError('BINDING_VERSION_CONFLICT');
    if (!existing) {
      entry = { ...entry, sessionId };
      store.transaction(() => store.saveRequest(key, entry));
      try {
        const result = await host.create({ sessionId,
          ...(body.workspace_id ? { workspaceId: body.workspace_id } : body.cwd ? { cwd: body.cwd } : {}) });
        if (result?.sessionId !== sessionId) throw new ApiError('DSH_UNAVAILABLE');
      } catch (error) {
        if (closed) throw new ApiError('DSH_UNAVAILABLE');
        if (!(await list()).some((item) => item.sessionId === sessionId)) throw nativeError(error);
        // A failed workspace attachment can still leave a recoverable session.
        // Return its ID without switching to a session outside the selected workspace.
        if (error?.code === 'session/workspace-attach-failed') return finishCreation(false);
      }
    }
    if (closed) throw new ApiError('DSH_UNAVAILABLE');
    const attached = !body.workspace_id || (!desktop && !existing) || (await readWorkspaces().catch(() => ({ items: [] }))).items.some((item) =>
      item.workspaceId === body.workspace_id && item.sessionIds.includes(sessionId));
    if (closed) throw new ApiError('DSH_UNAVAILABLE');
    return finishCreation(canBind && attached);

    function finishCreation(bound) {
      const result = store.transaction(() => {
        if (bound) setBinding(sessionId, previous);
        const data = { session_id: sessionId, created: true, bound, binding_version: store.binding().binding_version };
        store.saveRequest(key, { ...entry, response: { data } });
        return data;
      });
      if (bound) onBindingChange?.();
      followers.reconcile();
      return result;
    }
  }

  async function submit(body, key, entry) {
    const host = api();
    let task = entry.taskId ? store.task(entry.taskId) : undefined;
    if (task && task.status !== 'submitting') return acceptedView(task);
    requireTracking(host, 'prompt');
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

  async function controlledTask(taskId, expected) {
    let task = store.task(taskId);
    if (!task || !visibleTask(task)) throw new ApiError('TASK_NOT_FOUND');
    await session(task.session_id, 'TASK_NOT_FOUND');
    task = store.task(taskId);
    if (task.session_id !== store.binding().session_id) throw new ApiError('TASK_NOT_IN_CURRENT_SESSION');
    if (terminal.has(task.status)) throw new ApiError('TASK_TERMINAL');
    checkBinding(expected);
    return task;
  }

  async function controlState(host, sessionId) {
    try {
      const { running } = await session(sessionId);
      const snapshot = await host.projections({ sessionId }, deadline());
      const queued = snapshot?.values?.inbox?.['next-turn'];
      if (snapshot?.kind !== 'sequenced' || !Number.isSafeInteger(snapshot.asOfSeq) || !Array.isArray(queued)) return undefined;
      await followers.readyCursor(sessionId, snapshot.asOfSeq);
      const observed = followers.current(sessionId, snapshot.asOfSeq);
      return observed && { running, queued, observed };
    } catch { return undefined; }
  }

  async function guideTask(taskId, body, key, entry) {
    const host = api();
    requireTracking(host, 'prompt');
    let task = await controlledTask(taskId, body.expected_binding_version);
    let guide = task.guidance?.[entry.guidanceId];
    if (task.cancellation) throw new ApiError('DSH_UNAVAILABLE');
    if (body.delivery === 'steer') {
      const evidence = await controlState(host, task.session_id);
      const replay = store.request(key)?.response?.data;
      if (replay) return replay;
      task = store.task(taskId);
      const turn = evidence?.observed.turn;
      if (!evidence?.running || evidence.queued.length || !evidence.observed.queue ||
          evidence.observed.queue['next-turn'].length || maintenanceFailed || followers.degraded() ||
          !['running', 'waiting_user'].includes(task.status) || !turn?.exclusive || turn.taskId !== taskId ||
          turn.seq !== task.turn_start || (guide && guide.expectedTurn !== turn.seq)) {
        if (guide) resolveRejectedGuidance(task, guide);
        throw new ApiError('STEER_UNSAFE');
      }
    } else {
      await followers.readyCursor(task.session_id);
      const replay = store.request(key)?.response?.data;
      if (replay) return replay;
      task = store.task(taskId);
      if (terminal.has(task.status)) throw new ApiError('TASK_TERMINAL');
    }
    if (closed) throw new ApiError('DSH_UNAVAILABLE');
    if (!guide || guide.phase === 'unsent') {
      guide ??= { id: `qi-guide-${randomUUID()}`, key, delivery: body.delivery,
        bindingVersion: body.expected_binding_version, expectedTurn: body.delivery === 'steer' ? task.turn_start : undefined };
      guide.phase = 'pending';
      task.guidance ??= {};
      task.guidance[guide.id] = guide;
      store.transaction(() => {
        store.saveTask(task);
        store.saveRequest(key, { ...entry, taskId, guidanceId: guide.id });
      });
    }
    inFlightGuidance = guide.id;
    try {
      const result = await host.prompt({ requestId: guide.id, sessionId: task.session_id, mode: body.delivery,
        content: [{ type: 'text', text: body.instruction }] }, deadline());
      if (closed || result?.accepted !== true) throw new ApiError('DSH_UNAVAILABLE');
    } catch (error) {
      if (closed) throw new ApiError('DSH_UNAVAILABLE');
      const replay = store.request(key)?.response?.data;
      if (replay) return replay;
      const failure = nativeError(error);
      if (!failure.detail.retryable) resolveRejectedGuidance(store.task(taskId), guide);
      throw failure;
    } finally { inFlightGuidance = undefined; }
    return store.transaction(() => {
      acknowledgeGuidance(store, store.task(taskId), guide);
      return store.request(key).response.data;
    });
  }

  function resolveRejectedGuidance(task, guide) {
    store.transaction(() => {
      delete task.guidance[guide.id];
      store.saveTask(task);
      followers.finishTask(task);
    });
    followers.reconcile();
  }

  async function cancelTask(taskId, body, key, entry) {
    const host = api();
    let task = await controlledTask(taskId, body.expected_binding_version);
    const evidence = await controlState(host, task.session_id);
    if (closed) throw new ApiError('DSH_UNAVAILABLE');
    task = store.task(taskId);
    const replay = store.request(key)?.response?.data;
    if (replay) return replay;
    if (terminal.has(task.status)) throw new ApiError('TASK_TERMINAL');
    if (task.cancellation && task.cancellation.key !== key) throw new ApiError('CANCEL_UNSAFE');
    if (!evidence || !evidence.observed.queue || typeof host.updateQueue !== 'function' ||
        (!task.cancellation && task.status !== 'queued') || evidence.observed.turn?.taskId === taskId) {
      throw new ApiError('CANCEL_UNSAFE');
    }
    const pending = new Set(guidanceEntries(task).filter((guide) => guide.phase === 'pending').map((guide) => guide.id));
    if (!task.turn_end && !task.original_removed) pending.add(task.request_id);
    const items = evidence.observed.queue['next-turn'].filter((item) => pending.has(item.requestId) &&
      evidence.queued.some((native) => native.id === item.id && native.source?.rpcId === item.requestId));
    if (!task.cancellation) {
      if (!items.length || items.length !== pending.size) throw new ApiError('CANCEL_UNSAFE');
      task.cancellation = { key, items, removed: [], lost: [] };
      store.transaction(() => {
        store.saveTask(task);
        store.saveRequest(key, { ...entry, taskId });
      });
    }
    const cancellation = task.cancellation;
    for (const item of items.filter((item) => cancellation.items.some((target) => target.id === item.id))) {
      try {
        await host.updateQueue({ sessionId: task.session_id, itemId: item.id, action: { kind: 'remove' } });
      } catch (error) {
        if (error?.code !== 'session/queue-item-not-found') throw nativeError(error);
      }
    }
    await controlState(host, task.session_id);
    const result = store.request(key)?.response?.data;
    if (result) return result;
    task = store.task(taskId);
    if (!task.cancellation) throw new ApiError('CANCEL_UNSAFE');
    // Preserve an unconfirmed intent across disconnects and recover from the
    // ordered inbox event rather than treating absence as successful removal.
    throw new ApiError('DSH_UNAVAILABLE');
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
    manual(enabled) { reportManual = enabled; },
    focus(sid) {
      return serialize(async () => {
        if (!desktop) throw new ApiError('CAPABILITY_UNAVAILABLE');
        const previous = store.binding();
        const target = sid && (await list()).some(row => row.sessionId === sid && !row.parentSessionId) ? sid : null;
        if (closed) throw new ApiError('DSH_UNAVAILABLE');
        if (previous.session_id !== target) {
          store.transaction(() => setBinding(target, previous));
          followers.reconcile();
        }
        return target;
      });
    },
    observeQuestion: (request) => followers.observe(request),
    async status() {
      try {
        const host = api();
        if (!canTrack(host) || typeof host.prompt !== 'function') return 'unavailable';
        await list(AbortSignal.timeout(2000));
        store.binding();
        return followers.degraded() || maintenanceFailed ? 'degraded' : 'ok';
      } catch { return 'unavailable'; }
    },
    async route({ method, path, sessionId, taskId, interactionId, query, body, key }) {
      const route = `${method} ${path}`;
      if (lab && route === 'GET /interactions') return lab.list();
      if (lab && route === 'POST /interactions/:id/response' && interactionId) {
        fields(body, ['kind', 'expected_binding_version', 'answers', 'decision']);
        requireInput(version(body.expected_binding_version));
        return idempotent(key, `${route}/${interactionId}`, body, async (keyId, entry) => {
          const data = await lab.respond(interactionId, body);
          if (closed) throw new ApiError('INTERACTION_UNAVAILABLE');
          store.transaction(() => store.saveRequest(keyId, { ...entry, response: { data } }));
          return data;
        });
      }
      switch (route) {
        case 'GET /capabilities': return capabilities();
        case 'GET /sync': {
          const caps = await capabilities();
          const visible = new Set((await list()).map((item) => item.sessionId));
          const binding = bindingView(store.binding());
          return { binding, binding_version: binding.binding_version, reporting_mode: store.reporting(),
            tasks: store.activeTasks().filter((task) => visibleTask(task) && visible.has(task.session_id)).map(taskView),
            event_cursor: store.cursor(), capabilities: caps };
        }
        case 'GET /workspaces': {
          const { items } = await readWorkspaces();
          return { items: items.map((item) => ({ workspace_id: item.workspaceId, title: item.title, updated_at: isoDate(item.updatedAt) })) };
        }
        case 'GET /sessions': {
          const limit = numberParam(query, 'limit', 20, 20);
          const filter = optionalParam(query, 'query');
          requireInput(filter === undefined || [...filter].length <= 16000);
          const workspaceId = optionalParam(query, 'workspace_id');
          const snapshot = await (workspaceId ? readWorkspaces() : readWorkspaces().catch(() => undefined));
          const membership = workspaceIds(snapshot);
          const selected = workspaceId ? new Set(workspace(snapshot, workspaceId).sessionIds) : undefined;
          const archived = new Set(selected ? snapshot.archivedSessionIds : []);
          const items = (await list()).filter((item) => !selected || (selected.has(item.sessionId) && !archived.has(item.sessionId)));
          const view = (item) => sessionView(item, store.binding().session_id, membership.get(item.sessionId));
          if (!filter) {
            return { items: items.slice(0, limit).map(view), has_more: items.length > limit };
          }
          const found = await search(filter);
          const visible = new Map(items.map((item) => [item.sessionId, item]));
          const matches = [...new Set(found.items.map((item) => item.sessionId))].flatMap((id) => visible.get(id) ?? []);
          return { items: matches.slice(0, limit).map(view), has_more: (!desktop && found.hasMore) || matches.length > limit };
        }
        case 'POST /sessions':
          if (desktop) requireInput(!!desktop.workspace && body?.workspace_id === desktop.workspace);
          fields(body, ['workspace_id', 'cwd', 'bind_after_create', 'expected_binding_version']);
          requireInput((body.cwd === undefined || (allowCwd && id(body.cwd) && isAbsolute(body.cwd) && body.workspace_id === undefined)) &&
            (body.workspace_id === undefined || id(body.workspace_id)) &&
            (body.bind_after_create === undefined || typeof body.bind_after_create === 'boolean') &&
            ((body.bind_after_create === false && body.expected_binding_version === undefined) || version(body.expected_binding_version)));
          return idempotent(key, route, body, (keyId, entry) => createSession(body, keyId, entry));
        case 'GET /sessions/:id': {
          const item = await session(sessionId);
          const membership = workspaceIds(await readWorkspaces().catch(() => undefined));
          return { ...sessionView(item, store.binding().session_id, membership.get(sessionId)), pending_input: followers.pending(sessionId) };
        }
        case 'POST /sessions/:id/handover-summary': {
          requireTracking(api());
          await session(sessionId);
          return summarize({ host: api(), sessionId, store, pending: followers.pending(sessionId) });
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
          requireInput(instruction(body.instruction) && version(body.expected_binding_version));
          return idempotent(key, route, body, (keyId, entry) => submit(body, keyId, entry));
        case 'POST /tasks/:id/guidance':
          fields(body, ['instruction', 'delivery', 'expected_binding_version']);
          requireInput(instruction(body.instruction) && ['steer', 'queue'].includes(body.delivery) && version(body.expected_binding_version));
          return idempotent(key, `${route}/${taskId}`, body, (keyId, entry) => guideTask(taskId, body, keyId, entry));
        case 'POST /tasks/:id/cancel':
          fields(body, ['reason', 'expected_binding_version']);
          requireInput((body.reason === undefined || instruction(body.reason)) && version(body.expected_binding_version));
          return idempotent(key, `${route}/${taskId}`, body, (keyId, entry) => cancelTask(taskId, body, keyId, entry));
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
      lab?.close();
      clearInterval(maintenance);
      followers.close();
      streams.close();
      store.close();
    },
  };
}
