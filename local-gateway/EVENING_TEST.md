# 小七桌面网关联调入口

本页用于现有桌面路径的对照测试。接板路径的软件集成、真实语音用例 S1–S8 和硬件交接见 [M4 任务计划](../docs/dsh-plugin/18-m4-software-integration-plan.md)。

当前版本已用真实 DSH 0.2.1-rc.3 和 M2 插件验证 HTTP/SSE、任务控制、摘要和汇报筛选。009 还需在真实 MOSS 语音和设备链路上验收。在包含网关和 M2 插件的检出目录联调。 [插件安装](../dsh-plugin/README.md) · [M2 验收记录](../docs/dsh-plugin/11-m2-host-validation.md)

## 开始前两边对齐

| 谁提供 | 今晚需要什么 |
| --- | --- |
| 网关电脑 | Node.js ≥22.19、Python 3、可用的默认麦克风和输出设备；建议使用耳机，减少回声 |
| MOSS | 可用的 MOSS_API_KEY，真实语音连接会使用服务额度 |
| DSH 插件 | 正在运行的本机 HTTP/SSE 路由、宿主 origin、独立 Token，以及 `/sync` 顶层游标字段（M1 默认 `event_cursor`） |
| 测试数据 | 单独的测试工作区和两条可接管的已有会话，用于任务提交与绑定切换 |

桌面适配器采用默认设备的 16 kHz 单声道输入与 48 kHz 输出。硬件板、AEC 和设备通信单独验收。

## 启动（PowerShell）

在仓库根目录执行：

```powershell
cd local-gateway
npm install
python -m pip install sounddevice
if (!(Test-Path .env)) { Copy-Item .env.example .env }
notepad .env
```

填写 `QI_DSH_ORIGIN`（使用实际本机端口）、`QI_DSH_API_TOKEN`、`MOSS_API_KEY` 和允许语音访问的 `QI_WORKSPACE_IDS`（用逗号分隔）。`QI_AUDIO_PYTHON` 指向已装 sounddevice 的解释器，`QI_GATEWAY_PROFILE` 用来隔离不同本地用户或插件数据集。真实凭证只放本机。V1.0.2 的同步游标字段固定为 `event_cursor`。

```powershell
npm test
npm start
```

`npm test` 先编译，再跑离线测试。若已经完成编译可直接启动；单独编译用 `npm run build`。看到“DSH 快照已同步”后输入 `talk` 开启麦克风。输入 `end` 关闭语音，网关继续监听。待播提醒会新建或恢复 MOSS 连接，不开启本地采音；用户要回答时输入 `talk`。被动连接空闲约一分钟后关闭。`quit` 退出网关。明确取消 DSH 工作时，桌面终端会显示目标任务并要求输入一次确认码。

## 今晚逐项记录结果

| 场景 | 操作和可观察结果 |
| --- | --- |
| 已有会话交接 | 说“接管刚才的测试项目”。绑定后应主动汇报目标和剩余工作。摘要不可用时应告知已绑定及摘要缺失。 |
| 按工作区创建或接管 | 按名称查询允许的工作区，在其中创建并绑定，或按内容查找已有会话。核对归档会话隐藏、未知工作区报错及白名单过滤。 |
| 语音与任务分别停止 | 提交测试任务，打断播报或输入 end；在 DSH 上确认任务继续。另测条件插话、排队追加和取消排队任务。活动任务应返回 `CANCEL_UNSAFE`。 |
| 离线待播 | end 后由插件产生应播事件及后续普通事件。网关应继续接收，主动打开输出播报。暂时断开音频或 MOSS 后恢复，待播事件应可重试。 |
| 切换和重复投递 | 旧任务排队待播时切换绑定；旧提醒应被跳过。同一事件 ID 重送不会重新加入待播队列。 |
| 汇报模式和恢复 | 检查两种模式都能汇报 L2 和必报终态，简要模式只播放高档 L1。断开 SSE 后恢复，核对 Last-Event-ID。发生游标过期时应重新同步。 |
| 真实音频 | 确认双向能听到声音、打断可停止实际输出；检查 MOSS 接受汇报与设备播放完成两种回执。 |

事件、快照、游标和待播记录保存在当前账户的 `~/.qi-gateway/`，按插件 origin 与 profile 隔离。只运行一个相同配置实例。MOSS 已接收而本地尚未记账时进程崩溃，恢复后仍存在重复播报窗口；以真实服务的事件去重和音频表现验收。遇到问题记录分支提交、场景、事件或任务 ID、预期和实际结果，请勿上传 .env、私人摘要或数据库。

[任务交接与完整验收清单](DEVELOPMENT_HANDOFF.md) · [V1.0.2 契约](../docs/protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md)
