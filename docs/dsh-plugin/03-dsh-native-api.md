# 03 DSH 原生接口要点

> 状态：静态源码审查（2026-12-06）。依据 [deepseek-harness 841f76d3](https://github.com/deepseek-ai/deepseek-harness/tree/841f76d3c51966375ebed9b25512ebce4ac02079)，与接口规范第 15 节引用的版本相同。
> 下文保留 841f76d 的静态结论。适配本机桌面版 0.2.1-rc.3 时以实测结果为准。项目最终版本仍待确认。 [M0 核对结果](06-m0-host-validation.md) · [N8 待处理输入验证](07-n8-pending-input-validation.md)

审查文件：

- [session-controller/src/index.ts](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/api/session-controller/src/index.ts)（对外方法）
- [session-controller/src/types.ts](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/api/session-controller/src/types.ts)（请求与返回类型）
- [session-controller/src/commands.ts](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/api/session-controller/src/commands.ts)（prompt、updateQueue、cancel 的实现）
- [host/webserver/src/index.ts](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/host/webserver/src/index.ts)（路由与认证）
- 补充审查（工具调用检测）：`core/session/src/types.ts`（会话事件）、`core/tools/src/batch.ts`（工具事件写入顺序）、`core/tools/src/events.ts`（宿主工具执行事件）、`core/agent-loop/src/inbox.ts`（排队消息进入轮次）、`acp/acp/src/updates.ts`（DSH 自带的工具状态用法），链接见 §4、§5

## 1. 结论速览

| 事实 | 对插件设计的影响 |
|---|---|
| `prompt` 按 `requestId` 去重：同一会话中已接受过的 `requestId` 再次提交，直接返回 `accepted`，不会重复入队 | 幂等可以做两层：插件幂等键，加上提交前就持久化的 `requestId`。崩溃后可以用同一个 `requestId` 安全重发 |
| `cancel({sessionId})` 取消该会话当前这一轮，并保留待处理队列（`keepInbox: true`）；没有按请求取消的参数 | 精准取消必须先证明当前轮次属于目标任务；判断和取消之间仍有竞态（见 [04 §7](04-module-design.md#7-精准取消)） |
| `updateQueue` 可以对仍在队列中的某一项执行 `edit` / `remove` / `steer` | 已排队的任务可以按队列项精确移除，这是唯一真正精确的取消路径 |
| `state()` 返回 `running`、`queue`（每项可带 `rpcId`）、`pendingInput` | `queue` 中的 `rpcId` 就是插件的 `requestId`，可据此判定 `queued`；`pendingInput` 用于识别需要用户介入 |
| 仅 `pendingInput` 变化**不会**触发 `observeState` | 识别 L2 需要定时读取 `state()` 或使用 `wait`，不能只订阅 |
| `follow` 先给一份开局快照（带 `cursor`），然后是无间断的持久化事件；`SessionFollowRequest` 中没有续传参数 | 重连后需要用 `events` 分页补齐断开期间的事件 |
| 路由默认认证策略是 `required`（需要 DSH Peer），可设为 `anonymous` | 网关没有 Peer 身份，路由需要设为 `anonymous`，再由插件自行做 loopback + Token 校验 |
| `tool/call` 在审批和执行**之前**写入会话日志，`tool/result` 在执行结束后按模型给出的顺序写入，两者按 `callId` 配对 | 从持久化事件就能判断会话是否正在调用工具、调用的是哪个工具，不必挂钩执行流程（§5.1） |
| `turn/end` 带 `reason`：`completed`、`aborted`、`blocked`、`error` | 完成、取消、失败可以区分（§4） |
| 每一轮最多接收一条排队提交，另加该步边界上全部的插入消息（`next-step`） | 排队的任务各自独占一轮；只有别人插入的消息进入同一轮时，独占才会被打破（§5.2） |
| 宿主有工具执行事件：`tools/pre-execute`、`tools/execute`、`tools/post-execute` 是链式钩子，`tools/result` 只用于观察 | 链式钩子会让插件进入所有会话的工具执行路径，不建议挂；需要更低延迟时只挂 `tools/result` 和 `agent/status`（§5.3） |

## 2. 插件可注入的宿主服务

dsh-moss-live 0.1.5 声明的注入列表为 `webServer`、`sessionController`、`sessions`、`workspaceController`、`agents`、`subagents`（上游 `index.js:86`）。小七插件预计需要：

| 服务 | 用途 |
|---|---|
| `webServer` | 注册路由、读取 `getOrigin()` |
| `sessionController` | 会话与任务的全部操作 |
| `sessions` | 同步检查会话是否存在（上游用 `ctx.sessions.get(id)`） |
| `tools` | M3 知识/记忆工具：通过绑定会话 Agent 的 `agent.ctx.tools.register()` 按作用域注册，不做全局注册。 [N10 验证记录](12-n10-tool-scope-validation.md) |
| `workspaceController` | 读取工作区列表以校验 `workspace_id`。0.2.1-rc.3 没有 `list`/`get`，用 `follow` 首帧读取；插件不调用其登记、改名、删除等写方法。 [N7 验证记录](10-n7-workspace-validation.md) |

`agents` 和 `subagents` 只在需要子代理路径时使用，小七默认不需要。

## 3. Session Controller 方法

| 方法 | 签名要点 | 语义 | 插件用途 |
|---|---|---|---|
| `list` | `(req, signal) → { items: SessionSummary[] }` | 不唤醒 Agent，按活跃度排序；按 `remoteAccess.allows` 过滤 | `GET /sessions` |
| `search` | `({ query }, signal) → { items: { sessionId, snippet }[], hasMore }` | 按消息内容字面匹配，最多 20 条，摘录片段最长 240 字符 | `GET /sessions?query=` |
| `create` | `({ workspaceId? \| cwd?, sessionId?, agentPreset? }) → { sessionId, agentPreset? }` | `workspaceId` 与 `cwd` 互斥。传入的 `sessionId` 不存在时用它新建；已存在且仍为空白时复用；已运行过轮次时另建新 ID（N7）。只给 `cwd` 不会加入同目录的工作区 | `POST /sessions` |
| `resolveAgent` | `(sessionId) → { agent } \| { error }` | 恢复或取得会话 Agent | 需要实时队列时使用 |
| `prompt` | `({ requestId, sessionId, mode:'queue'\|'steer', content, clientTimeZone? }, signal) → { accepted: true }` | 先恢复会话；`queue` 进入下一轮，`steer` 插入当前轮；按 `requestId` 去重 | 提交任务、运行中引导 |
| `updateQueue` | `({ sessionId, itemId, action }) → { accepted: true }` | `action` 为 `edit`（替换文本）、`remove` 或 `steer`；`steer` 只对下一轮的队列项且 Agent 正在运行时有效 | 移除排队任务、编辑排队任务 |
| `cancel` | `({ sessionId }) → { accepted: true }` | `agent.cancel({kind:'user'}, {keepInbox:true})`；会话没有已挂载的 Agent 时报 `session/not-found` | 精准取消的最后一步（需先证明归属） |
| `state` | `({ sessionId }, signal) → SessionState` | 被动读取，不唤醒 | 判断 `queued`、运行状态、待用户处理的输入 |
| `observeState` | 流式返回完整 `SessionState` | 仅 `pendingInput` 变化不会触发 | 辅助（不能单独用于识别 L2） |
| `wait` | `({ sessionId, timeoutMs?, afterSeq?, maxMessages? }) → { reason: 'idle'\|'input-required'\|'timeout', state, output }` | 会话级等待，默认 30 秒 | 测试和诊断；不作为任务状态的依据 |
| `events` / `page`（已弃用） | `({ address, throughSeq?, beforeSeq?, maxMessages?, turnWindow? }) → { records, hasMore, cursor }` | 按消息对齐、向前翻页的历史 | 补齐跟随中断期间的事件、交接摘要 |
| `follow` | `({ address, activate?, assistantStream?, maxMessages?, turnWindow? }) → 流` | 开局快照（`header`、`cursor`、`records`、`projections`），之后是无间断的持久化事件；`assistantStream` 是只存在于进程内的展示帧 | 会话跟随器 |
| `observeEvent` | 只订阅事件，不给快照 | “就绪”只表示订阅建立 | 备选 |
| `projections` | `({ sessionId }) → baseline \| migration-required \| null` | 读取投影值 | 会话标题（键名待核对） |

## 4. 关键类型

**SessionSummary**（`list` 的条目）：`sessionId`、`updatedAt`、`running`、`blank`、`agentAvailable`，以及可选的 `parentSessionId`、`origin`、`cwd`、`projections`、`formatStatus`。

- 契约字段 `agent_available`、`running`、`blank`、`updated_at` 可以直接映射。
- `cwd` 是绝对路径，按契约 4.1 不默认暴露给 MOSS。
- 带 `parentSessionId` 的是子会话（例如子代理）；是否从语音可选列表中过滤，见待决问题 Q13。
- 标题不在 `SessionSummary` 的固定字段中，可能来自 `projections.values`，键名待核对。取不到就省略，不根据 ID 猜（契约 4.1）。

**SessionState**：

```ts
{
  cursor: number
  active: boolean
  running: boolean
  queue: { id: MessageId; placement: 'queued' | 'steering' | 'context'; rpcId?: SessionRequestId; content: JsonValue[] }[] | null
  pendingInput: ('approval' | 'question' | 'other')[]
}
```

`queue` 为 `null` 表示没有挂载的 Agent，此时无法读取队列，不能据此推断任务不在队列中。

**提交来源**：`prompt` 写入的用户消息带 `source: { kind: 'user' | 'retry', rpcId: requestId, clientTimeZone?, principal? }`。`principal` 只在调用方不是会话所有者时记录。插件在宿主进程内调用时，大概会被当作所有者，任务看起来就和用户亲手输入的一样（待核对）。

**会话事件**：定义见 [core/session/src/types.ts](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/core/session/src/types.ts)。与插件相关的有：

| 事件 | `data` | 含义 |
|---|---|---|
| `turn/start` | `{ turn }` | 打开一轮，此时尚未接收排队输入；之后的 `user/message`（单条或一批）记录进入这一步的消息 |
| `turn/end` | `{ turn, reason }` | `reason.kind` 为 `completed`、`aborted`（带取消原因）、`blocked` 或 `error`（带模型调用失败信息） |
| `step/start` / `step/end` | `{ turn, step }` | 一步 = 一次模型调用加上它请求的工具执行 |
| `user/message` | 用户消息，`source` 区分人工提交（带 `rpcId`）、`agent.inject()` 注入的上下文和目标续跑 | 提交进入某一步 |
| `assistant/message` | `{ turn, step, message, stream, usage?, interrupted? }` | 一步的助手消息；轮次中途被取消时，已输出的前缀带 `interrupted: true` |
| `assistant/attempt` | `{ turn, step, stream }` | 没有产生消息的模型尝试（失败、重试、取消） |
| `tool/call` | `{ turn, step, callId, name, arguments }` | 模型请求一次工具调用；`arguments` 是模型原样输出的 JSON 字符串 |
| `tool/result` | `{ turn, step, message, error?, meta? }` | 工具结果；`message.toolCallId` 与 `tool/call.callId` 配对，`message.isError` 表示失败，`error` 带失败标识和原因 |

宿主事件（进程内，不持久化）有 `agent/status`（`{ agent, status }`，status 为 running 等）、`agent/error`、`agent/inbox/claimed`，以及 §5.3 的工具执行事件。

**相关错误码**：`session/not-found`、`session/agent-busy`、`session/queue-item-not-found`、`session/steer-unavailable`、`session/conflict`、`session/writer-held`、`session/migration-required`、`session/invalid-time-zone`、`session/wait-timeout`、`session/observation-ended`。映射见 [04 §14](04-module-design.md#14-错误映射)。

## 5. 提交、引导、移除与取消的实现细节

摘自 `commands.ts`：

1. **提交去重**：`prompt` 在接受前后都会检查会话日志中是否已有带相同 `rpcId` 的 `user/message` 或 `agent/inbox/spliced`。已有就直接返回 `{ accepted: true }`；异常路径上也会先做这一检查再抛错。
2. **queue 与 steer**：`mode:'steer'` 调用 `agent.steer(message)`，`mode:'queue'` 调用 `agent.followup(message)`。
3. **队列操作**：在 `inbox.nextTurn` 和 `inbox.nextStep` 中查找 `itemId`，找不到时报 `session/queue-item-not-found`。`steer` 动作要求该项属于下一轮且 `agent.status === 'running'`，否则报 `session/steer-unavailable`。`remove` 同时释放该提交关联的上传附件。
4. **取消**：会话没有已挂载的 Agent 时报 `session/not-found`；该会话归属子代理时报错；否则 `agent.cancel({kind:'user'}, {keepInbox:true})`。接口只保证“取消请求已被接受”，不保证轮次已经停止。

### 5.1 工具调用的写入时机

摘自 [core/tools/src/batch.ts](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/core/tools/src/batch.ts)：

- 某个工具调用开始时，先追加 `tool/call`（第 157 行 `settlement.start`），然后才执行前置检查、审批（`pipeline.prepare`，第 159 行）和实际执行。因此“有 `tool/call`、还没有对应的 `tool/result`”表示该调用正在审批或正在执行。
- 工具结果按模型给出的调用顺序提交（“Results and contexts commit in model order”）。并行执行时，后发起但先完成的调用，其 `tool/result` 要等前面的调用提交后才写入。所以由日志推算的“仍在执行”是上限，时长也只是近似值。
- 轮次被中止时，已开始的调用会收尾并提交结果；尚未开始的调用会补写一对 `tool/call` 和 `tool/result`，结果为错误码 `TOOL_ABORTED_BEFORE_DISPATCH`。
- DSH 自带的 ACP 桥接（[acp/src/updates.ts](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/acp/acp/src/updates.ts)）正是这样用的：收到 `tool/call` 就报告为 `in_progress`，收到 `tool/result` 再按 `isError` 报告为 `completed` 或 `failed`。

### 5.2 排队提交如何进入轮次

摘自 [core/agent-loop/src/inbox.ts](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/core/agent-loop/src/inbox.ts) 的 `claim`：每到一步的边界，先取走全部 `next-step` 输入（插入当前轮的消息）；如果这一步同时要开始新的一轮，再从 `next-turn` 队列取**一条**。也就是说，排队的提交各自独占一轮；与之同轮的只可能是插入消息。轮次在第一步开始前结束时，已取走的消息会退回 `next-turn` 队首。

### 5.3 宿主的工具执行事件

摘自 [core/tools/src/events.ts](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/core/tools/src/events.ts)：

| 事件 | 调用方式 | 作用 |
|---|---|---|
| `tools/pre-execute` | 链式（waterfall） | 执行前放行、拒绝、取消或询问；审批由此发起 |
| `tools/execute` | 链式 | 包裹执行过程，可用于超时、重试、计量 |
| `tools/post-execute` | 链式 | 接受、替换、补充或拦截执行结果 |
| `tools/result` | 只通知（emit） | 观察最终结果的冻结快照；监听器出错不影响执行 |
| `tools/change` | 只通知 | 工具注册情况变化 |

事件参数带 `callId`、`rootCallId`、`name`、解析后的 `arguments`、发起调用的 `agent` 和 `toolStep`。按 Agent 限定范围的监听器只收到该 Agent 的调用。

前三个是链式钩子，挂上之后，**所有会话**的每一次工具调用都要经过插件的监听器；插件出错或变慢，会拖慢甚至改变用户手动会话的工具执行。小七插件不挂这三个。确有低延迟需要时，只挂只读的 `tools/result` 和 `agent/status`（见 [04 §8.5](04-module-design.md#85-会话活动与工具调用检测)）。

提问链 `user-questions/request` 同样是链式钩子。0.2.1-rc.3 的默认阻塞式提问在会话日志和投影中都没有等待记录（[07](07-n8-pending-input-validation.md)），插件只能在它上面做透传观测才能发现，这是唯一的例外，约束见 [04 §8.3](04-module-design.md#83-待处理输入与队列更新)。

## 6. WebServer

- 注册：`register({ kind: 'exact' | 'prefix', path, handler(req, res, peer?), auth? })` 返回注销函数。`prefix` 路由同时匹配 `p` 和 `p/<任意>`；`path` 为绝对路径，不带结尾斜杠。处理函数自己管理整个响应周期，可以保持连接不关闭（SSE）。
- 认证策略：`'anonymous' | 'required' | 'deny'`，也可以是按请求选择策略的函数；默认是 `required`。`required` 需要有效的 Peer，否则拒绝（503）。
- 监听地址：配置中的 `host` 必须是某个具体接口的地址；loopback 地址（127/8、`::1`）只在本机可访问；全零地址在加载时就会被拒绝。插件通过 `getOrigin()` 读取实际 Origin。

## 7. 对设计的约束汇总

1. **幂等**：`requestId` 在调用 `prompt` 之前生成并持久化，与幂等键绑定。重试或崩溃恢复时始终使用同一个 `requestId`，由 DSH 去重兜底。
2. **任务状态的证据**：`queued` 依据 `state().queue[*].rpcId`；`running` 和终态依据 `follow` 事件中的 `user/message.source.rpcId`、`turn/start`、`turn/end`、`assistant/message`。`wait` 不作为任务级依据。
3. **识别需要用户介入**：在被跟踪任务处于运行状态时，定时读取 `state().pendingInput`。
4. **精准取消**：已排队用 `updateQueue remove`；运行中只能用会话级 `cancel`，必须先证明归属，并接受仍有竞态的事实。
5. **跟随续传**：每次 `follow` 都从开局快照开始；插件保存已处理的事件序号，用 `events` 补齐快照之前的缺口。
6. **不使用 `assistantStream`**：它只存在于进程内、不持久化，可能包含尚未提交的内容，不能作为事实来源，也不能转交给 MOSS（契约 11 第 4 条）。
7. **工具调用检测**：以持久化的 `tool/call` / `tool/result` 为主要依据，不挂链式钩子。`arguments` 可能含文件内容、路径或命令，不对外转发。

## 8. 联调前必须在锁定的 DSH 版本上核对

| 编号 | 核对项 |
|---|---|
| N1 | 已核对 0.2.1-rc.3 方法差异及实际调用签名 |
| N2 | 已验证进程内调用的身份及可见性；非所有者的过滤行为已核对本机打包源码 |
| N3 | 已核对轮次关键事件、五种结束原因及首步 `blocked` 的归属限制 |
| N4 | 已验证每轮一条排队提交、同一步的插入消息可逐条取得 `rpcId` |
| N5 | 已验证 0.2.1-rc.3 以 `follow` 开局快照和 `page` 分页补齐 |
| N6 | 0.2.1-rc.3 已核对，列表项的 `projections.values.title` 返回会话标题 |
| N7 | 已验证 0.2.1-rc.3 用 `workspaceController.follow` 首帧读取工作区列表、按 `workspaceId` 创建会话及重试表现、相关错误码。 [验证记录](10-n7-workspace-validation.md) |
| N8 | 已验证 0.2.1-rc.3 的审批、阻塞式及定时提问刷新与重连表现；该版本无 `state()`，已对实际可用的 `projections/list` 采样。 [验证记录](07-n8-pending-input-validation.md) |
| N9 | 已验证测试 profile 中独立 Token 可通过 `anonymous` 路由，无需 DSH Peer |
| N10 | 已验证 0.2.1-rc.3 可把工具注册在单个 Agent 的作用域内（`agent.ctx.tools.register()`），只有该会话能看到和调用，撤销从下一步起生效；执行时 `exec.agent` 给出调用方会话；子代理不继承，可在 `agent/created` 中单独注册。 [验证记录](12-n10-tool-scope-validation.md) |
| N11 | 已验证 `tool/call` 在审批和执行之前，`tool/result` 按模型顺序提交，已记录进程内跟随采样 |
| N12 | 插件级（不限定 Agent）的 `tools/result`、`agent/status` 监听器能否收到所有会话的事件；监听器中能否取得调用方会话 ID |
| N13 | 0.2.1-rc.3 的工具审批实测 `approval/asked` 可带 `callId`，结束用审批请求 ID 配对；该版本无 `state().pendingInput` 接口。 [验证记录](07-n8-pending-input-validation.md) |
| N14 | 0.2.1-rc.3 的插话（`steer`）去向与误投窗口已实测：运行中进入当前轮，空闲时自开一轮，目标轮结束且队列下一项已开始时误投；窗口本机不超过 5 ms。 [验证记录](09-steer-validation.md) |
