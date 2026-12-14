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
  const settings = { 'click-bind': true, 'sync-view': true, 'manual-turns': true };
  const pending = new Set();
  const wake = () => { for (const finish of pending) finish(); };
  function open() {
    const binding = store.binding();
    command = settings['sync-view'] && binding.session_id ? { sessionId: binding.session_id, version: binding.binding_version } : null;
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
      last = settings['click-bind'] ? await service.focus(sid) : sid;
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
      if (closed || signal.aborted || !settings['sync-view'] || !command || command.version !== store.binding().binding_version) return null;
      const next = command;
      command = null;
      return next;
    });
    scope.effect(() => () => { report(); poll(); wake(); });
  });
  ctx.inject(['commands'], scope => {
    const unregister = scope.commands.register(desktopCommand(service, store, settings, () => last));
    scope.effect(() => unregister);
  });
  return { open, focused: () => !!last && last === store.binding().session_id,
    close() { closed = true; clearInterval(timer); wake(); } };
}

// Local DSH slash commands never expose a session ID or submit a task.
export function desktopCommand(service, store, settings, current) {
  const hint = 'status | bind | unbind | mode brief|detailed | set click-bind|sync-view|manual-turns on|off|reset';
  return {
    name: 'qi',
    description: '小七验收会话和汇报模式',
    input: { hint },
    async handler(invocation) {
      const [action = 'status', key, value, extra] = String(invocation.rawInput || '').trim().split(/\s+/).filter(Boolean);
      const ok = text => ({ kind: 'success', text });
      const invalid = { kind: 'error', text: '请检查 /qi help、验收工作区和当前绑定。' };
      const binding = store.binding();
      const sid = invocation.agent?.id;
      try {
        if (action === 'help') return ok('/qi ' + hint);
        if (action === 'status') return ok([
          binding.session_id ? '已绑定' : '未绑定', '版本 ' + binding.binding_version,
          current() && current() === binding.session_id ? '焦点一致' : '焦点未对齐', store.reporting().mode,
          ...Object.entries(settings).map(([name, on]) => name + '=' + (on ? 'on' : 'off')),
        ].join(' · '));
        if (extra || !sid || sid !== current()) return invalid;
        await service.route({ method: 'GET', path: '/sessions/:id', sessionId: sid });
        if (binding.binding_version !== store.binding().binding_version || current() !== sid) return invalid;
        if (action === 'set' && Object.hasOwn(settings, key) && ['on', 'off', 'reset'].includes(value)) {
          settings[key] = value !== 'off';
          if (key === 'manual-turns') service.manual(settings[key]);
          return ok('本次桌面运行已更新 ' + key);
        }
        if (action === 'mode' && !value && ['brief', 'detailed'].includes(key)) {
          await service.route({ method: 'PUT', path: '/reporting-mode', body: { mode: key }, key: randomUUID() });
          return ok('汇报模式已切换为 ' + key);
        }
        if (key || !['bind', 'unbind'].includes(action)) return invalid;
        const bind = action === 'bind';
        if (!bind && sid !== binding.session_id) return invalid;
        await service.route({ method: bind ? 'PUT' : 'POST', path: bind ? '/binding' : '/binding/unbind',
          key: randomUUID(), body: { ...(bind ? { session_id: sid } : {}), expected_binding_version: binding.binding_version } });
        return ok(bind ? '已绑定当前验收会话' : '已解除绑定，任务继续运行');
      } catch { return invalid; }
    },
  };
}
