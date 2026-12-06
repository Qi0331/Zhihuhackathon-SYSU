import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  discoverLiveDsh,
  GATEWAY_ROOT,
  parseEnvFile,
  syncGatewayEnvFile,
} from './discover.mjs';

function detectAudioPython(configured) {
  const candidates = [
    configured?.trim(),
    join(homedir(), '.qi-audio-venv', 'bin', 'python'),
    join(GATEWAY_ROOT, '.venv', 'bin', 'python'),
    'python3',
    '/opt/homebrew/bin/python3',
    '/usr/local/bin/python3',
    '/usr/bin/python3',
    'python',
  ].filter(Boolean);

  for (const bin of candidates) {
    const check = spawnSync(bin, ['-c', 'import sounddevice'], { stdio: 'ignore' });
    if (check.status === 0) return { bin, ready: true };
  }
  return { bin: configured?.trim() || 'python3', ready: false };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const waitMs = args.has('--no-wait') ? 0 : 15000;
  const syncEnv = args.has('--sync-env');

  const envPath = join(GATEWAY_ROOT, '.env');
  const gatewayEnv = parseEnvFile(envPath);

  console.log('[qi-gateway] 正在自动发现本机 DeepSeek Harness 插件端口...');
  const live = await discoverLiveDsh({ gatewayEnv, waitMs });
  console.log(
    '[qi-gateway] 已发现活跃 DSH 实例：%s（pid=%s，plugin=%s）',
    live.origin,
    live.pid ?? 'unknown',
    live.health?.plugin_version ?? 'unknown',
  );

  const detectedAudio = detectAudioPython(process.env.QI_AUDIO_PYTHON || gatewayEnv.QI_AUDIO_PYTHON);
  const audioPython = detectedAudio.bin;
  if (!detectedAudio.ready) {
    console.warn(
      '[qi-gateway] 警告：未检测到已安装 sounddevice 的 Python，输入 talk 时桌面音频会失败。\n'
      + '  请先执行：python3 -m venv ~/.qi-audio-venv && ~/.qi-audio-venv/bin/pip install sounddevice',
    );
  } else {
    console.log('[qi-gateway] 已自动匹配桌面音频 Python：%s', audioPython);
  }

  if (syncEnv) {
    syncGatewayEnvFile(envPath, {
      QI_DSH_ORIGIN: live.origin,
      QI_SYNC_CURSOR_FIELD: live.syncCursorField,
      ...(gatewayEnv.QI_DSH_API_TOKEN ? {} : { QI_DSH_API_TOKEN: live.token }),
      ...(gatewayEnv.QI_AUDIO_PYTHON ? {} : { QI_AUDIO_PYTHON: audioPython }),
    });
    console.log('[qi-gateway] 已自动同步 QI_DSH_ORIGIN 到 local-gateway/.env');
  }

  const mossKey = (process.env.MOSS_API_KEY || gatewayEnv.MOSS_API_KEY || '').trim();
  if (!mossKey) {
    console.error('[qi-gateway] 未检测到 MOSS_API_KEY。请在 local-gateway/.env 或环境变量中配置后再启动。');
    process.exitCode = 1;
    return;
  }

  const distEntry = join(GATEWAY_ROOT, 'dist', 'dsh', 'client.js');
  if (!existsSync(distEntry)) {
    console.log('[qi-gateway] 检测到 local-gateway 尚未编译，正在执行 npm run build...');
    const build = spawnSync('npm', ['run', 'build'], { cwd: GATEWAY_ROOT, stdio: 'inherit' });
    if (build.status !== 0) {
      console.error('[qi-gateway] local-gateway 编译失败，请先在 local-gateway 目录执行 npm install && npm run build。');
      process.exitCode = build.status ?? 1;
      return;
    }
  }

  const child = spawn(
    process.execPath,
    ['--env-file-if-exists=.env', 'host/main.mjs'],
    {
      cwd: GATEWAY_ROOT,
      stdio: 'inherit',
      env: {
        ...process.env,
        QI_DSH_ORIGIN: live.origin,
        QI_DSH_API_TOKEN: live.token,
        QI_SYNC_CURSOR_FIELD: live.syncCursorField,
        QI_AUDIO_PYTHON: audioPython,
      },
    },
  );

  const forward = (sig) => {
    if (!child.killed) child.kill(sig);
  };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));

  const code = await new Promise((resolve) => {
    child.once('exit', (exitCode) => resolve(exitCode ?? 0));
  });
  process.exitCode = code;
}

main().catch((error) => {
  console.error('[qi-gateway]', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
