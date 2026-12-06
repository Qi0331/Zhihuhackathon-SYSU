import { API_PREFIX, SYNC_CURSOR_FIELD } from './config.js';

const SETTING_ALIASES = {
  'click-bind': 'followDesktopClick',
  followDesktopClick: 'followDesktopClick',
  'sync-view': 'syncDesktopViewOnVoiceBind',
  syncDesktopViewOnVoiceBind: 'syncDesktopViewOnVoiceBind',
  'manual-turns': 'reportManualTurns',
  reportManualTurns: 'reportManualTurns',
};

function parseToggle(raw) {
  const lower = String(raw || '').trim().toLowerCase();
  if (lower === 'on' || lower === 'true' || lower === '1') return true;
  if (lower === 'off' || lower === 'false' || lower === '0') return false;
  if (lower === 'reset' || lower === 'default') return null;
  return undefined;
}

export function createQiCommandDefinition({
  store,
  options,
  sse,
  sessionAuth,
  focus,
  getOrigin,
}) {
  function formatStatus(currentAgentSessionId) {
    const binding = store.getBinding();
    const mode = store.getReportingMode();
    const opts = options.snapshot();
    const origin = getOrigin?.() || '(webServer 未就绪)';
    const tokenConfigured = Boolean(options.getApiToken());
    const activeTasks = binding.bound && binding.session_id
      ? store.listTasks({ session_id: binding.session_id, limit: 20 })
        .filter((t) => !['completed', 'failed', 'cancelled'].includes(t.status)).length
      : 0;

    return [
      '小七 DSH 插件状态（V1.0）',
      `- 接口基址：${origin}${API_PREFIX}`,
      `- 同步游标字段：${SYNC_CURSOR_FIELD}（当前最新：${store.getLatestEventId() ?? 'null'}）`,
      `- 访问令牌：${tokenConfigured ? '已配置' : '未配置（请设置 QI_DSH_API_TOKEN 或插件 apiToken）'}`,
      `- 当前绑定会话：${binding.bound ? binding.session_id : '未绑定'}（version=${binding.binding_version}${currentAgentSessionId && currentAgentSessionId === binding.session_id ? '，即本会话' : ''}）`,
      `- 桌面焦点探针：${focus?.getDiagnostics?.()?.connected ? '已连接' : '等待桌面渲染进程'}（最近点击：${focus?.getLastReportedSessionId?.() ?? '暂无'}）`,
      `- 汇报模式：${mode.mode}（revision=${mode.revision}）`,
      `- SSE 在线网关：${sse.clientCount()} ｜ 当前会话活跃插件任务：${activeTasks}`,
      `- 可调开关：click-bind=${opts.follow_desktop_click ? 'on' : 'off'} ｜ sync-view=${opts.sync_desktop_view_on_voice_bind ? 'on' : 'off'} ｜ manual-turns=${opts.report_manual_turns ? 'on' : 'off'}`,
    ].join('\n');
  }

  function formatHelp() {
    return [
      '小七插件命令（/qi）：',
      '- /qi status — 查看接口地址、当前主会话、汇报模式与开关状态',
      '- /qi bind — 立即将当前聊天会话设为小七主绑定会话',
      '- /qi unbind — 解除绑定（不停止正在运行的会话）',
      '- /qi mode brief|detailed — 切换 L1 关键进展汇报频率模式',
      '- /qi set click-bind on|off|reset — 开关「桌面点击即主会话」',
      '- /qi set sync-view on|off|reset — 开关「语音切换时同步切屏」',
      '- /qi set manual-turns on|off|reset — 开关「主会话手动任务主动播报」',
    ].join('\n');
  }

  return {
    name: 'qi',
    description: '查看或调整小七（Qi）语音助手插件绑定与汇报模式',
    input: { hint: 'status | bind | unbind | mode brief|detailed | set click-bind|sync-view|manual-turns on|off' },
    handler(invocation) {
      const tokens = String(invocation.rawInput || '').trim().split(/\s+/).filter(Boolean);
      const sub = (tokens[0] || 'status').toLowerCase();
      const sessionId = invocation.agent?.id;

      if (sub === 'status') {
        return { kind: 'success', text: formatStatus(sessionId) };
      }
      if (sub === 'help') {
        return { kind: 'success', text: formatHelp() };
      }
      if (sub === 'bind') {
        if (!sessionId) return { kind: 'error', text: '无法识别当前会话 ID' };
        const result = store.bindSession(sessionId);
        if (result.changed) {
          sessionAuth.onBindingChanged(result.previous_session_id, result.session_id);
          sse.publish({
            type: 'session.bound',
            session_id: result.session_id,
            task_id: null,
            level: null,
            notify: false,
            summary: '已通过 /qi 命令切换当前主会话',
            is_current_binding_at_event: true,
            binding_version_at_event: result.binding_version,
          });
        }
        return {
          kind: 'success',
          text: `已将当前会话设为小七主会话（session=${result.session_id}，binding_version=${result.binding_version}）`,
        };
      }
      if (sub === 'unbind') {
        const result = store.unbindSession();
        if (result.changed) {
          sessionAuth.onBindingChanged(result.previous_session_id, null);
          if (result.previous_session_id) {
            sse.publish({
              type: 'session.unbound',
              session_id: result.previous_session_id,
              task_id: null,
              level: null,
              notify: false,
              summary: '已通过 /qi 命令解除主会话绑定',
              is_current_binding_at_event: false,
              binding_version_at_event: result.binding_version,
            });
          }
        }
        return {
          kind: 'success',
          text: `已解除小七绑定（binding_version=${result.binding_version}），原会话将继续工作。`,
        };
      }
      if (sub === 'mode') {
        const nextMode = (tokens[1] || '').toLowerCase();
        if (nextMode !== 'brief' && nextMode !== 'detailed') {
          return { kind: 'error', text: '用法：/qi mode brief 或 /qi mode detailed' };
        }
        const updated = store.setReportingMode(nextMode);
        return {
          kind: 'success',
          text: `已切换汇报模式为 ${updated.mode}（revision=${updated.revision}）`,
        };
      }
      if (sub === 'set') {
        const key = SETTING_ALIASES[tokens[1]];
        const value = parseToggle(tokens[2]);
        if (!key || value === undefined) {
          return {
            kind: 'error',
            text: '用法：/qi set <click-bind|sync-view|manual-turns> <on|off|reset>',
          };
        }
        const snapshot = options.setOverride(key, value);
        let extra = '';
        if (key === 'followDesktopClick' && snapshot.follow_desktop_click && focus?.syncCurrentFocus) {
          const synced = focus.syncCurrentFocus(sessionId);
          if (synced?.sessionId) {
            extra = `\n已同步当前屏幕主会话：${synced.sessionId}（binding_version=${synced.bindingVersion}）`;
          }
        }
        return {
          kind: 'success',
          text: `已更新小七开关：click-bind=${snapshot.follow_desktop_click ? 'on' : 'off'} ｜ sync-view=${snapshot.sync_desktop_view_on_voice_bind ? 'on' : 'off'} ｜ manual-turns=${snapshot.report_manual_turns ? 'on' : 'off'}${extra}`,
        };
      }

      return { kind: 'error', text: `未知子命令：${sub}\n\n${formatHelp()}` };
    },
  };
}
