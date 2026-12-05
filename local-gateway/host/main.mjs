import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDshClient } from '../dist/dsh/client.js';
import { createDshTools } from '../dist/dsh/tools.js';
import { consumeDshEvents } from '../dist/dsh/events.js';
import { VoiceSessionManager } from '../dist/moss/lifecycle.js';
import { mossConfig } from '../dist/moss/protocol.js';
import { openAudio } from './audio.mjs';
import { openStore } from './store.mjs';

async function main(env) {
  mossConfig(env);
  const client = createDshClient(env);
  if (!env.QI_SYNC_CURSOR_FIELD?.trim()) throw new Error('Set QI_SYNC_CURSOR_FIELD');
  const workspaces = new Set((env.QI_WORKSPACE_IDS || '').split(',').map(s => s.trim()).filter(Boolean));
  const store = openStore(env.QI_DSH_ORIGIN, env.QI_GATEWAY_PROFILE || 'local');
  const stop = new AbortController();
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const approvals = new Map();
  let audio, opening, interactive = false, lastNotice = '', lastActivity = 0;
  const notice = message => {
    if (lastNotice !== message) { console.log(message); lastNotice = message; }
  };

  function authorize(name, args, ctx) {
    if (!interactive || stop.signal.aborted || ctx.signal.aborted) return false;
    if (name === 'qi_create_session') return workspaces.has(args.workspace_id);
    if (name !== 'qi_cancel_task') return true;
    const nonce = crypto.randomUUID().slice(0, 8);
    console.log('请求取消任务 %s。确认请输入 confirm %s', JSON.stringify(args.task_id), nonce);
    return new Promise(resolve => {
      const done = ok => {
        approvals.delete(nonce);
        ctx.signal.removeEventListener('abort', abort);
        resolve(ok && interactive);
      };
      const abort = () => done(false);
      approvals.set(nonce, done);
      ctx.signal.addEventListener('abort', abort, { once: true });
    });
  }
  const tools = createDshTools(client, authorize);
  function clearAudio() {
    interactive = false;
    audio?.close();
    audio = undefined;
    for (const approve of approvals.values()) approve(false);
  }
  const voice = new VoiceSessionManager({
    tools: tools.registry, onDisconnect: clearAudio,
    onAudio: (...args) => { lastActivity = Date.now(); audio?.audio(...args); },
    onEvent: (...args) => audio?.event(...args)
  });
  async function wake() {
    stop.signal.throwIfAborted();
    if (voice.epoch !== undefined) return;
    if (!opening) opening = (async () => {
      const device = openAudio(voice, () => {
        notice('桌面音频不可用，请检查 Python、sounddevice 和系统默认音频设备。');
        if (voice.state !== 'idle' && voice.state !== 'closing') void voice.end().catch(() => {});
      });
      audio = device;
      try {
        await device.ready;
        stop.signal.throwIfAborted();
        if (audio !== device) throw new Error('Voice opening superseded');
        if (voice.state === 'disconnected' && voice.sessionId) await voice.resume();
        else await voice.start(env, { configuration: { instructions:
          '接管已有会话后主动汇报 handover 中有依据的目标、进展和待决项；若摘要不可用请明说。操作前查询绑定版本。仅在用户明确要求停止 DSH 工作时调用取消工具。' } });
        lastActivity = Date.now();
      } catch (error) { device.close(); throw error; }
    })().finally(() => { opening = undefined; });
    await opening;
  }
  function shutdown() { stop.abort(); terminal.close(); clearAudio(); }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  terminal.on('close', () => { stop.abort(); clearAudio(); });
  let commandQueue = Promise.resolve();
  terminal.on('line', input => {
    const line = input.trim();
    if (line === 'quit') { shutdown(); return; }
    if (line.startsWith('confirm ')) { approvals.get(line.slice(8))?.(true); return; }
    commandQueue = commandQueue.then(async () => {
      stop.signal.throwIfAborted();
      if (line === 'talk') {
        await wake();
        audio.microphone(true);
        interactive = true;
        console.log('语音已开启。');
      } else if (line === 'end') {
        clearAudio();
        await voice.end();
        console.log('语音已结束，DSH 事件监听继续。');
      } else console.log('命令：talk / end / quit');
    }).catch(() => notice('语音操作未完成，请检查凭证、连接和音频设备。'));
  });

  const signal = stop.signal;
  async function matches(event) {
    const result = await client.getBinding().send(signal);
    if (result.kind !== 'success') throw new Error('Binding unavailable');
    return result.data.bound && result.data.session_id === event.session && result.data.binding_version === event.version;
  }
  async function deliver() {
    while (!signal.aborted) {
      try {
        const event = store.pending();
        if (event) {
          if (await matches(event)) {
            await wake();
            const epoch = voice.epoch;
            if (epoch === undefined) throw new Error('Voice unavailable');
            if (await matches(event)) {
              await voice.report(event.summary, event.id, event.status, epoch, signal);
              lastActivity = Date.now();
            }
          }
          store.finish(event.id);
          continue;
        }
        if (!interactive && voice.state === 'active' && Date.now() - lastActivity > 60000) {
          clearAudio();
          await voice.end();
        }
      } catch { if (!signal.aborted) notice('待播事件已保留，等待绑定、语音或音频恢复。'); }
      await sleep(1000, undefined, { signal }).catch(() => {});
    }
  }
  console.log('网关已启动，等待插件同步。talk 开启麦克风，end 结束对话，quit 退出。');
  try {
    await Promise.all([deliver(), consumeDshEvents(client, {
      applySnapshot: async data => {
        const cursor = store.applySnapshot(data, env.QI_SYNC_CURSOR_FIELD);
        notice('DSH 快照已同步，正在订阅工作事件。');
        return cursor;
      },
      enqueueEvent: async (...args) => store.enqueue(...args),
      checkpoint: async id => store.checkpoint(id),
      onRecovery: () => notice('事件订阅正在恢复，请核对插件、Token 和快照游标配置。')
    }, signal, store.cursor)]);
  } finally {
    shutdown();
    await commandQueue;
    await voice.end().catch(() => {});
    store.close();
  }
}

main(process.env).catch(() => {
  console.error('网关启动或运行失败。请检查 Node 版本、本地配置及是否已有相同配置的实例。');
  process.exitCode = 1;
});
