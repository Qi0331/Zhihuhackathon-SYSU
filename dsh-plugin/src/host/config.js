import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const PLUGIN_VERSION = '0.1.0';
export const API_VERSION = '1.0';
export const API_PREFIX = '/api/qi/v1/dsh';
export const FOCUS_RPC_CHANNEL = '/api';
export const FOCUS_REPORT_ENDPOINT = 'qi-focus/report';
export const FOCUS_POLL_ENDPOINT = 'qi-focus/poll';
export const FOCUS_REPORT_PATH = '/api/qi-focus/report';
export const FOCUS_POLL_PATH = '/api/qi-focus/poll';
export const SYNC_CURSOR_FIELD = 'latest_event_id';

export const DEFAULT_OPTIONS = Object.freeze({
  followDesktopClick: true,
  syncDesktopViewOnVoiceBind: true,
  reportManualTurns: true,
  defaultReportingMode: 'brief',
  eventRetentionHours: 24,
  eventMinCapacity: 10000,
  heartbeatIntervalMs: 15000,
  l1ThrottleMs: 3000,
});

function expandHome(inputPath) {
  if (!inputPath) return inputPath;
  if (inputPath === '~') return homedir();
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return join(homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export function resolveDshHome(env = process.env) {
  const configured = env.DSH_HOME?.trim();
  if (configured) return resolve(expandHome(configured));
  return join(homedir(), '.dsh');
}

export function resolveDataDir(explicitDataDir, env = process.env) {
  const configured = typeof explicitDataDir === 'string' ? explicitDataDir.trim() : '';
  if (configured) return resolve(expandHome(configured));
  return join(resolveDshHome(env), 'qi-dsh-plugin');
}

function readVolatile(value) {
  if (value && typeof value === 'object' && typeof value.get === 'function') {
    return value.get();
  }
  return value;
}

function isValidToken(token, mossKey) {
  if (typeof token !== 'string' || token.length === 0) return false;
  if (/[^!-~]/.test(token)) return false;
  if (mossKey && token === mossKey) return false;
  return true;
}

/**
 * Resolve the independent QI_DSH_API_TOKEN without ever logging or exposing it.
 * Priority: plugin config -> process.env.QI_DSH_API_TOKEN -> <dataDir>/token.
 */
export function resolveApiToken(rawConfig, dataDir, env = process.env) {
  const mossKey = env.MOSS_API_KEY?.trim() || '';
  const fromConfig = readVolatile(rawConfig?.apiToken);
  if (typeof fromConfig === 'string' && fromConfig.trim().length > 0) {
    const candidate = fromConfig.trim();
    return isValidToken(candidate, mossKey) ? candidate : null;
  }
  const fromEnv = env.QI_DSH_API_TOKEN?.trim();
  if (fromEnv) {
    return isValidToken(fromEnv, mossKey) ? fromEnv : null;
  }
  if (dataDir) {
    const tokenPath = join(dataDir, 'token');
    if (existsSync(tokenPath)) {
      try {
        const fromFile = readFileSync(tokenPath, 'utf8').trim();
        if (fromFile) return isValidToken(fromFile, mossKey) ? fromFile : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function createRuntimeOptions(rawConfig, store, env = process.env) {
  const dataDir = resolveDataDir(readVolatile(rawConfig?.dataDir), env);

  function readBool(key, fallback) {
    const overrides = store.getRuntimeOverrides();
    if (typeof overrides[key] === 'boolean') return overrides[key];
    const fromConfig = readVolatile(rawConfig?.[key]);
    if (typeof fromConfig === 'boolean') return fromConfig;
    return fallback;
  }

  function readPositiveInt(key, fallback, min) {
    const fromConfig = readVolatile(rawConfig?.[key]);
    if (typeof fromConfig === 'number' && Number.isSafeInteger(fromConfig) && fromConfig >= min) {
      return fromConfig;
    }
    return fallback;
  }

  return {
    get dataDir() {
      return dataDir;
    },
    getApiToken() {
      return resolveApiToken(rawConfig, dataDir, env);
    },
    get followDesktopClick() {
      return readBool('followDesktopClick', DEFAULT_OPTIONS.followDesktopClick);
    },
    get syncDesktopViewOnVoiceBind() {
      return readBool('syncDesktopViewOnVoiceBind', DEFAULT_OPTIONS.syncDesktopViewOnVoiceBind);
    },
    get reportManualTurns() {
      return readBool('reportManualTurns', DEFAULT_OPTIONS.reportManualTurns);
    },
    get defaultReportingMode() {
      const fromConfig = readVolatile(rawConfig?.defaultReportingMode);
      return fromConfig === 'detailed' ? 'detailed' : 'brief';
    },
    get eventRetentionHours() {
      return readPositiveInt('eventRetentionHours', DEFAULT_OPTIONS.eventRetentionHours, 24);
    },
    get eventMinCapacity() {
      return readPositiveInt('eventMinCapacity', DEFAULT_OPTIONS.eventMinCapacity, 10000);
    },
    get heartbeatIntervalMs() {
      return readPositiveInt('heartbeatIntervalMs', DEFAULT_OPTIONS.heartbeatIntervalMs, 50);
    },
    get l1ThrottleMs() {
      return readPositiveInt('l1ThrottleMs', DEFAULT_OPTIONS.l1ThrottleMs, 0);
    },
    setOverride(key, value) {
      if (!['followDesktopClick', 'syncDesktopViewOnVoiceBind', 'reportManualTurns'].includes(key)) {
        throw new Error(`Unsupported option: ${key}`);
      }
      const next = { ...store.getRuntimeOverrides() };
      if (value === null || value === undefined) {
        delete next[key];
      } else {
        next[key] = Boolean(value);
      }
      store.setRuntimeOverrides(next);
      return this.snapshot();
    },
    snapshot() {
      return {
        follow_desktop_click: this.followDesktopClick,
        sync_desktop_view_on_voice_bind: this.syncDesktopViewOnVoiceBind,
        report_manual_turns: this.reportManualTurns,
        default_reporting_mode: this.defaultReportingMode,
      };
    },
  };
}

/**
 * Build Cordis Schemastery Config schema when running inside DSH.
 * Declared fields use `.volatile()` so edits in cordis.patch.yml apply live without restarting SSE.
 */
export function buildSchemasteryConfig(z) {
  if (!z) return undefined;
  const vol = (schema) => (typeof schema.volatile === 'function' ? schema.volatile() : schema);
  const secret = (schema) => (typeof schema.role === 'function' ? schema.role('secret') : schema);
  return z.object({
    apiToken: vol(secret(z.string().description('Independent Bearer token for local voice gateway (or set QI_DSH_API_TOKEN)'))),
    followDesktopClick: vol(z.boolean().default(true).description('Bind clicked desktop session as the primary session')),
    syncDesktopViewOnVoiceBind: vol(z.boolean().default(true).description('Open session in desktop view when voice binds or creates it')),
    reportManualTurns: vol(z.boolean().default(true).description('Report L1/L2/terminal events for manual turns in the bound session')),
    defaultReportingMode: vol(z.union(['brief', 'detailed']).default('brief').description('Initial L1 reporting frequency filter')),
    dataDir: z.string().description('Optional storage directory (defaults to $DSH_HOME/qi-dsh-plugin)'),
    eventRetentionHours: vol(z.number().step(1).min(24).default(24)),
    eventMinCapacity: vol(z.number().step(1).min(10000).default(10000)),
    heartbeatIntervalMs: vol(z.number().step(1).min(1000).default(15000)),
    l1ThrottleMs: vol(z.number().step(1).min(0).default(3000)),
  });
}
