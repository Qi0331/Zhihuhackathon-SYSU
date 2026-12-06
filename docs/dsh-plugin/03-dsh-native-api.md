# 03 DSH 原生接口要点

> 状态：静态源码审查（2026-12-06）。依据 [deepseek-harness 841f76d3](https://github.com/deepseek-ai/deepseek-harness/tree/841f76d3c51966375ebed9b25512ebce4ac02079)，与接口规范第 15 节引用的版本相同。
> 本机 DSH 桌面版 0.2.1-rc.3 **尚未核对**；方法签名和行为以项目最终锁定的 DSH 版本为准（契约 11 第 6 条）。第 8 节列出联调前必须核对的项目。

审查文件：

- [session-controller/src/index.ts](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/api/session-controller/src/index.ts)（对外方法）
- [session-controller/src/types.ts](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/api/session-controller/src/types.ts)（请求与返回类型）
- [session-controller/src/commands.ts](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/api/session-controller/src/commands.ts)（prompt、updateQueue、cancel 的实现）
- [host/webserver/src/index.ts](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/host/webserver/src/index.ts)（路由与认证）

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

## 2. 插件可注入的宿主服务

dsh-moss-live 0.1.5 声明的注入列表为 `webServer`、`sessionController`、`sessions`、`workspaceController`、`agents`、`subagents`（上游 `index.js:86`）。小七插件预计需要：

| 服务 | 用途 |
|---|---|
| `webServer` | 注册路由、读取 `getOrigin()` |
| `sessionController` | 会话与任务的全部操作 |
| `sessions` | 同步检查会话是否存在（上游用 `ctx.sessions.get(id)`） |
| `workspaceController` | 校验 `workspace_id`、归档测试会话；具体方法本次未审查 |

`agents` 和 `subagents` 只在需要子代理路径时使用，小七默认不需要。

## 3. Session Controller 方法

| 方法 | 签名要点 | 语义 | 插件用途 |
|---|---|---|---|
| `list` | `(req, signal) → { items: SessionSummary[] }` | 不唤醒 Agent，按活跃度排序；按 `remoteAccess.allows` 过滤 | `GET /sessions` |
| `search` | `({ query }, signal) → { items: { sessionId, snippet }[], hasMore }` | 按消息内容字面匹配，最多 20 条，摘录片段最长 240 字符 | `GET /sessions?query=` |
| `create` | `({ workspaceId? \| cwd?, sessionId?, agentPreset? }) → { sessionId, agentPreset? }` | `workspaceId` 与 `cwd` 互斥；可能复用空白会话，返回的 ID 可能与请求不同 | `POST /sessions` |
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

**事件类型**：审查文件中出现的会话事件有 `user/message`、`agent/inbox/spliced`、`turn/start`、`turn/end`、`assistant/message`、`assistant/attempt`；宿主事件有 `agent/status`、`agent/error`。各事件的 `data` 结构不在审查文件中，归属规则依赖这些结构，必须核对（第 8 节）。

**相关错误码**：`session/not-found`、`session/agent-busy`、`session/queue-item-not-found`、`session/steer-unavailable`、`session/conflict`、`session/writer-held`、`session/migration-required`、`session/invalid-time-zone`、`session/wait-timeout`、`session/observation-ended`。映射见 [04 §14](04-module-design.md#14-错误映射)。

## 5. 提交、引导、移除与取消的实现细节

摘自 `commands.ts`：

1. **提交去重**：`prompt` 在接受前后都会检查会话日志中是否已有带相同 `rpcId` 的 `user/message` 或 `agent/inbox/spliced`。已有就直接返回 `{ accepted: true }`；异常路径上也会先做这一检查再抛错。
2. **queue 与 steer**：`mode:'steer'` 调用 `agent.steer(message)`，`mode:'queue'` 调用 `agent.followup(message)`。
3. **队列操作**：在 `inbox.nextTurn` 和 `inbox.nextStep` 中查找 `itemId`，找不到时报 `session/queue-item-not-found`。`steer` 动作要求该项属于下一轮且 `agent.status === 'running'`，否则报 `session/steer-unavailable`。`remove` 同时释放该提交关联的上传附件。
4. **取消**：会话没有已挂载的 Agent 时报 `session/not-found`；该会话归属子代理时报错；否则 `agent.cancel({kind:'user'}, {keepInbox:true})`。接口只保证“取消请求已被接受”，不保证轮次已经停止。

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

## 8. 联调前必须在锁定的 DSH 版本上核对

| 编号 | 核对项 |
|---|---|
| N1 | 上述方法在本机 DSH（0.2.1-rc.3 或最终锁定版本）中是否存在、签名是否一致 |
| N2 | 插件在宿主进程内调用 `list/search/prompt` 时的身份：是否被视为所有者、`remoteAccess.allows` 如何过滤 |
| N3 | `turn/start`、`turn/end`、`user/message`、`agent/inbox/spliced`、`assistant/message`、`assistant/attempt` 的 `data` 结构；`turn/end` 能否区分完成、失败和被取消 |
| N4 | 一轮是否会一次消费多条排队消息；如何从事件确定某一轮消费了哪些 `rpcId` |
| N5 | `follow` 能否从指定序号续传；若不能，`events` 分页如何与快照的 `cursor` 对齐 |
| N6 | 标题所在的投影键名 |
| N7 | `workspaceController` 中列出和校验工作区的方法 |
| N8 | `pendingInput` 的刷新时机；定时读取 `state()` 的开销 |
| N9 | 路由设为 `anonymous` 时，宿主的其他中间件（例如 `webserver/authorize`）是否还会拦截 |
| N10 | DSH 插件能否向模型注册工具，工具调用时能否得知调用方会话 ID（关系到知识/记忆授权） |
