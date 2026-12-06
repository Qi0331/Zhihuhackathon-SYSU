import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createQiCommandDefinition } from '../src/host/commands.js';
import { API_PREFIX, createRuntimeOptions } from '../src/host/config.js';
import { createFocusCoordinator } from '../src/host/focus.js';
import { createApiHandler } from '../src/host/routes.js';
import { createSessionAuthBoundary } from '../src/host/session-auth.js';
import { createSseHub } from '../src/host/sse.js';
import { openPluginStore } from '../src/host/store.js';
import { createTaskTracker } from '../src/host/task-tracker.js';

/**
 * In-process Node HTTP handler <-> Web Fetch bridge (supports streaming SSE & AbortSignal,
 * requires no TCP socket binding so tests run cleanly in any restricted environment).
 */
export function createInProcessFetch(handler, { remoteAddress = '127.0.0.1' } = {}) {
  return async function inProcessFetch(input, init = {}) {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const method = (init.method || 'GET').toUpperCase();
    const rawHeaders = init.headers || {};
    const headers = {};
    if (rawHeaders instanceof Headers) {
      for (const [k, v] of rawHeaders.entries()) headers[k.toLowerCase()] = v;
    } else {
      for (const [k, v] of Object.entries(rawHeaders)) {
        if (v !== undefined && v !== null) headers[k.toLowerCase()] = String(v);
      }
    }

    const bodyBytes = init.body === undefined || init.body === null
      ? Buffer.alloc(0)
      : Buffer.isBuffer(init.body)
        ? init.body
        : Buffer.from(String(init.body), 'utf8');

    const req = Readable.from(bodyBytes.length > 0 ? [bodyBytes] : []);
    req.method = method;
    req.url = `${url.pathname}${url.search}`;
    req.headers = headers;
    req.socket = { remoteAddress };

    let status = 200;
    let resHeaders = {};
    let headersResolved = false;
    let resolveResponse;
    const responsePromise = new Promise((resolve) => { resolveResponse = resolve; });

    let streamController;
    let streamClosed = false;
    const closeStream = () => {
      if (streamClosed) return;
      streamClosed = true;
      try { streamController?.close(); } catch {}
    };

    const bodyStream = new ReadableStream({
      start(controller) {
        streamController = controller;
      },
      cancel() {
        streamClosed = true;
        res.destroyed = true;
        req.emit('close');
        res.emit('close');
      },
    });

    const res = new EventEmitter();
    res.writableEnded = false;
    res.destroyed = false;
    res.writeHead = (code, hdrs = {}) => {
      status = code;
      resHeaders = { ...resHeaders, ...hdrs };
      if (!headersResolved) {
        headersResolved = true;
        resolveResponse(new Response(bodyStream, { status, headers: resHeaders }));
      }
      return res;
    };
    res.flushHeaders = () => {
      if (!headersResolved) {
        headersResolved = true;
        resolveResponse(new Response(bodyStream, { status, headers: resHeaders }));
      }
    };
    res.write = (chunk) => {
      if (!headersResolved) res.flushHeaders();
      if (streamClosed || res.destroyed) return false;
      const bytes = Buffer.isBuffer(chunk) ? new Uint8Array(chunk) : new TextEncoder().encode(String(chunk));
      try {
        streamController.enqueue(bytes);
      } catch {
        return false;
      }
      return true;
    };
    res.end = (chunk) => {
      if (chunk !== undefined) res.write(chunk);
      if (!headersResolved) res.flushHeaders();
      res.writableEnded = true;
      closeStream();
      res.emit('close');
      return res;
    };

    if (init.signal) {
      const onAbort = () => {
        res.destroyed = true;
        closeStream();
        req.emit('close');
        res.emit('close');
      };
      if (init.signal.aborted) {
        onAbort();
        throw init.signal.reason || new DOMException('Aborted', 'AbortError');
      }
      init.signal.addEventListener('abort', onAbort, { once: true });
    }

    void Promise.resolve(handler(req, res)).catch(() => {
      if (!res.writableEnded) {
        res.writeHead(500);
        res.end();
      }
    });

    return responsePromise;
  };
}

export function createMockDshEnv() {
  const listeners = new Map();
  const sessions = new Map();
  const histories = new Map();
  const states = new Map();
  const promptCalls = [];
  const cancelCalls = [];
  const updateQueueCalls = [];
  let seqCounter = 0;

  function addSession(id, {
    title,
    running = false,
    agentAvailable = true,
    blank = false,
    origin,
    cwd = '/private/secret/project',
    updatedAt = Date.now(),
    history = [],
    queue = [],
    pendingInput = [],
  } = {}) {
    sessions.set(id, {
      sessionId: id,
      updatedAt,
      running,
      agentAvailable,
      blank,
      cwd,
      ...(origin ? { origin } : {}),
      ...(title ? { projections: { kind: 'sequenced', asOfSeq: history.length, values: { title: { title } } } } : {}),
    });
    histories.set(id, [...history]);
    states.set(id, {
      cursor: history.length,
      active: agentAvailable,
      running,
      queue: [...queue],
      pendingInput: [...pendingInput],
    });
  }

  function emit(eventName, ...args) {
    const list = listeners.get(eventName) || [];
    for (const fn of [...list]) {
      fn(...args);
    }
  }

  function appendSessionEvent(sessionId, type, data) {
    seqCounter += 1;
    const ev = { type, seq: seqCounter, time: Date.now(), data };
    const hist = histories.get(sessionId);
    if (hist) hist.push({ type: 'event', event: ev });
    const st = states.get(sessionId);
    if (st) st.cursor = seqCounter;
    emit('session/event', { id: sessionId }, ev);
    return ev;
  }

  const ctx = {
    on(eventName, fn) {
      const list = listeners.get(eventName) || [];
      list.push(fn);
      listeners.set(eventName, list);
      return () => {
        const current = listeners.get(eventName) || [];
        const idx = current.indexOf(fn);
        if (idx >= 0) current.splice(idx, 1);
      };
    },
  };

  let createdCounter = 0;
  const sessionController = {
    async list(_req, signal) {
      signal?.throwIfAborted?.();
      return { items: [...sessions.values()] };
    },
    async search({ query }, signal) {
      signal?.throwIfAborted?.();
      const lower = String(query || '').toLowerCase();
      const hits = [];
      for (const [id, s] of sessions.entries()) {
        const title = s.projections?.values?.title?.title || '';
        const hist = histories.get(id) || [];
        const hay = `${title} ${JSON.stringify(hist)}`.toLowerCase();
        if (hay.includes(lower)) {
          hits.push({ sessionId: id, snippet: title || query });
        }
      }
      return { items: hits, hasMore: false };
    },
    async create({ workspaceId, cwd }) {
      if (workspaceId === 'missing-ws') {
        const err = new Error('workspace not found');
        err.code = 'workspace/not-found';
        throw err;
      }
      createdCounter += 1;
      const id = `dsh-created-${createdCounter}`;
      addSession(id, { blank: true, cwd: cwd || `/ws/${workspaceId || 'default'}` });
      return { sessionId: id };
    },
    async prompt(req, signal) {
      signal?.throwIfAborted?.();
      promptCalls.push(req);
      if (!sessions.has(req.sessionId)) {
        const err = new Error('not found');
        err.code = 'session/not-found';
        throw err;
      }
      const st = states.get(req.sessionId);
      if (req.mode === 'queue') {
        const itemId = `msg-${promptCalls.length}`;
        st.queue.push({
          id: itemId,
          placement: 'queued',
          rpcId: req.requestId,
          content: req.content,
        });
        emit('agent/inbox/inserted', {
          agent: { id: req.sessionId },
          message: { id: itemId, source: { kind: 'user', rpcId: req.requestId }, content: req.content },
        });
      }
      return { accepted: true };
    },
    async state({ sessionId }, signal) {
      signal?.throwIfAborted?.();
      const st = states.get(sessionId);
      if (!st) {
        const err = new Error('not found');
        err.code = 'session/not-found';
        throw err;
      }
      return {
        ...st,
        queue: st.queue ? [...st.queue] : null,
        pendingInput: [...st.pendingInput],
      };
    },
    async updateQueue(req) {
      updateQueueCalls.push(req);
      const st = states.get(req.sessionId);
      if (!st) {
        const err = new Error('not found');
        err.code = 'session/queue-item-not-found';
        throw err;
      }
      const idx = st.queue.findIndex((item) => item.id === req.itemId);
      if (idx < 0) {
        const err = new Error('not found');
        err.code = 'session/queue-item-not-found';
        throw err;
      }
      const [removed] = st.queue.splice(idx, 1);
      emit('agent/inbox/discarded', {
        agent: { id: req.sessionId },
        message: { id: removed.id, source: { kind: 'user', rpcId: removed.rpcId } },
      });
      return { accepted: true };
    },
    async cancel(req) {
      cancelCalls.push(req);
      return { accepted: true };
    },
    async events({ address }) {
      const id = address.sessionId;
      if (!sessions.has(id)) {
        const err = new Error('not found');
        err.code = 'session/not-found';
        throw err;
      }
      const recs = histories.get(id) || [];
      return {
        cursor: states.get(id)?.cursor ?? recs.length,
        records: [...recs],
        hasMore: false,
      };
    },
  };

  return {
    ctx,
    sessionController,
    sessions,
    states,
    histories,
    promptCalls,
    cancelCalls,
    updateQueueCalls,
    addSession,
    emit,
    appendSessionEvent,
  };
}

export async function startTestServer({
  token = 'qi-test-token-123456',
  config = {},
  heartbeatIntervalMs = 200,
  l1ThrottleMs = 0,
  persistDir,
  interactions,
} = {}) {
  const dir = persistDir || mkdtempSync(join(tmpdir(), 'qi-dsh-test-'));
  const ownDir = !persistDir;
  const mock = createMockDshEnv();

  const rawConfig = {
    apiToken: token,
    dataDir: dir,
    heartbeatIntervalMs,
    l1ThrottleMs,
    ...config,
  };

  const store = openPluginStore(join(dir, 'state.sqlite'), {
    defaultReportingMode: rawConfig.defaultReportingMode || 'brief',
  });
  const options = createRuntimeOptions(rawConfig, store, { MOSS_API_KEY: 'moss-secret-other' });
  const sse = createSseHub(store, options);
  const sessionAuth = createSessionAuthBoundary();
  const taskTracker = createTaskTracker({
    sessionController: mock.sessionController,
    agents: { get: (id) => (mock.sessions.has(id) ? { id } : undefined) },
    store,
    options,
    sse,
  });
  const disposeListeners = taskTracker.attachListeners(mock.ctx);
  const focus = createFocusCoordinator({
    store,
    options,
    sse,
    sessionAuth,
    pollTimeoutMs: 400,
  });

  const handler = createApiHandler({
    interactions,
    sessionController: mock.sessionController,
    store,
    options,
    sse,
    taskTracker,
    focus,
    sessionAuth,
  });

  const origin = 'http://127.0.0.1:3080';
  const transport = createInProcessFetch(handler, { remoteAddress: '127.0.0.1' });

  const qiCommand = createQiCommandDefinition({
    store,
    options,
    sse,
    sessionAuth,
    focus,
    getOrigin: () => origin,
  });

  async function api(method, path, { body, headers = {}, tokenOverride } = {}) {
    const reqId = headers['X-Request-ID'] || `req-${Math.random().toString(36).slice(2, 10)}`;
    const finalHeaders = {
      'X-Request-ID': reqId,
      ...(['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase())
        ? { 'Idempotency-Key': `test-${randomUUID()}` }
        : {}),
      ...(tokenOverride !== null ? { Authorization: `Bearer ${tokenOverride ?? token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    };
    const res = await transport(`${origin}${API_PREFIX}${path}`, {
      method,
      headers: finalHeaders,
      body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    });
    const json = await res.json();
    return { status: res.status, json, requestId: reqId };
  }

  async function close() {
    disposeListeners();
    focus.dispose();
    sse.dispose();
    store.close();
    if (ownDir) rmSync(dir, { recursive: true, force: true });
  }

  return {
    dir,
    origin,
    token,
    mock,
    store,
    options,
    sse,
    taskTracker,
    focus,
    sessionAuth,
    qiCommand,
    handler,
    transport,
    api,
    close,
  };
}
