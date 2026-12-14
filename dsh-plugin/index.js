// DSH lifecycle and local-request authentication adapted from dsh-moss-live 7b105402.
// See LICENSE.dsh-moss-live for copyright and permission terms.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import metadata from './package.json' with { type: 'json' };
import {
  basePath, environmentPaths, healthPath, isLoopback,
  loadToken, loopbackOrigin, prepareStorage, storageAccessible,
} from './lib/environment.mjs';
import { ApiError, requireInput } from './lib/protocol.mjs';
import { openStore } from './lib/store.mjs';
import { createService } from './lib/service.mjs';
import { interactionLab } from './lib/interaction-lab.mjs';
import { observeQuestion } from './lib/followers.mjs';
import { flashSummary } from './lib/flash.mjs';
import { createKnowledgeMemoryClient, createKnowledgeMemoryTools } from './lib/knowledge-memory.mjs';

import { connectDesktop, desktopOptions } from './lib/desktop.mjs';

export const name = metadata.name;
export const inject = ['webServer'];

const forwarded = ['forwarded', 'x-forwarded-for', 'x-real-ip'];
const digest = (value) => createHash('sha256').update(value).digest();
const bodyRoutes = new Set(['PUT /binding', 'POST /binding/unbind', 'POST /sessions', 'POST /tasks',
  'POST /tasks/:id/guidance', 'POST /tasks/:id/cancel', 'PUT /reporting-mode', 'POST /interactions/:id/response']);

function requestRoute(raw) {
  requireInput(typeof raw === 'string' && (raw === basePath || raw.startsWith(`${basePath}/`)));
  const url = new URL(raw, 'http://127.0.0.1');
  requireInput(url.pathname.startsWith(`${basePath}/`));
  const relative = url.pathname.slice(basePath.length);
  const interaction = /^\/interactions\/([a-f0-9-]{36})\/response$/.exec(relative);
  if (interaction) return { path: '/interactions/:id/response', interactionId: interaction[1] };
  const match = /^\/(sessions|tasks)\/([^/]+)(\/(?:handover-summary|guidance|cancel))?$/.exec(relative);
  if (!match) return { path: relative, query: url.searchParams };
  let id;
  try { id = decodeURIComponent(match[2]); } catch { throw new ApiError('INVALID_ARGUMENT'); }
  requireInput(id.length > 0);
  return { path: `/${match[1]}/:id${match[3] ?? ''}`, query: url.searchParams,
    ...(match[1] === 'sessions' ? { sessionId: id } : { taskId: id }) };
}

async function jsonBody(req) {
  const maxBytes = 64 * 1024;
  requireInput(typeof req.headers['content-type'] === 'string' &&
    req.headers['content-type'].split(';')[0].trim().toLowerCase() === 'application/json');
  requireInput(Number(req.headers['content-length'] ?? 0) <= maxBytes);
  const chunks = [];
  let size = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    size += part.length;
    requireInput(size <= maxBytes);
    chunks.push(part);
  }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new ApiError('INVALID_ARGUMENT'); }
}

export function apply(ctx) {
  const desktop = desktopOptions();
  let focus;
  const paths = desktop ?? environmentPaths();
  let tokenDigest;
  let service;
  let store;
  let knowledgeTools;
  try {
    prepareStorage(paths);
    const { token } = loadToken(paths.tokenFile, { create: true, env: desktop ? {} : process.env });
    tokenDigest = digest(token);
    store = openStore(paths.dataDir);
    const warn = (message) => ctx.logger?.warn(message);
    const client = !desktop && createKnowledgeMemoryClient(process.env.QI_DSH_KNOWLEDGE_MEMORY, { controlToken: token, warn });
    knowledgeTools = desktop ? undefined : createKnowledgeMemoryTools({ client, binding: store.binding, agents: () => ctx.get('agents'), warn });
    const summarize = process.env.QI_DSH_FLASH_SUMMARY === '1'
      ? flashSummary(request => ctx.get('llm').stream(request), {
        observe: ({ decision, ms }) => {
          if (process.env.QI_DSH_FLASH_DIAGNOSTICS === '1') console.info('Qi Flash ' + decision + ' ' + ms + 'ms');
        },
      }) : undefined;
    service = createService({ store, controller: () => ctx.get('sessionController'),
      desktop, lab: desktop ? undefined : interactionLab(ctx, store),
      workspaceController: () => ctx.get('workspaceController'), allowCwd: process.env.QI_DSH_ALLOW_CWD === '1',
      onBindingChange: desktop ? () => focus?.open() : knowledgeTools?.reconcile,
      followerOptions: { experience: knowledgeTools, summarize } });
  } catch {
    knowledgeTools?.close();
    knowledgeTools = undefined;
    store?.close();
    // An explicitly configured credential can still authenticate a diagnostic
    // request when storage cannot be initialized.
    try { tokenDigest = digest(loadToken(paths.tokenFile, { env: desktop ? {} : process.env }).token); } catch { /* fail closed */ }
    ctx.logger?.warn('小七 DSH 插件配置不可用，请运行 doctor 检查。');
  }

  async function handler(req, res) {
    const incomingId = req.headers['x-request-id'];
    const requestId = typeof incomingId === 'string' && /^[ -~]{1,128}$/.test(incomingId) ? incomingId : randomUUID();
    function send(status, body) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ request_id: requestId, ...body }));
    }
    try {
      if (!loopbackOrigin(ctx.webServer.getOrigin()) || !isLoopback(req.socket.remoteAddress) ||
          forwarded.some((name) => Object.hasOwn(req.headers, name))) {
        throw new ApiError('LOCAL_ONLY');
      }
      const header = req.headers.authorization;
      const token = typeof header === 'string' && /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(header)?.[1];
      if (!token || !tokenDigest || !timingSafeEqual(digest(token), tokenDigest)) throw new ApiError('AUTH_REQUIRED');
      if (req.method === 'GET' && req.url?.split('?', 1)[0] === healthPath) {
        let status = 'unavailable';
        try {
          storageAccessible(paths.dataDir);
          if (service) status = await service.status();
        } catch { /* keep diagnostics available */ }
        send(200, { data: { status, plugin_version: metadata.version, api_version: '1.0' } });
        return;
      }
      if (!service) throw new ApiError('DSH_UNAVAILABLE');
      const route = requestRoute(req.url);
      if (req.method === 'GET' && route.path === '/events') {
        service.streams.open(res, req.headers['last-event-id']);
        return;
      }
      const body = bodyRoutes.has(`${req.method} ${route.path}`) ? await jsonBody(req) : undefined;
      const data = await service.route({ ...route, method: req.method, body, key: req.headers['idempotency-key'] });
      if (desktop && route.path === '/sync') data.desktop_focused = focus?.focused() === true;
      send(200, { data });
    } catch (error) {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      if (req.readable && !req.readableEnded) {
        res.setHeader('Connection', 'close');
        req.resume();
      }
      const fault = error instanceof ApiError ? error : new ApiError('INTERNAL_ERROR');
      send(fault.status, { error: fault.detail });
    }
  }

  ctx.effect(() => {
    const cleanups = [];
    function dispose() {
      try {
        knowledgeTools?.close();
        while (cleanups.length) {
          try { cleanups.pop()?.(); }
          catch { ctx.logger?.warn('小七 DSH 插件的宿主监听撤销失败。'); }
        }
      } finally { service?.close(); }
    }
    try {
      cleanups.push(ctx.webServer.register({ kind: 'prefix', path: basePath, auth: 'anonymous', handler }));
      if (desktop && service) {
        focus = connectDesktop(ctx, desktop, service, store);
        cleanups.push(() => focus.close());
      }
      if (service) cleanups.push(ctx.on?.('user-questions/request', (request, next) =>
        observeQuestion(request, next, service.observeQuestion), { global: true, prepend: true }));
      if (knowledgeTools) {
        cleanups.push(ctx.on('agent/created', knowledgeTools.agentCreated, { global: true }));
        cleanups.push(ctx.on('agent/disposed', knowledgeTools.agentDisposed, { global: true }));
        knowledgeTools.reconcile();
      }
      return dispose;
    } catch (error) {
      dispose();
      throw error;
    }
  });
}
