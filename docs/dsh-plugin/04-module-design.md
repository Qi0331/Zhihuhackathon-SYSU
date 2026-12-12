# 04 模块详细设计

> 状态：设计草案，待评审；已规划但尚未实现（2026-12-06）
> 外部行为以 [接口规范 V1.0](../protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md) 为准，下文用“契约 x.y”指代其章节。原生接口核对见 [03](03-dsh-native-api.md#8-联调前必须在锁定的-dsh-版本上核对)。
> 标为“候选”的数值和做法均未冻结。

宿主适配以已实测的桌面 DSH 0.2.1-rc.3 为设计基线。M1 通过本文件第 0 节的适配层使用原生方法。 [M0 核对结果](06-m0-host-validation.md) · [N8 待处理输入验证](07-n8-pending-input-validation.md)

## 0. DSH 宿主适配层

适配层运行在 DSH 宿主内，集中调用 Session Controller、维护原生会话的观测状态，并将 DSH 版本相关的数据归一化。绑定、`task_id` 映射、状态转换、通知去重和对外字段由各业务模块负责。适配层接口为插件内部设计。

| 内部操作 | 0.2.1-rc.3 原生来源 | 给业务模块的结果 |
|---|---|---|
| 列出、检索会话 | `list({}, signal)`、`search({ query }, signal)` | 授权范围内的会话元数据与检索结果。`list.running` 是宿主在查询时的运行标志；检索索引未启用时记录能力不可用 |
| 提交任务 | `prompt({ requestId, sessionId, mode, content }, signal)` | 接受回执；提交关联使用 `requestId`。排队和执行状态由后续证据推进 |
| 跟随并读取历史 | `follow({ address }, signal)`、`page({ address, throughSeq, beforeSeq, … }, signal)` | 版本适配后的快照和有序事实，带 `sessionId`、原生事件序号和当前观测代次。普通会话固定使用 `{ kind: 'session', sessionId }` |
| 读取队列 | 开局快照的 `projections`、`projections({ sessionId }, signal)` 中 `values.inbox`；实时以 `agent/inbox/spliced` 对照 | 按 `next-turn`、`next-step` 区分的内部队列，每项仅保留队列项 ID、`source.rpcId` 与队列位置。缺少有效投影时队列为未知 |
| 读取轮次、待处理输入与活动 | `follow/page` 的轮次与审批事件、`userQuestions` 投影、受范围限制的提问观测（§8.3） | 当前轮次证据、是否阻塞、已确认的待处理项和覆盖是否完整。对外仅由业务层按契约裁剪 |
| 创建会话、队列移除、引导和取消 | `create`、`updateQueue`、`prompt`、`cancel` | M2 按 §6–7 启用。宿主调用前仍按任务归属和能力声明核验 |

**状态与生命周期**

1. 每个被跟踪会话维护独立的观测代次、已处理游标、打开的轮次、队列与待处理项。绑定切换按 §8.1 决定旧会话是否继续跟踪，旧代次异步结果须丢弃。请求超时、解绑后停止跟踪和插件卸载时，应取消相应读操作或流。
2. 正常读路径保持被动，`list/projections/follow/page` 不以 `resolveAgent` 唤醒会话。读取失败、缺少有效投影、序号断档与确知空队列分别处理。`list.running` 与事件来自不同采样点，禁止据此做运行中条件取消。
3. 快照的事件切点为 `cursor`，投影使用独立的 `asOfSeq`。初次接管或重连时先校验补页连续性，再推进快照后的实时事件。按需读取的新投影仅在跟随进度到达其 `asOfSeq` 后发布；较旧的投影不得覆盖已确认的较新状态。读失败或不能对齐时保留已确认事实并标记当前读证据不足。
4. 对不兼容方法或返回形状按受影响的能力处理。`page/follow` 无法建立连续的会话视图时，按 §15 健康状态和 §14 错误映射处理。全文检索可用性单独核查；0.2.1-rc.3 默认 Web profile 的全文索引关闭，M1 需按正式 profile 实测后声明。

## 1. HTTP 层：鉴权与公共协议

### 1.1 路由

在 DSH WebServer 注册一个 `prefix` 路由 `/api/qi/v1/dsh`，由插件内部按方法和路径分发：

| 方法与路径 | 处理模块 | 副作用 | 需要 Idempotency-Key |
|---|---|---|---|
| GET `/health`、`/capabilities`、`/sync` | 健康与同步 | 否 | 否 |
| GET `/sessions`、`/sessions/{id}` | 会话服务 | 否 | 否 |
| GET `/workspaces`（[V1.0.2 C6](../protocols/changes/2026-12-06-gateway-dsh-api-v1.0.2.md#7-c6-列出工作区) 草案） | 会话服务 | 否 | 否 |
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
| `title` | 0.2.1-rc.3 实测来自列表项的 `projections.values.title`；取不到省略 |
| `updated_at` | `updatedAt`（毫秒）转为 ISO 8601 UTC |
| `running`、`agent_available`、`blank` | 同名字段 |
| `is_bound` | 与绑定服务比对 |

- **按工作区筛选**（[V1.0.2 C8](../protocols/changes/2026-12-06-gateway-dsh-api-v1.0.2.md#9-c8-按工作区查找会话)）：带 `workspace_id` 时读一次工作区列表，只保留其 `sessionIds` 中、且不在 `archivedSessionIds` 中的会话；工作区不存在返回 `WORKSPACE_NOT_FOUND`。与 `query` 同时使用时先搜索、后筛选。列表项和 §3.2 单个会话增加可选的 `workspace_id`，取自工作区列表，不属于任何工作区时省略。
- **不返回**：`cwd`、`snippet`（搜索摘录可能含私人内容，契约没有这个字段）、`origin`、队列内容。
- **子会话**：带 `parentSessionId` 的子会话默认过滤掉（候选，Q13）。

### 3.2 GET /sessions/{session_id}

在列表中查找该会话，找不到时返回 `404 SESSION_NOT_FOUND`。从宿主适配层读取待处理输入，按 §8.3 的证据决定 `pending_input`。对外只返回契约允许的摘要与状态字段。

### 3.3 POST /sessions

依据 0.2.1-rc.3 实测（N7，[验证记录](10-n7-workspace-validation.md)）：

1. `workspace_id` 和 `cwd` 只能二选一。`cwd` 默认拒绝（配置项）。插件不替用户登记新工作区。
2. `workspace_id` 必须已在 DSH 登记。创建前读取 `workspaceController.follow` 首帧；不存在时返回 `404 WORKSPACE_NOT_FOUND`，不创建会话、不改绑定。语音侧授权由网关的工作区白名单负责。
3. `bind_after_create` 默认为 `true`；此时 `expected_binding_version` 必填。
4. 自动绑定时，先取得绑定锁并比较版本，不一致就**在创建前**返回 `409`，避免产生孤立的新会话。
5. 插件先生成 `sessionId` 并写入幂等记录，再调用 `sessionController.create({ workspaceId, sessionId })`。重试时如果该会话已存在，直接沿用，不再调用 `create`：会话运行过一轮后再调用，DSH 会另建一个新 ID 的会话。
6. 需要绑定时，在同一把锁内完成绑定（§4）。
7. 会话已创建但绑定失败时，返回 `created: true, bound: false, session_id`，不报告为整体成功（契约 4.2）。
8. 会话已创建但加入工作区失败（`session/workspace-attach-failed`）时，会话本身可用。候选：继续按请求绑定并记录日志，待定。

### 3.4 GET /workspaces

Q14 和 [V1.0.2 §4.7](../protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md#47-列出工作区) 已确认。

- 读取 `workspaceController.follow` 首帧，按 DSH 显示顺序返回 `workspace_id`、`title`、`updated_at`（毫秒转 ISO 8601 UTC）。
- 不返回 `path`、`sessionIds`、归档和置顶信息。
- 可选配置只返回部分工作区，默认不限制；语音侧授权由网关按白名单过滤。
- 工作区服务不可用时返回 `DSH_UNAVAILABLE`，`capabilities.sessions.workspaces` 为 `false`。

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
| `queue_item_id` | 从宿主适配层队列视图取得的队列项 ID |
| `turn` | 消费该提交的轮次的起止事件序号；该轮是否只消费了本任务的消息（下称“独占”） |
| `guidance` | 关联的引导消息：每条各有 `request_id` 和投递方式 |
| `result_summary` / `error_summary` | 不超过 2,000 字符，基于事实 |
| `created_at` / `updated_at` / `started_at` | 时间戳 |

### 5.2 提交流程（POST /tasks）

1. 校验 `instruction`（非空、长度）。
2. 幂等处理（§2）。
3. 取得绑定锁：先核对版本，不一致返回 `409 BINDING_VERSION_CONFLICT`；版本一致但没有绑定时返回 `409 NO_BOUND_SESSION`（`retryable: false`）。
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
    running --> queued: 本轮结束但仍有引导排队（V1.0.2 C2 草案）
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
| `queued` | 有效队列视图存在 `rpcId === request_id` 的项；记下 `queue_item_id` | `task.queued` |
| `running` | `turn/start` 后出现 `source.rpcId === request_id` 的 `user/message`，以当时打开的轮次为归属。队列项消失或 `agent/inbox/spliced` 移除本身不能证明提交进入模型步骤 | `task.started` |
| `waiting_user` | 已归属的独占轮次正被经验证的前台审批或提问阻塞。混合轮次或缺少任务归属时，只报会话级等待（`task_id = null`）；仍可补答的 `continued` 提问按 §8.3 处理 | `task.needs_user`（L2） |
| `completed` | 归属轮次的 `turn/end.reason.kind === 'completed'`，且无待处理引导。按 §9.3 提取可归属的结果，正常结束不保证业务目标达成 | `task.completed` |
| `failed` | 已证明归属的轮次以 `error` 或 `blocked` 结束。`max-tokens` 表示输出触及上限，候选按有明确原因的失败处理 | `task.failed` |
| `cancelled` | 归属轮次的 `turn/end.reason.kind === 'aborted'`，或排队项已移除，见 §7。不是小七发起的中止（例如用户在 DSH 界面点了停止）同样记为 `cancelled`，摘要中说明不是小七发起的 | `task.cancelled` |
| `unknown` | 跟随缺口无法补齐、会话已被释放、历史需要迁移，或提交已离开队列、轮次在首步前被拒绝且缺少带该请求 ID 的 `user/message`。此时保留任务关联证据待复核 | `session.state_changed`（`task_id = null`） |

**独占**：归属轮次只接收了本任务的提交和它自己的引导消息。DSH 0.2.1-rc.3 实测每轮最多取一条排队提交，同一步接收的插入消息会逐条写入 `user/message`。如果出现其他请求的输入、手动插入或事件缺口，独占条件不成立。已证明归属的任务仍可按轮次推进状态，运行中取消和 `steer` 应拒绝。

### 5.5 查询

- `GET /tasks/{task_id}`：返回契约 5.2 的字段；不存在时返回 `404 TASK_NOT_FOUND`。
- `GET /tasks`：返回 `{ items }`，按最近更新时间倒序；默认只返回当前绑定会话的任务，支持 `status`、`limit`（M1 实现：默认 20，上限 100）、`session_id`。返回结构已写入 [V1.0.2 C5](../protocols/changes/2026-12-06-gateway-dsh-api-v1.0.2.md#6-c5-任务列表与设置汇报模式的返回结构)。指定其他会话时只返回插件在该会话创建的任务，并先确认会话存在且可见；不返回该会话的其他内容（契约 5.3、7.5）。
- 已结束的任务至少保留到事件日志的保留期结束。

## 6. 运行中引导

POST `/tasks/{task_id}/guidance`，`delivery` 为 `steer` 或 `queue`。

**公共检查**（按顺序）：任务存在，否则 404；任务属于当前绑定会话，否则 `409 TASK_NOT_IN_CURRENT_SESSION`；任务未结束，否则 `409 TASK_TERMINAL`；绑定版本一致，否则 409。

**steer**：

0.2.1-rc.3 上按以下条件开放（2026-12-06 确认，Q22；依据见 [09](09-steer-validation.md)）：

1. 任务为 `running` 或 `waiting_user`，归属轮次独占，且该轮仍是当前轮（`turn/start` 之后没有 `turn/end`，也没有更新的 `turn/start`）。
2. 插话前读取队列投影，“下一轮”队列为空。用户手动排队的工作和小七的其他任务都算在内。
3. 跟随器没有缺口，`/health` 不是 `degraded`。调用前由宿主适配层重新核对运行标志和跟随进度，要求有当前轮次的连续证据且没有更新的轮次事件。运行标志与事件非原子，无法核验时按第 4 步处理。
4. 任一条件不满足时返回 `409 STEER_UNSAFE`，不自动改成 `queue`（契约 5.4），由用户确认是否改用排队。
5. 调用 `prompt({ requestId: 引导 ID, mode: 'steer' })`，把引导 ID 记在任务下。
6. 残留风险：第 2–3 步的检查和第 5 步插话进入收件箱之间，该轮可能已结束，本机实测这段时间不超过 5 ms。0.2.1-rc.3 实测：
   - 目标轮次仍在运行时，插话总会进入这一轮，包括这一轮正准备结束的时候；
   - 队列为空且该轮已结束时，插话自开一轮。插件凭引导 ID 把这一轮归到原任务，按 Q19 的候选规则，任务在这一轮结束后才进入终态；
   - 只有用户恰好在这几毫秒内另外提交了工作，插话才会进入别的轮次。此时追加会话级事件说明，不篡改任务归属。

**queue**：调用 `prompt({ mode: 'queue' })` 提交排队引导。归属轮次的事件计入原任务。任务在所有关联消息处理完后才进入终态，结果取最后结束的归属轮次。

**响应**：`{ task_id, session_id, guidance_id, delivery, status: 'accepted', task_status, binding_version }`。`status` 表示引导已受理，任务状态放在 `task_status`。

## 7. 精准取消

POST `/tasks/{task_id}/cancel`。

| 任务情况 | 处理 |
|---|---|
| 已结束 | `409 TASK_TERMINAL` |
| 不属于当前绑定会话 | `409 TASK_NOT_IN_CURRENT_SESSION` |
| `queued`，且队列投影中仍有该 `queue_item_id` | `updateQueue({ itemId, action: { kind: 'remove' } })` → `cancel_requested` → 再次读取确认队列项已不在、且没有被消费的事件 → `task.cancelled` |
| 移除时报 `session/queue-item-not-found` | 说明可能刚被消费，按下一行重新判断 |
| `running` 或 `waiting_user` | `409 CANCEL_UNSAFE`。0.2.1-rc.3 不开放运行中取消（2026-12-06 项目确认，Q5） |
| 其他情况 | `409 CANCEL_UNSAFE`，绝不退化为取消整个会话（契约 5.5） |

**不开放运行中取消的原因**：DSH 只有会话级 `cancel`，没有“仅当当前轮是 X 时才取消”的条件取消。在适配层最后一次核对轮次与调用 `cancel` 之间，该轮可能已经结束，而用户手动排队的下一轮恰好开始，此时取消会误伤用户的手动任务。因此 `capabilities.tasks.exact_cancel` 保持 `false`，只开放排队任务的移除。

这意味着契约 14.3“能精准取消已确认归属的活动任务”一项在 0.2.1-rc.3 上无法通过，009 的取消场景只验证排队任务。

**重新评估的前提**：DSH 提供按轮次的条件取消，或能在同一同步段内核对当前轮次并取消，且经真实宿主验证。届时运行中取消按以下规则确认：只有归属轮次的 `turn/end.reason.kind === 'aborted'` 时才推送 `task.cancelled`（0.2.1-rc.3 实测 `turn/end` 能区分取消，N3）；若该轮正常结束，推送 `task.completed` 和 `task.cancel_failed`；若超时（候选 30 秒）仍未停止，推送 `task.cancel_failed`，状态回到 `running`。结果摘要中说明取消不能回滚已经发生的文件修改、网络请求等副作用（契约 5.5 第 7 条）。

## 8. 会话跟随与事件采集

### 8.1 跟踪哪些会话

被跟踪的会话 = 当前绑定会话 + 仍有未结束插件任务的会话。每个被跟踪会话一个跟随器；会话不再需要跟踪后，等一段宽限期（候选 60 秒）再停止。

### 8.2 跟随流程

1. 调用 `follow({ address: { kind: 'session', sessionId } })`，不设 `activate`（只读，不唤醒），也不请求 `assistantStream`。
2. 收到开局快照后，记下 `cursor = C`。在 0.2.1-rc.3 上用 `page({ address, throughSeq: C, beforeSeq })` 补齐快照之前、已处理序号 L 之后的缺口。`beforeSeq` 取当前最早记录的 `event.seq`，为排他边界；每页用记录序号检查连续性。按序处理 L 之后的补页和快照记录，再处理从 C + 1 开始的流。补不齐时，将受影响的任务标记为 `unknown`，并追加会话级事件。
3. 按顺序处理后续持久化事件，处理完再推进已处理序号；序号定期落盘，遇到任务状态变化时立即落盘。
4. 流中断时按退避策略重连；连续失败则 `/health` 报 `degraded`。

### 8.3 待处理输入与队列更新

**简述**（依据 [07 N8 验证](07-n8-pending-input-validation.md)）：

- **审批**：会话日志里有 `approval/asked` 和 `approval/decided`，断线和插件重启后都能恢复。
- **默认阻塞式提问**：日志和投影里都没有等待记录，只能在请求经过时由透传观测看到。插件开始跟踪之前就在等待的提问无法确认，只作为弱信号写进交接摘要（§12）。
- **定时提问**：宿主投影 `userQuestions.active` 记录待答项，可以恢复。

术语：**观测代次**指插件一次连续的现场观测，插件加载或重载后重新计数；**覆盖点**指该代次开始观测时的宿主事件序号；**现场观测**指透传观测实际看到的请求。

适配层按会话维护待处理项。项的内部身份为审批 `approval/asked.data.id`、定时提问的 `callId`，或传统提问在当前宿主观测代次内分配的请求标识。每项保留类别、归属轮次证据、前台阻塞标志及可用的精准关联 ID。

| 来源 | 确认和清除 | 首次接管及断线恢复 |
|---|---|---|
| 审批 | 用同轮的 `approval/asked` 打开，按 `approval/decided.data.id` 清除。记录可选 `callId`。轮次结束时清除该轮剩余审批。审批已决且工具继续运行时恢复工具执行阶段 | 从快照往前补至当前轮 `turn/start` 或最近一次 `turn/end`，按序配对到快照切点。断线期间已开又已清除的审批不补发 L2 |
| 默认阻塞式提问 | 使用宿主 `user-questions/request` 的透传观测，按请求进入与正常返回、拒绝或取消来更新前台阻塞。回调只读会话标识及关联字段，可靠关联当前轮后才归属任务 | 跟随流重连可复用同一插件进程仍持有的现场观测。开始跟踪或重载前已在等待的请求无法从该版本的空 `userQuestions` 投影恢复，当前轮内记为证据不足；轮次结束可清除该轮的阻塞判断。此时快照中当前仍打开的轮次若有没有 `tool/result` 的 `ask_user_question` 调用，作为弱信号写入交接摘要的 `pending_decisions`（§12），不产生 L2，也不据此设置 `pending_input` |
| 定时提问 `open` | 用 `userQuestions.active` 确认待答项的 `callId`。前台阻塞还须和同一 `callId` 的实际 `user-questions/request` 相符，避免把工具预执行当作已经等待用户 | 用开局投影恢复 `open`，在同代次仍有前台请求证据时恢复阻塞状态；缺少现场证据时保留不确定状态，避免误报告 |
| 定时提问 `continued` | 以 `userQuestions.active` 的 `continued` 为仍可补答的证据；匹配的 `user/message.source.kind === 'user-question-reply'` 被接纳后复核投影并清除。该项保留为会话待答状态，任务仍可继续或结束 | 从有效投影恢复，包括原轮次已结束的情况。`open` 转为 `continued` 延用同一 `callId` 去重 |

**透传观测**：这是插件唯一挂载的链式钩子，是“不挂链式钩子”原则（[03 §5.3](03-dsh-native-api.md#53-宿主的工具执行事件)、05 R9）的例外。原因是默认阻塞式提问在会话日志和投影中都没有等待记录，只能在请求经过时看到。DSH 以 `ctx.waterfall('user-questions/request', …)` 调用提问链，所有会话的提问都会经过这个观测器，因此必须遵守：

1. 只挂 `user-questions/request`。工具相关的链式钩子和审批钩子一律不挂，审批依据持久化事件。
2. 以 `prepend` 方式注册，位于所有答复方之前。不调用 `next()` 的答复方排在前面时，观测器会看不到请求。DSH 自带答复方晚于插件注册时能否保持在最前，M1 须在真实宿主验证。
3. 不在 §8.1 跟踪范围内的会话直接 `return next()`。
4. 调用 `next()` 之前不等待任何操作；原样返回 `next()` 的结果或重新抛出其异常，不修改、不替代答复，也不干预审批。
5. 登记证据和调度通知只做同步内存操作并自带异常捕获，清理放在 `finally` 中；插件自身出错不得影响提问流程。并发请求各持独立标识，离开跟踪范围即释放本地记录。
6. 插件卸载时注销观测器。

观测在适配层加载后开始。每个观测代次记录覆盖点；若接管时轮次已打开，只有现场观测到的请求才能确认阻塞。轮次在覆盖点之后开始且跟随连续时，现场观测到的等待集合为空，可作为没有前台提问的证据。生产实现仍需验证重载、默认答复方和用户并发操作。

当前版本由 `follow` 事件和请求生命周期驱动。初次接管、重连、`agent/inbox/spliced`、提问相关工具结果以及晚到答复等触发所需的单会话投影刷新。同一会话合并重复刷新，失败时按 §8.2 恢复。对默认阻塞式提问反复读取投影也无法获得等待证据；M1 采用上述触发来源，常规路径无需定时轮询。

**查阅及汇报**

- 已确认任何待处理项时，`GET /sessions/{id}` 可返回 `pending_input: true`；所有支持的来源均有完整覆盖且确认无项目时返回 `false`。来源缺失或证据断档且没有已确认项目时省略字段。对未跟踪会话的查询可按需读取已有证据，无需启动持续观测。一个等待结束后，仍有其他确认的前台待处理项则保持 `waiting_user`。
- 只有当前归属轮次的前台阻塞使任务进入 `waiting_user`。`continued` 可保留会话 `pending_input: true`，原任务的运行或终态仍按轮次证据推进。会话空闲时仍可能有待补答的问题。
- 只对当前仍待处理的已确认项产生 L2。处理已有事件并先检查是否已经清除，恢复或收到快速决策时也按这条规则核对。对同一会话、同一原生请求用已发持久化事件去重。旧会话按 §8.1 和绑定版本规则保留事件归属，禁止串入新绑定。跳过用户问题或答复原文、审批原因和工具参数。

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
| `approval/asked`、`approval/decided`、提问前台请求与 `userQuestions` 投影 | 审批、前台提问阻塞和可补答问题，按 §8.3 区分 |
| `inbox` 投影 | 排队情况 |

### 8.5 会话活动与工具调用检测

插件为每个被跟踪会话维护一份**活动状态**，回答“会话现在在做什么”：

| 字段 | 说明 |
|---|---|
| `phase` | `idle`（无运行中轮次）、`model`（等待模型输出）、`tool`（有未结束的工具调用）、`waiting_user`（有待用户处理的输入）、`unknown` |
| `turn` / `step` | 当前轮次和步 |
| `open_tools` | 未结束的工具调用：`callId`、工具名、对外类别、开始时间（取 `tool/call` 事件的时间） |
| `since` | 进入当前 `phase` 的时间 |

**推导规则**（依据宿主适配层的已确认事实）：

1. `turn/start`、`step/start` → `model`。
2. `tool/call` → 把该调用加入 `open_tools`，`phase` 变为 `tool`。
3. `tool/result` → 按 `message.toolCallId` 移出 `open_tools`；集合为空时回到 `model`。`isError` 为真时记一条工具失败的事实。
4. 存在该轮前台审批或提问 → `waiting_user`。审批仅在 `approval/asked.data.callId` 与同轮工具明确匹配时附工具类别。最后一项前台等待清除后，依据仍开放的工具和步骤恢复活动状态。
5. `turn/end` → 清空该轮工具和前台阻塞，回到 `idle`；`continued` 待补答项仍留在会话视图。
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
- 作为 L1“卡住”类信号的来源（§9.2），例如长时间运行的工具和连续失败；
- 对外查询：契约 V1.0 没有这个字段，网关暂时查不到。如果要支持“它现在在干嘛”这类追问，需要按接口变更流程增加字段（Q20）。在此之前只在插件内部使用。

## 9. 事件分级与汇报筛选

> 2026-12-12 补充　本节保留 M2 事件筛选基线。复用原生说明生成业务汇报的方向见 [22 语音汇报设计](22-native-progress-voice-design.md)及 [23 实施与验收计划](23-native-progress-voice-plan.md)。运行中 L1 见 [26 双模式软件验收](26-running-progress-validation.md)，终态见 §9.3。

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

`task.needs_user` 的摘要在可能时带上等待的对象。审批能确定对应工具时可用“需要你批准一项<工具类别>操作”。其余待处理输入可提醒用户到电脑处理。详情由 DSH 客户端展示（候选，Q21）。

### 9.2 L1 评估与汇报模式

- **接口**：`evaluate(task, recentFacts) → { importance, summary } | null`。`importance` 至少分为“高”和“一般”两档，**不要求**数值评分。
- **筛选**：简要模式只对“高”设置 `notify: true`；详细模式对“高”和“一般”都设置。L0 一律不报，L2 和终态一律报（契约 8.2）。
- **`notify` 在事件产生时确定**，按当时的有效模式计算；事件内部同时记下模式的 `revision`，以后切换模式不改写已有事件（契约 7.4）。
- **评估方法（2026-12-06 项目确认）**：先采用 A，在会话外部依据结构信号判断，不改动绑定会话的提示和工具；A 与 C 如何结合待定；B 暂不采用。
  - **A. 结构信号（采用）**：分档方向见下文“L1 分档”；阈值和工具分类待确认，不在本文冻结。
  - **B. 让绑定会话的 Agent 按约定格式自行报告（暂不采用）**：
    - 性能：约定会进入之后每次模型调用的上下文；用工具实现时，单独的汇报调用会多一次模型往返。
    - 可靠性：自报内容未必有事实依据，仍需与工具结果核对，核对本身就回到 A。
    - 产品：约定也作用于用户手动输入的轮次，并显示在 DSH 界面中，改变了原有的电脑工作方式。
    - 安全：模型读到的网页或文件可能诱导它写出伪造的进展。
    - 如以后实验：只在绑定期间注入、解绑时撤销；只报“高”；与工具结果核对后才播；用同一批任务对比开启前后的完成率、步数、token 和耗时。
  - **C. 用额外的模型做摘要或重要性分档（与 A 的结合方式待定）**：可作为 A 的补充，例如对助手阶段性说明分档。模型选择和数据外发范围另议。
- M1 不产生 L1 事件，只交付 L2 和终态。这时 `capabilities.events.levels` 的含义需与网关对齐（Q8）。

**L1 分档（2026-12-06 已确认首版规则）**

简要模式只报“用户此时插话还来得及起作用”的时刻。汇报模式只决定报哪些事，同一件事的摘要长短不随模式改变。

| 档位 | 类别 | 结构信号 | 摘要示例 |
|---|---|---|---|
| 高（两种模式都报） | 转入修改 | 同一轮中第一次从只读类工具（读文件、搜索）转向写入类工具（改文件、执行命令） | “已定位原因：JWT 过期配置错误，接下来修改登录模块” |
| 高 | 验证结果 | 测试或构建命令失败；修改之后首次通过 | “改完后测试有 3 项失败，正在排查” |
| 高 | 卡住 | 连续多次工具失败，或某个工具运行时间过长（§8.5） | “构建已运行 5 分钟仍未结束” |
| 一般（只在详细模式报） | 过程进展 | 轮次中途的助手阶段性说明、每次测试或构建运行、修改了哪些内容（只说类别和数量，不含路径）、长时间工具开始运行、子代理完成 | “已修改 3 个文件，开始运行测试” |

- 连续三次明确失败，或工具调用发出满 60 秒且仍无结果时，报可能卡住。只识别明确的读写工具及常见测试或构建命令，无法识别的类别保留未知。命令参数只用于分类，不从中提取汇报文字。
- 同一任务的 L1 至少间隔 60 秒。间隔内合并，多条同档取最新，高档优先。候选事件延后写入，轮次在此期间结束时丢弃候选进展。
- **阶段 3 软件实现**　先在内存中保留当前步骤的安全摘录，后续同一步调用或新步骤证实工作继续，才按进展处理。读转写可合并同一步相关说明，高档优先。无合适文字时只报有依据的结构状态。修改成功后才开始的首次成功验证可报修改后通过。相同一般摘录去重。插话、人工混入、换绑及轮次结束时使插件待发旧说明失效。这些本地规则仍待更多样本和听感验证。
- **限制**：Agent 不会停下来等用户。插话只影响后续步骤；转入修改的那一步如果已经发出修改调用，这次修改会先完成。改之前先停下来等确认需要挂进工具执行流程，与 R9 冲突，M2 不做。

**与插话配合的播放建议**（[V1.0.2 C4](../protocols/changes/2026-12-06-gateway-dsh-api-v1.0.2.md#5-c4-过期-l1-的播报与插话对象) 保留的网关可选行为）

- MOSS 对正在播或刚播完的事件插话时，用该事件的 `task_id` 调用引导接口。该轮已结束时插件返回 `STEER_UNSAFE`，由用户决定是否改为排队（§6）。
- 待播队列中同一任务已有更新的事件时，跳过较旧的 L1；用户刚对某个任务插过话时，跳过该任务在插话之前产生的 L1。L2 和终态一律照播。

### 9.3 摘要要求

摘要必须有事实依据，不超过 2,000 字符；不包含内部思维链、完整工具日志、代码块或绝对路径。来源只能是持久化的 `assistant/message` 或插件自己的事实，不使用 `assistantStream`。

[阶段 2 终态验收](25-terminal-result-validation.md)使用本地规则摘录。独占轮次中，跟随器仅在内存保留当前步骤的安全候选，后续输入、工具活动、下一步或新回复使旧候选失效。结束时复核任务、用户消息顺序、轮次、步骤和绑定版本，仍有引导时沿用既有结束条件。无可靠答复只报本轮结束及结果未知。完成和取消的事件摘要与任务的 `result_summary` 一致，失败与 `error_summary` 一致。失败和取消仅使用原生状态事实。未调整经历候选和交接摘要。

[阶段 4 语音对照](27-voice-comparison.md)发现桌面转述会带入其他任务的信息。桌面宿主和板端网关均用指定文本直读 DSH 主动汇报。只改变网关内部的语音请求方式，通知选择和任务查询沿用上文。真实服务转写、播放回执、听者复述分开验收。

## 10. 事件日志与 SSE

### 10.1 日志

- `event_id`：`evt-` 加 12 位补零的递增序号，例如 `evt-000000000042`。只含可打印 ASCII，可排序，重启后不复用。序号从 1 开始，`evt-000000000000` 保留为日志起点游标（§15）。
- 每条记录包含契约 7.2 的全部字段，内部另存模式 `revision` 和对应的 DSH 事件序号。
- 保留：同时满足至少 24 小时、至少 10,000 条；超出这两个下限的部分可以清理。记录最早仍可恢复的 `event_id`。
- 先追加到日志并落盘，再推送给 SSE 连接。

### 10.2 GET /events

1. 鉴权同 §1.2。
2. 响应头：`Content-Type: text/event-stream`、`Cache-Control: no-cache`、`Connection: keep-alive`。
3. 连接登记后按游标分批读取已提交的日志。回放期间的新事件仍追加到同一日志，写端继续按游标读取，无需为每个连接另保留一份事件队列。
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

9. **背压**：M1 等待套接字恢复可写，超过 15 秒或写缓冲超过 1 MiB 时关闭连接，由网关用 `Last-Event-ID` 重连。
10. **并发连接数**在 M1 实现中默认上限 4（Q17 待联合验证）。插件卸载时关闭全部连接。

SSE 断开不影响 DSH 任务继续执行（契约 7.1）。

## 11. 汇报模式

- `GET /reporting-mode` 返回 `{ mode, revision }`。
- `PUT /reporting-mode` 只接受 `brief` / `detailed`。模式没变时 `revision` 不变；变化时 `revision + 1` 并落盘。`revision` 只增不减，重启后不回退。契约没有“模式已变更”的事件类型，因此不对外推送。
- **默认值与重启（2026-12-06 项目确认）**：从未设置过时为 `brief`；设置后持久保存，插件或 DSH 重启后恢复上次设置。
- 模式对插件全局生效，切换或解除绑定不重置。`revision` 随模式持久保存。

## 12. 交接摘要

POST `/sessions/{session_id}/handover-summary`，只读，不需要幂等键。

**输入**：`follow` 开局快照或 `page({ address, throughSeq, turnWindow })` 读取的最近窗口、逻辑状态视图、插件在该会话的任务表、待用户处理的输入。

**输出**：契约 6.1 的字段。生成规则：

| 字段 | 规则 |
|---|---|
| `goal` | 来自最近一条有实质内容的用户指令（插件任务或用户手动输入）。无法确定时返回空字符串，并在 `unknowns` 中说明。 |
| `completed` | 只来自已正常结束的轮次和已完成的插件任务 |
| `in_progress` | 来自当前正在运行的轮次、`running` 状态的任务，以及会话活动状态（§8.5），例如“正在运行命令” |
| `remaining` | 只采用助手消息中明确写出的后续步骤，并标为计划，不当作已完成 |
| `pending_decisions` | 宿主适配层确认的待处理输入；最后一条助手消息中向用户提出的问题；以及弱信号：当前仍打开的轮次中没有 `tool/result` 的 `ask_user_question` 调用（§8.3），表述为“可能有一个问题在等你回答，请到电脑上查看”，不转述工具参数中的问题内容 |
| `unknowns` | 窗口之外、证据不足或无法归属的部分 |
| `source_cursor` | 摘要覆盖到的 DSH 事件序号；无法确定时省略 |

**生成方式（2026-12-06 项目确认 M2 采用 A）**：

- **A. 规则抽取，不调用模型（M2 采用）**。内容可能比较少，但缺失的部分会明确放进 `unknowns`。
- B. 把抽取出的记录交给外部模型生成摘要。模型、数据外发范围和费用待定，M2 不做。
- C. 让目标会话的 Agent 自己总结。**默认不采用**：这会往用户会话写入一条消息并占用一轮，对一个只读接口来说属于副作用，还可能打断正在进行的工作。

总长度不超过 2,000 字符；不输出思维链和原始工具日志（契约 6.1）。结果可以按“会话 + 事件序号”缓存。

## 13. 知识与记忆授权

**需求**（V1.1 第 6 节、契约 13）：只有当前绑定的 DSH 会话可以经小七获得个人知识库和 Qi Mem 的额外访问权；切换或解除绑定后，旧会话失去这些权限。

**机制：按作用域注册（2026-12-06 确认；N10 已在 0.2.1-rc.3 实测，[验证记录](12-n10-tool-scope-validation.md)）**

1. 绑定时，用绑定会话 Agent 的 `agent.ctx.tools.register()` 在该 Agent 的作用域内按可用能力注册只读工具 `qi_memory_search` 和 `qi_knowledge_search`，保存撤销函数。其他会话看不到这些工具，按名称硬调也只得到 `unknown tool`。
2. 切换或解除绑定时撤销，再给新会话注册。正在运行的轮次从下一步起就看不到工具，之后的调用不执行。
3. 执行时用 `exec.agent` 的会话 ID 与绑定服务的当前 `session_id` 比对，不一致就返回统一的拒绝说明，不返回任何数据，作为第二道保险。
4. 监听 `agent/created`：绑定会话的 Agent 被释放后重建时重新注册。该监听在 Agent 创建路径上，处理必须同步、快速、不抛错。
5. 注册挂在 Agent 的作用域上，插件卸载或热重载时要主动撤销全部注册。
6. 子代理（2026-12-06 暂定允许，Q24）：作用域注册不会被子代理继承。插件在 `agent/created` 中识别 `origin: 'subagent'` 且 `parentSession` 为绑定会话的 Agent，再给它注册；执行时按会话头的 `parentSession` 追溯到绑定会话再放行。切换或解除绑定时一并撤销子代理上的注册。真实宿主回归验证了第二层子代理不可见、不可调用。

不采用全局注册：全局注册加 `tools.guard()` 也能拒绝非绑定会话的调用，但所有会话都会看到工具定义。

**数据访问（2026-12-12 确认 Q11 V1.0 设计）**

- Q11 由 DSH 宿主之外的本机 Python 网关提供，复用网关持有的 Qi Mem 实例。插件不实现存储和检索，不直接读写数据库（[开源复用调研 2.1](../research/08-open-source-reuse-and-plugin-gaps.md#对小七集成方式的影响)）。
- 插件通过可替换客户端访问 [Q11 V1.0](../protocols/DSH_KNOWLEDGE_MEMORY_Q11.md)。先发现能力，再按就绪情况启用记忆查询、资料检索及插件内部的经历候选提交。网关退出后停止查询，恢复时重新核对能力和绑定。
- 替身阶段通过 `QI_DSH_KNOWLEDGE_MEMORY=stub` 启用两个只读工具。未配置时不注册，查询失败时只向模型返回统一的不可用提示。外部 HTTP 契约继续使用 V1.0.2 的健康与能力字段。
- 授权随着绑定版本和 Agent 实例失效。工具在调用服务前检查一次，返回结果前再次检查。撤销会中止该注册下的未完成请求，即使客户端忽略中止，过期结果也不会返回给模型。

**经历摘要（架构图中的虚线）**：绑定会话中的任务结束后，生成一条简短的经历候选：任务目标、结果，以及用户本人和 Agent 各自的贡献。提交给记忆服务，按[知识与记忆需求](../requirements/01-personal-knowledge-and-proactive-memory.md)走用户确认流程。不包含工具日志、代码细节或思维链。

**状态**：N10 与 M3 替身验证已通过。嵌套子代理可创建，但当前仍只授权直接子代理。宿主保留历史工具定义及调用结果，撤销影响后续提供的工具和实际调用权限。[Q11 记忆查询已通过本机验证](14-q11-validation.md)。[经历候选已完成本机回归](17-m3-experience-and-delivery.md)，默认关闭。资料检索未开放。 [M3 验证](13-m3-stub-validation.md)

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
| `degraded` | 跟随器连续失败、必要的状态恢复失败、事件日志接近容量，或尚在启动时的状态核对中 |
| `ok` | 其他情况 |

**GET /capabilities**：每次按实际实现和运行时检查结果生成，不为通过网关启动检查而提前声明（契约 9.2）。各阶段的取值见 [05 §1](05-implementation-and-validation.md#1-分阶段交付)。

**GET /sync** 返回当前绑定（`session_id`、`bound`）、`binding_version`、汇报模式（`mode`、`revision`）、仍需跟踪的插件任务、能力状态和 `event_cursor`。

- 取生成快照时最新一条事件的 `event_id`；日志为空时返回日志起点游标 `evt-000000000000`，不返回 `null`，避免 `/sync` 与 SSE 建立之间产生的事件丢失。
- 先读取游标，再生成快照（或在同一事务中完成），保证游标之后的事件都能通过 `/events` 重放。

## 16. 并发与重启恢复

**锁**：每个幂等键一把锁、绑定一把全局锁、每个任务一把锁。加锁顺序固定为“幂等键 → 绑定 → 任务”，避免死锁。

**重启恢复**（插件随 DSH 宿主一起启动）：

1. 加载存储；损坏时 `/health` 报 `unavailable`，不自动重置。
2. 对 `submitting` 状态的任务，在 DSH 会话日志中查找对应的 `rpcId`：找到就推进为 `accepted`，并把幂等记录补成 `done`；找不到就保持原状，等网关用同一个幂等键重试。插件不主动重新提交，因为用户意图可能已经过时。
3. 对未结束的任务，按 §8.2 补读已处理序号之后的事件，并按 §8.3 恢复队列和待处理输入。证据无法归属的任务标记为 `unknown`。
4. 启动被跟踪会话的持续观测，按已恢复的状态推进事件。核对完成之前，`/health` 报 `degraded`；此期间 SSE 照常提供，已有日志可以重放。
