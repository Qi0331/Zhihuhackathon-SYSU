import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { discoverLiveDsh, GATEWAY_ROOT, parseEnvFile } from './discover.mjs';

const flags = new Set(process.argv.slice(2));
if (flags.has('--help')) {
  console.log('Usage: node scripts/verify-workflow.mjs [--preflight | --run [--controls]]\nDefault: preflight only. --run creates an isolated test session; --controls adds bounded sleep/guide/cancel checks.');
} else if ([...flags].some((flag) => !['--preflight', '--run', '--controls'].includes(flag))
  || (flags.has('--run') && flags.has('--preflight')) || (flags.has('--controls') && !flags.has('--run'))) {
  console.error(JSON.stringify({ stage: 'arguments', status: 'failed', code: 'INVALID_ARGUMENTS' }));
  process.exitCode = 1;
} else {
  await main();
}

class CheckError extends Error {
  constructor(code, status) { super(code); this.code = code; this.status = status; }
}
function check(condition, code) { if (!condition) throw new CheckError(code); }
function resultData(result) {
  if (result?.kind !== 'success') throw new CheckError(result?.code || `HTTP_${result?.kind || 'INVALID_RESULT'}`, result?.status);
  return result.data;
}
function safeError(error) {
  return {
    code: error instanceof CheckError && /^[A-Z0-9_]+$/.test(error.code) ? error.code
      : ['AbortError', 'TimeoutError'].includes(error?.name) ? 'DEADLINE_OR_INTERRUPTED' : 'CHECK_FAILED',
    ...(Number.isInteger(error?.status) ? { http_status: error.status } : {}),
  };
}
async function poll(read, accept, signal) {
  while (true) {
    signal.throwIfAborted();
    const value = await read(signal);
    if (accept(value)) return value;
    await sleep(250, undefined, { signal });
  }
}

async function main() {
  const reportDir = mkdtempSync('/tmp/qi-dsh-workflow-');
  const reportPath = join(reportDir, 'summary.json');
  const report = { run_id: randomUUID(), started_at: new Date().toISOString(), mode: flags.has('--run') ? 'run' : 'preflight', controls: flags.has('--controls'), stages: [] };
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  const tasks = new Set();
  const createdSessions = new Set();
  let live, client, createDshTools, consumeDshEvents, originalBinding, originalMode;
  let testSession, expectedVersion, toolHandlers, liveStream;
  const terminal = new Set(['completed', 'failed', 'cancelled']);

  async function step(name, fn, cleanup = false) {
    const signal = cleanup ? AbortSignal.timeout(55000) : AbortSignal.any([stop.signal, AbortSignal.timeout(55000)]);
    try {
      const detail = await fn(signal);
      const row = { stage: name, status: 'passed', ...detail };
      report.stages.push(row);
      console.log(JSON.stringify(row));
      return detail;
    } catch (error) {
      const row = { stage: name, status: 'failed', ...safeError(error) };
      report.stages.push(row);
      console.error(JSON.stringify(row));
      throw error;
    }
  }

  async function currentBinding(signal) { return resultData(await client.getBinding().send(signal)); }
  async function ownsBinding(signal) {
    const binding = await currentBinding(signal);
    return binding.bound && binding.session_id === testSession && binding.binding_version === expectedVersion;
  }
  async function requireBinding(signal) { check(await ownsBinding(signal), 'BINDING_CHANGED_EXTERNALLY'); }
  async function tool(name, args, signal, callId = randomUUID()) {
    const handler = toolHandlers.get(name);
    check(handler, 'TOOL_UNAVAILABLE');
    const response = await handler.handler(args, { callId, signal });
    if (!response?.ok) throw new CheckError(response?.code || 'TOOL_FAILED');
    if (name === 'qi_submit_task' && response.data?.task_id) tasks.add(response.data.task_id);
    return response.data;
  }
  async function queryTask(taskId, signal) {
    check(tasks.has(taskId), 'FOREIGN_TASK_REFUSED');
    const task = await tool('qi_get_task', { task_id: taskId }, signal);
    check(task.session_id === testSession, 'TASK_SESSION_MISMATCH');
    return task;
  }
  async function waitTask(taskId, status, signal) {
    return poll((active) => queryTask(taskId, active), (task) => {
      if (task.status === status) return true;
      if (terminal.has(task.status)) throw new CheckError(`UNEXPECTED_TASK_${task.status.toUpperCase()}`);
      return false;
    }, signal);
  }
  async function submitTool(instruction, signal) {
    await requireBinding(signal);
    return tool('qi_submit_task', { instruction, expected_binding_version: expectedVersion }, signal);
  }
  function startStream(cursor, parentSignal) {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, parentSignal]);
    const events = new Map();
    let ready = false;
    const done = consumeDshEvents(client, {
      async applySnapshot(snapshot) {
        check(snapshot.binding?.session_id === testSession, 'SSE_SNAPSHOT_BINDING_CHANGED');
        check(Object.hasOwn(snapshot, 'latest_event_id'), 'SYNC_CURSOR_MISSING');
        ready = true;
        return snapshot.latest_event_id;
      },
      async enqueueEvent(event, speak, status) {
        if (event.session_id !== testSession) return;
        events.set(event.event_id, {
          event_id: event.event_id, type: event.type, session_id: event.session_id,
          task_id: event.task_id, binding_version_at_event: event.binding_version_at_event,
          binding_version_at_submit: event.binding_version_at_submit, notify: event.notify, speak, status,
        });
      },
    }, signal, cursor);
    return {
      events, ready: () => ready,
      async close() {
        controller.abort();
        await Promise.race([done, sleep(5000).then(() => { throw new CheckError('SSE_CLOSE_TIMEOUT'); })]);
      },
    };
  }

  try {
    await step('discover-and-load', async () => {
      live = await discoverLiveDsh({ gatewayEnv: parseEnvFile(join(GATEWAY_ROOT, '.env')), waitMs: 0 });
      let clientModule, toolModule, eventModule;
      try {
        [clientModule, toolModule, eventModule] = await Promise.all([
          import(pathToFileURL(join(GATEWAY_ROOT, 'dist/dsh/client.js')).href),
          import(pathToFileURL(join(GATEWAY_ROOT, 'dist/dsh/tools.js')).href),
          import(pathToFileURL(join(GATEWAY_ROOT, 'dist/dsh/events.js')).href),
        ]);
      } catch { throw new CheckError('GATEWAY_BUILD_REQUIRED'); }
      createDshTools = toolModule.createDshTools;
      consumeDshEvents = eventModule.consumeDshEvents;
      client = clientModule.createDshClient({ QI_DSH_ORIGIN: live.origin, QI_DSH_API_TOKEN: live.token }, fetch, 8000);
      return { compiled_gateway_loaded: true };
    });

    await step('preflight', async (signal) => {
      const [health, capabilities, binding, mode, sessions] = await Promise.all([
        client.health().send(signal), client.capabilities().send(signal), client.getBinding().send(signal),
        client.getReportingMode().send(signal), client.listSessions({ limit: 20 }).send(signal),
      ]);
      originalBinding = resultData(binding);
      originalMode = resultData(mode);
      const caps = resultData(capabilities), listed = resultData(sessions);
      check(originalBinding.binding_version < Number.MAX_SAFE_INTEGER - 1000, 'UNSAFE_PREFLIGHT_VERSION');
      const requestId = randomUUID();
      const probe = await fetch(`${live.origin}/api/qi/v1/dsh/tasks`, {
        method: 'POST', redirect: 'error', credentials: 'omit',
        headers: { Authorization: `Bearer ${live.token}`, 'Content-Type': 'application/json', 'X-Request-ID': requestId },
        body: JSON.stringify({ instruction: 'Preflight only: this request must be rejected.', expected_binding_version: Number.MAX_SAFE_INTEGER }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      });
      const envelope = await probe.json();
      check(envelope.request_id === requestId, 'PROBE_RESPONSE_MISMATCH');
      const updated = probe.status === 400 && envelope.error?.code === 'INVALID_ARGUMENT';
      const old = probe.status === 409 && ['BINDING_VERSION_CONFLICT', 'NO_BOUND_SESSION'].includes(envelope.error?.code);
      check(updated || old, 'UNEXPECTED_PREFLIGHT_RESPONSE');
      report.runtime_fix_loaded = updated;
      return {
        health: resultData(health).status, runtime_fix_loaded: updated, originally_bound: originalBinding.bound,
        listed_sessions: listed.items.length, listed_running_sessions: listed.items.filter((item) => item.running).length,
        more_sessions_unlisted: listed.has_more, submit: Boolean(caps.tasks?.submit), sse: Boolean(caps.events?.sse),
        exact_cancel_advertised: Boolean(caps.tasks?.exact_cancel),
      };
    });
    if (!flags.has('--run')) return;
    check(report.runtime_fix_loaded, 'RESTART_DSH_TO_LOAD_FIX');

    await step('create-concurrent-idempotency', async (signal) => {
      const workspace = join(reportDir, 'workspace');
      mkdirSync(workspace, { mode: 0o700 });
      const operation = client.createSession({ cwd: workspace, bind_after_create: false });
      const results = await Promise.all([operation.send(signal), operation.send(signal)]);
      for (const result of results) if (result.kind === 'success' && result.data?.session_id) createdSessions.add(result.data.session_id);
      const [a, b] = results.map(resultData);
      check(a.session_id === b.session_id && !a.bound && !b.bound, 'CREATE_IDEMPOTENCY_FAILED');
      check(results[0].request_id !== results[1].request_id, 'REQUEST_ID_REUSED');
      testSession = a.session_id;
      const retry = resultData(await operation.send(signal));
      check(retry.session_id === testSession, 'CREATE_REPLAY_FAILED');
      return { session_id: testSession, concurrent_requests: 2, replay_verified: true };
    });

    await step('bind-through-gateway-tool', async (signal) => {
      const latest = await currentBinding(signal);
      check(latest.session_id === originalBinding.session_id && latest.binding_version === originalBinding.binding_version, 'BINDING_CHANGED_EXTERNALLY');
      const { registry } = createDshTools(client, async (name, args, context) => {
        if (context.signal.aborted) return false;
        if (name === 'qi_bind_session' || name === 'qi_handover_summary') return args.session_id === testSession;
        if (name === 'qi_get_task') return tasks.has(args.task_id);
        if (['qi_submit_task', 'qi_guide_task', 'qi_cancel_task'].includes(name)) {
          return (name === 'qi_submit_task' || tasks.has(args.task_id)) && await ownsBinding(context.signal);
        }
        return false;
      });
      toolHandlers = registry.snapshot().handlers;
      const bound = await tool('qi_bind_session', { session_id: testSession, expected_binding_version: latest.binding_version }, signal);
      expectedVersion = bound.binding_version;
      check(bound.session_id === testSession, 'BINDING_RESPONSE_MISMATCH');
      return { binding_version: expectedVersion };
    });

    let anchor, shortTask, completedEvent;
    await step('short-task-and-live-sse', async (signal) => {
      await requireBinding(signal);
      anchor = resultData(await client.sync().send(signal)).latest_event_id;
      check(typeof anchor === 'string' && anchor.length > 0, 'VALID_REPLAY_CURSOR_REQUIRED');
      liveStream = startStream(anchor, signal);
      await poll(async () => liveStream.ready(), Boolean, signal);
      const marker = `QI_LIVE_OK_${report.run_id.slice(0, 8)}`;
      const operation = client.submitTask({ expected_binding_version: expectedVersion,
        instruction: `这是小七联调。不要调用工具、读写文件或联网。只回复 ${marker}。` });
      const results = await Promise.all([operation.send(signal), operation.send(signal)]);
      for (const result of results) if (result.kind === 'success' && result.data?.task_id) tasks.add(result.data.task_id);
      const [a, b] = results.map(resultData);
      check(a.task_id === b.task_id && a.session_id === testSession && b.session_id === testSession, 'TASK_IDEMPOTENCY_FAILED');
      check(a.status === 'accepted' && b.status === 'accepted', 'ACCEPTED_RESPONSE_REQUIRED');
      check(results[0].request_id !== results[1].request_id, 'REQUEST_ID_REUSED');
      shortTask = a.task_id;
      check(resultData(await operation.send(signal)).task_id === shortTask, 'TASK_REPLAY_FAILED');
      const completed = await waitTask(shortTask, 'completed', signal);
      check(completed.result_summary?.includes(marker), 'SHORT_REPLY_MARKER_MISSING');
      completedEvent = await poll(async () => [...liveStream.events.values()].find((event) => event.task_id === shortTask && event.type === 'task.completed'), Boolean, signal);
      check(completedEvent.binding_version_at_event === expectedVersion && completedEvent.binding_version_at_submit === expectedVersion, 'EVENT_BINDING_MISMATCH');
      check(completedEvent.notify && completedEvent.speak, 'COMPLETION_NOT_REPORTABLE');
      return { task_id: shortTask, terminal_status: completed.status, event_id: completedEvent.event_id, concurrent_submit_verified: true };
    });
    await liveStream.close();
    liveStream = undefined;

    await step('valid-cursor-replay', async (signal) => {
      const replay = startStream(anchor, signal);
      try {
        const event = await poll(async () => replay.events.get(completedEvent.event_id), Boolean, signal);
        check(JSON.stringify(event) === JSON.stringify(completedEvent), 'REPLAY_EVENT_CHANGED');
        return { event_id: event.event_id, task_id: event.task_id, stable_event_verified: true };
      } finally { await replay.close(); }
    });
    await step('submit-and-query-through-gateway-tools', async (signal) => {
      const marker = `QI_TOOL_OK_${report.run_id.slice(0, 8)}`;
      const task = await submitTool(`不要调用工具、读写文件或联网。只回复 ${marker}。`, signal);
      const completed = await waitTask(task.task_id, 'completed', signal);
      check(completed.result_summary?.includes(marker), 'TOOL_REPLY_MARKER_MISSING');
      return { task_id: task.task_id, terminal_status: completed.status };
    });

    if (flags.has('--controls')) {
      const slowInstruction = '这是隔离联调。只允许通过 shell 执行一次 sleep 20；不读写文件、不联网。结束后只回复 QI_WAIT_DONE。';
      await step('queued-cancel-and-running-guidance', async (signal) => {
        const running = await submitTool(slowInstruction, signal);
        await waitTask(running.task_id, 'running', signal);
        const queued = await submitTool('不要调用工具、读写文件或联网，只回复 QI_QUEUE_MARKER。', signal);
        await waitTask(queued.task_id, 'queued', signal);
        const cancelled = await tool('qi_cancel_task', { task_id: queued.task_id, expected_binding_version: expectedVersion, reason: '取消本轮联调排队任务' }, signal);
        check(cancelled.status === 'cancel_requested', 'CANCEL_ACK_REQUIRED');
        await waitTask(queued.task_id, 'cancelled', signal);
        await tool('qi_guide_task', { task_id: running.task_id, instruction: '等待结束后只回复 QI_GUIDED，不做其他操作。', delivery: 'steer', expected_binding_version: expectedVersion }, signal);
        const completed = await waitTask(running.task_id, 'completed', signal);
        check(completed.result_summary?.includes('QI_GUIDED'), 'GUIDANCE_RESULT_NOT_CONFIRMED');
        return { running_task_id: running.task_id, cancelled_task_id: queued.task_id, guidance_result_verified: true };
      });
      await step('active-task-cancel', async (signal) => {
        const task = await submitTool(slowInstruction, signal);
        await waitTask(task.task_id, 'running', signal);
        const cancelled = await tool('qi_cancel_task', { task_id: task.task_id, expected_binding_version: expectedVersion, reason: '取消本轮联调活动任务' }, signal);
        check(cancelled.status === 'cancel_requested', 'CANCEL_ACK_REQUIRED');
        await waitTask(task.task_id, 'cancelled', signal);
        return { task_id: task.task_id, terminal_status: 'cancelled' };
      });
    }
  } catch (error) {
    report.failure = safeError(error);
    process.exitCode = 1;
  } finally {
    if (liveStream) await liveStream.close().catch(() => {});
    if (testSession && expectedVersion !== undefined) {
      await step('restore-owned-binding', async (signal) => {
        if (!await ownsBinding(signal)) return { restored: false, reason: 'BINDING_CHANGED_EXTERNALLY', user_choice_preserved: true };
        for (const taskId of tasks) {
          await requireBinding(signal);
          const task = await queryTask(taskId, signal);
          if (!terminal.has(task.status)) {
            const result = await client.cancelTask(taskId, { expected_binding_version: expectedVersion, reason: '结束本轮联调，清理本轮自建任务' }).send(signal);
            if (result.kind !== 'success' && result.code !== 'TASK_TERMINAL') throw new CheckError(result.code || 'CLEANUP_CANCEL_UNCONFIRMED');
            await poll((active) => queryTask(taskId, active), (value) => terminal.has(value.status), signal);
          }
        }
        await requireBinding(signal);
        const restored = resultData(await (originalBinding.bound
          ? client.bind({ session_id: originalBinding.session_id, expected_binding_version: expectedVersion })
          : client.unbind({ expected_binding_version: expectedVersion })).send(signal));
        const verified = await currentBinding(signal);
        check(verified.session_id === originalBinding.session_id && verified.bound === originalBinding.bound, 'RESTORE_BINDING_NOT_CONFIRMED');
        // This script never changes reporting mode: do not overwrite another actor's change.
        const mode = resultData(await client.getReportingMode().send(signal));
        return { restored: true, binding_version: restored.binding_version, reporting_mode_unchanged: mode.mode === originalMode.mode, retained_test_sessions: createdSessions.size };
      }, true).catch((error) => { report.cleanup_failure = safeError(error); process.exitCode = 1; });
    }
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    report.finished_at = new Date().toISOString();
    report.ok = !report.failure && !report.cleanup_failure;
    writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    console.log(JSON.stringify({ summary_path: reportPath, ok: report.ok }));
  }
}
