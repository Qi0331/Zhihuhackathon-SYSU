// DSH lifecycle and local-request authentication adapted from dsh-moss-live 7b105402.
// See LICENSE.dsh-moss-live for copyright and permission terms.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import metadata from './package.json' with { type: 'json' };
import {
  basePath, controllerMethods, environmentPaths, healthPath, isLoopback,
  loadToken, loopbackOrigin, prepareStorage, storageAccessible,
} from './lib/environment.mjs';

export const name = metadata.name;
export const inject = ['webServer'];

const forwarded = ['forwarded', 'x-forwarded-for', 'x-real-ip'];
const digest = (value) => createHash('sha256').update(value).digest();

export function apply(ctx) {
  const paths = environmentPaths();
  let tokenDigest;
  let storageReady = false;
  try {
    prepareStorage(paths);
    storageReady = true;
    tokenDigest = digest(loadToken(paths.tokenFile, { create: true }).token);
  } catch {
    // An explicitly configured credential can still authenticate a diagnostic
    // request when storage cannot be initialized.
    try { tokenDigest = digest(loadToken(paths.tokenFile).token); } catch { /* fail closed */ }
    ctx.logger?.warn('小七 DSH 插件配置不可用，请运行 doctor 检查。');
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: basePath,
    auth: 'anonymous',
    async handler(req, res) {
      const incomingId = req.headers['x-request-id'];
      const requestId = typeof incomingId === 'string' && /^[ -~]{1,128}$/.test(incomingId)
        ? incomingId : randomUUID();
      function send(status, body) {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ request_id: requestId, ...body }));
      }
      function fail(status, code, message, retryable = false) {
        send(status, { error: { code, message, retryable } });
      }

      try {
        if (!loopbackOrigin(ctx.webServer.getOrigin()) || !isLoopback(req.socket.remoteAddress) ||
            forwarded.some((name) => Object.hasOwn(req.headers, name))) {
          return fail(403, 'LOCAL_ONLY', '小七接口仅接受本机直连请求');
        }
        const header = req.headers.authorization;
        const token = typeof header === 'string' && /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(header)?.[1];
        if (!token || !tokenDigest || !timingSafeEqual(digest(token), tokenDigest)) {
          return fail(401, 'AUTH_REQUIRED', '小七接口需要有效的本机 Token');
        }
        if (req.method !== 'GET' || req.url?.split('?', 1)[0] !== healthPath) {
          return fail(400, 'INVALID_ARGUMENT', '当前插件仅提供 GET /health');
        }

        let status = 'unavailable';
        try {
          storageAccessible(paths.dataDir);
          // The health route must still mount while Session Controller is inactive.
          const controller = ctx.get('sessionController');
          if (storageReady && controllerMethods.every((method) => typeof controller?.[method] === 'function')) {
            const sessions = await controller.list({}, AbortSignal.timeout(2000));
            if (Array.isArray(sessions?.items)) status = 'ok';
          }
        } catch {
          // Keep the health response available for authenticated diagnostics.
        }
        send(200, { data: { status, plugin_version: metadata.version, api_version: '1.0' } });
      } catch {
        if (!res.headersSent) fail(500, 'INTERNAL_ERROR', '小七插件健康检查失败', true);
        else res.destroy();
      }
    },
  }));
}
