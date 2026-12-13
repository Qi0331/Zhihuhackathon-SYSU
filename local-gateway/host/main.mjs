import { createInterface } from 'node:readline';
import { VoiceSchedule, stillPending } from './scheduling.mjs';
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
        changed();
        ctx.signal.removeEventListener('abort', abort);
        resolve(ok && interactive);
      };
      const abort = () => done(false);
      approvals.set(nonce, done);
      ctx.signal.addEventListener('abort', abort, { once: true });
    });
  }
  const tools = createDshTools(client, authorize, workspaces);
  let notify, revision = 0, synced = false;
  function changed() { revision++; notify?.(); }
  const start = performance.now(), refs = new Map();
  function trace(stage, id) {
    if (env.QI_VOICE_TRACE !== '1') return;
    if (!refs.has(id)) refs.set(id, refs.size + 1);
    console.log(JSON.stringify({ stage, ref: refs.get(id), ms: Math.round(performance.now() - start) }));
  }
  const schedule = new VoiceSchedule(store, env.QI_VOICE_SCHEDULING, changed, trace, notice);
  if (schedule.extended) schedule.protected = () => approvals.size || !synced;
  if (store.uncertain()) notice('有汇报未确认播完，请核对任务状态。');
  function stopRun(run) {
    audio?.stop(run);
    if (voice.epoch !== undefined) voice.cancelResponse(run, voice.epoch);
  }
  function clearAudio() {
    interactive = false;
    schedule.reset();
    audio?.close();
    audio = undefined;
    for (const approve of approvals.values()) approve(false);
  }
  const voice = new VoiceSessionManager({
    // Forward the plugin's safety-checked wording without conversational rewrites.
    reportMode: 'speech',
    tools: tools.registry, onDisconnect: clearAudio,
    onSubmission: schedule.enabled || env.QI_VOICE_SCHEDULING === 'observe'
      ? schedule.submission.bind(schedule) : undefined,
    onAudio: (context, pcm, epoch) => {
      lastActivity = Date.now();
      if (schedule.policy === 'observe') schedule.observe({ action: 'pcm', data: context });
      if (!schedule.enabled || schedule.audio(context)) audio?.audio(context, pcm, epoch);
    },
    onEvent: (event, epoch) => {
      if (schedule.policy === 'observe') schedule.observe(event);
      if (schedule.enabled) {
        schedule.event(event, stopRun);
        if (schedule.blocked.has(event.data?.run_id)) return;
      }
      if (schedule.enabled && event.action === 'response.interrupted') {
        audio?.event({ ...event, action: 'response.audio.stop' }, epoch);
      } else audio?.event(event, epoch);
    }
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
      if (schedule.enabled) device.onReceipt = receipt => schedule.receipt(receipt);
      if (schedule.policy === 'observe') {
        device.onReceipt = receipt => schedule.observe({ action: receipt.action, data: receipt });
      }
      try {
        await device.ready;
        stop.signal.throwIfAborted();
        if (audio !== device) throw new Error('Voice opening superseded');
        if (voice.state === 'disconnected' && voice.sessionId) await voice.resume();
        else await voice.start(env, { configuration: { instructions:
          '接管已有会话后主动汇报 handover 中有依据的目标、进展和待决项。若摘要不可用请明说。操作前查询绑定版本。仅在用户明确要求停止 DSH 工作时调用取消工具。' +
          '提交前不要宣称已受理。qi_submit_task 返回 accepted 后，只用一句短话确认一次，已经说过就结束本轮。不要复述任务、再次查询或重提。进展和结果由系统主动播报。用户另行询问时再查。' } });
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
  signal.addEventListener('abort', changed);
  async function matches(event) {
    const result = await client.getBinding().send(signal);
    if (result.kind !== 'success') throw new Error('Binding unavailable');
    return result.data.bound && result.data.session_id === event.session && result.data.binding_version === event.version;
  }
  async function deliver() {
    while (!signal.aborted) {
      const before = revision;
      try {
        const event = synced && !approvals.size && schedule.select();
        if (event) {
          const target = schedule.extended ? schedule.plan()?.target : undefined;
          const turn = schedule.turn;
          trace('prepare', event.id);
          if (!await matches(event)) {
            store.mark(event.id, 'obsolete');
            continue;
          }
          await wake();
          const epoch = voice.epoch;
          if (epoch === undefined) throw new Error('Voice unavailable');
          if (schedule.extended) {
            let valid;
            try {
              valid = await stillPending(client, event, signal);
            } catch {
              store.retryQuestion(event.id);
              trace('retry_question', event.id);
              notice('待决状态暂时无法核实，保留问题等待重试。');
              continue;
            }
            if (!valid) {
              store.mark(event.id, 'obsolete');
              trace('obsolete', event.id);
              continue;
            }
          }
          if (!await matches(event)) {
            store.mark(event.id, 'obsolete');
            trace('obsolete', event.id);
            continue;
          }
          if (synced && !approvals.size && !signal.aborted && voice.epoch === epoch &&
              (!schedule.extended || turn === schedule.turn)) {
            await schedule.deliver(voice, event, epoch, signal, target, run => audio.stop(run));
            lastActivity = Date.now();
            if (!schedule.enabled) continue;
          }
        }
        if ((schedule.active && performance.now() - schedule.active.since > 90000)
            || [...schedule.started.values()].some(at => performance.now() - at > 90000)) {
          if (schedule.active) schedule.finish('uncertain');
          await voice.end();
        }
        if (!interactive && !schedule.active && voice.state === 'active' && Date.now() - lastActivity > 60000) {
          clearAudio();
          await voice.end();
        }
      } catch { if (!signal.aborted) notice('待播事件已保留，等待绑定、语音或音频恢复。'); }
      if (!signal.aborted && before === revision) await new Promise(resolve => {
        const timer = setTimeout(done, 1000);
        function done() { clearTimeout(timer); notify = undefined; resolve(); }
        notify = done;
      });
    }
  }
  console.log('网关已启动，等待插件同步。talk 开启麦克风，end 结束对话，quit 退出。');
  try {
    await Promise.all([deliver(), consumeDshEvents(client, {
      applySnapshot: async data => {
        const cursor = store.applySnapshot(data, 'event_cursor');
        synced = true;
        if (schedule.enabled) schedule.changed(data.binding_version, stopRun);
        changed();
        notice('DSH 快照已同步，正在订阅工作事件。');
        return cursor;
      },
      enqueueEvent: async (event, speak, status) => {
        if (speak) trace('sse', event.event_id);
        store.enqueue(event, speak, status, schedule.enabled, schedule.extended);
        if (speak) trace('queued', event.event_id);
        if (schedule.enabled && ['session.bound','session.unbound'].includes(event.type))
          schedule.changed(event.binding_version_at_event, stopRun);
        if (schedule.enabled) changed();
      },
      checkpoint: async id => store.checkpoint(id),
      onRecovery: reason => {
        if (schedule.extended && reason === 'snapshot') synced = false;
        notice('事件订阅正在恢复，请核对插件、Token 和快照游标配置。');
      }
    }, signal, store.cursor)]);
  } finally {
    shutdown();
    await commandQueue;
    await voice.end().catch(() => {});
    store.close();
  }
}

const configErrors = new Map([
  ['Invalid DSH loopback origin', '请将 QI_DSH_ORIGIN 设为 DSH 实际监听的本机地址，例如 http://127.0.0.1:3080。'],
  ['Invalid DSH token', 'QI_DSH_API_TOKEN 为空或无效。请填写当前 DSH 实例的小七插件 api-token，不能复用 MOSS_API_KEY。'],
  ['Invalid MOSS_API_KEY', 'MOSS_API_KEY 为空或无效，请检查本机配置。'],
  ['Invalid user', 'MOSS_USER 不能为空，未使用时请移除该配置。']
]);

main(process.env).catch(error => {
  // Only print known diagnostics. Other errors can include credentials or session data.
  console.error(configErrors.get(error?.message) ??
    '网关启动或运行失败。请检查 Node 版本、本地配置及是否已有相同配置的实例。');
  process.exitCode = 1;
});
