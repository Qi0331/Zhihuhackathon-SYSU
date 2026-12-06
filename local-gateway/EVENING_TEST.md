# 小七桌面网关联调入口

当前状态（2026-12-07）：本地 `dsh/plugin-v1` 工作区已通过插件 73/73、网关 130/130 回归，以及真实 DSH 业务和普通待决问题的语音闭环；其他场景仍需逐项验证。安装、自动启动、N+1 绑定与日常用法统一从[插件 README](../dsh-plugin/README.md)开始。以下保留手动连接网关及 Windows/PowerShell 的入口，尚未进行 Windows 实机验收；无需切到旧的 `feat/gateway-host` 分支。

## 开始前两边对齐

| 谁提供 | 今晚需要什么 |
| --- | --- |
| 网关电脑 | Node.js ≥22.19、Python 3、可用的默认麦克风和输出设备；建议使用耳机，减少回声 |
| MOSS | 可用的 MOSS_API_KEY，真实语音连接会使用服务额度 |
| DSH 插件 | 正在运行的 V1.0 本机 HTTP/SSE 路由、宿主 origin、独立 Token、测试工作区 ID，以及 /sync 顶层事件游标的实际字段名 |
| 测试数据 | 单独的测试工作区、一条可接管的已有会话、一条便于引导和取消的测试任务 |

桌面适配器采用 sounddevice/PortAudio 默认设备的 16 kHz 单声道输入与 48 kHz 输出，不自动指定某款麦克风或耳机。硬件板、AEC 和设备通信单独验收；已完成与未完成项见[最新联调记录](../docs/development/DSH_DESKTOP_INTEGRATION_2026-12-07.md)。

## 启动（PowerShell）

在仓库根目录执行：

```powershell
cd local-gateway
npm install
python -m pip install sounddevice
if (!(Test-Path .env)) { Copy-Item .env.example .env }
notepad .env
```

手动启动时填写 `QI_DSH_ORIGIN`（例如 `http://127.0.0.1:<宿主端口>`，用实际数字替换端口）、`QI_DSH_API_TOKEN`、`MOSS_API_KEY` 和 `QI_SYNC_CURSOR_FIELD`（本插件为 `latest_event_id`）。`QI_WORKSPACE_IDS` 是可创建会话的 DSH 工作区 ID，多个用逗号分隔，不是目录；留空仍可操作已有绑定会话，但不能语音创建新会话。`QI_AUDIO_PYTHON` 指向已装 sounddevice 的解释器；`QI_GATEWAY_PROFILE` 用来隔离不同本地用户或插件数据集。真实凭证只放本机。

```powershell
npm test
npm start
```

`npm test` 先编译，再跑离线测试；只需更新构建时用 `npm run build`。看到“DSH 快照已同步”后输入 `talk` 开启麦克风，并保持开启以持续口头回答副任务问题。输入 `end` 关闭语音，网关继续监听。待播提醒会新建或恢复 MOSS 连接，不开启本地采音；用户要回答时需再次 `talk`。被动连接空闲约一分钟后关闭。`quit` 退出网关。这些命令不会取消 DSH 工作。

审批和取消已改为语音确认：小七完整复述操作、范围及四位确认码，等实际播完后，再口头说“确认＋四位码”或“拒绝”，不再向终端输入确认码。该确认路径仅自动化通过，尚待真实语音验收。普通单选问答和主动完成播报已在本轮通过。用户继续主任务时，先按[插件 README 的 N+1 配置](../dsh-plugin/README.md)关闭点击跟随与语音切屏，并固定副任务绑定。

## 今晚逐项记录结果

| 场景 | 操作和可观察结果 |
| --- | --- |
| 已有会话交接 | 说“接管刚才的测试项目”。绑定后应主动汇报目标和剩余工作。摘要不可用时应告知已绑定及摘要缺失。 |
| 语音与任务分别停止 | 提交测试任务，打断播报或输入 end；在 DSH 上确认任务继续。另行明确取消指定测试任务，核对任务 ID、受理状态与最终结果。 |
| 离线待播 | end 后由插件产生应播事件及后续普通事件。网关应继续接收，主动打开输出播报。暂时断开音频或 MOSS 后恢复，待播事件应可重试。 |
| 切换和重复投递 | 旧任务排队待播时切换绑定；旧提醒应被跳过。同一事件 ID 重送不会重新加入待播队列。 |
| 汇报模式和恢复 | 检查简要/详细模式下的 L1、L2 和必报终态。断开 SSE 后恢复，核对 Last-Event-ID。发生游标过期时应重新同步。 |
| 真实音频 | 确认双向能听到声音、打断可停止实际输出；检查 MOSS 接受汇报与设备播放完成两种回执。 |

事件、快照、游标和待播记录保存在当前账户的 `~/.qi-gateway/`，按插件 origin 与 profile 隔离。只运行一个相同配置实例。MOSS 已接收而本地尚未记账时进程崩溃，恢复后仍存在重复播报窗口；以真实服务的事件去重和音频表现验收。遇到问题记录分支提交、场景、事件或任务 ID、预期和实际结果，请勿上传 .env、私人摘要或数据库。

[任务交接与完整验收清单](DEVELOPMENT_HANDOFF.md) · [V1.0 契约](../docs/protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md)
