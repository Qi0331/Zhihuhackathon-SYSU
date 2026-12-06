/**
 * Session-scoped authorization boundary for XiaoQi extra knowledge/memory tools.
 * Per V1.1 §6 and V1.0 §13:
 * - Only the single currently bound DSH session may receive extra XiaoQi knowledge/memory access.
 * - Switching or unbinding immediately revokes the grant for the previous session.
 * - Actual Qi Mem / knowledge API tool registrations plug into the registered grant callbacks
 *   once their service interfaces are frozen.
 */
export function createSessionAuthBoundary() {
  let authorizedSessionId = null;
  const listeners = new Set();

  function notify(previousSessionId, nextSessionId) {
    for (const listener of listeners) {
      try {
        listener({ previousSessionId, nextSessionId });
      } catch {
        // Isolate observer errors so binding transitions remain atomic.
      }
    }
  }

  return {
    getAuthorizedSessionId() {
      return authorizedSessionId;
    },

    isSessionAuthorized(sessionId) {
      return Boolean(sessionId) && authorizedSessionId === sessionId;
    },

    onBindingChanged(previousSessionId, nextSessionId) {
      const normalizedPrev = previousSessionId || null;
      const normalizedNext = nextSessionId || null;
      if (authorizedSessionId === normalizedNext && normalizedPrev === normalizedNext) {
        return;
      }
      authorizedSessionId = normalizedNext;
      notify(normalizedPrev, normalizedNext);
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
