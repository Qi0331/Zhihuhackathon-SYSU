import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';

export const MAX_JSON_BODY_BYTES = 64 * 1024;
export const MAX_INSTRUCTION_CHARS = 16000;
export const MAX_SUMMARY_CHARS = 2000;

export const ALLOWED_ERROR_CODES = new Set([
  'INVALID_ARGUMENT',
  'AUTH_REQUIRED',
  'LOCAL_ONLY',
  'NO_BOUND_SESSION',
  'SESSION_NOT_FOUND',
  'TASK_NOT_FOUND',
  'BINDING_VERSION_CONFLICT',
  'TASK_NOT_IN_CURRENT_SESSION',
  'IDEMPOTENCY_CONFLICT',
  'TASK_TERMINAL',
  'STEER_UNSAFE',
  'CANCEL_UNSAFE',
  'CAPABILITY_UNAVAILABLE',
  'DSH_UNAVAILABLE',
  'INTERACTION_UNAVAILABLE',
  'INTERACTION_STALE',
  'INTERACTION_BUSY',
  'INTERACTION_NOT_FOUND',
  'INTERNAL_ERROR',
]);

export class PluginApiError extends Error {
  constructor(status, code, message, retryable = false) {
    super(message);
    this.name = 'PluginApiError';
    this.status = status;
    this.code = ALLOWED_ERROR_CODES.has(code) ? code : 'INTERNAL_ERROR';
    this.retryable = Boolean(retryable);
  }
}

export function isLoopbackAddress(address) {
  if (typeof address !== 'string' || address.length === 0) return false;
  if (address === '::1' || address === '127.0.0.1') return true;
  if (address.startsWith('::ffff:')) {
    const mapped = address.slice(7);
    return isIpv4Loopback(mapped);
  }
  return isIpv4Loopback(address);
}

function isIpv4Loopback(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  if (parts[0] !== '127') return false;
  return parts.every((seg) => /^\d{1,3}$/.test(seg) && Number(seg) <= 255);
}

function sha256Buffer(value) {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function verifyBearerToken(authorizationHeader, expectedToken) {
  if (!expectedToken || typeof authorizationHeader !== 'string') return false;
  const match = /^Bearer\s+([!-~]+)$/i.exec(authorizationHeader.trim());
  if (!match) return false;
  const provided = match[1];
  return timingSafeEqual(sha256Buffer(provided), sha256Buffer(expectedToken));
}

export function extractRequestId(req) {
  const raw = req.headers?.['x-request-id'];
  if (typeof raw === 'string' && raw.trim().length > 0 && raw.length <= 256) {
    return raw.trim();
  }
  return randomUUID();
}

export function extractIdempotencyKey(req) {
  const raw = req.headers?.['idempotency-key'];
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || trimmed.length > 256) {
    throw new PluginApiError(400, 'INVALID_ARGUMENT', '有副作用的请求必须提供有效的 Idempotency-Key（1 到 256 个字符）', false);
  }
  return trimmed;
}

export function assertLocalAndAuthorized(req, options) {
  const remoteAddress = req.socket?.remoteAddress;
  if (!isLoopbackAddress(remoteAddress)) {
    throw new PluginApiError(403, 'LOCAL_ONLY', '仅允许本机回环地址访问', false);
  }
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (url.searchParams.has('token') || url.searchParams.has('access_token')) {
    throw new PluginApiError(401, 'AUTH_REQUIRED', '禁止通过 URL 查询参数传递访问令牌', false);
  }
  const expectedToken = options.getApiToken();
  if (!expectedToken) {
    throw new PluginApiError(401, 'AUTH_REQUIRED', '插件尚未配置本机访问令牌', false);
  }
  if (!verifyBearerToken(req.headers?.authorization, expectedToken)) {
    throw new PluginApiError(401, 'AUTH_REQUIRED', '访问令牌缺失或无效', false);
  }
}

export async function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new PluginApiError(400, 'INVALID_ARGUMENT', '请求体超过 64 KiB 限制', false);
    }
    chunks.push(buf);
  }
  if (total === 0) return undefined;
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PluginApiError(400, 'INVALID_ARGUMENT', '请求体不是有效的 JSON', false);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new PluginApiError(400, 'INVALID_ARGUMENT', '请求体必须是 JSON 对象', false);
  }
  return parsed;
}

export function canonicalJsonHash(value) {
  const normalize = (node) => {
    if (Array.isArray(node)) return node.map(normalize);
    if (node && typeof node === 'object') {
      const sorted = {};
      for (const key of Object.keys(node).sort()) {
        if (node[key] !== undefined) sorted[key] = normalize(node[key]);
      }
      return sorted;
    }
    return node;
  };
  return createHash('sha256')
    .update(JSON.stringify(normalize(value === undefined ? null : value)), 'utf8')
    .digest('hex');
}

export function truncateUnicode(text, maxChars = MAX_SUMMARY_CHARS) {
  if (typeof text !== 'string') return '';
  const trimmed = text.trim();
  const chars = Array.from(trimmed);
  if (chars.length <= maxChars) return trimmed;
  return chars.slice(0, Math.max(0, maxChars - 1)).join('') + '…';
}

export function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

export function sendSuccess(res, status, requestId, data) {
  sendJson(res, status, {
    request_id: requestId,
    data,
  });
}

export function sendError(res, status, requestId, code, message, retryable = false) {
  const safeCode = ALLOWED_ERROR_CODES.has(code) ? code : 'INTERNAL_ERROR';
  sendJson(res, status, {
    request_id: requestId,
    error: {
      code: safeCode,
      message: truncateUnicode(String(message || '请求处理失败'), 500),
      retryable: Boolean(retryable),
    },
  });
}
