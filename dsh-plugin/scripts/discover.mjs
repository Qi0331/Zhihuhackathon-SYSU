import { existsSync, readFileSync, realpathSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = resolve(HERE, '..');
export const REPO_ROOT = resolve(PLUGIN_ROOT, '..');
export const GATEWAY_ROOT = resolve(REPO_ROOT, 'local-gateway');

export function resolveDshHome(env = process.env) {
  const configured = env.DSH_HOME?.trim();
  if (!configured) return join(homedir(), '.dsh');
  if (configured === '~') return homedir();
  if (configured.startsWith('~/') || configured.startsWith('~\\')) {
    return join(homedir(), configured.slice(2));
  }
  return resolve(configured);
}

export function resolvePluginDataDir(env = process.env) {
  return join(resolveDshHome(env), 'qi-dsh-plugin');
}

export function parseEnvFile(filePath) {
  const result = {};
  if (!existsSync(filePath)) return result;
  const lines = readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function resolveLocalToken(env = process.env, gatewayEnv = {}) {
  const candidates = [
    env.QI_DSH_API_TOKEN?.trim(),
    gatewayEnv.QI_DSH_API_TOKEN?.trim(),
  ];
  const tokenFile = join(resolvePluginDataDir(env), 'token');
  if (existsSync(tokenFile)) {
    try {
      candidates.push(readFileSync(tokenFile, 'utf8').trim());
    } catch {
      // Ignore unreadable token file.
    }
  }
  for (const token of candidates) {
    if (token && !/[^!-~]/.test(token)) return token;
  }
  return null;
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function readRuntimeDiscovery(env = process.env) {
  const runtimePath = join(resolvePluginDataDir(env), 'runtime.json');
  if (!existsSync(runtimePath)) {
    return { found: false, runtimePath, reason: 'missing' };
  }
  let data;
  try {
    data = JSON.parse(readFileSync(runtimePath, 'utf8'));
  } catch {
    return { found: false, runtimePath, reason: 'invalid_json' };
  }
  if (!data || typeof data.origin !== 'string' || !/^https?:\/\/(?:127(?:\.\d{1,3}){3}|\[::1\]):\d+$/.test(data.origin)) {
    return { found: false, runtimePath, reason: 'invalid_origin' };
  }
  const alive = data.pid === undefined ? true : isPidAlive(Number(data.pid));
  return {
    found: true,
    alive,
    runtimePath,
    origin: data.origin,
    apiBase: data.api_base || `${data.origin}/api/qi/v1/dsh`,
    syncCursorField: data.sync_cursor_field || 'latest_event_id',
    pid: data.pid ?? null,
    startedAt: data.started_at ?? null,
  };
}

export async function probeHealth(origin, token, timeoutMs = 3000) {
  const reqId = `probe-${Date.now().toString(36)}`;
  try {
    const res = await fetch(`${origin}/api/qi/v1/dsh/health`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Request-ID': reqId,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return {
      reachable: true,
      ok: res.ok && json?.request_id === reqId && json?.data?.status === 'ok',
      status: res.status,
      json,
    };
  } catch (error) {
    return {
      reachable: false,
      ok: false,
      status: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Discover the currently running DSH Desktop / Web host via runtime.json and verify /health.
 */
export async function discoverLiveDsh({
  env = process.env,
  gatewayEnv = {},
  waitMs = 0,
  pollMs = 400,
} = {}) {
  const token = resolveLocalToken(env, gatewayEnv);
  if (!token) {
    throw new Error(
      `未找到 QI_DSH_API_TOKEN。请先配置 ${join(resolvePluginDataDir(env), 'token')} 或环境变量 QI_DSH_API_TOKEN。`,
    );
  }

  const deadline = Date.now() + Math.max(0, waitMs);
  let lastError = '未发现正在运行的 DeepSeek Harness 实例';

  while (true) {
    const info = readRuntimeDiscovery(env);
    if (info.found) {
      if (!info.alive) {
        lastError = `发现过期的 runtime.json（pid=${info.pid} 已退出），请确认 DeepSeek Harness.app 已启动`;
      } else {
        const probe = await probeHealth(info.origin, token);
        if (probe.ok) {
          return { ...info, token, health: probe.json.data };
        }
        if (probe.reachable && probe.status === 401) {
          throw new Error(
            `已连接到 ${info.origin}，但访问令牌校验失败（401 AUTH_REQUIRED）。请确认 local-gateway 与 ~/.dsh/qi-dsh-plugin/token 的令牌一致。`,
          );
        }
        lastError = `无法通过健康检查（${info.origin}，status=${probe.status}${probe.error ? `, ${probe.error}` : ''}）`;
      }
    } else {
      lastError = `未找到 ${info.runtimePath}（${info.reason}），请先启动已安装 qi-dsh-plugin 的 DeepSeek Harness.app`;
    }

    if (Date.now() >= deadline) {
      throw new Error(lastError);
    }
    await sleep(pollMs);
  }
}

/**
 * Update only DSH connection fields inside local-gateway/.env without altering MOSS_API_KEY or comments.
 */
export function syncGatewayEnvFile(envPath, updates) {
  const existingLines = existsSync(envPath)
    ? readFileSync(envPath, 'utf8').split(/\r?\n/)
    : [];
  const remaining = new Map(Object.entries(updates).filter(([, v]) => v !== undefined && v !== null));
  const nextLines = existingLines.map((line) => {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (match && remaining.has(match[1])) {
      const key = match[1];
      const val = remaining.get(key);
      remaining.delete(key);
      return `${key}=${val}`;
    }
    return line;
  });
  for (const [key, val] of remaining.entries()) {
    nextLines.push(`${key}=${val}`);
  }
  const output = nextLines.join('\n').replace(/\n*$/, '\n');
  writeFileSync(envPath, output, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(envPath, 0o600);
  } catch {
    // Ignore on non-POSIX filesystems.
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const args = new Set(process.argv.slice(2));
  const gatewayEnvPath = join(GATEWAY_ROOT, '.env');
  const gatewayEnv = parseEnvFile(gatewayEnvPath);
  const waitMs = args.has('--wait') ? 30000 : 0;

  try {
    const live = await discoverLiveDsh({ gatewayEnv, waitMs });
    if (args.has('--sync-env')) {
      syncGatewayEnvFile(gatewayEnvPath, {
        QI_DSH_ORIGIN: live.origin,
        QI_SYNC_CURSOR_FIELD: live.syncCursorField,
        ...(gatewayEnv.QI_DSH_API_TOKEN ? {} : { QI_DSH_API_TOKEN: live.token }),
      });
    }
    // Never print the token to stdout.
    console.log(JSON.stringify({
      origin: live.origin,
      api_base: live.apiBase,
      sync_cursor_field: live.syncCursorField,
      pid: live.pid,
      health: live.health,
      synced_env: args.has('--sync-env'),
    }, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
