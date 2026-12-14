// DSH client bundle. No filesystem, tokens, session titles or chat text.
window.__ModuleLoader__.load({
  id: 'qi-dsh-plugin',
  factory: () => ({
    name: 'qi-desktop-focus',
    inject: ['sessions', 'connection'],
    apply(ctx) {
      const connection = ctx.get('connection');
      const sessions = ctx.get('sessions');
      const life = new AbortController();
      const { signal } = life;
      const call = (method, payload) => connection.rpc.call('/api', 'qi-focus/' + method, payload, signal);
      let last, watch, timer, reporting = false;
      const active = () => ctx.get('uiSession')?.adapter?.current;
      function current() {
        const key = active()?.getSnapshot()?.key;
        if (key) return key;
        const rows = Object.entries(sessions.list.getSnapshot()?.byId ?? {});
        return rows.find(([id, row]) => (row.retainedBy ?? sessions.retainInfo?.(id)?.getSnapshot()?.retainedBy)?.mainView)?.[0] ?? null;
      }
      function inspect() {
        if (signal.aborted) return;
        watch ??= active()?.subscribe(schedule);
        const sessionId = current();
        if (reporting || last === sessionId) return;
        last = sessionId;
        reporting = true;
        call('report', { sessionId }).then(reply => {
          if (!reply?.ok) last = undefined;
        }).catch(() => { last = undefined; }).finally(() => {
          reporting = false;
          if (last !== undefined && last !== current()) schedule();
        });
      }
      function schedule() {
        clearTimeout(timer);
        timer = setTimeout(inspect, 50);
      }
      const off = sessions.list.subscribe(schedule);
      const reset = connection.generation?.subscribe(() => { last = undefined; schedule(); });
      const tick = setInterval(inspect, 1200);
      async function poll() {
        while (!signal.aborted) {
          try {
            const result = await call('poll', {});
            if (signal.aborted) break;
            if (result?.ok) {
              const command = result.value;
              if (command?.sessionId && current() === last) {
                await ctx.get('uiWorkspace').openSession(command.sessionId);
                last = undefined;
                schedule();
              }
              continue;
            }
          } catch { /* Connection generation changed. */ }
          await new Promise(resolve => setTimeout(resolve, 1500));
        }
      }
      schedule();
      void poll();
      ctx.effect(() => () => {
        life.abort();
        clearTimeout(timer);
        clearInterval(tick);
        watch?.();
        off?.();
        reset?.();
      });
    },
  }),
});
