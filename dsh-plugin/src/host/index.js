import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createQiCommandDefinition } from './commands.js';
import {
  API_PREFIX,
  API_VERSION,
  buildSchemasteryConfig,
  createRuntimeOptions,
  PLUGIN_VERSION,
  SYNC_CURSOR_FIELD,
} from './config.js';
import { createFocusCoordinator } from './focus.js';
import { createApiHandler } from './routes.js';
import { createSessionAuthBoundary } from './session-auth.js';
import { createSseHub } from './sse.js';
import { openPluginStore } from './store.js';
import { createTaskTracker } from './task-tracker.js';
import { createInteractionBridge } from './interactions.js';
import { PluginApiError } from './auth.js';

let schemastery = null;
try {
  const mod = await import('@deepseek-ai/schemastery');
  schemastery = mod.default ?? mod;
} catch {
  schemastery = null;
}

export const name = 'qi-dsh-plugin';
export const inject = ['sessionController', 'agents', 'sessions'];
export const Config = buildSchemasteryConfig(schemastery);

function writeRuntimeDiscovery(dataDir, origin) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const target = join(dataDir, 'runtime.json');
  const tmp = `${target}.${process.pid}.tmp`;
  const payload = JSON.stringify({
    plugin_version: PLUGIN_VERSION,
    api_version: API_VERSION,
    origin,
    api_base: `${origin}${API_PREFIX}`,
    sync_cursor_field: SYNC_CURSOR_FIELD,
    pid: process.pid,
    started_at: new Date().toISOString(),
  }, null, 2) + '\n';
  writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, target);
  try {
    chmodSync(target, 0o600);
  } catch {
    // Ignore on non-POSIX filesystems.
  }
  return () => {
    try {
      rmSync(target, { force: true });
    } catch {
      // Ignore cleanup failures on exit.
    }
  };
}

export function apply(ctx, rawConfig = {}) {
  const tempDataDir = createRuntimeOptions(rawConfig, {
    getRuntimeOverrides: () => ({}),
    setRuntimeOverrides: () => {},
  }).dataDir;

  const store = openPluginStore(join(tempDataDir, 'state.sqlite'), {
    defaultReportingMode: rawConfig?.defaultReportingMode?.get?.() ?? rawConfig?.defaultReportingMode ?? 'brief',
  });
  const options = createRuntimeOptions(rawConfig, store);
  const sse = createSseHub(store, options);
  const sessionAuth = createSessionAuthBoundary();
  const initialBinding = store.getBinding();
  if (initialBinding.bound) {
    sessionAuth.onBindingChanged(null, initialBinding.session_id);
  }

  const taskTracker = createTaskTracker({
    sessionController: ctx.sessionController,
    agents: ctx.agents,
    store,
    options,
    sse,
  });

  const focus = createFocusCoordinator({
    store,
    options,
    sse,
    sessionAuth,
  });

  let interactionBridge = null;
  const interactions = {
    get available() { return Boolean(interactionBridge?.available); },
    list(signal) {
      if (!interactionBridge) throw new PluginApiError(503, 'INTERACTION_UNAVAILABLE', '原生交互通道暂不可用', true);
      return interactionBridge.list(signal);
    },
    respond(input, signal) {
      if (!interactionBridge) throw new PluginApiError(503, 'INTERACTION_UNAVAILABLE', '原生交互通道暂不可用', true);
      return interactionBridge.respond(input, signal);
    },
  };

  const apiHandler = createApiHandler({
    interactions,
    sessionController: ctx.sessionController,
    store,
    options,
    sse,
    taskTracker,
    focus,
    sessionAuth,
  });

  const disposeListeners = taskTracker.attachListeners(ctx);
  ctx.effect(() => () => {
    interactionBridge?.dispose();
    disposeListeners();
    focus.dispose();
    sse.dispose();
    store.close();
  }, 'qi-dsh-plugin: core lifecycle');

  ctx.inject(['connection', 'typertGateway'], (scope) => {
    const bridge = createInteractionBridge({ connection: scope.connection, typertGateway: scope.typertGateway, store });
    interactionBridge = bridge;
    void bridge.ready.catch(() => {});
    scope.effect(() => () => {
      bridge.dispose();
      if (interactionBridge === bridge) interactionBridge = null;
    }, 'qi-dsh-plugin: native interactions');
  });

  let activeOrigin = null;

  ctx.inject(['webServer'], (scope) => {
    const unregisterRoute = scope.webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      handler: apiHandler,
    });
    const publishDiscovery = () => {
      try {
        const origin = typeof scope.webServer.getOrigin === 'function'
          ? scope.webServer.getOrigin()
          : `${scope.webServer.protocol || 'http:'}//${scope.webServer.host || '127.0.0.1'}:${scope.webServer.port}`;
        if (origin && !origin.includes('undefined') && !origin.endsWith(':0')) {
          activeOrigin = origin;
          return writeRuntimeDiscovery(options.dataDir, origin);
        }
      } catch {
        // WebServer may finish binding slightly after mount; retry once shortly.
      }
      return null;
    };

    let cleanupDiscovery = publishDiscovery();
    let retryTimer = null;
    if (!cleanupDiscovery) {
      retryTimer = setInterval(() => {
        cleanupDiscovery = publishDiscovery();
        if (cleanupDiscovery && retryTimer) {
          clearInterval(retryTimer);
          retryTimer = null;
        }
      }, 250);
      retryTimer.unref?.();
    }

    scope.effect(() => () => {
      if (retryTimer) clearInterval(retryTimer);
      unregisterRoute();
      cleanupDiscovery?.();
      activeOrigin = null;
    }, 'qi-dsh-plugin: webserver route & discovery');
  });

  ctx.inject(['connection'], (scope) => {
    const disposeFocusRpc = focus.registerWithConnection(scope.connection);
    scope.effect(() => () => {
      void disposeFocusRpc?.();
    }, 'qi-dsh-plugin: focus fetch routes');
  });

  ctx.inject(['commands'], (scope) => {
    const unregisterCmd = scope.commands.register(createQiCommandDefinition({
      store,
      options,
      sse,
      sessionAuth,
      focus,
      getOrigin: () => activeOrigin,
    }));
    scope.effect(() => () => {
      unregisterCmd();
    }, 'qi-dsh-plugin: /qi command');
  });

  // Expose internal service handle on ctx for diagnostics or future PA/Qi Mem companion plugins.
  return {
    store,
    options,
    sse,
    taskTracker,
    focus,
    sessionAuth,
  };
}
