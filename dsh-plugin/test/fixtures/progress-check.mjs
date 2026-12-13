import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createDshClient } from '../../../local-gateway/dist/dsh/client.js';
import { consumeDshEvents } from '../../../local-gateway/dist/dsh/events.js';
import { timing } from './progress-observation.mjs';

const tasks = {
  A: '排查测试环境登录失败，修复后运行相关测试。项目操作为 inspect、fix、login、refresh。',
  B: '根据两份离线方案资料，给出选型建议和待验证项。资料入口为 alpha、beta。',
  C: '整理验收清单，补齐检查并说明哪些还不能验证。项目操作为 checklist、signature、replay、delivery。',
  D: '先排查两个模块的异常。项目操作为 inspect、login、search。',
};
const expectedResults = {
  A: '已修正配置项，普通登录和刷新令牌测试分别通过。',
  B: '建议甲，断网可用，冲突策略待验证。乙必须联网。',
  C: '签名通过，回放失败，交付因依赖不可用未执行。',
  D: '登录字段大小写不一致，未修改。',
};

// Do not start exporting model text if the bundle changes in a later phase.
const baseline = new Set([
  'DSH 已接受任务。', '任务已进入 DSH 队列。', 'DSH 已开始执行任务。',
  'DSH 已给出阶段性说明，工作仍在进行。', 'DSH 已完成任务，请在电脑查看结果。',
  'DSH 有一项工具调用已等待结果至少 60 秒，当前工作可能卡住。',
  'DSH 的工具调用连续三次失败，当前工作可能卡住。',
]);

async function send(operation) {
  const response = await operation.send(AbortSignal.timeout(8000));
  assert.equal(response.kind, 'success', response.code ?? response.kind);
  return response.data;
}

export async function observe({ root, origin, token, version, live, waitFor, progressPrompt }) {
  const client = createDshClient({ QI_DSH_ORIGIN: origin, QI_DSH_API_TOKEN: token });
  const stop = new AbortController();
  const seen = [];
  const stream = consumeDshEvents(client, {
    async applySnapshot(data) { return data.event_cursor; },
    async enqueueEvent(event, speak) { seen.push({ event, speak }); },
  }, stop.signal, 'evt-000000000000');
  const report = { version, model: live ? 'deepseek-account/deepseek-flash' : 'qi-m0-fixture/fixture',
    progressPrompt, mode: 'detailed', cases: {} };
  const path = file => join(root, file);
  async function ready(file, timeout) {
    await waitFor(() => {
      if (existsSync(path('progress-error'))) throw new Error('Observer stopped at ' + file);
      return existsSync(path(file));
    }, file, timeout);
    return JSON.parse(await readFile(path(file), 'utf8'));
  }

  try {
    const sessions = await ready('progress-ready.json');
    await send(client.setReportingMode(report.mode));
    for (const [key, prompt] of Object.entries(tasks)) {
      await ready(key + '-ready');
      const session_id = sessions[key];
      const binding = await send(client.bind({ session_id, expected_binding_version: (await send(client.getBinding())).binding_version }));
      const v = { expected_binding_version: binding.binding_version };
      const { task_id } = await send(client.submitTask({ ...v, instruction: prompt + '仅使用离线合成项目工具 qi_project。' }));
      if (key === 'D') {
        await waitFor(() => existsSync(path('steer-ready')) || existsSync(path('D-native.json')), 'D first operation', 90000);
        if (existsSync(path('steer-ready'))) {
          await send(client.guideTask(task_id, { ...v, delivery: 'steer', instruction: '先只看登录，暂时不要改。' }));
          await writeFile(path('steer-sent'), '1');
        }
      }
      const { rows, outcomes } = await ready(key + '-native.json', 210000);
      const events = () => seen.filter(({ event }) => event.task_id === task_id);
      await waitFor(() => events().some(({ event }) => ['task.completed', 'task.failed', 'task.cancelled'].includes(event.type)), 'terminal SSE');
      const task = await send(client.getTask(task_id));
      assert.equal(task.session_id, session_id);
      const start = Date.parse(events().find(({ event }) => event.type === 'task.started').event.occurred_at);
      const notifications = events().map(({ event, speak }) => {
        assert.ok(event.session_id === session_id && event.binding_version_at_event === binding.binding_version);
        const { type, summary, notify } = event;
        return { msFromStarted: Date.parse(event.occurred_at) - start, type, notify, speak, summary };
      });
      const terminal = notifications.at(-1);
      assert.equal(terminal.type, 'task.' + task.status);
      assert.ok(terminal.notify && terminal.speak);
      assert.ok(terminal.summary === (task.result_summary ?? task.error_summary));
      if (!live) assert.ok(terminal.summary === expectedResults[key], key + ' final excerpt mismatch');
      if (!live && key === 'C') {
        const progress = notifications.filter(n => n.type === 'task.progress');
        assert.equal(progress.length, 1);
        assert.ok(progress[0].speak && progress[0].notify && progress[0].summary === '签名通过，回放失败。');
      }
      for (const n of notifications) if (!baseline.has(n.summary)) n.summary = '[withheld]';
      const times = timing(rows);
      const updates = rows.filter(r => r.body === 'text' && r.seq !== times.finalCandidate).length;
      const progressNotices = notifications.filter(n => n.type === 'task.progress' && n.speak).length;
      report.cases[key] = { binding: binding.binding_version, rows, outcomes, ...times, updates, progressNotices, notifications };
      await writeFile(path('progress-report.json'), JSON.stringify(report, null, 2));
      console.log(key, task.status, outcomes.join(' '), { updates, progressNotices, longestGapMs: times.longestGapMs });
      assert.equal(rows.filter(row => row.source === 'task').length, 1);
      assert.equal(rows.some(row => row.source === 'other'), false);
      if (key === 'D') assert.ok(rows.some(row => row.source === 'guide'), 'D did not consume the steer');
      if (!live) {
        assert.equal(task.status, 'completed');
        assert.ok(report.cases[key].finalCandidate);
      }
    }
    return { version, model: report.model, progressPrompt, observed: Object.keys(report.cases) };
  } finally {
    stop.abort();
    await stream;
  }
}
