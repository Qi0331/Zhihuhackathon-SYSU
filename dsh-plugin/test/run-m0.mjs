import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { environmentPaths, healthPath, loadToken, loopbackOrigin } from '../lib/environment.mjs';

const { values } = parseArgs({ options: { 'desktop-exe': { type: 'string' }, bundle: { type: 'string' },
  m1: { type: 'boolean' }, m2: { type: 'boolean' }, m3: { type: 'boolean' }, q11: { type: 'boolean' },
  m4: { type: 'boolean' }, voice: { type: 'boolean' }, 'work-model': { type: 'boolean' },
  python: { type: 'string' }, 'check-permissions': { type: 'boolean' } } });
const live = values['work-model'];
const credentials = join(homedir(), '.dsh', '.credentials.yaml');
assert.ok(!live || (values.voice && existsSync(credentials)), '--work-model requires --m4 --voice and DSH login');
assert.ok(!values.voice || values.m4, '--voice requires --m4');
const integration = values.m2 || values.m1 || values.m4;
assert.ok(values['desktop-exe'] && values.bundle, 'Usage: node test/run-m0.mjs --desktop-exe <path> --bundle <tgz>');
assert.ok(!(values.m3 && integration), 'Choose either --m2 or --m3');
const executable = resolve(values['desktop-exe']);
const bundle = resolve(values.bundle);
assert.ok(existsSync(executable) && existsSync(bundle), 'The DSH executable and bundle archive must exist');

const pluginDir = fileURLToPath(new URL('../', import.meta.url));
const work = join(pluginDir, '.m0-work');
await mkdir(work, { recursive: true });
const root = await mkdtemp(join(work, 'run-'));
const checkAccess = values['check-permissions'];
if (checkAccess) assert.ok(values.q11 && /^qi-access-[a-f0-9]{24}$/.test(process.env.QI_TEST_ACCESS), 'Use run-q11.py');
const isolatedCwd = live ? join(root, 'workspace') : checkAccess ? join(dirname(process.env.QI_TEST_Q11_FILE), 'workspace') : undefined;
if (isolatedCwd) await mkdir(isolatedCwd);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(DSH_|QI_DSH_|QI_Q11_|DEEPSEEK_|MOSS_|QIMOSS_)/i.test(key)));
Object.assign(env, {
  ELECTRON_RUN_AS_NODE: '1',
  DSH_HOME: join(root, 'home'),
  DSH_TELEMETRY_MODE: 'DISABLED',
  QI_DSH_M0_ROOT: root,
  PNPM_HOME: join(root, 'pnpm'),
});
if (values.m3) Object.assign(env, { QI_DSH_M3_STAGE: 'initial', QI_DSH_KNOWLEDGE_MEMORY: 'stub' });
if (values.m4) env.QI_DSH_M4 = '1';
if (live) env.QI_DSH_M4_MODEL = '1';
if (values.q11) {
  assert.ok(values.m3 && process.env.QI_TEST_Q11_FILE && process.env.QI_TEST_Q11_ORIGIN, 'Use run-q11.py');
  Object.assign(env, { QI_DSH_KNOWLEDGE_MEMORY: 'q11', QI_Q11_TOKEN_FILE: process.env.QI_TEST_Q11_FILE,
    QI_Q11_ORIGIN: process.env.QI_TEST_Q11_ORIGIN });
}
const cli = join(dirname(executable), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
const dshArgs = ['--expose-internals', cli];
const profile = ['--profile', 'qi-m0'];
const redact = (line) => line.replace(/([?&]token=)[^&\s]+/g, '$1[redacted]');

function start(command, args, onLine = () => {}, childEnv = env) {
  const child = spawn(command, args, { env: childEnv, cwd: isolatedCwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = [];
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on('line', (raw) => {
      const line = redact(raw);
      lines.push(line);
      onLine(line);
    });
  }
  const closed = new Promise((done) => {
    child.once('error', (error) => done({ error }));
    child.once('close', (code) => done({ code }));
  });
  return { child, closed, lines };
}

async function execute(command, args, label, childEnv) {
  const proc = start(command, args, undefined, childEnv);
  const timer = setTimeout(() => proc.child.kill(), values.voice ? 150000 : 90000);
  try {
    const { code, error } = await proc.closed;
    if (error) throw error;
    assert.equal(code, 0, `${label}\n${proc.lines.slice(-20).join('\n')}`);
    return proc.lines;
  } finally {
    clearTimeout(timer);
  }
}

const version = await execute(executable, [...dshArgs, '--version'], 'DSH version');
assert.ok(version.includes('0.2.1-rc.3') || version.includes('0.2.2-rc.5'), 'Unexpected desktop DSH version');
env.QI_DSH_TEST_VERSION = version.find((line) => line.startsWith('0.2.'));
await execute(executable, [...dshArgs, ...profile, '--from-default-profile', 'web', '--dump-config'], 'Initialize isolated profile');
await execute(executable, [...dshArgs, 'plugin', ...profile, 'add', bundle,
  '--store-dir', '.pnpm-store', '--node-linker', 'hoisted', '--ignore-scripts', '--offline'], 'Install bundle');
const patch = join(root, 'native.patch.yml');
const fixture = live ? 'm4-model.mjs' : values.m3 ? 'm3-host.mjs' : integration ? 'm1-host.mjs' : 'native-contract.mjs';
const isolate = { credentials: 'qi-m4-model' };
await writeFile(patch, JSON.stringify([
  ...(live ? [{ id: 'deepseek-account', isolate }, { id: 'agent-instructions', disabled: true },
    { id: 'skill-filesystem', disabled: true }] : []),
  { id: 'agent-default-model', config: live ? { provider: 'deepseek-account', model: 'deepseek-flash' }
    : { provider: 'qi-m0-fixture', model: 'fixture' } },
  { id: 'session-title-llm', disabled: true },
  { id: 'session-query-sqlite', config: { path: ':memory:', openAt: 'first-search' } },
  ...(version.includes('0.2.1-rc.3') ? [{ id: 'tools', config: { mode: 'native' } }] : []),
  ...(integration && !values.m4 || values.m3 ? [{ id: 'api-remotes', disabled: true }] : []),
  { insert: [
    ...(live ? [{ id: 'qi-model-credentials', name: '@deepseek-ai/dsh-credentials-local', isolate,
      config: { path: credentials, watch: false } }] : []),
    { id: 'qi-m0-timed-questions', name: '@deepseek-ai/dsh-agent-preset', config: {
      id: 'qi-m0-timed-questions',
      plugins: [{ id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user', config: { mode: 'timed' } }],
    } },
    { id: 'qi-dsh-contract-fixture', name: join(pluginDir, 'test/fixtures', fixture).replaceAll('\\', '/') },
  ] },
]));

let origin;
let host;
let ended;
let launchNumber = 0;

function launch() {
  origin = undefined;
  ended = false;
  launchNumber++;
  host = start(executable, [...dshArgs, ...profile, '--patch', patch, '--host', '127.0.0.1', '--port', '0', '--no-open'], (line) => {
    const url = /dsh web: (https?:\/\/[^/?\s]+)/.exec(line)?.[1];
    if (url) origin = loopbackOrigin(url);
    if (live) {
      const code = /401|403|429|ECONNREFUSED|ENOTFOUND|fetch failed|Unauthenticated|ETIMEDOUT|invalid config/.exec(line);
      if (code && !url) console.warn('DSH model diagnostic', code[0]);
    }
  });
  void host.closed.then(() => { ended = true; });
}

async function stopHost() {
  if (!ended) host.child.kill();
  await host.closed;
  if (!live) await writeFile(join(root, `host-${launchNumber}.log`), `${host.lines.join('\n')}\n`);
}

async function waitFor(check, description, timeout = 30000) {
  const expires = Date.now() + timeout;
  while (Date.now() < expires && !ended) {
    const value = check();
    if (value) return value;
    await delay(50);
  }
  assert.fail(live ? description : `${description}\n${host.lines.slice(-20).join('\n')}`);
}

async function ready() {
  await waitFor(() => origin, 'DSH did not advertise its loopback address');
  const { tokenFile } = environmentPaths(env);
  await waitFor(() => existsSync(tokenFile), 'Bundle did not create a token file');
  return { origin, token: loadToken(tokenFile, { env }).token };
}

async function readM3(stage) {
  const path = join(root, `m3-${stage}.json`);
  await waitFor(() => existsSync(path), `M3 fixture did not finish ${stage}`, 90_000);
  const result = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(result.failure, undefined, result.failure);
  return result;
}

launch();
try {
  const { token } = await ready();
  const url = `${origin}${healthPath}`;
  const auth = { Authorization: `Bearer ${token}` };
  for (const [headers, status, errorCode] of [
    [{}, 401, 'AUTH_REQUIRED'],
    [{ Authorization: 'Bearer deliberately-wrong' }, 401, 'AUTH_REQUIRED'],
    [{ Origin: origin }, 401, 'AUTH_REQUIRED'],
    [{ ...auth, Forwarded: 'for=127.0.0.1' }, 403, 'LOCAL_ONLY'],
    [{ ...auth, 'X-Forwarded-For': '127.0.0.1' }, 403, 'LOCAL_ONLY'],
    [{ ...auth, 'X-Real-IP': '127.0.0.1' }, 403, 'LOCAL_ONLY'],
    [auth, 200, undefined],
  ]) {
    const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(5000) });
    const result = await response.json();
    assert.equal(response.status, status);
    assert.equal(result.error?.code, errorCode);
    if (status === 200) assert.equal(result.data?.status, 'ok');
  }
  const doctor = await execute(process.execPath, [join(pluginDir, 'bin/doctor.mjs'), '--origin', origin], 'Doctor');
  console.log(doctor.join('\n'));
  let report;
  if (values.m3) {
    report = { initial: await readM3('initial') };
    for (const stage of ['restart', 'unconfigured']) {
      await stopHost();
      env.QI_DSH_M3_STAGE = stage;
      if (stage === 'unconfigured') delete env.QI_DSH_KNOWLEDGE_MEMORY;
      launch();
      await ready();
      report[stage] = await readM3(stage);
    }
    if (values.q11) assert.equal(report.initial.sameAgentAfterRecovery && report.restart.deletionVisible, true);
    await writeFile(join(root, 'm3-report.json'), `${JSON.stringify(report, null, 2)}\n`);
    if (checkAccess && ['inherited', 'restricted'].some((key) => report.initial.permissions?.[key] !== 'isolated')) {
      process.exitCode = 1;
    }
  } else if (live) {
    await waitFor(() => existsSync(join(root, 'm1-ready.json')), 'Model workspace unavailable');
    const lines = await execute(values.python ? resolve(values.python) : 'python',
      ['-B', join(pluginDir, '../local-gateway/st7789/gateway/simulate_voice.py')], 'M4 work model',
      { ...env, QI_DSH_ORIGIN: origin, QI_DSH_API_TOKEN: token });
    report = JSON.parse(lines.find(line => line.startsWith('{"simulated"')));
    await writeFile(join(root, 'm4-model-report.json'), JSON.stringify(report, null, 2));
  } else if (values.m4) {
    const { verifyDesktop } = await import('./fixtures/m1-check.mjs');
    const desktop = await verifyDesktop({ root, origin, token });
    const [result] = await execute(values.python ?? 'python',
      ['-B', join(pluginDir, '../local-gateway/st7789/gateway/simulate_dsh.py')], 'M4 simulated device',
      { ...env, QI_DSH_ORIGIN: origin, QI_DSH_API_TOKEN: token });
    report = { version: env.QI_DSH_TEST_VERSION, desktop, board: JSON.parse(result) };
    const { verifyLab } = await import('./fixtures/m4-lab.mjs');
    report.native = await verifyLab({ root, origin, token });
    assert.equal(report.board.tools, 15);
    assert.equal(await readFile(join(root, 'workspace', 'remaining.txt'), 'utf8'), 'replay、delivery\n'.repeat(2));
    if (values.voice) {
      const lines = await execute(values.python ?? 'python',
        ['-B', join(pluginDir, '../local-gateway/st7789/gateway/simulate_voice.py')], 'M4 voice scenarios',
        { ...env, QI_DSH_ORIGIN: origin, QI_DSH_API_TOKEN: token });
      report.voice = JSON.parse(lines.find(line => line.startsWith('{"simulated"')));
      assert.equal(report.voice.scenarios.length, 8);
    }
    await writeFile(join(root, 'm4-report.json'), JSON.stringify(report, null, 2));
  } else if (integration) {
    const { verifyM1 } = await import('./fixtures/m1-check.mjs');
    report = await verifyM1({ root, origin, token, async restart(whileStopped) {
      await stopHost();
      await whileStopped?.();
      launch();
      return ready();
    } });
    await writeFile(join(root, 'm2-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  } else {
    const reportFile = join(root, 'native-contract.json');
    await waitFor(() => existsSync(reportFile), 'DSH did not finish the native assertions', 120000);
    report = JSON.parse(await readFile(reportFile, 'utf8'));
    assert.equal(report.failure, undefined);
    for (const id of ['N1', 'N2', 'N3', 'N4', 'N5', 'N7', 'N8', 'N10', 'N11', 'STEER']) assert.ok(report[id], id);
    report.N9 = { anonymousWithoutPeer: true, tokenRequired: true, forwardedRejected: true };
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  await stopHost();
  console.log(`DSH test directory: ${root}`);
}
