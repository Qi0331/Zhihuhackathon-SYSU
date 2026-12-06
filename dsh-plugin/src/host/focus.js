import {
  FOCUS_POLL_ENDPOINT,
  FOCUS_POLL_PATH,
  FOCUS_REPORT_ENDPOINT,
  FOCUS_REPORT_PATH,
  FOCUS_RPC_CHANNEL,
} from './config.js';

/**
 * Coordinates desktop click-to-bind reports from the zero-UI headless client probe
 * and optional reverse view-sync commands (openSession) when voice binds/creates a session.
 *
 * Uses `connection.fetch.register` under `/api/qi-focus/*` so registration attaches
 * directly to `HostConnectionService.fetchRoutes` (avoiding Cordis shadow `defSite`
 * missing `webServer` on `@deepseek-ai/dsh-client-connection`) while retaining DSH's
 * full owner-cookie and Host/Origin admission checks.
 */
export function createFocusCoordinator({
  store,
  options,
  sse,
  sessionAuth,
  onFocusBound,
  pollTimeoutMs = 25000,
}) {
  let commandSeq = 0;
  let lastCommand = null;
  let lastReportedSessionId = null;
  let lastReportAt = null;
  let lastPollAt = null;
  const waiters = new Set();

  function wakeWaiters(command) {
    for (const waiter of [...waiters]) {
      waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(command);
    }
  }

  function requestOpenSession(sessionId) {
    if (!options.syncDesktopViewOnVoiceBind) return;
    if (typeof sessionId !== 'string' || !sessionId) return;
    commandSeq += 1;
    lastCommand = {
      seq: commandSeq,
      action: 'openSession',
      sessionId,
    };
    wakeWaiters(lastCommand);
  }

  function handleDesktopFocusReport(sessionId) {
    const normalized = typeof sessionId === 'string' && sessionId.trim().length > 0
      ? sessionId.trim()
      : null;
    lastReportedSessionId = normalized;
    lastReportAt = new Date().toISOString();

    if (!options.followDesktopClick) {
      const current = store.getBinding();
      return {
        applied: false,
        reason: 'disabled',
        sessionId: current.session_id,
        bindingVersion: current.binding_version,
      };
    }

    if (!normalized) {
      const current = store.getBinding();
      return {
        applied: false,
        reason: 'empty',
        sessionId: current.session_id,
        bindingVersion: current.binding_version,
      };
    }

    const result = store.bindSession(normalized);
    if (result.changed) {
      sessionAuth.onBindingChanged(result.previous_session_id, result.session_id);
      sse.publish({
        type: 'session.bound',
        session_id: result.session_id,
        task_id: null,
        level: null,
        notify: false,
        summary: '桌面端已切换当前主会话',
        is_current_binding_at_event: true,
        binding_version_at_event: result.binding_version,
      });
      onFocusBound?.(result.session_id, result.binding_version);
    }

    return {
      applied: result.changed,
      sessionId: result.session_id,
      bindingVersion: result.binding_version,
    };
  }

  function syncCurrentFocus(fallbackSessionId) {
    const target = lastReportedSessionId
      || (typeof fallbackSessionId === 'string' && fallbackSessionId.trim() ? fallbackSessionId.trim() : null);
    if (!target) {
      const current = store.getBinding();
      return {
        applied: false,
        sessionId: current.session_id,
        bindingVersion: current.binding_version,
      };
    }
    return handleDesktopFocusReport(target);
  }

  function waitForCommand(afterSeq, signal) {
    lastPollAt = new Date().toISOString();
    const knownSeq = Number.isSafeInteger(afterSeq) && afterSeq >= 0 ? afterSeq : 0;
    if (lastCommand && lastCommand.seq > knownSeq) {
      return Promise.resolve({ command: lastCommand, seq: commandSeq });
    }
    if (signal?.aborted) {
      return Promise.resolve({ command: null, seq: commandSeq });
    }
    return new Promise((resolve) => {
      const finish = (command) => {
        waiters.delete(waiter);
        clearTimeout(waiter.timer);
        signal?.removeEventListener('abort', onAbort);
        resolve({ command, seq: commandSeq });
      };
      const onAbort = () => finish(null);
      const waiter = {
        resolve: finish,
        timer: setTimeout(() => finish(null), pollTimeoutMs),
      };
      waiter.timer.unref?.();
      waiters.add(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function handleRpc(endpoint, payload, signal) {
    if (endpoint === 'report' || endpoint === FOCUS_REPORT_ENDPOINT) {
      const sessionId = payload && typeof payload === 'object' ? payload.sessionId : null;
      const value = handleDesktopFocusReport(sessionId);
      return { ok: true, value };
    }
    if (endpoint === 'poll' || endpoint === FOCUS_POLL_ENDPOINT) {
      const afterSeq = payload && typeof payload === 'object' ? payload.afterSeq : 0;
      const value = await waitForCommand(afterSeq, signal);
      return { ok: true, value };
    }
    return {
      ok: false,
      error: {
        code: 'qi-focus/unknown-endpoint',
        message: `Unknown focus endpoint: ${endpoint}`,
        details: {},
      },
    };
  }

  async function handleFetchEndpoint(endpoint, request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return new Response('body is not JSON', { status: 400 });
    }

    if (
      body
      && typeof body === 'object'
      && !Array.isArray(body)
      && body.type === 'client-request'
      && typeof body.rpcId === 'string'
    ) {
      const result = await handleRpc(endpoint, body.payload, request.signal);
      return Response.json({
        type: 'server-response',
        rpcId: body.rpcId,
        result,
      });
    }

    const result = await handleRpc(endpoint, body, request.signal);
    return Response.json(result);
  }

  function registerWithConnection(connection) {
    if (connection?.fetch && typeof connection.fetch.register === 'function') {
      const disposeReport = connection.fetch.register({
        path: FOCUS_REPORT_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: (request) => handleFetchEndpoint(FOCUS_REPORT_ENDPOINT, request),
      });
      const disposePoll = connection.fetch.register({
        path: FOCUS_POLL_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: (request) => handleFetchEndpoint(FOCUS_POLL_ENDPOINT, request),
      });
      return async () => {
        await Promise.allSettled([disposeReport?.(), disposePoll?.()]);
      };
    }
    if (connection?.rpc && typeof connection.rpc.handle === 'function') {
      return connection.rpc.handle(FOCUS_RPC_CHANNEL, handleRpc);
    }
    return () => {};
  }

  function getDiagnostics() {
    return {
      connected: waiters.size > 0 || lastReportAt !== null || lastPollAt !== null,
      active_pollers: waiters.size,
      last_desktop_session_id: lastReportedSessionId,
      last_report_at: lastReportAt,
      last_poll_at: lastPollAt,
    };
  }

  function dispose() {
    wakeWaiters(null);
  }

  return {
    handleDesktopFocusReport,
    syncCurrentFocus,
    requestOpenSession,
    handleRpc,
    handleFetchEndpoint,
    registerWithConnection,
    getLastReportedSessionId: () => lastReportedSessionId,
    getDiagnostics,
    dispose,
  };
}
