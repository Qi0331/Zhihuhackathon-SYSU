window.__ModuleLoader__.load({
  id: "qi-dsh-plugin",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    /**
     * Zero-UI headless client probe for XiaoQi (Qi) DSH Plugin.
     * - Watches DSH's client-side `uiSession.adapter.current` and `sessions` mainView reference (`retainedBy.mainView > 0`).
     * - Whenever the user clicks/opens a session in DSH Desktop/Web, reports it to the Host
     *   over the authenticated `/api/qi-focus/report` Connection route so that session immediately
     *   becomes XiaoQi's primary bound session.
     * - Long-polls `/api/qi-focus/poll` for optional reverse view-sync commands (`openSession`) when
     *   voice creates or switches sessions.
     * - Renders NO DOM, NO slots, NO visible UI.
     */
    const name = exports.name = 'qi-dsh-plugin-focus-probe';
    const inject = exports.inject = ['sessions', 'connection'];

    const FOCUS_CHANNEL = '/api';
    const REPORT_ENDPOINT = 'qi-focus/report';
    const POLL_ENDPOINT = 'qi-focus/poll';

    function findMainViewSessionId(sessions, uiSession) {
      const currentKey = uiSession?.adapter?.current?.getSnapshot?.()?.key;
      if (typeof currentKey === 'string' && currentKey.length > 0) {
        return currentKey;
      }

      const snapshot = sessions?.list?.getSnapshot?.();
      const byId = snapshot?.byId;
      if (!byId || typeof byId !== 'object') return null;

      for (const [sessionId, entry] of Object.entries(byId)) {
        const mainCount = entry?.retainedBy?.mainView ?? 0;
        if (mainCount > 0) {
          return entry?.id || sessionId;
        }
        if (typeof sessions.retainInfo === 'function') {
          const info = sessions.retainInfo(sessionId)?.getSnapshot?.();
          if ((info?.retainedBy?.mainView ?? 0) > 0) {
            return entry?.id || sessionId;
          }
        }
      }
      return null;
    }

    function sleep(ms, signal) {
      return new Promise((resolve) => {
        if (signal?.aborted) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    exports.apply = function apply(ctx) {
      const sessions = ctx.get ? ctx.get('sessions') : ctx.sessions;
      const connection = ctx.get ? ctx.get('connection') : ctx.connection;
      if (!sessions || !connection || !connection.rpc) return;

      const lifecycle = new AbortController();
      const signal = lifecycle.signal;

      let lastReported = null;
      let watchedRetainId = null;
      let disposeRetainWatch = null;
      let disposeUiSessionWatch = null;
      let debounceTimer = null;
      let pendingForce = false;
      let suppressedEchoId = null;
      let suppressedUntil = 0;

      function resolveUiSession() {
        return ctx.get ? ctx.get('uiSession') : ctx.uiSession;
      }

      function ensureUiSessionWatcher() {
        if (disposeUiSessionWatch) return;
        const currentSource = resolveUiSession()?.adapter?.current;
        if (currentSource && typeof currentSource.subscribe === 'function') {
          disposeUiSessionWatch = currentSource.subscribe(() => {
            scheduleInspect(false);
          });
        }
      }

      function isConnectionReady() {
        if (!connection.generation || typeof connection.generation.getSnapshot !== 'function') {
          return true;
        }
        return connection.generation.getSnapshot() !== undefined;
      }

      async function reportFocus(sessionId, { force = false } = {}) {
        if (signal.aborted || !sessionId || !isConnectionReady()) return;
        if (sessionId === suppressedEchoId && Date.now() < suppressedUntil) {
          lastReported = sessionId;
          return;
        }
        if (!force && sessionId === lastReported) return;
        try {
          const res = await connection.rpc.call(FOCUS_CHANNEL, REPORT_ENDPOINT, { sessionId }, signal);
          if (res && res.ok) {
            lastReported = sessionId;
          }
        } catch {
          // Transient transport loss; connection generation reset will re-sync.
        }
      }

      function updateRetainWatcher(sessionId) {
        if (watchedRetainId === sessionId) return;
        if (disposeRetainWatch) {
          try { disposeRetainWatch(); } catch {}
          disposeRetainWatch = null;
        }
        watchedRetainId = sessionId;
        if (sessionId && typeof sessions.retainInfo === 'function') {
          const infoSource = sessions.retainInfo(sessionId);
          if (infoSource && typeof infoSource.subscribe === 'function') {
            disposeRetainWatch = infoSource.subscribe(() => {
              const mainCount = infoSource.getSnapshot?.()?.retainedBy?.mainView ?? 0;
              // If the user explicitly clicked the already-open session row (`replaceMain` retains before releasing,
              // transiently bumping mainView > 1), force a report so an unbound session re-binds on click.
              scheduleInspect(mainCount > 1);
            });
          }
        }
      }

      function inspectNow({ force = false } = {}) {
        if (signal.aborted) return;
        ensureUiSessionWatcher();
        const current = findMainViewSessionId(sessions, resolveUiSession());
        updateRetainWatcher(current);
        if (current) {
          void reportFocus(current, { force });
        }
      }

      function scheduleInspect(force = false) {
        if (signal.aborted) return;
        if (force) pendingForce = true;
        if (debounceTimer !== null) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          const shouldForce = pendingForce;
          pendingForce = false;
          inspectNow({ force: shouldForce });
        }, 50);
      }

      const disposeList = sessions.list?.subscribe?.(() => {
        scheduleInspect(false);
      });

      ensureUiSessionWatcher();

      const disposeGeneration = connection.generation?.subscribe?.(() => {
        if (isConnectionReady()) {
          scheduleInspect(true);
        }
      });

      async function pollReverseCommands() {
        let afterSeq = 0;
        let backoffMs = 500;
        while (!signal.aborted) {
          if (!isConnectionReady()) {
            await sleep(500, signal);
            continue;
          }
          try {
            const res = await connection.rpc.call(FOCUS_CHANNEL, POLL_ENDPOINT, { afterSeq }, signal);
            if (signal.aborted) return;
            if (res && res.ok && res.value && typeof res.value === 'object') {
              backoffMs = 500;
              if (typeof res.value.seq === 'number' && res.value.seq > afterSeq) {
                afterSeq = res.value.seq;
              }
              const cmd = res.value.command;
              if (cmd && cmd.action === 'openSession' && typeof cmd.sessionId === 'string' && cmd.sessionId) {
                suppressedEchoId = cmd.sessionId;
                suppressedUntil = Date.now() + 1000;
                const uiWorkspace = ctx.get ? ctx.get('uiWorkspace') : ctx.uiWorkspace;
                if (uiWorkspace && typeof uiWorkspace.openSession === 'function') {
                  try {
                    uiWorkspace.openSession(cmd.sessionId);
                  } catch {
                    // Ignore if UI workspace navigation is temporarily unavailable.
                  }
                }
              }
              continue;
            }
          } catch {
            // Retry with bounded backoff on transient disconnect or timeout.
          }
          await sleep(backoffMs, signal);
          backoffMs = Math.min(backoffMs * 2, 5000);
        }
      }

      scheduleInspect(true);
      void pollReverseCommands();

      ctx.effect(() => () => {
        lifecycle.abort();
        if (debounceTimer !== null) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        if (disposeRetainWatch) {
          try { disposeRetainWatch(); } catch {}
          disposeRetainWatch = null;
        }
        if (disposeUiSessionWatch) {
          try { disposeUiSessionWatch(); } catch {}
          disposeUiSessionWatch = null;
        }
        if (typeof disposeList === 'function') {
          try { disposeList(); } catch {}
        }
        if (typeof disposeGeneration === 'function') {
          try { disposeGeneration(); } catch {}
        }
      }, 'qi-dsh-plugin: headless focus probe');
    }

    return module.exports;
  }
});
