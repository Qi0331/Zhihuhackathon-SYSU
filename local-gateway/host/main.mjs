import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDshClient } from '../dist/dsh/client.js';
import { createDshTools } from '../dist/dsh/tools.js';
import { consumeDshEvents } from '../dist/dsh/events.js';
import { VoiceSessionManager } from '../dist/moss/lifecycle.js';
import { mossConfig } from '../dist/moss/protocol.js';
import { openAudio } from './audio.mjs';
import { openStore } from './store.mjs';
import { createVoiceConfirmationGate } from './voice-confirmation.mjs';
import { createConfirmationPlayback } from './voice-confirmation-playback.mjs';
import { createVoiceTools } from './voice-tools.mjs';

async function main(env) {
  mossConfig(env);
  const client = createDshClient(env);
  if (!env.QI_SYNC_CURSOR_FIELD?.trim()) throw new Error('Set QI_SYNC_CURSOR_FIELD');
  const workspaces = new Set((env.QI_WORKSPACE_IDS || '').split(',').map(s => s.trim()).filter(Boolean));
  const store = openStore(env.QI_DSH_ORIGIN, env.QI_GATEWAY_PROFILE || 'local');
  const stop = new AbortController();
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const confirmation = createVoiceConfirmationGate();
  const confirmationPlayback = createConfirmationPlayback({ gate: confirmation });
  let audio, opening, interactive = false, lastNotice = '', lastActivity = 0;
  const notice = message => {
    if (lastNotice !== message) { console.log(message); lastNotice = message; }
  };

  function authorize(name, args, ctx) {
    if (!interactive || stop.signal.aborted || ctx.signal.aborted) return false;
    if (name === 'qi_create_session') return workspaces.has(args.workspace_id);
    return true;
  }
  const baseTools = createDshTools(client, authorize);
  const tools = createVoiceTools({ registry: baseTools.registry, gate: confirmation,
    isActive: () => interactive && !stop.signal.aborted,
    onPrepared: (result, epoch) => confirmationPlayback.prepared(result, epoch),
  });
  function clearAudio() {
    interactive = false;
    audio?.close();
    audio = undefined;
    tools.clear();
    confirmationPlayback.clear();
  }
  const voice = new VoiceSessionManager({
    tools: tools.registry, onDisconnect: clearAudio,
    toolRuntime: { inputEvidence: () => confirmation.snapshot() },
    onAudio: (...args) => { lastActivity = Date.now(); audio?.audio(...args); },
    onEvent: (event, epoch) => {
      confirmation.observeInput(event, epoch);
      confirmationPlayback.event(event, epoch);
      audio?.event(event, epoch);
    },
  });
  async function wake() {
    stop.signal.throwIfAborted();
    if (voice.epoch !== undefined) return;
    if (!opening) opening = (async () => {
      const device = openAudio(voice, () => {
        notice('桌面音频不可用，请检查 Python、sounddevice 和系统默认音频设备。');
        if (voice.state !== 'idle' && voice.state !== 'closing') void voice.end().catch(() => {});
      }, { onPlaybackReceipt: (receipt, epoch) => confirmationPlayback.receipt(receipt, epoch) });
      audio = device;
      try {
        await device.ready;
        stop.signal.throwIfAborted();
        if (audio !== device) throw new Error('Voice opening superseded');
        if (voice.state === 'disconnected' && voice.sessionId) await voice.resume();
        else await voice.start(env, { configuration: { instructions:
          '你是小七，用户在做主任务，你协助一个已绑定的 DSH 副任务。副任务的提出、待决问题、审批、取消和完成汇报都通过语音对话；不要要求用户切到 DSH 或终端确认。接管后汇报 handover 中有依据的目标、进展和待决项；摘要不可用则明说。操作前查询绑定版本。遇到需要用户决定的通知或用户询问待决事项，调用 qi_list_interactions，完整口述问题及选项并等用户新一轮回答；不得替用户选择或将旧话语用作回答。之后用 qi_answer_question 或 qi_decide_approval 提交原生答复；submitted 仅表示提交，要继续核对任务实际进展。审批与取消会返回 confirmation_required，必须完整读出 prompt，四位短码逐个数字读，等用户听完后另说确认短码或拒绝，再用 qi_confirm_action；绝不能自行确认，也不能省略操作内容或原生权限范围。NEW_INPUT_REQUIRED 时重新口述问题并等待新回答；确认失败或过期时说明并重新开始，不声称已执行。仅在用户明确要求停止 DSH 工作时调用取消工具。' } });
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
