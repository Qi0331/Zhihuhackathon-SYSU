import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from '../index.js';
import { basePath, controllerMethods, healthPath, isLoopback, loadToken, loopbackOrigin, prepareStorage } from '../lib/environment.mjs';

const auth = { authorization: 'Bearer unit-test-token' };

async function mount(t, options = {}) {
  const work = await mkdtemp(join(tmpdir(), 'qi-dsh-plugin-unit-'));
  const env = { QI_DSH_DATA_DIR: process.env.QI_DSH_DATA_DIR, QI_DSH_API_TOKEN: process.env.QI_DSH_API_TOKEN };
  let route;
  let unregistered = false;
  let cleanup;
  t.after(async () => {
    if (!unregistered) cleanup?.();
    await rm(work, { recursive: true, force: true });
  });
  const controller = Object.fromEntries(controllerMethods.map((method) => [method, () => assert.fail('unexpected call')]));
  controller.list = (request, signal) => {
    assert.deepEqual(request, {});
    assert.ok(signal instanceof AbortSignal);
    return { items: [] };
  };
  process.env.QI_DSH_DATA_DIR = join(work, 'private');
  process.env.QI_DSH_API_TOKEN = 'unit-test-token';
  try {
    apply({
      effect(callback) { cleanup = callback(); },
      webServer: {
        register(value) { route = value; return () => { unregistered = true; }; },
        getOrigin: () => options.origin ?? 'http://127.0.0.1:3100',
      },
      get(service) {
        if (service === 'workspaceController') return undefined;
        assert.equal(service, 'sessionController');
        return options.controller === null ? undefined : { ...controller, ...options.controller };
      },
    });
  } finally {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  return {
    route,
    unmount() { cleanup(); assert.equal(unregistered, true); },
    async request({ address = '127.0.0.1', headers = auth, method = 'GET', url = healthPath } = {}) {
      const response = {
        writeHead(status, sentHeaders) { this.status = status; this.headers = sentHeaders; this.headersSent = true; },
        end(raw) { this.body = JSON.parse(raw); },
      };
      await route.handler({ headers, method, url, socket: { remoteAddress: address } }, response);
      assert.equal(response.headers['Cache-Control'], 'no-store');
      return response;
    },
  };
}

test('registers a reversible anonymous prefix and reports valid V1.0 health', async (t) => {
  const host = await mount(t);
  assert.equal(host.route.kind, 'prefix');
  assert.equal(host.route.path, basePath);
  assert.equal(host.route.auth, 'anonymous');
  const response = await host.request({ headers: { ...auth, 'x-request-id': 'requested-id' } });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { request_id: 'requested-id', data: { status: 'ok', api_version: '1.0', plugin_version: '0.1.0' } });
  assert.equal((await host.request({ method: 'POST' })).body.error.code, 'INVALID_ARGUMENT');
  const capabilities = (await host.request({ url: `${basePath}/capabilities` })).body.data;
  assert.equal(capabilities.sessions.create, true);
  assert.equal(capabilities.sessions.workspaces, false);
  assert.equal(capabilities.tasks.exact_cancel, false);
  assert.equal(Object.hasOwn(capabilities, 'interaction_lab'), false);
  assert.equal((await host.request({ url: basePath + '/interactions' })).body.error.code, 'INVALID_ARGUMENT');
  assert.match((await host.request({ headers: { ...auth, 'x-request-id': 'x'.repeat(129) } })).body.request_id, /^[a-f0-9-]{36}$/);
  host.unmount();
});

test('validates origin, source, forwarded headers and the independent bearer credential', async (t) => {
  const host = await mount(t);
  for (const address of ['127.255.20.7', '::1', '::ffff:127.0.0.1']) {
    assert.equal((await host.request({ address })).status, 200);
  }
  for (const address of ['192.0.2.10', '127.0.0.1.invalid', '::ffff:::1', '::ffff:192.0.2.10']) {
    const response = await host.request({ address });
    assert.equal(response.status, 403);
    assert.equal(response.body.error.code, 'LOCAL_ONLY');
  }
  for (const header of ['forwarded', 'x-forwarded-for', 'x-real-ip']) {
    assert.equal((await host.request({ headers: { ...auth, [header]: '127.0.0.1' } })).status, 403);
  }
  for (const headers of [{}, { authorization: 'Bearer wrong' }, { origin: 'http://127.0.0.1:3100' }, { cookie: 'token=unit-test-token' }]) {
    const response = await host.request({ headers, url: `${healthPath}?token=unit-test-token` });
    assert.equal(response.status, 401);
    assert.equal(response.body.error.code, 'AUTH_REQUIRED');
  }
  const nonLocalHost = await mount(t, { origin: 'http://192.0.2.10:3100' });
  assert.equal((await nonLocalHost.request()).body.error.code, 'LOCAL_ONLY');
  assert.equal(loopbackOrigin('http://[::1]:3100'), 'http://[::1]:3100');
  assert.equal(loopbackOrigin('http://user@127.0.0.1:3100'), null);
  assert.equal(loopbackOrigin('http://0.0.0.0:3100'), null);
  assert.equal(isLoopback(undefined), false);
});

test('reports unavailable for a missing controller or method, or a failed call', async (t) => {
  for (const controller of [null, { follow: undefined }, { list() { throw new Error('private host details'); } }]) {
    const host = await mount(t, { controller });
    const response = await host.request();
    assert.equal(response.status, 200);
    assert.equal(response.body.data.status, 'unavailable');
    assert.equal(JSON.stringify(response.body).includes('private host details'), false);
  }
});

test('M4 tracking requires follow, page and projections even if state and events exist', async (t) => {
  for (const missing of ['follow', 'page', 'projections']) {
    const host = await mount(t, { controller: { [missing]: undefined, state() {}, events() {} } });
    const caps = (await host.request({ url: `${basePath}/capabilities` })).body.data;
    assert.equal(caps.api_version, '1.0');
    assert.equal(caps.sessions.list, true);
    for (const flag of [caps.sessions.bind, caps.sessions.create, caps.sessions.handover_summary,
      caps.tasks.submit, caps.tasks.guidance, caps.tasks.exact_cancel, caps.events.levels]) assert.equal(flag, false);
    const summary = await host.request({ method: 'POST', url: `${basePath}/sessions/fixture/handover-summary` });
    assert.equal(summary.body.error.code, 'CAPABILITY_UNAVAILABLE');
  }
});

test('rejects a token with an extra Windows read grant', { skip: process.platform !== 'win32' }, async t => {
  const work = await mkdtemp(join(tmpdir(), 'qi-dsh-acl-unit-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const dataDir = join(work, 'private');
  prepareStorage({ dataDir });
  const file = join(dataDir, 'token');
  await writeFile(file, 'synthetic');
  assert.equal(loadToken(file).token, 'synthetic');
  execFileSync('icacls.exe', [file, '/grant', '*S-1-5-32-545:R'], { windowsHide: true, stdio: 'ignore' });
  assert.throws(() => loadToken(file), /Windows storage/);
});

test('generates a stable private token and prioritizes the file over the environment', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'qi-dsh-token-unit-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const dataDir = join(work, 'private');
  prepareStorage({ dataDir });
  const tokenFile = join(dataDir, 'api-token');
  assert.deepEqual(loadToken(tokenFile, { env: { QI_DSH_API_TOKEN: 'unit-test-token' } }),
    { token: 'unit-test-token', source: 'environment' });
  const generated = loadToken(tokenFile, { create: true, env: {} });
  assert.match(generated.token, /^[a-f0-9]{64}$/);
  assert.equal((await readFile(tokenFile, 'utf8')).trim(), generated.token);
  assert.deepEqual(loadToken(tokenFile, { create: true, env: { QI_DSH_API_TOKEN: 'different' } }), generated);
  await writeFile(tokenFile, '\n');
  assert.throws(() => loadToken(tokenFile, { env: { QI_DSH_API_TOKEN: 'different' } }), /invalid token/);
});
