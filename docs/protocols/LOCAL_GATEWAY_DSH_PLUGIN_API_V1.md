# 本地语音网关—DSH 插件接口规范 V1.0.2

> **状态：V1.0.2 设计已确认，真实语音和设备按 009 联合验收**
>
> 日期：2026-12-06
>
> 产品基线：[小七全国赛产品架构 V1.1](../PRODUCT_ARCHITECTURE_V1.1.md)  
> 适用模块：本地语音网关、小七 DSH 插件  
> 本文定义双方的外部业务接口，不代表接口已实现或通过实机联调。

## 1. 目的与范围

### 1.1 目标

本规范冻结本地语音网关与小七 DSH 插件之间的业务通信契约，使双方可以独立开发并开展联合测试。接口覆盖：

- DSH 会话列表、检索、创建、查询、绑定、切换和解除绑定；
- 向当前绑定会话提交任务、查询任务、追加引导和精准取消；
- 获取已有会话的工作流交接摘要；
- 接收任务状态、关键进展及需要用户介入的事件；
- 查询和切换简要/详细汇报模式；
- 健康检查、能力发现和状态重同步。

### 1.2 模块职责

| 能力 | 本地语音网关 | 小七 DSH 插件 |
|---|---|---|
| MOSS-Live 连接、音频收发 | 负责 | 不负责 |
| MOSS 工具注册与调用分发 | 负责 | 不负责 |
| DSH 会话与任务操作 | 发起接口请求 | 调用 DSH 原生能力并维护映射 |
| DSH 事件监听 | 接收 SSE 并消费 | 订阅、整理和推送事件 |
| L0/L1/L2 事件分级 | 按事件策略触发语音汇报 | 依据真实 DSH 状态生成分级事件 |
| 简要/详细模式 | 传递用户的模式切换意图 | 维护当前有效模式并筛选 L1 |
| 进度及交接摘要 | 转交 MOSS 汇报 | 基于真实会话状态和记录生成 |
| 语音播放、音频打断 | 负责 | 不负责 |
| 会话级知识与记忆权限 | 协调统一助手侧调用 | 只负责 DSH 会话授权边界；知识/记忆服务另有接口 |

### 1.3 不在本文范围内

- ESP32 与本地语音网关之间的设备通信协议；
- MOSS-Live 官方实时语音协议及 SDK；
- PA、个人知识库和 Qi Mem 的内部 API；
- DSH 内部模型、子智能体调度策略；
- L0/L1/L2 判断算法、阈值和摘要模型；
- 网关与插件的进程组织、语言和目录结构。

这些内容由对应模块或专项规范定义。不得因本文已确定网关—插件接口，就推断其他接口或技术选型也已冻结。

## 2. 通信方式与部署

### 2.1 通信方式

- HTTP + JSON：命令调用、状态查询和数据返回；
- SSE（Server-Sent Events，服务器发送事件）：持续推送工作事件。

网关与插件之间不另建第二套 MOSS WebSocket 连接。

### 2.2 复用 DSH 宿主 WebServer

DSH 插件运行在 DSH 宿主内部，优先使用宿主现有 WebServer 注册路由，不额外启动独立业务服务器，不新增固定业务端口。

基础路径：

    /api/qi/v1/dsh

示例：

    http://127.0.0.1:<DSH_HOST_PORT>/api/qi/v1/dsh/health

DSH_HOST_PORT 由 DSH 宿主配置决定，本文不固定端口。插件应使用宿主提供的路由注册能力；建议注册无尾斜杠的 prefix 路由，并避免与宿主现有路由冲突。

### 2.3 本地访问限制

业务接口只允许本机语音网关访问：

1. 插件必须校验请求来源为 loopback 地址；如果宿主部署在反向代理之后，必须先明确可信代理与真实来源地址的获取方式，不能直接信任任意转发头。
2. 插件必须校验独立的本地 Bearer Token。
3. 按 DSH WebServer 的认证策略配置路由；无论是否使用 DSH Peer 身份，都不能省略插件自己的 Token 校验。
4. 不以 CORS、Host 或 Origin 校验替代身份认证。
5. 不得将接口开放给局域网其他设备或公网。
6. 若当前 DSH WebServer 的监听配置无法满足本机访问边界，应先解决部署隔离，不得以“有 Token”为由默认放开网络访问。

Token 与 MOSS API Key 是不同凭证，不能混用。Token 由双方通过本地受控配置安全配置，不提交 Git、不写入日志、不放在 URL 查询参数中。

## 3. 公共协议

### 3.1 请求头

普通 HTTP 请求：

    Authorization: Bearer <QI_DSH_API_TOKEN>
    Content-Type: application/json
    X-Request-ID: <request_id>

有副作用的请求还必须携带：

    Idempotency-Key: <idempotency_key>

SSE 请求：

    Accept: text/event-stream
    Authorization: Bearer <QI_DSH_API_TOKEN>
    Last-Event-ID: <event_id>

### 3.2 成功响应

~~~json
{
  "request_id": "req-001",
  "data": {
    "status": "ok"
  }
}
~~~

### 3.3 错误响应

~~~json
{
  "request_id": "req-001",
  "error": {
    "code": "NO_BOUND_SESSION",
    "message": "当前没有绑定 DSH 工作会话",
    "retryable": false
  }
}
~~~

### 3.4 通用约束

- 时间统一使用 ISO 8601 UTC 格式。
- 所有 ID 均为不透明字符串，调用方不得解析其内部格式。
- X-Request-ID 用于请求追踪；Idempotency-Key 用于有副作用操作的重试去重，两者不能混为一谈。
- 同一幂等键配合不同请求内容时，返回 IDEMPOTENCY_CONFLICT。
- 绑定相关操作使用 expected_binding_version 做并发保护。
- JSON 请求体建议不超过 64 KiB；单条 instruction 建议不超过 16,000 个 Unicode 字符；摘要建议不超过 2,000 个 Unicode 字符。
- 不向 MOSS 返回完整思维链、原始工具日志或与当前任务无关的私人数据。

## 4. 会话管理接口

### 4.1 查询会话列表

**GET /sessions**

可选查询参数：

| 参数 | 类型 | 说明 |
|---|---|---|
| query | string | 可选，会话内容检索关键词 |
| limit | integer | 返回上限；默认 20，最大 20 |
| workspace_id | string | 可选，限定为该 DSH 工作区。未知 ID 返回 `404 WORKSPACE_NOT_FOUND` |

返回：

~~~json
{
  "request_id": "req-001",
  "data": {
    "items": [
      {
        "session_id": "dsh-session-001",
        "title": "登录模块修复",
        "updated_at": "2026-12-05T10:00:00Z",
        "running": true,
        "agent_available": true,
        "blank": false,
        "is_bound": true
      }
    ],
    "has_more": false
  }
}
~~~

要求：

- 优先使用 DSH 原生会话列表与检索能力，不能只返回插件创建的会话。
- title 可以来自 DSH 可用的标题/投影；无法取得时省略，不得根据 ID 猜测。
- 不默认向 MOSS 暴露绝对工作目录。
- query 检索的 has_more 应尊重 DSH 原生检索结果；无 query 时按实际列表能力返回。
- V1.0 不定义跨页 cursor；后续确有需要再扩展。

- 按工作区筛选时排除 DSH 已归档的会话，可与 `query` 同时使用。DSH 先做字面匹配（最多 20 条），再按工作区过滤，可能漏掉较早结果。带 `query` 时保留 DSH 搜索的 `hasMore`；其他场景按筛选后的列表判定 `has_more`。
- 列表项可带 `workspace_id`。没有工作区的会话省略该字段，按目录创建且未加入工作区的会话仍可从全局列表找到。全局列表的排序和筛选规则不变。

### 4.2 创建会话

**POST /sessions**

请求：

~~~json
{
  "workspace_id": "workspace-001",
  "bind_after_create": true,
  "expected_binding_version": 3
}
~~~

字段：

| 字段 | 必填 | 说明 |
|---|---|---|
| workspace_id | 否 | DSH 已登记的工作区 |
| cwd | 否 | 本地绝对工作目录；与 workspace_id 互斥 |
| bind_after_create | 否 | 创建成功后自动绑定，默认 true |
| expected_binding_version | 条件必填 | bind_after_create=true 时必填 |

返回：

~~~json
{
  "request_id": "req-002",
  "data": {
    "session_id": "dsh-session-002",
    "created": true,
    "bound": true,
    "binding_version": 4
  }
}
~~~

要求：

- 工作区优先使用 workspace_id；不得让语音模型自行构造任意本地路径。
- DSH 创建成功但绑定失败时，必须返回已创建的 session_id，并明确 bound=false 或返回可识别的部分成功信息；不得谎称整个操作成功。
- 创建新会话不影响其他 DSH 会话。
- 如果调用方要求自动绑定，插件必须在同一绑定并发控制机制下检查 expected_binding_version。
- 参数通过校验后先查工作区，再核对绑定版本、创建会话。未登记或已删除的工作区返回 `404 WORKSPACE_NOT_FOUND`，不会创建会话或改变绑定。

### 4.3 查询单个会话

**GET /sessions/{session_id}**

返回该会话的可见摘要与被允许公开的状态字段，包括 session_id、title（可选）、updated_at、running、agent_available、blank、is_bound，以及可选的 pending_input 和 workspace_id。不得将队列内容或其他会话的私人信息默认暴露给 MOSS。

### 4.4 查询当前绑定

**GET /binding**

已绑定：

~~~json
{
  "request_id": "req-003",
  "data": {
    "session_id": "dsh-session-002",
    "binding_version": 4,
    "bound": true
  }
}
~~~

未绑定时 session_id 为 null、bound 为 false，仍返回当前 binding_version。

### 4.5 绑定或切换会话

**PUT /binding**

请求：

~~~json
{
  "session_id": "dsh-session-003",
  "expected_binding_version": 4
}
~~~

成功返回 previous_session_id、session_id、binding_version 和 bound=true。

要求：

1. 同一时刻只能有一个绑定会话。
2. 绑定操作必须原子化；并发变更由 expected_binding_version 检测。
3. 版本不匹配返回 HTTP 409 / BINDING_VERSION_CONFLICT。
4. 切换不自动停止旧会话或取消旧任务。
5. 旧任务后续事件仍归属原 session_id，不得误报为新会话进展。
6. 撤销旧会话通过小七获得的额外知识/记忆工具权限，并按授权策略处理新会话。
7. binding_version 在每次实际绑定目标变化时递增；插件必须持久化该版本，重启后不得回退或复用旧版本。重复设置为同一绑定目标可按幂等成功处理，不应无意义递增。

### 4.6 解除绑定

**POST /binding/unbind**

请求：

~~~json
{
  "expected_binding_version": 5
}
~~~

成功返回 previous_session_id、binding_version 和 bound=false。

解除绑定不等于停止工作，也不等于取消任务。必须撤销对应会话新增的知识/记忆工具权限。

### 4.7 列出工作区

**GET /workspaces** 为只读接口，无查询参数和幂等键。返回 `data.items`，每项包含 `workspace_id`（不透明字符串）、`title`（DSH 当前名称）、`updated_at`（ISO 8601 UTC）。按 DSH 显示顺序返回，不分页、不返回路径或会话 ID。工作区服务不可用时返回 `DSH_UNAVAILABLE`。

插件默认返回 DSH 登记的工作区，可由本机配置进一步限制。网关用 `QI_WORKSPACE_IDS` 过滤向 MOSS 返回的工作区，并对按工作区查会话及创建会话执行同一授权。`sessions.workspaces` 缺失或为 `false` 时，网关不调用此接口或传工作区筛选参数。

## 5. 工作任务接口

### 5.1 提交任务

**POST /tasks**

请求：

~~~json
{
  "instruction": "继续检查登录接口的 401 问题",
  "expected_binding_version": 6
}
~~~

要求：

- 必须存在当前绑定会话，且 expected_binding_version 与当前值一致。
- 默认提交到绑定会话主 Agent，使用 queue 语义；不默认新建子智能体。
- 先检查 `expected_binding_version`。版本一致且未绑定时返回 `409 NO_BOUND_SESSION`，此错误仅用于未指定会话但需要当前绑定的操作。在本版本中仅适用于 `POST /tasks`。
- 允许绑定会话内部按 DSH 自身策略使用子智能体。
- 插件生成自己的 task_id，并生成 DSH prompt 所需的 request_id；必须持久维护 task_id、request_id、session_id、队列 item_id（若有）及 DSH 事件序号之间的映射。
- 提交请求被 DSH 接受，只能标记为 accepted；不能直接标记为 running 或 completed。

返回：

~~~json
{
  "request_id": "req-006",
  "data": {
    "task_id": "qi-task-001",
    "session_id": "dsh-session-003",
    "status": "accepted",
    "binding_version": 6
  }
}
~~~

### 5.2 查询任务

**GET /tasks/{task_id}**

返回 task_id、session_id、status、created_at、updated_at、started_at（可选）、result_summary（可选）及必要的错误摘要。状态必须来自 DSH 可验证状态，不得由模型猜测。

### 5.3 查询任务列表

**GET /tasks**

支持 status、limit、session_id 查询参数。默认不指定 session_id 时只返回当前绑定会话关联的任务。显式指定 session_id 查询已切换离开的会话任务时，必须通过会话访问检查；不得无条件把其他会话任务暴露给 MOSS。

返回 `data: { "items": [...] }`，按最近更新倒序，项结构与 5.2 相同。`limit` 默认 20，最大 100。未绑定且未指定会话时返回空列表，不分页。

### 5.4 运行中引导

**POST /tasks/{task_id}/guidance**

请求：

~~~json
{
  "instruction": "先不要修改代码，检查一下数据库连接配置",
  "delivery": "steer",
  "expected_binding_version": 6
}
~~~

delivery 取值：

- steer：引导当前正在执行的目标轮次；
- queue：排队等待后续执行。

默认建议 steer，但只有插件能够证明目标 task_id 对应当前活动轮次时才允许使用。无法确认时必须拒绝 steer（STEER_UNSAFE），调用方可明确改用 queue。不得让引导误作用于用户在 DSH 界面手动提交的其他任务。

返回 `data` 包含 `task_id`、`session_id`、`guidance_id`、`delivery`、`status: "accepted"`、`task_status`、`binding_version`。`guidance_id` 同时是 DSH 请求 ID，幂等重试返回原响应。`status` 表示引导已受理，`task_status` 是受理时的任务状态。新请求依次判断任务存在、归属当前会话、是否终态、绑定版本和插话安全条件。

任务原提交和每条已受理引导均为关联消息。任何关联消息还在执行或排队时，任务继续处于 `running`、`waiting_user` 或 `queued`。所有关联消息所在轮次结束，或确认移除后，按最后一个结束的归属轮次发布一次终态。插话误入其他工作的轮次时，以 `session.state_changed` 说明，`task_id` 为 `null`，该轮不计入原任务。已进入终态的任务对新引导返回 `TASK_TERMINAL`。

### 5.5 精准取消任务

**POST /tasks/{task_id}/cancel**

请求：

~~~json
{
  "expected_binding_version": 6,
  "reason": "用户明确要求停止"
}
~~~

成功受理时返回 status=cancel_requested。该状态不是终态。

取消规则：

1. 只允许操作插件能够明确关联的 task_id。
2. 若任务仍在队列中，插件应通过 DSH 队列项的 rpcId/request_id 映射找到具体 item_id，并使用 DSH 原生 updateQueue remove 操作该队列项。
3. 若任务正在运行，插件必须证明当前活动轮次对应本插件提交的 request_id，且在调用取消前重新核对会话状态。
4. DSH 原生 cancel 的参数是 sessionId，语义是取消该 Session 的活动 Agent 轮次，不是 task_id。只有在能证明当前活动轮次归属目标 task_id 时才允许调用。
5. 无法安全定位时返回 HTTP 409 / CANCEL_UNSAFE；不得退化成取消整个 Session。
6. 受理取消请求不等于任务已停止。只有 DSH 状态/事件确认后才能推送 task.cancelled。
7. 取消不能回滚已经发生的文件修改、网络请求或其他副作用。

当只剩排队中的引导时，取消移除属于该任务的所有排队引导。DSH 0.2.1-rc.3 仅支持经过映射确认的排队项移除，活动任务返回 `CANCEL_UNSAFE`，`tasks.exact_cancel` 为 `false`。

这是 V1.0 的关键验收风险。不能以“调用了 DSH cancel”作为精准取消通过的证据。

## 6. 交接摘要

### 6.1 获取交接摘要

**POST /sessions/{session_id}/handover-summary**

适用于接管或切换到已有会话。

返回：

~~~json
{
  "request_id": "req-010",
  "data": {
    "session_id": "dsh-session-003",
    "generated_at": "2026-12-05T10:10:00Z",
    "goal": "修复登录接口的 401 问题",
    "completed": ["已检查登录中间件"],
    "in_progress": ["正在检查 JWT 配置"],
    "remaining": ["修复配置", "执行回归测试"],
    "pending_decisions": [],
    "unknowns": [],
    "source_cursor": 160
  }
}
~~~

要求：

- 基于 DSH 持久化事件、会话状态和可核验记录生成。
- 不能仅凭 Session 标题推测工作内容。
- 区分已完成、正在执行、计划中和待用户决策；不得把 Agent 计划误报为已完成。
- 没有证据的内容放入 unknowns，不能编造。
- 不输出完整内部思维链或无关原始工具日志。
- source_cursor 表示摘要覆盖到的 DSH 持久化事件位置；无法确定时省略。
- `goal` 始终是字符串。目标缺少证据时填 `""`，并在 `unknowns` 中说明。其余字段没有内容时返回空数组。

## 7. 持续事件接口

### 7.1 SSE 订阅

**GET /events**

SSE 响应头：

~~~http
Content-Type: text/event-stream
Cache-Control: no-cache
Connection: keep-alive
~~~

事件示例：

~~~text
id: evt-000002
event: qi.dsh.event
data: {"event_id":"evt-000002","type":"task.progress","session_id":"dsh-session-003","task_id":"qi-task-001","level":"L1","notify":true,"summary":"已定位到 JWT 配置异常","is_current_binding_at_event":true,"binding_version_at_event":6}

~~~

要求：

- 插件负责事件产生、持久化和推送；网关负责接收、去重和消费。
- 每条事件具有稳定 event_id；Last-Event-ID 用于从插件事件日志恢复，不直接等同于 DSH 的 event seq。
- 至少一次投递；网关按 event_id 去重。
- 插件事件日志至少覆盖最近 24 小时，初始容量不少于 10,000 条；若 24 小时内事件量超过容量，必须扩容或明确标记最早可恢复游标。Last-Event-ID 超出可恢复范围时发送 stream.resync_required，网关随后调用 /sync。
- 每 15 秒发送一次 SSE 心跳注释。
- SSE 断开不影响 DSH 任务继续执行。
- 网关重连后先恢复事件，再根据需要调用 /sync；不能把重新建立 SSE 连接当成 DSH 任务重启。

### 7.2 事件结构

~~~json
{
  "event_id": "evt-000002",
  "type": "task.progress",
  "occurred_at": "2026-12-05T10:05:00Z",
  "session_id": "dsh-session-003",
  "task_id": "qi-task-001",
  "level": "L1",
  "notify": true,
  "summary": "已定位到 JWT 配置异常",
  "is_current_binding_at_event": true,
  "binding_version_at_event": 6,
  "binding_version_at_submit": 6
}
~~~

字段说明：

| 字段 | 说明 |
|---|---|
| event_id | 插件事件日志中的稳定唯一 ID |
| type | 事件类型 |
| occurred_at | 事件产生时间 |
| session_id | 事件所属 DSH 会话 |
| task_id | 关联任务；无法确认时为 null |
| level | L0/L1/L2；纯生命周期事件可为 null |
| notify | 插件按产生事件时的汇报模式计算的主动汇报标志 |
| summary | 有事实依据的事件摘要 |
| is_current_binding_at_event | 事件产生时所属会话是否为当前绑定 |
| binding_version_at_event | 事件产生时的绑定版本 |
| binding_version_at_submit | 对应任务提交时的绑定版本 |

网关播报前仍须重新核对当前绑定状态，不能只依赖事件生成时的 is_current_binding_at_event。

### 7.3 事件类型

| 事件 | 说明 |
|---|---|
| session.bound | 会话绑定 |
| session.unbound | 会话解除绑定 |
| session.state_changed | 会话状态变化 |
| task.accepted | DSH 已接受任务输入 |
| task.queued | 任务进入 DSH 队列 |
| task.started | 已确认任务开始执行 |
| task.progress | 关键进展 |
| task.needs_user | 需要用户介入 |
| task.completed | 已确认任务完成 |
| task.failed | 已确认任务失败 |
| task.cancel_requested | 已请求取消 |
| task.cancelled | 已确认取消 |
| task.cancel_failed | 取消未能完成 |
| stream.resync_required | 插件事件日志无法覆盖请求游标，需要重新同步 |

如果某项 DSH 事件无法与 task_id 安全关联，应推送 session 级状态事件或标记 task_id=null，不得猜测归属。

### 7.4 事件分级与汇报

| 级别 | 语义 | 默认处理 |
|---|---|---|
| L0 | 普通执行事件 | 记录，不主动播报 |
| L1 | 关键进展 | 按简要/详细模式筛选 |
| L2 | 需要用户介入 | 必须主动汇报 |

以下事件无论汇报模式如何都必须主动汇报：

- task.needs_user
- task.completed
- task.failed
- task.cancelled

notify 在事件产生时按当时有效模式计算并随事件保存。模式变更不应静默改写已产生事件的历史含义。普通文件读取、常规工具调用等不要求逐条作为语音事件推送；插件可在内部聚合。

网关可把同一任务有更新待播事件、或引导受理前产生的旧 L1 标记为已处理，游标照常推进。L2 和必报事件仍照常播放。若网关保留刚播报事件作为插话上下文，可使用它的 `task_id` 定位；`task_id` 为 `null` 时先确认用户指的是哪个任务。

### 7.5 旧会话事件隔离

- 切换会话后，旧任务可以继续执行。
- 旧任务事件始终携带原 session_id。
- 事件的绑定归属反映事件产生时的真实状态。
- 网关播报前必须重新检查当前绑定；不属于当前绑定的旧事件不得被误当作新会话进展。
- 用户重新绑定旧会话后，后续事件可按当前绑定状态处理。
- 插件只跟踪自己创建的任务映射，不因此获得读取其他会话全部内容的权限。

## 8. 汇报模式接口

### 8.1 查询模式

**GET /reporting-mode**

返回当前有效模式：

~~~json
{
  "request_id": "req-011",
  "data": {
    "mode": "brief",
    "revision": 1
  }
}
~~~

### 8.2 设置模式

**PUT /reporting-mode**

请求：

~~~json
{
  "mode": "detailed"
}
~~~

允许值：brief、detailed。

要求：

1. 只改变 L1 事件的主动汇报筛选频率。
2. 不改变单次摘要内容详略。
3. L0 不主动汇报。
4. L2 必须汇报。
5. 任务完成和失败必须汇报。
6. 默认 `brief`。模式和单调递增的 `revision` 随插件状态持久保留，切换绑定或重启不重置。设置同一模式时版本不变。成功返回与查询一致的 `{ "mode": "...", "revision": n }`。

## 9. 健康检查、能力发现与同步

### 9.1 健康检查

**GET /health**

返回 status（ok、degraded 或 unavailable）、plugin_version、api_version。健康状态不能只依据 HTTP 进程存活，还应反映 DSH 宿主连接状态。

### 9.2 能力查询

**GET /capabilities**

示例：

~~~json
{
  "request_id": "req-013",
  "data": {
    "api_version": "1.0",
    "sessions": {
      "list": true,
      "search": true,
      "create": true,
      "bind": true,
      "workspaces": true,
      "handover_summary": true
    },
    "tasks": {
      "submit": true,
      "status": true,
      "guidance": true,
      "exact_cancel": false
    },
    "events": {
      "sse": true,
      "replay": true,
      "levels": true
    },
    "reporting_mode": true
  }
}
~~~

能力必须反映当前实际实现。未完成的精准取消必须返回 false，不允许为了通过网关启动检查而提前声明 true。知识库和 Qi Mem 的访问能力不属于本接口的完整能力声明。

### 9.3 完整状态同步

**GET /sync**

返回当前 binding、binding_version、有效汇报模式、插件创建且仍需跟踪的任务、最近事件游标和能力状态。任务范围遵守会话隔离；不得把所有 DSH 会话内容无条件返回给网关。

网关在启动、事件游标失效和无法确认事件连续性时调用。同步结果是当前状态快照，不代表事件历史已完整重放。

快照中的 `event_cursor` 是不含空格的可打印 ASCII 字符串，取最新事件 ID，空日志时取起点游标。插件先取游标再生成快照，或在同一连续读操作完成两者。网关将游标原样用于 `Last-Event-ID`，并按事件 ID 去重。路径和线上 `api_version` 保持 `1.0`。

## 10. 状态定义

### 10.1 会话活动状态

| 状态 | 含义 |
|---|---|
| idle | 当前没有已确认运行中的 Agent 轮次 |
| running | 已确认 Agent 正在执行 |
| waiting_user | 已确认存在需要用户处理的输入或决策 |
| unknown | 当前证据不足以可靠判断 |

会话是否归档等生命周期元数据若 DSH 当前接口未提供，不得由插件推测。

### 10.2 任务状态

accepted、queued、running、waiting_user、completed、failed、cancel_requested、cancelled、unknown。

状态语义：

- accepted：DSH 已接受 prompt；不代表已经开始执行。
- queued：已在 DSH 队列中找到与该任务 request_id 对应的队列项。
- running：已通过持久化事件/当前状态确认该 request_id 对应的轮次正在执行。
- waiting_user：存在可归属于该任务的用户介入要求；无法归属时只能报告 Session 级等待状态。
- completed / failed：有对应 DSH 事件或状态证据。
- cancel_requested：取消已受理，尚未确认停止。
- cancelled：DSH 已确认目标任务对应轮次停止。
- unknown：无法安全归因，不得猜测。

## 11. DSH 原生接口映射与实现约束

本规范定义外部 HTTP 契约；插件内部优先使用 DSH 原生 API，不应另造一套平行会话执行引擎。

| 本地插件能力 | 优先评估的 DSH 原生接口 | 约束 |
|---|---|---|
| 会话列表/检索 | sessionController.list / search | 返回真实可见会话；检索受原生结果上限约束 |
| 创建会话 | sessionController.create | workspaceId 与 cwd 互斥；遵循宿主默认配置 |
| 提交任务 | sessionController.prompt | 使用插件生成的 requestId；默认 mode=queue |
| 读取状态 | sessionController.state / observeState | state 包含 active、running、queue、pendingInput 等状态 |
| 等待状态变化 | sessionController.wait | 返回 idle、input-required 或 timeout；不是 task_id 级取消 |
| 事件与历史 | sessionController.follow / events | follow 提供 opening snapshot 与后续持久化事件；插件需维护自己的 SSE 重放日志 |
| 队列操作 | sessionController.updateQueue | 对 pending queue item 操作；先通过 rpcId/request_id 映射确认 item_id |
| 活动轮次取消 | sessionController.cancel | 原生参数只有 sessionId；必须先证明目标 task 对应当前活动轮次 |
| 交接摘要 | follow、events、state 等真实记录 | 摘要由插件生成；不将计划当成完成事实 |

关键技术事实：

1. DSH 的 SessionPromptRequest 包含 requestId、sessionId、mode（queue/steer）和 content；插件 task_id 必须与 DSH requestId 建立稳定映射。
2. DSH SessionState 的 queue 项包含 item id、placement 和可选 rpcId；可以据此识别仍在队列中的插件任务。
3. DSH 的 wait 是 Session 状态等待接口，不是 task_id 级等待或取消接口。
4. DSH 的 follow 提供一次 opening snapshot、持久化事件以及可选的进程内 assistant-stream 帧；插件不能把非持久化流片段误当作任务已完成，也不能把内部推理流转交 MOSS。
5. DSH updateQueue 可针对具体待处理队列项执行 remove/edit/steer；cancel({sessionId}) 则取消该 Session 当前活动 Agent 轮次。精准取消必须按第 5.5 节进行目标归属校验。
6. DSH 原生接口的可用性、签名和行为必须以项目实际锁定的 DSH 版本为准；本文引用的源码版本仅是设计审查依据。

## 12. 错误码

| HTTP 状态 | 错误码 | 说明 |
|---|---|---|
| 400 | INVALID_ARGUMENT | 请求参数错误 |
| 401 | AUTH_REQUIRED | Token 缺失或无效 |
| 403 | LOCAL_ONLY | 非本机访问 |
| 404 | SESSION_NOT_FOUND | 会话不存在 |
| 404 | WORKSPACE_NOT_FOUND | 工作区不存在或已删除，`retryable: false` |
| 404 | TASK_NOT_FOUND | 插件任务不存在 |
| 409 | BINDING_VERSION_CONFLICT | 绑定版本冲突 |
| 409 | NO_BOUND_SESSION | 当前没有绑定 DSH 工作会话，`retryable: false` |
| 409 | TASK_NOT_IN_CURRENT_SESSION | 任务不属于当前绑定会话 |
| 409 | IDEMPOTENCY_CONFLICT | 幂等键对应不同请求内容 |
| 409 | TASK_TERMINAL | 任务已结束，不能继续引导/取消 |
| 409 | STEER_UNSAFE | 无法证明 steer 目标是当前活动任务 |
| 409 | CANCEL_UNSAFE | 无法证明取消目标是当前活动任务 |
| 422 | CAPABILITY_UNAVAILABLE | 当前 DSH 环境不支持该能力 |
| 503 | DSH_UNAVAILABLE | DSH 宿主不可用 |
| 500 | INTERNAL_ERROR | 插件内部错误 |

错误响应必须包含 code、message、retryable；不得向 MOSS 直接返回异常堆栈、Token 或私人文件路径。

## 13. 安全与数据隔离

1. 其他 DSH 会话不能自动获得小七的个人知识和记忆访问权限。
2. 当前绑定会话只通过受控工具获得产品架构允许的额外知识/记忆访问权限。
3. 绑定切换或解除后撤销旧会话新增的工具权限；既有上下文中已披露的信息不会因此自动消失。
4. 插件不向 MOSS 传输完整工作日志、完整内部推理或不相关个人数据。
5. 不记录 API Token、MOSS 凭证和个人长期记忆原文。
6. 不允许通过猜测 session_id 访问无授权会话。
7. 文件修改、网络请求等已经发生的副作用不会因取消任务而自动回滚。
8. 知识库和 Qi Mem 的实际 API、授权实现及数据生命周期由独立接口规范定义。

## 14. 联调验收标准

### 14.1 基础连接与安全

- 网关能够连接 DSH 插件。
- Token 认证正确；未认证请求被拒绝。
- 非 loopback 请求被拒绝。
- 接口复用 DSH 宿主 WebServer，不额外启动独立业务服务器。
- /health、/capabilities 返回真实状态。

### 14.2 会话管理

- 能列出并检索用户已有 DSH 会话。
- 能创建新会话和接管已有会话。
- 能绑定、切换、解除绑定。
- 并发绑定冲突能被检测。
- 切换或解除绑定不停止旧会话。
- 旧会话事件不会被误报为新会话进展。

### 14.3 工作控制

- 能向绑定会话提交任务并查询真实状态。
- 能区分 accepted、queued、running 和终态。
- 运行中引导不会误作用于手动任务。
- 能移除明确映射的排队任务。
- 能精准取消已确认归属的活动任务。
- 无法安全定位时拒绝取消，不误取消其他任务。
- 重复请求不会导致重复创建或重复提交。

### 14.4 事件与摘要

- SSE 能正常建立、断线重连和按 Last-Event-ID 重放。
- 事件日志过期时能要求重新同步。
- L0/L1/L2 分级与简要/详细筛选符合产品架构。
- L2、任务完成和失败必须汇报。
- 交接摘要来自真实 DSH 状态和事件，不虚构完成情况。
- 事件不能跨会话串线，网关播报前复核当前绑定。

### 14.5 完成条件

必须具备可运行插件、完整接口文档、自动化接口测试、会话及任务控制测试、SSE 重放测试和真实 DSH 宿主联合测试。仅能启动插件或通过模拟请求，不视为接口验收完成。

## 15. 参考依据

### 小七项目资料

- [产品架构 V1.1](../PRODUCT_ARCHITECTURE_V1.1.md)
- [项目状态与决策记录](../PROJECT_STATUS_AND_DECISIONS.md)
- [团队协作与开发规范](../development/TEAM_COLLABORATION_AND_DEVELOPMENT.md)
- [开源复用与社区插件功能差距](../research/08-open-source-reuse-and-plugin-gaps.md)

### 社区插件源码

- [dsh-moss-live](https://github.com/HudsonHuang/dsh-moss-live)
- 审查版本：commit 7b105402db0c62920022169b9f3c57216507015d；具体依赖与运行行为仍需按项目锁定版本验证。

### DSH 原生接口源码

- [Session Controller 接口](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/api/session-controller/src/index.ts)
- [Session Controller 命令实现](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/api/session-controller/src/commands.ts)
- [Session API 类型定义](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/api/session-controller/src/types.ts)
- [DSH WebServer 实现](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/host/webserver/src/index.ts)

以上源码是设计依据，不代表项目已经完成集成、安装、编译或实机验证。
