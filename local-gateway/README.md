# 小七本地语音网关（协议、通信与播放协调基础）

板载麦克风与扬声器联调请从 [ST7789 设备语音网关](st7789/README.md) 开始，含回声控制、启动方式和 40 厘米复测步骤。


状态：桌面网关已与真实 DSH 的 M2 插件完成 HTTP/SSE 回归，58 项桌面网关回归通过。完整语音和设备按 009 验收。 [联调说明](EVENING_TEST.md) · [M2 验证记录](../docs/dsh-plugin/11-m2-host-validation.md)

## M4 软件集成

[M4-7 至 M4-9 启动、自检、故障回归与上板交接](../docs/dsh-plugin/21-m4-recovery-and-handoff.md) 包含同包复测和停用步骤。默认文件隔离未通过，继续仅使用合成数据。

[ST7789 工作流工具](st7789/README.md#dsh-工作流工具) 默认关闭，启用时由 Python 网关接收事件并持久化待播队列。[复用与宿主矩阵](../docs/dsh-plugin/19-m4-workflow-validation.md) 和 [M4-4 至 M4-6 回归](../docs/dsh-plugin/20-m4-voice-validation.md) 记录两条路径、模拟语音和真实工作模型结果。[阶段 4 真实语音对照](../docs/dsh-plugin/27-voice-comparison.md)记录报告入口、服务转写及听辨结果。实体设备待验。

## 历史任务与开发交接

当前任务005初版已提交 [PR #5](https://github.com/Qi0331/Zhihuhackathon-SYSU/pull/5)，尚未验收。本分支已开发 [006 DSH HTTP 客户端](https://github.com/Qi0331/Zhihuhackathon-SYSU/issues/6)。先阅读 [开发交接与待办](DEVELOPMENT_HANDOFF.md)，007 工具适配已开发并隔离005重放风险，008 已开发，下一任务为009集中验收。

2026-12-05 用户决定暂缓测试，先完成开发再集中测试。下列环境命令用于后续集中验收，当前不执行；已有历史验证结果未在本次交接中重新核实。

## 开发环境

推荐 Node.js 22 LTS（至少 22.19.0，与社区插件的最低要求一致）。在本目录运行：

```sh
npm install
npm test
```

`npm test` 编译 TypeScript 并运行离线单元测试，不连接 MOSS，不消耗额度。首次依赖安装后应生成并审查 package-lock.json；当前未能访问 npm registry，尚未生成锁文件。

API Key 由调用方提供的本地环境变量读取。`.env.example` 是空密钥示例，不自动加载；不得将真实密钥写入源码、Git、固件、前端或日志。

## 已有实现

- `src/moss/protocol.ts`：连接 URL、鉴权配置、会话请求、事件解析及音频片段标识；默认 PCM 参数依据官方文档。
- `src/moss/handshake.ts`：单连接初始化握手，等待 session_attached 和可选 session.updated 成功后才允许生成 mic_state 请求；拒绝非预期会话配置。
- `test/protocol.test.mjs`：正常流程、非法事件、缺失密钥、配置失败、顺序及状态检查。

- `src/moss/client.ts`：单次 WebSocket 连接、握手超时、麦克风开关、PCM 收发与片段关联、上行缓冲限制、错误及关闭通知。暂用 Node.js 内置 WebSocket（支持鉴权请求头），可注入替代传输；不依赖 ws 软件包。
- `test/client.test.mjs`：五项模拟传输测试、一项本地 HTTP Upgrade 鉴权请求头测试。

初始协议代码由小七自主编写，未复制社区插件源码。默认 session 记忆范围、none 委派仅用于基础阶段，不是最终业务选型；可显式请求 client 委派。实际连接应在同一用户和选项下按官方规范恢复会话。

## 播放同步（任务 003）

- `src/moss/playback.ts`：每条连接独立维护回答及片段状态，按实际完成通知生成片段回执；服务器发送完成且队列排空才生成整条完成回执；停止时通知播放器，等待实际停止及未完成队首片段的采样数，转换为毫秒。已停止的回答丢弃迟到音频，重复/旧连接回调不产生回执。
- `MossClient.sendPlaybackReceipt`：仅会话就绪时发送三类回执；不改变麦克风开关。尚未将同步器与真实播放器或设备连接服务组装。
- 内部调用约定：将 MossClient 的 onEvent / onAudio 转给同步器；enqueue 返回的对象是本地不透明票据，非设备协议。仅在完整实际播放后调用 played；onStop 必须立即发起指定回答停止，停止确认前先上报完整片段，再调用 stopped；连接关闭或失败时调用方必须清空播放器并关闭同步器。播放器通知必须按每条回答 FIFO 顺序提供，发送失败应由上层关闭并清理连接，不自动重发回执。
- 默认 48 kHz 单声道 PCM16 计数；按每连接 4096 回答、每回答 65536 片段记录及 1024 待完成片段限制元数据增长，均为暂定保护值，不是协议或产品指标；超限时由上层停止并清理。尚无全局播放器缓冲限制及停止确认超时。
- `test/playback.test.mjs` 新增 8 项模拟播放测试，`test/client.test.mjs` 新增 1 项回执发送测试；与此前 16 项一起回归通过。

## 语音会话生命周期（任务 004）

- `src/moss/lifecycle.ts`：单一活动语音连接的创建、显式结束、原 ID 恢复、关闭屏障及代次隔离。恢复使用相同模型、用户（可选 MOSS_USER）、委派选项和配置快照；旧连接未确认关闭时拒绝建立新连接。
- 自动重连默认关闭；显式配置 autoReconnectDelayMs 后，每次显式创建或恢复最多允许一次自动恢复尝试，仅对已就绪连接的指定网络异常生效。恢复失败保留原 ID，不静默新建；显式 end 清除恢复上下文、取消等待重连，不取消 DSH 工作。
- 默认关闭等待 5000 ms，可配置，属于暂定保护值而非正式指标。onDisconnect 必须由未来播放器与采集层实现同步清理且可重复调用，清理抛错后阻止继续连接；当前没有真实播放器实现。异步采集及播放回执必须携带创建时的 epoch，不得使用新连接代次替换旧回调；恢复不重放旧音频。
- `test/lifecycle.test.mjs`：新增 9 项模拟传输测试；Node.js 22.16.0 与 TypeScript 5.8.3 严格编译，全部 34 项回归测试通过。未验证真实 MOSS 恢复、关闭时长、服务端恢复期限或计费；进程重启恢复、主动唤起、任务记录及运行期工具配置待开发。
- 官方依据：[实时接口参考（attach_session、连接与鉴权）](https://platform.moss.cn/docs/reference/moss-live/)。自动重连策略与关闭等待是本地实现的暂定策略，不冻结产品行为。

## MOSS 工具调用框架（任务 005）

- `src/moss/tools.ts`：提供 `MossToolRegistry` 和 `MossToolRuntime`。注册时校验工具名、描述、重复项、最多 128 个工具及异步工具的 `read_only` 约束；首次创建会话快照后冻结工具列表。
- 工具定义通过 `MossClient` 的 `tools` 选项加入首次 `session.update.session.tools`，与既有 persona / instructions 配置合并；仍须等待 `session.updated` 成功后才能启用麦克风。 `VoiceSessionManager` 在连接及恢复时复用同一注册表。
- 支持 `sync`、`async_query`、`async_effect`。`async_query` 必须声明 `readOnly: true`；`async_effect` 必须声明 `readOnly: false`。异步处理器应尽快返回受理/查询结果；长时 DSH 工作由 DSH 自身继续运行，不应让一次工具调用等待整个工作流结束。
- 参数校验支持 JSON Schema 子集：object、array、string、number、integer、boolean、null、properties、required、additionalProperties、items、enum、长度/数值/数组边界。未支持的 schema 关键字会在注册时拒绝。
- 按 `call_id` 去重，兼容 `response.function_call_arguments.done` 与 `response.done` 中的重复调用项；异步执行不阻塞 WebSocket 收发；支持执行超时、并发上限、结果长度限制、错误结果封装及 `response.function_call.cancel_requested` 取消信号。取消只中止对应本地处理器并丢弃迟到结果，不代表取消 DSH 工作，也不能回滚已发生的副作用。
- 结果通过 `conversation.item.create` 回传；只在收到对应 `conversation.item.created` 确认后发送 `response.create`。确认超时会记录错误；迟到确认仍可触发一次续答。当前不对结果帧做盲目自动重试，因为官方协议没有承诺重复提交的幂等语义。
- 新增 `test/tools.test.mjs`、`test/tool-client.test.mjs`、`test/lifecycle-tools.test.mjs` 共 13 项测试，覆盖注册、schema 校验、重复调用、`response.done` 兜底、结果确认、超时、取消、迟到确认、并发释放、终态调用记录回收及客户端/生命周期集成。在本地临时验证副本中，TypeScript 严格编译通过，新增 13 项测试 **13/13 通过**。原有 34 项测试尚未使用仓库中的原始测试文件全量重跑；本次也未在项目要求的 Node.js >=22.19.0 环境运行。当前验证环境为 Node.js 22.16.0 / TypeScript 5.8.3，不能替代目标版本验收或真实 MOSS/DSH 联调。工具调用状态仅保存在当前语音连接内；断线会中止本地处理器，不提供跨连接的工具调用结果持久化。任务 007 接入 DSH 时必须依靠接口幂等键和任务状态查询处理“插件已受理但语音连接先断开”的不确定结果。
- 任务005交付时只有工具框架和模拟测试工具；尚未注册真实 `qi_*` DSH 工具、连接 DSH HTTP API 或接入 SSE。网关—DSH API V1.0 仍在 [PR #4](https://github.com/Qi0331/Zhihuhackathon-SYSU/pull/4) 审查中，不假设其已进入 `main`。

## DSH HTTP 客户端（任务 006）

`src/dsh/client.ts` 导出 `createDshClient(env, transport?, timeoutMs?)`。由宿主传入受控配置：`QI_DSH_ORIGIN` 填写 HTTP(S) loopback IP 源地址（127/8 或 [::1]，端口按宿主配置），`QI_DSH_API_TOKEN` 独立配置。默认采用原生 fetch，每次请求含响应体读取默认限时 10 秒。插件仍负责来源、Token 和会话权限校验。

各方法返回待发送操作。例如 `const op = client.submitTask({ instruction, expected_binding_version })`，再调用 `await op.send(signal)`。副作用操作在准备时保存序列化请求和幂等键。中止、超时、断线或无效响应后，受理情况可能未知；上层如决定重试，在同一进程保留并再次发送原 op，每次产生新的追踪 ID。交接摘要按契约作为无请求体的读取操作，不假设插件对它提供幂等去重。

| 客户端方法 | HTTP 方法和相对路径 |
| --- | --- |
| listWorkspaces | GET `/workspaces` |
| listSessions / createSession | GET / POST `/sessions` |
| getSession | GET `/sessions/{session_id}` |
| getBinding / bind | GET / PUT `/binding` |
| unbind | POST `/binding/unbind` |
| submitTask / listTasks | POST / GET `/tasks` |
| getTask | GET `/tasks/{task_id}` |
| guideTask | POST `/tasks/{task_id}/guidance` |
| cancelTask | POST `/tasks/{task_id}/cancel` |
| handoverSummary | POST `/sessions/{session_id}/handover-summary` |
| getReportingMode / setReportingMode | GET / PUT `/reporting-mode` |
| health / capabilities / sync | GET `/health`、`/capabilities`、`/sync` |

`kind` 区分 success、plugin、protocol、network、timeout 和 aborted。成功信封保留插件 data，调用方仍需检查 created/bound 和任务状态。插件错误保留 HTTP 状态、追踪 ID、code、retryable，以固定消息替换可能含私人路径的服务端自由文本。绑定冲突直接返回。客户端不自动重发、刷新绑定或降级引导/取消操作。

按 V1.0 静态核对了 17 项 HTTP 映射。任务列表、引导、设置模式、同步快照的完整返回形状及创建后绑定失败的替代表达仍需与插件核对。当前支持明确的 created=true、bound=false 部分成功。既有测试保留，新增离线用例覆盖显式重试快照、绑定冲突及地址边界。本轮未编译或运行测试；集中验证清单见[开发交接第 6 节](DEVELOPMENT_HANDOFF.md)。

## DSH 业务工具（任务 007）

宿主为每个受信语音会话创建一次 `createDshTools(client, authorize)`，将返回的 `registry` 传给 VoiceSessionManager 的 tools 选项。恢复同一语音会话时复用该实例。authorize 由本地授权层实现，每次读取或写入前核对会话、目标工作区及用户意图，取消工作需要用户明确授权。仅允许传 workspace_id。写操作使用决策时观察到的绑定版本，冲突后重新核实用户意图。健康、能力和同步留给宿主。

适配器登记 15 个工作区、会话、绑定、任务、交接及汇报模式工具。桌面宿主用 `QI_WORKSPACE_IDS` 限制语音工作区查询和创建。语音中断只取消本地等待。对不确定的提交，先查询任务并对账；宿主重新核实权限后可显式调用 retryUncertain(callId)，沿用同一操作和幂等键。进程内最多保留 4096 项写操作记录，重启后不会自动重放旧调用。

## DSH 事件与主动汇报（任务 008）

桌面和 ST7789 网关将提交结果返回给 MOSS，由 MOSS 自行简短回应。网关不追加固定语音。明确受理后，同一轮不再自动查任务，用户下一轮仍可主动询问。提交失败和结果未知沿用原处理。摘要开关设在 DSH 宿主侧，见[接入与软件复测](../docs/dsh-plugin/33-flash-integration.md)。

每个本地插件和受信语音会话运行一个 `consumeDshEvents(client, host, signal, resumeAfter?)`，结束该会话时中止 signal 并等待退出。桌面宿主通过 enqueueEvent 先持久化事件与待播状态，再推进接收游标。独立播报循环在 MOSS 确认后更新送达状态。自定义宿主也可使用以下同步投递接口：

- `applySnapshot` 接收启动或游标失效后的 `/sync` 快照，读 `event_cursor`。空日志返回起点游标。进程恢复优先采用此前持久化的 `resumeAfter`。
- `recordEvent` 将各级事件按 event_id 幂等写入受控本地存储。仅将符合策略的摘要交给 MOSS。插件决定 L1 的 notify，L2、需用户介入及终态事件按契约主动汇报。
- `voiceEpoch: () => manager.epoch` 和 `report: manager.report.bind(manager)` 连接现有语音生命周期。汇报前读取当前绑定，核实会话、绑定版本和语音连接代次。桌面宿主对 DSH 汇报显式选择 `reportMode: 'speech'`，按本次请求对应的 `response.created` 确认服务接受。客户端默认 `commentary` 仍按 `session.commentary.appended` 处理。`checkpoint` 保存已处理游标，实际播放由播放回执链路确认。
- 普通掉线以 Last-Event-ID 重连。协议损坏或 stream.resync_required 触发快照同步；快照无法补回已经过期的历史播报。45 秒无数据断流、0.5–15 秒重连等待及最近 10,000 个事件的进程内去重均为本地实现参数。确认或落盘途中断线存在重复投递窗口，需以真实服务验收。

离线用例覆盖跨块 UTF-8/CRLF、心跳、重复投递、旧会话、必报事件与过期游标。报告入口的后续实测见[语音对照](../docs/dsh-plugin/27-voice-comparison.md)，完整设备播报待 009 验收。[MOSS 汇报事件文档](https://platform.moss.cn/docs/reference/moss-live/)

## 未实现与验证边界

尚无完整产品级自动重连策略、用户身份管理、经实机验收的采集与播放器、设备服务、经实机验收的 DSH 业务链路或正式记忆策略。仅支持默认纯 PCM 媒体配置；不支持修改媒体格式。音频采集节奏由上层负责，接收不代表播放。初始化超时 15 秒、上行缓冲上限 32000 字节是可配置的暂定实现值，不是产品验收阈值。握手类只处理初始化阶段，不承担后续运行期配置或任务状态。后续不得将收到音频与实际播放等同，也不得将语音中断等同于取消工作。

官方依据（2026-12-02）：[实时对话场景指南](https://platform.moss.cn/docs/scenarios/moss-live/)、[实时接口参考](https://platform.moss.cn/docs/reference/moss-live/)；项目依据：[V1.1](../docs/PRODUCT_ARCHITECTURE_V1.1.md)、[复用调研](../docs/research/08-open-source-reuse-and-plugin-gaps.md)。

第一批记录：10 项离线测试通过。本批使用 Node.js 22.16.0 和 TypeScript 5.8.3 编译，新增 6 项测试通过（包括本地鉴权头验证）。任务 003 已重新执行全部 25 项测试，全部通过（Node.js 22.16.0 / TypeScript 5.8.3）；未在目标 Node.js 版本、全新依赖安装或真实 MOSS 连接上验证。

## 本地工作台
[资料管理鉴权与工作区授权预览](../docs/dsh-plugin/39-knowledge-spaces-k2-k3.md)（本机合成资料已验证，待联审）

[运行说明](workbench/README.md) · [从 Windows 启动](workbench/启动工作台.cmd)

