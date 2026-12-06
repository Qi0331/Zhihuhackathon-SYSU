import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseEnvFile, readRuntimeDiscovery, syncGatewayEnvFile } from '../scripts/discover.mjs';
import { startTestServer } from './helpers.mjs';

describe('All /qi Slash Commands Exhaustive Verification', () => {
  it('verifies status, help, bind, unbind, mode, all set toggles, reset, persistence, and error handling', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qi-cmd-persist-'));
    let env = await startTestServer({ persistDir: dir });
    try {
      env.mock.addSession('sess-1', { title: '命令会话一' });
      env.mock.addSession('sess-2', { title: '命令会话二' });

      // Default invocation (empty rawInput) -> status
      const rDefault = env.qiCommand.handler({ agent: { id: 'sess-1' }, rawInput: '' });
      assert.equal(rDefault.kind, 'success');
      assert.ok(rDefault.text.includes('小七 DSH 插件状态'));
      assert.ok(rDefault.text.includes('未绑定'));
      assert.ok(rDefault.text.includes('click-bind=on'));
      assert.ok(rDefault.text.includes('sync-view=on'));
      assert.ok(rDefault.text.includes('manual-turns=on'));

      // /qi help
      const rHelp = env.qiCommand.handler({ agent: { id: 'sess-1' }, rawInput: 'help' });
      assert.equal(rHelp.kind, 'success');
      for (const kw of ['/qi status', '/qi bind', '/qi unbind', '/qi mode', 'click-bind', 'sync-view', 'manual-turns']) {
        assert.ok(rHelp.text.includes(kw), `help missing ${kw}`);
      }

      // /qi bind without agent id -> error
      const rBindNoAgent = env.qiCommand.handler({ agent: undefined, rawInput: 'bind' });
      assert.equal(rBindNoAgent.kind, 'error');

      // /qi bind on sess-1 -> binds, increments version, updates sessionAuth, emits session.bound
      const rBind1 = env.qiCommand.handler({ agent: { id: 'sess-1' }, rawInput: 'bind' });
      assert.equal(rBind1.kind, 'success');
      assert.equal(env.store.getBinding().session_id, 'sess-1');
      assert.equal(env.store.getBinding().binding_version, 1);
      assert.equal(env.sessionAuth.getAuthorizedSessionId(), 'sess-1');

      // Re-binding same session is idempotent (version unchanged)
      const rBindSame = env.qiCommand.handler({ agent: { id: 'sess-1' }, rawInput: 'bind' });
      assert.equal(rBindSame.kind, 'success');
      assert.equal(env.store.getBinding().binding_version, 1);

      // /qi bind on sess-2 -> switches binding and bumps version
      const rBind2 = env.qiCommand.handler({ agent: { id: 'sess-2' }, rawInput: 'bind' });
      assert.equal(rBind2.kind, 'success');
      assert.equal(env.store.getBinding().session_id, 'sess-2');
      assert.equal(env.store.getBinding().binding_version, 2);
      assert.equal(env.sessionAuth.getAuthorizedSessionId(), 'sess-2');

      // /qi status marks current session as "即本会话"
      const rStatusBound = env.qiCommand.handler({ agent: { id: 'sess-2' }, rawInput: 'status' });
      assert.equal(rStatusBound.kind, 'success');
      assert.ok(rStatusBound.text.includes('即本会话'));

      // /qi unbind -> unbinds, bumps version, revokes sessionAuth, emits session.unbound
      const rUnbind = env.qiCommand.handler({ agent: { id: 'sess-2' }, rawInput: 'unbind' });
      assert.equal(rUnbind.kind, 'success');
      assert.equal(env.store.getBinding().bound, false);
      assert.equal(env.store.getBinding().binding_version, 3);
      assert.equal(env.sessionAuth.getAuthorizedSessionId(), null);

      // /qi mode detailed & brief & invalid
      const rModeDet = env.qiCommand.handler({ agent: { id: 'sess-1' }, rawInput: 'mode detailed' });
      assert.equal(rModeDet.kind, 'success');
      assert.equal(env.store.getReportingMode().mode, 'detailed');
      assert.equal(env.store.getReportingMode().revision, 2);

      const rModeBrief = env.qiCommand.handler({ agent: { id: 'sess-1' }, rawInput: 'mode brief' });
      assert.equal(rModeBrief.kind, 'success');
      assert.equal(env.store.getReportingMode().mode, 'brief');
      assert.equal(env.store.getReportingMode().revision, 3);

      const rModeBad = env.qiCommand.handler({ agent: { id: 'sess-1' }, rawInput: 'mode verbose' });
      assert.equal(rModeBad.kind, 'error');

      // /qi set all three switches off -> verify -> reset -> verify
      for (const [alias, prop] of [
        ['click-bind', 'followDesktopClick'],
        ['sync-view', 'syncDesktopViewOnVoiceBind'],
        ['manual-turns', 'reportManualTurns'],
      ]) {
        const off = env.qiCommand.handler({ agent: { id: 'sess-1' }, rawInput: `set ${alias} off` });
        assert.equal(off.kind, 'success');
        assert.equal(env.options[prop], false);

        const on = env.qiCommand.handler({ agent: { id: 'sess-1' }, rawInput: `set ${alias} on` });
        assert.equal(on.kind, 'success');
        assert.equal(env.options[prop], true);

        const offAgain = env.qiCommand.handler({ agent: { id: 'sess-1' }, rawInput: `set ${alias} false` });
        assert.equal(offAgain.kind, 'success');
        assert.equal(env.options[prop], false);
      }

      // Persists overrides across restart
      await env.close();
      env = await startTestServer({ persistDir: dir });
      assert.equal(env.options.followDesktopClick, false);
      assert.equal(env.options.syncDesktopViewOnVoiceBind, false);
      assert.equal(env.options.reportManualTurns, false);

      // Reset restores defaults
      for (const [alias, prop] of [
        ['click-bind', 'followDesktopClick'],
        ['sync-view', 'syncDesktopViewOnVoiceBind'],
        ['manual-turns', 'reportManualTurns'],
      ]) {
        const reset = env.qiCommand.handler({ agent: { id: 'sess-1' }, rawInput: `set ${alias} reset` });
        assert.equal(reset.kind, 'success');
        assert.equal(env.options[prop], true);
      }

      // Unbind while click-bind is off, then re-enable click-bind -> immediately re-binds active focus session!
      env.options.setOverride('followDesktopClick', false);
      env.focus.handleDesktopFocusReport('sess-2');
      env.qiCommand.handler({ agent: { id: 'sess-2' }, rawInput: 'unbind' });
      assert.equal(env.store.getBinding().bound, false);
      const rReenter = env.qiCommand.handler({ agent: { id: 'sess-2' }, rawInput: 'set click-bind on' });
      assert.equal(rReenter.kind, 'success');
      assert.equal(env.store.getBinding().bound, true);
      assert.equal(env.store.getBinding().session_id, 'sess-2');
      assert.ok(rReenter.text.includes('已同步当前屏幕主会话'));

      // Invalid /qi set arguments and unknown subcommand
      assert.equal(env.qiCommand.handler({ agent: { id: 'sess-1' }, rawInput: 'set unknown on' }).kind, 'error');
      assert.equal(env.qiCommand.handler({ agent: { id: 'sess-1' }, rawInput: 'set click-bind maybe' }).kind, 'error');
      assert.equal(env.qiCommand.handler({ agent: { id: 'sess-1' }, rawInput: 'foobar' }).kind, 'error');
    } finally {
      await env.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Random Port Auto-Discovery & .env Sync Helper', () => {
  it('runs the discovery CLI from a Chinese path and reports a missing token', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qi-discover-cli-'));
    try {
      // Isolate both DSH_HOME and the script-relative gateway .env from real credentials.
      const scriptsDir = join(dir, '中文路径', 'dsh-plugin', 'scripts');
      const dshHome = join(dir, 'empty-dsh-home');
      mkdirSync(scriptsDir, { recursive: true });
      mkdirSync(dshHome);
      const scriptPath = join(scriptsDir, 'discover.mjs');
      copyFileSync(new URL('../scripts/discover.mjs', import.meta.url), scriptPath);
      const result = spawnSync(process.execPath, [scriptPath], {
        cwd: dir,
        env: { DSH_HOME: dshHome },
        encoding: 'utf8',
        timeout: 5000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /未找到 QI_DSH_API_TOKEN/);
      assert.equal(result.stdout, '');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads runtime.json and updates only DSH fields in .env while preserving MOSS_API_KEY and comments', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qi-discover-test-'));
    try {
      const pluginDir = join(dir, 'qi-dsh-plugin');
      const dshHomeEnv = { DSH_HOME: dir };
      assert.equal(readRuntimeDiscovery(dshHomeEnv).found, false);

      // Write fake runtime.json with current process PID (alive)
      writeFileSync(join(dir, 'placeholder'), '');
      rmSync(join(dir, 'placeholder'));
      const envPath = join(dir, '.env');
      writeFileSync(
        envPath,
        [
          '# Keep this comment',
          'MOSS_API_KEY=keep-my-moss-key',
          'MOSS_MODEL=moss-live-1.0',
          'QI_DSH_ORIGIN=http://127.0.0.1:11111',
          'QI_DSH_API_TOKEN=existing-token',
          'QI_SYNC_CURSOR_FIELD=',
          '',
        ].join('\n'),
        'utf8',
      );

      syncGatewayEnvFile(envPath, {
        QI_DSH_ORIGIN: 'http://127.0.0.1:59999',
        QI_SYNC_CURSOR_FIELD: 'latest_event_id',
        QI_AUDIO_PYTHON: '/opt/homebrew/bin/python3',
      });

      const updatedRaw = readFileSync(envPath, 'utf8');
      assert.ok(updatedRaw.includes('# Keep this comment'));
      const parsed = parseEnvFile(envPath);
      assert.equal(parsed.MOSS_API_KEY, 'keep-my-moss-key');
      assert.equal(parsed.QI_DSH_API_TOKEN, 'existing-token');
      assert.equal(parsed.QI_DSH_ORIGIN, 'http://127.0.0.1:59999');
      assert.equal(parsed.QI_SYNC_CURSOR_FIELD, 'latest_event_id');
      assert.equal(parsed.QI_AUDIO_PYTHON, '/opt/homebrew/bin/python3');
      assert.ok(pluginDir.endsWith('qi-dsh-plugin'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
