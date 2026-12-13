import { parseArgs } from 'node:util';
import {
  environmentPaths, healthPath, loadToken, loopbackOrigin, minimumNode, probeStorage, supportedNode,
} from '../lib/environment.mjs';

async function main() {
  const { values } = parseArgs({ options: { origin: { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) {
    console.log('用法：node bin/doctor.mjs [--origin http://127.0.0.1:<DSH端口>]');
    console.log('可通过 QI_DSH_ORIGIN 指定宿主地址。Token 读自插件 api-token 文件或 QI_DSH_API_TOKEN。');
    return;
  }
  function check(ok, subject, detail) {
    console.log(`${ok ? 'OK' : 'FAIL'} ${subject}  ${detail}`);
    if (!ok) process.exitCode = 1;
  }

  check(supportedNode(process.versions.node), 'Node', `${process.version}（要求 >=${minimumNode}）`);
  const origin = loopbackOrigin(values.origin ?? process.env.QI_DSH_ORIGIN);
  check(Boolean(origin), '监听地址', origin ?? '请设置实际的 DSH loopback Origin');

  const paths = environmentPaths();
  let token;
  try {
    const credential = loadToken(paths.tokenFile);
    token = credential.token;
    check(true, 'Token', credential.source === 'file' ? 'api-token 可读取' : 'api-token 不存在，已读取环境变量');
  } catch {
    check(false, 'Token', '请确认 api-token 可读取、格式正确且权限受限，或在文件不存在时设置环境变量');
  }
  try {
    probeStorage(paths.dataDir);
    check(true, '存储目录', '存在且可读写');
  } catch {
    check(false, '存储目录', '请检查 DSH_HOME 或 QI_DSH_DATA_DIR 与宿主进程的配置一致，且目录允许读写');
  }

  if (!origin || !token) {
    check(false, '原生接口', '需要有效监听地址与 Token 才能检查已加载的插件');
    return;
  }
  try {
    const response = await fetch(`${origin}${healthPath}`, {
      headers: { Authorization: `Bearer ${token}`, 'X-Request-ID': 'qi-dsh-doctor' },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      check(false, '原生接口', `健康路由返回 HTTP ${response.status}，请检查 bundle、端口与 Token`);
      return;
    }
    const body = await response.json();
    const healthy = body.request_id === 'qi-dsh-doctor' && body.data?.api_version === '1.0' &&
      typeof body.data.plugin_version === 'string' && body.data.status === 'ok';
    check(healthy, '原生接口', healthy ? '宿主已加载 bundle，Session Controller 方法齐备且 list 可调用' :
      '插件未就绪，请检查宿主原生接口和存储');
  } catch {
    check(false, '原生接口', '无法读取健康路由，请检查 DSH 已启动且监听指定端口');
  }
}

main().catch(() => {
  console.error('参数无效，运行 node bin/doctor.mjs --help 查看用法。');
  process.exitCode = 1;
});
