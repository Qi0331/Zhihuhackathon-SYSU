import { existsSync, readFileSync, renameSync, writeFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loopbackOrigin } from './environment.mjs';

// Opt in only in a locally staged desktop bundle. Never share the legacy database.
export function desktopOptions() {
  const file = new URL('../desktop.json', import.meta.url);
  if (!existsSync(file)) return;
  const { directory } = JSON.parse(readFileSync(file, 'utf8'));
  if (!isAbsolute(directory) || realpathSync(directory) !== directory) throw Error('Invalid desktop directory');
  const dataDir = join(homedir(), '.dsh', 'qi-desktop-v2');
  return { directory, dataDir, tokenFile: join(dataDir, 'api-token') };
}

export function connectDesktop(ctx, options, service, store) {
  const file = join(options.dataDir, 'runtime.json');
  const instance = randomUUID();
  let workspace, command, last, timer, closed = false, active = false;
  const pending = new Set();
  const wake = () => { for (const finish of pending) finish(); };
  function open() {
    const binding = store.binding();
    command = binding.session_id ? { sessionId: binding.session_id, version: binding.binding_version } : null;
    wake();
  }
  async function initialize() {
    if (closed || active) return;
    active = true;
    try {
      const origin = loopbackOrigin(ctx.webServer.getOrigin());
      const host = ctx.get('workspaceController');
      if (!origin || !host || !origin.startsWith('http://127.0.0.1:')) return;
      const target = join(options.dataDir, 'workspace.json');
      if (existsSync(target)) {
        const saved = JSON.parse(readFileSync(target, 'utf8'));
        if (saved.directory !== options.directory) return;
        workspace = saved.id;
      } else {
        const result = await host.create({ path: options.directory });
        if (closed || !result.created || !result.workspace?.workspaceId) return;
        workspace = result.workspace.workspaceId;
        writeFileSync(target, JSON.stringify({ id: workspace, directory: options.directory }), { flag: 'wx', mode: 0o600 });
      }
      options.workspace = workspace;
      const rows = await service.route({ method: 'GET', path: '/workspaces' });
      if (closed || rows.items.length !== 1) return;
      const tmp = file + '.' + instance;
      writeFileSync(tmp, JSON.stringify({ origin, instance, pid: process.pid, workspace_id: workspace,
        profile: 'desktop', sync_cursor_field: 'event_cursor' }), { mode: 0o600 });
      renameSync(tmp, file);
      clearInterval(timer);
    } catch { ctx.logger?.warn('Qi desktop workspace unavailable'); }
    finally { active = false; }
  }
  timer = setInterval(initialize, 2500);
  timer.unref();
  void initialize();

  ctx.inject(['connection'], scope => {
    const register = (method, handle) => scope.connection.fetch.register({
      path: '/api/qi-focus/' + method, methods: ['POST'], requestBody: 'buffered',
      async fetch(request) {
        const body = await request.json();
        if (body?.type !== 'client-request' || typeof body.rpcId !== 'string') return new Response(null, { status: 400 });
        let result;
        try {
          if (closed || !options.workspace) throw Error();
          result = { ok: true, value: await handle(body.payload, request.signal) };
        } catch { result = { ok: false }; }
        return Response.json({ type: 'server-response', rpcId: body.rpcId, result });
      },
    });
    const report = register('report', async payload => {
      const sid = payload?.sessionId;
      if (sid !== null && (typeof sid !== 'string' || !sid || sid.length > 256)) throw Error();
      command = null;
      last = undefined;
      last = await service.focus(sid);
      return {};
    });
    const poll = register('poll', async (_, signal) => {
      if (!command && !signal.aborted) await new Promise(resolve => {
        function finish() {
          clearTimeout(timeout);
          pending.delete(finish);
          signal.removeEventListener('abort', finish);
          resolve();
        }
        const timeout = setTimeout(finish, 15000);
        pending.add(finish);
        signal.addEventListener('abort', finish, { once: true });
      });
      if (closed || signal.aborted || !command || command.version !== store.binding().binding_version) return null;
      const next = command;
      command = null;
      return next;
    });
    scope.effect(() => () => { report(); poll(); wake(); });
  });
  return { open, focused: () => !!last && last === store.binding().session_id,
    close() { closed = true; clearInterval(timer); wake(); } };
}
