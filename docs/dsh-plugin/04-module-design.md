# 04 模块详细设计

> 状态：设计草案，待评审；已规划但尚未实现（2026-12-06）
> 外部行为以 [接口规范 V1.0](../protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md) 为准，下文用“契约 x.y”指代其章节。DSH 原生接口依据见 [03](03-dsh-native-api.md)，其中 N1–N13 为待核对项。
> 标为“候选”的数值和做法均未冻结。

M0 核对的桌面 DSH 0.2.1-rc.3 不提供这里早期设计引用的 `state`、`observeState`、`wait` 或 `events`。M1 如沿用该版本，宿主适配层可从 `projections({ sessionId })` 读取 `inbox`，用 `list` 的运行标志与 `follow` 的轮次事件交叉核对；历史读取使用 `page`。审批及提问的实时状态需分别读取宿主事件或投影，待验证初次连接与恢复时能否重建。下文的 `state()` 指设计所需的逻辑状态视图。 [M0 核对结果](06-m0-host-validation.md)

## 1. HTTP 层：鉴权与公共协议

### 1.1 路由

在 DSH WebServer 注册一个 `prefix` 路由 `/api/qi/v1/dsh`，由插件内部按方法和路径分发：

| 方法与路径 | 处理模块 | 副作用 | 需要 Idempotency-Key |
|---|---|---|---|
| GET `/health`、`/capabilities`、`/sync` | 健康与同步 | 否 | 否 |
| GET `/sessions`、`/sessions/{id}` | 会话服务 | 否 | 否 |
| POST `/sessions` | 会话服务 + 绑定服务 | 是 | 是 |
| GET `/binding` | 绑定服务 | 否 | 否 |
| PUT `/binding`、POST `/binding/unbind` | 绑定服务 | 是 | 是 |
| POST `/tasks` | 任务服务 | 是 | 是 |
| GET `/tasks`、`/tasks/{id}` | 任务服务 | 否 | 否 |
| POST `/tasks/{id}/guidance` | 控制服务 | 是 | 是 |
| POST `/tasks/{id}/cancel` | 控制服务 | 是 | 是 |
| POST `/sessions/{id}/handover-summary` | 交接摘要 | 否（只读） | 否 |
| GET `/reporting-mode` | 汇报模式 | 否 | 否 |
| PUT `/reporting-mode` | 汇报模式 | 是 | 是 |
| GET `/events` | 事件日志 / SSE | 否 | 否 |

路径中的 ID 一律作为不透明字符串，解码后再比对，不做格式解析（契约 3.4）。

### 1.2 请求处理顺序

1. **DSH 层**：路由的 `auth` 设为 `'anonymous'`（Q3）。
2. **监听地址**：`webServer.getOrigin()` 不是 loopback 时，返回 `403 LOCAL_ONLY`。
3. **来源地址**：`req.socket.remoteAddress` 必须是 127/8、`::1` 或 `::ffff:127.x.x.x`，否则 `403 LOCAL_ONLY`。
4. **转发头**：请求带 `Forwarded`、`X-Forwarded-For`、`X-Real-IP` 中任一个时，返回 `403 LOCAL_ONLY`。没有配置可信代理时，本机反向代理转来的外部请求同样显示为 loopback，因此不能放行（契约 2.3 第 1 条）。
5. **Token**：`Authorization: Bearer <token>` 与配置的 Token 做常量时间比较；缺失或不匹配返回 `401 AUTH_REQUIRED`。不接受 Origin、Cookie 或查询参数中的凭证。
6. **请求体**：要求 `Content-Type: application/json`，不超过 64 KiB；`instruction` 不超过 16,000 个 Unicode 字符。不满足时返回 `400 INVALID_ARGUMENT`（契约 3.4）。
7. **追踪 ID**：`X-Request-ID` 原样放入响应的 `request_id`。缺失时由插件生成（候选：宽松处理并记录一次警告）；只接受不超过 128 个字符的可打印 ASCII，防止日志注入。
8. **幂等键**：有副作用的路由缺少 `Idempotency-Key` 时，返回 `400 INVALID_ARGUMENT`。
9. **方法不匹配**：契约没有 405 对应的错误码，候选返回 `400 INVALID_ARGUMENT`。

### 1.3 响应与日志

- 成功响应为 `{ request_id, data }`，错误响应为 `{ request_id, error: { code, message, retryable } }`，均带 `Cache-Control: no-store`。
- `message` 使用固定中文文案，不含异常堆栈、Token、绝对路径或 DSH 原始错误文本（契约 12）。
- 访问日志只记录 `request_id`、方法、路径模板、状态码、耗时和错误码。不记录 `Authorization`、指令原文或摘要原文；必要时只记录长度。

## 2. 幂等

### 2.1 记录结构

| 字段 | 说明 |
|---|---|
| `key` | `Idempotency-Key` 原值 |
| `fingerprint` | 对“方法 + 路径模板 + 解码后的路径参数 + 规范化的 JSON 请求体”取 SHA-256 |
| `phase` | `in_progress` / `done` |
| `reserved` | 预先分配的标识，例如提交任务时的 `task_id` 和 `request_id` |
| `response` | 最终的 HTTP 状态和 `data`/`error`，不含 `request_id` |
| `created_at` | 创建时间 |

### 2.2 流程

1. 对同一个键加锁（进程内按键互斥）。
2. 已有记录但 `fingerprint` 不同：返回 `409 IDEMPOTENCY_CONFLICT`。
3. 已有记录且为 `done`：返回保存的响应，`request_id` 换成本次请求的值。
4. 已有记录且为 `in_progress`：说明上次执行中途中断（进程重启）。复用 `reserved` 中的标识重新执行，见 §16。
5. 没有记录：先写入 `in_progress` 和 `reserved` 并落盘，再执行副作用。
6. 执行结束：
   - 成功，或不可重试的业务错误（例如 `BINDING_VERSION_CONFLICT`、`CANCEL_UNSAFE`）：写入 `done` 并保存响应。网关重新确认用户意图后，应使用新的幂等键。
   - 可重试错误（`DSH_UNAVAILABLE`、超时）：保持 `in_progress`，不保存最终响应。用同一个键重试时会复用同一个 `requestId`，由 DSH 的 `requestId` 去重兜底（[03 §5](03-dsh-native-api.md#5-提交引导移除与取消的实现细节)）。

### 2.3 保留期

候选为至少 24 小时，与事件日志一致。过期的键会被当作新请求，这一风险需记入联调说明：网关不能在保留期之后重放旧请求。

## 3. 会话服务

### 3.1 GET /sessions

- **不带 `query`**：调用 `sessionController.list`，按以下规则映射后截取前 `limit` 条（默认 20，上限 20）；还有剩余时 `has_more = true`。
- **带 `query`**：调用 `sessionController.search({ query })`（DSH 最多返回 20 条），再用同一请求内的 `list` 结果补全字段；补不到的条目（DSH 对插件不可见）丢弃。`has_more` 直接用 DSH 的 `hasMore`（契约 4.1）。
- **字段映射**：

| 契约字段 | 来源 |
|---|---|
| `session_id` | `sessionId` |
| `title` | 投影中的标题值（键名待核对，N6）；取不到就省略 |
| `updated_at` | `updatedAt`（毫秒）转为 ISO 8601 UTC |
| `running`、`agent_available`、`blank` | 同名字段 |
| `is_bound` | 与绑定服务比对 |

- **不返回**：`cwd`、`snippet`（搜索摘录可能含私人内容，契约没有这个字段）、`origin`、队列内容。
- **子会话**：带 `parentSessionId` 的子会话默认过滤掉（候选，Q13）。

### 3.2 GET /sessions/{session_id}

在列表中查找该会话，找不到时返回 `404 SESSION_NOT_FOUND`。再读一次 `state()`：`pendingInput` 非空时返回 `pending_input: true`，读取失败就省略该字段。不返回队列内容（契约 4.3）。

### 3.3 POST /sessions

1. `workspace_id` 和 `cwd` 只能二选一。`cwd` 默认拒绝（配置项），`workspace_id` 需校验已在 DSH 登记（N7）或在白名单内。
2. `bind_after_create` 默认为 `true`；此时 `expected_binding_version` 必填。
3. 自动绑定时，先取得绑定锁并比较版本，不一致就**在创建前**返回 `409`，避免产生孤立的新会话。
4. 调用 `sessionController.create`。DSH 可能复用一个空白会话，以返回的 `sessionId` 为准。
5. 需要绑定时，在同一把锁内完成绑定（§4）。
6. 会话已创建但绑定失败时，返回 `created: true, bound: false, session_id`，不报告为整体成功（契约 4.2）。

## 4. 绑定服务

### 4.1 状态

`{ session_id | null, binding_version, updated_at }` 持久保存。新安装时版本从 0 开始。存储损坏或无法读取时，`/health` 报 `unavailable` 并拒绝绑定类请求；**不能**悄悄重置为 0，否则会复用旧版本号（契约 4.5 第 7 条）。

### 4.2 PUT /binding

1. 取得绑定锁。
2. `expected_binding_version` 与当前值不同：返回 `409 BINDING_VERSION_CONFLICT`。
3. 目标就是当前绑定：按幂等成功处理，版本不变。
4. 确认目标会话存在且可见，否则返回 `404 SESSION_NOT_FOUND`。
5. 写入 `{ session_id: 新, binding_version: +1 }` 并落盘。
6. 释放锁后执行后续步骤：跟随器开始跟随新会话；旧会话按 §8 的规则决定是否继续跟随；依次追加旧会话的 `session.unbound` 和新会话的 `session.bound` 事件（候选）。
7. 返回 `previous_session_id`、`session_id`、`binding_version`、`bound: true`。

知识/记忆权限采用调用时比对绑定的方式（§13）：绑定一旦落盘，旧会话就立即失去额外权限，不依赖单独的撤销步骤是否成功。

### 4.3 POST /binding/unbind

比较版本后，写入 `{ session_id: null, binding_version: +1 }`，追加 `session.unbound`，返回 `previous_session_id`、`binding_version`、`bound: false`。不取消任何任务（契约 4.6）。

## 5. 任务服务：映射与状态机

### 5.1 任务记录

| 字段 | 说明 |
|---|---|
| `task_id` | 插件生成，例如 `qi-task-<uuid>` |
| `request_id` | DSH `requestId`，例如 `qi-req-<uuid>`；与幂等记录绑定 |
| `session_id` | 提交时的绑定会话 |
| `binding_version_at_submit` | 提交时的绑定版本 |
| `status` | 契约 10.2 的状态，另加内部状态 `submitting` |
| `queue_item_id` | 在 `state().queue` 中观察到的队列项 ID |
| `turn` | 消费该提交的轮次的起止事件序号；该轮是否只消费了本任务的消息（下称“独占”） |
| `guidance` | 关联的引导消息：每条各有 `request_id` 和投递方式 |
| `result_summary` / `error_summary` | 不超过 2,000 字符，基于事实 |
| `created_at` / `updated_at` / `started_at` | 时间戳 |

### 5.2 提交流程（POST /tasks）

1. 校验 `instruction`（非空、长度）。
2. 幂等处理（§2）。
3. 取得绑定锁：先核对版本，不一致返回 `409 BINDING_VERSION_CONFLICT`；版本一致但没有绑定时返回 `409 NO_BOUND_SESSION`（`retryable: false`）。状态码和判定顺序见[接口变更说明 C2](../protocols/changes/2026-12-06-gateway-dsh-api-v1.0.1.md#3-c2-no_bound_session)，待网关确认（Q18）。
4. 写入任务记录（`status: submitting`）并落盘。
5. 调用 `prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }], clientTimeZone })`。`text` 是用户指令，是否加来源前缀见 Q12。默认不注入额外上下文。
6. DSH 接受：`status: accepted`，追加 `task.accepted` 事件，返回 `{ task_id, session_id, status: 'accepted', binding_version }`。
7. DSH 明确拒绝（例如请求格式错误）：记录内部标记为 `rejected`（不出现在任务列表中），按 §14 返回错误。
8. 超时或可重试错误：保持 `submitting`，返回 `503 DSH_UNAVAILABLE` 且 `retryable: true`。网关用同一个幂等键重试时复用同一个 `requestId`。

提交只用 `queue` 语义，不新建子智能体（契约 5.1）。

### 5.3 状态机

```mermaid
stateDiagram-v2
    [*] --> submitting
    submitting --> accepted: prompt 返回 accepted
    accepted --> queued: 队列中出现对应 rpcId
    accepted --> running: 已确认被某一轮消费且该轮开始
    queued --> running: 已确认被某一轮消费且该轮开始
    running --> waiting_user: 归属轮次出现待用户处理的输入
    waiting_user --> running: 待处理输入被清除
    running --> completed: 归属轮次正常结束
    running --> failed: 归属轮次失败
    queued --> cancel_requested: 移除队列项被接受
    running --> cancel_requested: 证明归属后调用 cancel
    waiting_user --> cancel_requested
    cancel_requested --> cancelled: DSH 确认停止或队列项已移除
    cancel_requested --> running: 取消未生效（同时发 task.cancel_failed）
    cancel_requested --> completed: 先完成了（同时发 task.cancel_failed）
    accepted --> unknown: 证据缺失
    queued --> unknown
    running --> unknown
    completed --> [*]
    failed --> [*]
    cancelled --> [*]
```

### 5.4 状态的证据

| 目标状态 | 证据（只能来自 DSH 事件或状态） | 对应事件 |
|---|---|---|
| `accepted` | `prompt` 返回 `{ accepted: true }` | `task.accepted` |
| `queued` | `state().queue` 中有 `rpcId === request_id` 的项；记下 `queue_item_id` | `task.queued` |
| `running` | `turn/start` 后出现 `source.rpcId === request_id` 的 `user/message`，以当时打开的轮次为归属。队列项消失或 `agent/inbox/spliced` 移除本身不能证明提交进入模型步骤 | `task.started` |
| `waiting_user` | 归属轮次进行中，且 `state().pendingInput` 非空。如果轮次不是独占的，只能报会话级等待（`task_id = null`） | `task.needs_user`（L2） |
| `completed` | 归属轮次的 `turn/end.reason.kind === 'completed'`；`result_summary` 取该轮最后一条 `assistant/message` 的文本（参考上游 `extractReply`） | `task.completed` |
| `failed` | 已证明归属的轮次以 `error` 或 `blocked` 结束。`max-tokens` 表示输出触及上限，候选按有明确原因的失败处理 | `task.failed` |
| `cancelled` | 归属轮次的 `turn/end.reason.kind === 'aborted'`，或排队项已移除，见 §7。不是小七发起的中止（例如用户在 DSH 界面点了停止）同样记为 `cancelled`，摘要中说明不是小七发起的 | `task.cancelled` |
| `unknown` | 跟随缺口无法补齐、会话已被释放、历史需要迁移，或提交已离开队列、轮次在首步前被拒绝且缺少带该请求 ID 的 `user/message`。此时保留任务关联证据待复核 | `session.state_changed`（`task_id = null`） |

**独占**：归属轮次只接收了本任务的提交和它自己的引导消息。DSH 0.2.1-rc.3 实测每轮最多取一条排队提交，同一步接收的插入消息会逐条写入 `user/message`。如果出现其他请求的输入、手动插入或事件缺口，独占条件不成立。已证明归属的任务仍可按轮次推进状态，运行中取消和 `steer` 应拒绝。

### 5.5 查询

- `GET /tasks/{task_id}`：返回契约 5.2 的字段；不存在时返回 `404 TASK_NOT_FOUND`。
- `GET /tasks`：默认只返回当前绑定会话的任务，支持 `status`、`limit`（候选：默认 20，上限 50）、`session_id`。指定其他会话时只返回插件在该会话创建的任务，并先确认会话存在且可见；不返回该会话的其他内容（契约 5.3、7.5）。
- 已结束的任务至少保留到事件日志的保留期结束。

## 6. 运行中引导

POST `/tasks/{task_id}/guidance`，`delivery` 为 `steer` 或 `queue`。

**公共检查**（按顺序）：任务存在，否则 404；任务属于当前绑定会话，否则 `409 TASK_NOT_IN_CURRENT_SESSION`；任务未结束，否则 `409 TASK_TERMINAL`；绑定版本一致，否则 409。

**steer**：

1. 要求任务为 `running` 或 `waiting_user`，归属轮次独占，且该轮仍是当前轮（`turn/start` 之后没有 `turn/end`，也没有更新的 `turn/start`）。
2. 调用前再读一次 `state()`，要求 `running === true`，且 `state.cursor` 与做出上述判断时的序号之间没有新的轮次事件。
3. 任一条件不满足时返回 `409 STEER_UNSAFE`，不自动改成 `queue`（契约 5.4）。
4. 调用 `prompt({ requestId: 引导 ID, mode: 'steer' })`，把引导 ID 记在任务下。
5. 残留风险：第 2 步和第 4 步之间该轮可能已结束。DSH 对未运行的 Agent 执行 `steer` 的行为待核对（N3）。若事后发现引导消息进入了别的轮次，追加会话级事件说明，不篡改任务归属。

**queue**：调用 `prompt({ mode: 'queue' })` 提交一条新的排队消息，作为该任务的引导记录。之后该消息所在轮次的事件同样归属于此任务；任务在其所有关联消息的轮次都结束后才进入终态（候选规则）。

**响应**：契约没有给出完整的返回结构（网关 README 也将其列为待核对项）。候选为 `{ task_id, guidance_id, delivery, status: 'accepted' }`，需经接口变更流程确认，见 Q2。

## 7. 精准取消

POST `/tasks/{task_id}/cancel`。

| 任务情况 | 处理 |
|---|---|
| 已结束 | `409 TASK_TERMINAL` |
| 不属于当前绑定会话 | `409 TASK_NOT_IN_CURRENT_SESSION` |
| `queued`，且 `state().queue` 中仍有该 `queue_item_id` | `updateQueue({ itemId, action: { kind: 'remove' } })` → `cancel_requested` → 再次读取确认队列项已不在、且没有被消费的事件 → `task.cancelled` |
| 移除时报 `session/queue-item-not-found` | 说明可能刚被消费，按下一行重新判断 |
| `running` 或 `waiting_user`，归属轮次独占且仍是当前轮 | 再读一次 `state()` 并比对序号（同 §6 第 2 步），然后 `cancel({ sessionId })` → `cancel_requested` |
| 其他情况 | `409 CANCEL_UNSAFE`，绝不退化为取消整个会话（契约 5.5） |

**确认**：只有归属轮次的 `turn/end.reason.kind === 'aborted'` 时，才推送 `task.cancelled`（841f76d 中 `turn/end` 能区分取消，需在锁定版本复核，N3）。若该轮正常结束，推送 `task.completed` 和 `task.cancel_failed`。若超时（候选 30 秒）仍未停止，推送 `task.cancel_failed`，状态回到 `running`。结果摘要中说明：取消不能回滚已经发生的文件修改、网络请求等副作用（契约 5.5 第 7 条）。

**无法消除的竞态**：DSH 只有会话级的 `cancel`，没有“仅当当前轮是 X 时才取消”的条件取消。在最后一次读取 `state()` 和调用 `cancel` 之间，该轮可能已经结束，而用户手动排队的下一轮恰好开始，此时取消会误伤用户的手动任务。插件在 DSH 宿主进程内运行，`cancel` 是同步调用，这个窗口很短，但不为零。缓解办法：

- 如果宿主有能同步读取当前轮次的接口，在同一同步段内核对并调用 `cancel`（与 N4 一起核对）。
- 在核对完成、并经联调评估该窗口之前，`capabilities.tasks.exact_cancel` 保持 `false`，运行中的任务一律返回 `CANCEL_UNSAFE`，只开放排队任务的移除。

## 8. 会话跟随与事件采集

### 8.1 跟踪哪些会话

被跟踪的会话 = 当前绑定会话 + 仍有未结束插件任务的会话。每个被跟踪会话一个跟随器；会话不再需要跟踪后，等一段宽限期（候选 60 秒）再停止。

### 8.2 跟随流程

1. 调用 `follow({ address: { kind: 'session', sessionId } })`，不设 `activate`（只读，不唤醒），也不请求 `assistantStream`。
2. 收到开局快照后，记下 `cursor = C`。在 0.2.1-rc.3 上用 `page({ address, throughSeq: C, beforeSeq })` 补齐快照之前、已处理序号 L 之后的缺口。`beforeSeq` 取当前最早记录的 `event.seq`，为排他边界；每页用记录序号检查连续性。按序处理 L 之后的补页和快照记录，再处理从 C + 1 开始的流。补不齐时，将受影响的任务标记为 `unknown`，并追加会话级事件。
3. 按顺序处理后续持久化事件，处理完再推进已处理序号；序号定期落盘，遇到任务状态变化时立即落盘。
4. 流中断时按退避策略重连；连续失败则 `/health` 报 `degraded`。

### 8.3 状态轮询

当前绑定会话正在运行（包括用户手动提交的轮次），或被跟踪会话中有 `running` / `waiting_user` 的插件任务时，从宿主适配层获取下列事实。0.2.1-rc.3 已核对 `inbox` 投影和审批事件，提问状态、恢复及是否需要补充轮询仍待 M1 验证（N8）：

- `pendingInput` 由空变为非空、或由非空变为空；
- `queue` 中出现或消失本插件的 `rpcId`。

### 8.4 标准化的事实

| DSH 输入 | 事实 |
|---|---|
| `user/message`（带 `rpcId`） | 某个提交进入了该轮的模型步骤 |
| `agent/inbox/spliced` | 队列发生变化。使用 `inbox` 投影或连续的变更记录核对排队状态 |
| 不带插件 `rpcId` 的用户消息 | 手动输入（用于判断是否独占） |
| `turn/start` / `turn/end` | 轮次开始 / 结束；0.2.1-rc.3 观察到 `completed`、`aborted`、`blocked`、`error`、`max-tokens` |
| `step/start` / `step/end` | 一步（一次模型调用及其工具执行）开始 / 结束 |
| `assistant/message` | 助手文本，可作为结果或进展的素材 |
| `tool/call` | 工具调用开始（审批或执行中），记下 `callId`、工具名、所在轮次和步 |
| `tool/result` | 工具调用结束；`message.isError` 表示失败，`error.code` 为失败标识 |
| `agent/error` | 执行错误 |
| `state().pendingInput` | 需要审批、提问或其他输入 |
| `state().queue` | 排队情况 |

### 8.5 会话活动与工具调用检测

插件为每个被跟踪会话维护一份**活动状态**，回答“会话现在在做什么”：

| 字段 | 说明 |
|---|---|
| `phase` | `idle`（无运行中轮次）、`model`（等待模型输出）、`tool`（有未结束的工具调用）、`waiting_user`（有待用户处理的输入）、`unknown` |
| `turn` / `step` | 当前轮次和步 |
| `open_tools` | 未结束的工具调用：`callId`、工具名、对外类别、开始时间（取 `tool/call` 事件的时间） |
| `since` | 进入当前 `phase` 的时间 |

**推导规则**（只依据持久化事件和 `state()`）：

1. `turn/start`、`step/start` → `model`。
2. `tool/call` → 把该调用加入 `open_tools`，`phase` 变为 `tool`。
3. `tool/result` → 按 `message.toolCallId` 移出 `open_tools`；集合为空时回到 `model`。`isError` 为真时记一条工具失败的事实。
4. `state().pendingInput` 非空 → `waiting_user`。包含 `approval`，且 `open_tools` 中恰好只有一项时，认为审批的就是这一个调用；有多项时只报告“有工具在等待审批”（N13）。
5. `turn/end` → 清空 `open_tools`，回到 `idle`。
6. 跟随出现无法补齐的缺口 → `unknown`，直到下一次 `turn/start` 或 `turn/end`。

**精度说明**：

- `tool/result` 按模型给出的调用顺序提交（[03 §5.1](03-dsh-native-api.md#51-工具调用的写入时机)）。并行调用时，某个调用可能已完成但仍显示为未结束，因此 `open_tools` 是上限，时长是近似值。
- 子代理通常表现为父会话里的一次长时间工具调用；子会话内部的工具活动默认不跟随（需要时按地址 `{ kind: 'subagent', ... }` 跟随，暂不纳入）。

**对外信息裁剪**：

- 只使用工具名和类别，**不转发 `arguments`**（可能含文件内容、路径或命令）和工具结果原文。
- 类别映射是候选，例如：命令执行类 →“运行命令”；文件读写类 →“读写文件”；联网检索类 →“联网查询”；MCP 工具 →“调用外部工具”；无法归类 →“调用工具”。具体映射表在实现时按 DSH 实际工具名整理。

**可选的低延迟来源**：持久化事件的延迟不满足要求时（N11），可以额外挂只读的宿主事件 `tools/result`、`agent/status`（N12）来提前得知结束或状态变化。这只用于提示，状态仍以持久化事件为准。**不挂** `tools/pre-execute`、`tools/execute`、`tools/post-execute` 这三个链式钩子（[03 §5.3](03-dsh-native-api.md#53-宿主的工具执行事件)）。

**用途**：

- 让 L2 摘要更具体，例如“需要你批准：运行命令”（§9.1）；
- 交接摘要的 `in_progress`（§12）；
- 作为 L1 结构信号（§9.2 方案 A）的来源，例如长时间运行的工具、连续失败；具体是否计入 L1 及分档待确认（Q8）；
- 对外查询：契约 V1.0 没有这个字段，网关暂时查不到。如果要支持“它现在在干嘛”这类追问，需要按接口变更流程增加字段（Q20）。在此之前只在插件内部使用。

## 9. 事件分级与汇报筛选

### 9.1 确定性映射

| 契约事件 | `level` | `notify` |
|---|---|---|
| `task.accepted`、`task.queued`、`task.started`、`task.cancel_requested` | `null` | `false` |
| `task.progress`（普通执行活动：工具调用开始/结束、单次工具失败） | `L0` | `false` |
| `task.progress`（关键进展） | `L1` | 按 §9.2 计算 |
| `task.needs_user` | `L2` | `true` |
| `task.completed`、`task.failed`、`task.cancelled` | `null` | `true`（必报，契约 7.4） |
| `task.cancel_failed` | 候选 `L2`：用户要求停止但没有停下，需要知道 | `true` |
| `session.bound`、`session.unbound`、`session.state_changed` | `null` | `false` |
| `stream.resync_required` | 不写入日志，见 §10 | — |

普通执行活动不逐条推送（契约 7.4），先在内部记录（§8.5），供交接摘要和查询使用；是否推送聚合后的 L0 事件（`notify: false`）待定，第一阶段不推送。

`task.needs_user` 的摘要在可能时带上等待的对象：`pendingInput` 为 `approval` 且能确定对应的工具调用时，写成“需要你批准：<工具类别>”；否则写成“需要你在电脑上处理一个审批/问题”。不朗读命令或参数原文，详情由用户在电脑上查看（候选，Q21）。

### 9.2 L1 评估与汇报模式

- **接口**：`evaluate(task, recentFacts) → { importance, summary } | null`。`importance` 至少分为“高”和“一般”两档，**不要求**数值评分。
- **筛选**：简要模式只对“高”设置 `notify: true`；详细模式对“高”和“一般”都设置。L0 一律不报，L2 和终态一律报（契约 8.2）。
- **`notify` 在事件产生时确定**，按当时的有效模式计算；事件内部同时记下模式的 `revision`，以后切换模式不改写已有事件（契约 7.4）。
- **评估方法（2026-12-06 项目确认）**：先采用 A，在会话外部依据结构信号判断，不改动绑定会话的提示和工具；A 与 C 如何结合待定；B 暂不采用。
  - **A. 结构信号（采用）**：候选信号包括轮次中途的助手阶段性说明、子代理完成、测试或构建命令的结果、连续的工具失败、长时间运行的工具（§8.5）。哪些信号计入 L1、如何分为“高”和“一般”、阈值是多少，均待确认，不在本文冻结。
  - **B. 让绑定会话的 Agent 按约定格式自行报告（暂不采用）**：
    - 性能：约定会进入之后每次模型调用的上下文；用工具实现时，单独的汇报调用会多一次模型往返。
    - 可靠性：自报内容未必有事实依据，仍需与工具结果核对，核对本身就回到 A。
    - 产品：约定也作用于用户手动输入的轮次，并显示在 DSH 界面中，改变了原有的电脑工作方式。
    - 安全：模型读到的网页或文件可能诱导它写出伪造的进展。
    - 如以后实验：只在绑定期间注入、解绑时撤销；只报“高”；与工具结果核对后才播；用同一批任务对比开启前后的完成率、步数、token 和耗时。
  - **C. 用额外的模型做摘要或重要性分档（与 A 的结合方式待定）**：可作为 A 的补充，例如对助手阶段性说明分档。模型选择和数据外发范围另议。
- M1 不产生 L1 事件，只交付 L2 和终态。这时 `capabilities.events.levels` 的含义需与网关对齐（Q8）。

### 9.3 摘要要求

摘要必须有事实依据，不超过 2,000 字符；不包含内部思维链、完整工具日志、代码块或绝对路径。来源只能是持久化的 `assistant/message` 或插件自己的事实，不使用 `assistantStream`。

## 10. 事件日志与 SSE

### 10.1 日志

- `event_id`：`evt-` 加 12 位补零的递增序号，例如 `evt-000000000042`。只含可打印 ASCII，可排序，重启后不复用。序号从 1 开始，`evt-000000000000` 保留为日志起点游标（§15）。
- 每条记录包含契约 7.2 的全部字段，内部另存模式 `revision` 和对应的 DSH 事件序号。
- 保留：同时满足至少 24 小时、至少 10,000 条；超出这两个下限的部分可以清理。记录最早仍可恢复的 `event_id`。
- 先追加到日志并落盘，再推送给 SSE 连接。

### 10.2 GET /events

1. 鉴权同 §1.2。
2. 响应头：`Content-Type: text/event-stream`、`Cache-Control: no-cache`、`Connection: keep-alive`。
3. **先订阅后重放**：先登记实时订阅并暂存新事件，再读取需要重放的区间，最后按序号去重拼接，保证没有缺口。
4. 没有 `Last-Event-ID`：不重放，只推送实时事件。按网关的实现，它会先调 `/sync`，再带着快照中的游标连接。
5. `Last-Event-ID` 在可恢复范围内：从它之后开始重放。`Last-Event-ID` 为日志起点游标 `evt-000000000000`（`/sync` 在日志为空时返回，见 §15）时，从第一条事件开始推送；如果最早的事件已被清理，按第 6 条处理。
6. `Last-Event-ID` 不认识或早于最早可恢复的事件：发送一条 `stream.resync_required` 后关闭连接。这条事件同样带 `id`，且与 `data.event_id` 一致（网关解析要求），使用不进日志的临时 ID，例如 `resync-<时间戳>`。
7. 每 15 秒发送一行注释作为心跳（契约 7.1）。
8. 帧格式：

    ```text
    id: evt-000000000042
    event: qi.dsh.event
    data: {"event_id":"evt-000000000042","type":"task.progress",...}

    ```

9. **背压**：写缓冲超过上限（候选 1 MiB）时关闭连接，由网关用 `Last-Event-ID` 重连。
10. **并发连接数**上限候选为 4（Q17）。插件卸载时关闭全部连接。

SSE 断开不影响 DSH 任务继续执行（契约 7.1）。

## 11. 汇报模式

- `GET /reporting-mode` 返回 `{ mode, revision }`。
- `PUT /reporting-mode` 只接受 `brief` / `detailed`。模式没变时 `revision` 不变；变化时 `revision + 1` 并落盘。`revision` 只增不减，重启后不回退。契约没有“模式已变更”的事件类型，因此不对外推送。
- **默认值与重启（2026-12-06 项目确认）**：从未设置过时为 `brief`；设置后持久保存，插件或 DSH 重启后恢复上次设置。
- 模式对插件全局生效，切换或解除绑定不重置。这一条和上面的 `revision` 规则是插件方建议，写入契约前待网关确认（[接口变更说明 C3](../protocols/changes/2026-12-06-gateway-dsh-api-v1.0.1.md#4-c3-汇报模式默认值与重启恢复)）。

## 12. 交接摘要

POST `/sessions/{session_id}/handover-summary`，只读，不需要幂等键。

**输入**：`follow` 开局快照或 `page({ address, throughSeq, turnWindow })` 读取的最近窗口、逻辑状态视图、插件在该会话的任务表、待用户处理的输入。

**输出**：契约 6.1 的字段。生成规则：

| 字段 | 规则 |
|---|---|
| `goal` | 来自最近一条有实质内容的用户指令（插件任务或用户手动输入）；无法确定就放进 `unknowns` |
| `completed` | 只来自已正常结束的轮次和已完成的插件任务 |
| `in_progress` | 来自当前正在运行的轮次、`running` 状态的任务，以及会话活动状态（§8.5），例如“正在运行命令” |
| `remaining` | 只采用助手消息中明确写出的后续步骤，并标为计划，不当作已完成 |
| `pending_decisions` | 来自 `pendingInput`，以及最后一条助手消息中向用户提出的问题 |
| `unknowns` | 窗口之外、证据不足或无法归属的部分 |
| `source_cursor` | 摘要覆盖到的 DSH 事件序号；无法确定时省略 |

**生成方式未定**：

- A. 规则抽取，不调用模型。第二阶段先交付这一版：内容可能比较少，但缺失的部分会明确放进 `unknowns`。
- B. 把抽取出的记录交给外部模型生成摘要。模型、数据外发范围和费用待定。
- C. 让目标会话的 Agent 自己总结。**默认不采用**：这会往用户会话写入一条消息并占用一轮，对一个只读接口来说属于副作用，还可能打断正在进行的工作。

总长度不超过 2,000 字符；不输出思维链和原始工具日志（契约 6.1）。结果可以按“会话 + 事件序号”缓存。

## 13. 知识与记忆授权

**需求**（V1.1 第 6 节、契约 13）：只有当前绑定的 DSH 会话可以经小七获得个人知识库和 Qi Mem 的额外访问权；切换或解除绑定后，旧会话失去这些权限。

**候选机制：调用时校验**。插件向 DSH 注册知识/记忆工具（名称未定），工具被调用时取得调用方的会话 ID（N10），与绑定服务的当前 `session_id` 比对，不一致就返回统一的拒绝说明，不返回任何数据。这样绑定一落盘，旧会话的权限就失效了，不存在“撤销失败”的中间状态。另一种做法是按会话注册和注销工具，取决于 DSH 是否支持，且容易残留过期的注册，暂不推荐。

**数据访问**：工具只能通过“知识与记忆服务”的受控接口访问数据，不直接读写数据库（[开源复用调研 2.1](../research/08-open-source-reuse-and-plugin-gaps.md#对小七集成方式的影响)）。该接口尚未制定（[接口导航](../protocols/README.md)）。

**经历摘要（架构图中的虚线）**：绑定会话中的任务结束后，生成一条简短的经历候选：任务目标、结果，以及用户本人和 Agent 各自的贡献。提交给记忆服务，按[知识与记忆需求](../requirements/01-personal-knowledge-and-proactive-memory.md)走用户确认流程。不包含工具日志、代码细节或思维链。

**状态**：依赖 N10 和知识/记忆接口，排在第三阶段。

## 14. 错误映射

| DSH 错误 | 契约错误码 | `retryable` |
|---|---|---|
| `session/not-found` | `SESSION_NOT_FOUND`（会话操作）；取消、引导时先重新判断 | 否 |
| `session/agent-busy`、`session/writer-held` | `DSH_UNAVAILABLE`（503） | 是 |
| `session/queue-item-not-found` | 内部重新判断（§7） | — |
| `session/steer-unavailable` | `STEER_UNSAFE` | 否 |
| `session/conflict`、`session/invalid-time-zone`、`gateway/bad-request` | `INVALID_ARGUMENT` | 否 |
| `session/migration-required` | `CAPABILITY_UNAVAILABLE`（422） | 否 |
| `session/wait-timeout`、`session/observation-ended` | 内部重试 | — |
| 宿主服务未注入或不可用 | `DSH_UNAVAILABLE` | 是 |
| 其他 | `INTERNAL_ERROR`（500），不透出原始文本 | 否 |

## 15. 健康、能力与同步

**GET /health**：返回 `status`、`plugin_version`、`api_version: "1.0"`。

| 状态 | 条件 |
|---|---|
| `unavailable` | 必需的宿主服务未注入、存储不可读写、Token 无法读取，或监听地址不是 loopback |
| `degraded` | 跟随器连续失败、状态轮询失败、事件日志接近容量，或尚在启动时的状态核对中 |
| `ok` | 其他情况 |

**GET /capabilities**：每次按实际实现和运行时检查结果生成，不为通过网关启动检查而提前声明（契约 9.2）。各阶段的取值见 [05 §1](05-implementation-and-validation.md#1-分阶段交付)。

**GET /sync**：返回当前绑定（`session_id`、`bound`）、`binding_version`、汇报模式（`mode`、`revision`）、仍需跟踪的插件任务（当前绑定会话的任务，以及其他会话中未结束的任务）、能力状态，以及最新的事件游标。游标字段名契约尚未规定，网关目前通过 `QI_SYNC_CURSOR_FIELD` 配置。提议字段名为 `event_cursor`（[接口变更说明 C1](../protocols/changes/2026-12-06-gateway-dsh-api-v1.0.1.md#2-c1-sync-事件游标字段)，待网关确认，Q1）：

- 取生成快照时最新一条事件的 `event_id`；日志为空时返回日志起点游标 `evt-000000000000`，不返回 `null`，避免 `/sync` 与 SSE 建立之间产生的事件丢失。
- 先读取游标，再生成快照（或在同一事务中完成），保证游标之后的事件都能通过 `/events` 重放。

## 16. 并发与重启恢复

**锁**：每个幂等键一把锁、绑定一把全局锁、每个任务一把锁。加锁顺序固定为“幂等键 → 绑定 → 任务”，避免死锁。

**重启恢复**（插件随 DSH 宿主一起启动）：

1. 加载存储；损坏时 `/health` 报 `unavailable`，不自动重置。
2. 对 `submitting` 状态的任务，在 DSH 会话日志中查找对应的 `rpcId`：找到就推进为 `accepted`，并把幂等记录补成 `done`；找不到就保持原状，等网关用同一个幂等键重试。插件不主动重新提交，因为用户意图可能已经过时。
3. 对未结束的任务，按 §8.2 补读已处理序号之后的事件，再读 `state()`，推进状态并追加相应事件。补不齐的标记为 `unknown`。
4. 启动跟随器和状态轮询。核对完成之前，`/health` 报 `degraded`；此期间 SSE 照常提供，已有日志可以重放。
