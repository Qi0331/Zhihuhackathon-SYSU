# 接口变更说明：网关—DSH 插件接口 V1.0.2

> **状态：草案，待网关负责人确认**（2026-12-06）。确认前不修改接口规范正文，双方都不按本文单方面改变行为。
> 提出方：小七 DSH 插件｜需确认方：本地语音网关
> 目标文档：[网关—DSH 插件接口规范 V1.0](../LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md)，在 [V1.0.1 草案](2026-12-06-gateway-dsh-api-v1.0.1.md)基础上继续修改，建议两份一起确认
> 来源：[插件设计待决问题](../../dsh-plugin/05-implementation-and-validation.md#5-待决问题) Q2、Q14、Q19、Q23，[N7 工作区验证](../../dsh-plugin/10-n7-workspace-validation.md)，[L1 分档与播放建议](../../dsh-plugin/04-module-design.md#92-l1-评估与汇报模式)，以及[网关 README](../../../local-gateway/README.md) 中“返回形状仍需与插件核对”的项
> 流程依据：[团队协作规范第 3 节](../../development/TEAM_COLLABORATION_AND_DEVELOPMENT.md#3-接口变更)

## 1. 变更概览

| 编号 | 内容 | 规范章节 | 兼容性 |
|---|---|---|---|
| C1 | 运行中引导的返回结构 | 5.4 | 填补空白；网关现有代码已取的字段都在 |
| C2 | 引导与任务结束：任务在所有关联消息处理完后才进入终态 | 5.4、10.2 | 明确语义；`queued` 含义扩大到排队中的引导，需确认 |
| C3 | 交接摘要无法确定目标时 `goal` 为空字符串 | 6.1 | 符合网关现有校验，无需改代码 |
| C4 | 网关可以跳过过期的 L1 播报；插话使用被播报事件的 `task_id` | 7.4 | 网关可选行为；采用时网关需改存储和播报上下文 |
| C5 | 任务列表与设置汇报模式的返回结构 | 5.3、8.2 | 按插件 M1 已实现的结构写入规范 |
| C6 | 新增 `GET /workspaces`：列出 DSH 已登记的工作区 ID 和标题 | 4、9.2 | 新增接口和能力字段；网关需加工具才能使用 |
| C7 | 新增错误码 `404 WORKSPACE_NOT_FOUND` | 4.1、4.2、12 | 新增错误码；网关需加入已知错误码 |
| C8 | 会话列表按工作区筛选；会话带所属工作区 ID | 4.1、4.3 | 新增可选参数和可选字段；不带参数时行为不变 |

版本：规范文档由 V1.0.1 改为 V1.0.2。C6–C8 是新增内容，其余各项不改变已定义字段或错误码的含义，`/health` 返回的 `api_version` 仍为 `"1.0"`。

## 2. C1 运行中引导的返回结构

**原因**：规范 5.4 只给出请求，没有返回结构。网关已经从返回中取 `task_id`、`session_id`、`status` 交给 MOSS（`local-gateway/src/dsh/tools.ts:108`），只检查返回是对象（`local-gateway/src/dsh/client.ts:116`）。

**变更**：在 5.4 增加返回示例和字段说明：

```json
{
  "request_id": "req-008",
  "data": {
    "task_id": "qi-task-001",
    "session_id": "dsh-session-003",
    "guidance_id": "qi-guide-001",
    "delivery": "steer",
    "status": "accepted",
    "task_status": "running",
    "binding_version": 6
  }
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `task_id` | string，必填 | 被引导的任务 |
| `session_id` | string，必填 | 任务所属会话，即受理时的当前绑定会话 |
| `guidance_id` | string，必填 | 插件为这条引导生成的 ID，同时作为 DSH 提交的请求 ID。同一幂等键重放返回同一个值 |
| `delivery` | `"steer"` \| `"queue"`，必填 | 实际投递方式，总是与请求相同。插件不会把 `steer` 自动改成 `queue`（5.4） |
| `status` | `"accepted"`，必填 | 引导的状态：DSH 已受理这条引导，不代表 Agent 已读到或已照做。含义与 5.1 提交任务的 `accepted` 相同 |
| `task_status` | string，必填 | 返回时任务的状态，取 10.2 的值，不会是终态（终态任务返回 `TASK_TERMINAL`） |
| `binding_version` | integer，必填 | 当前绑定版本 |

**为什么 `status` 表示引导而不是任务**：网关已经把 `status` 交给 MOSS。这里用 `accepted` 能让 MOSS 说出“已转达”，而不是“已完成”，与提交任务的说法一致。任务本身的状态另放在 `task_status`，避免 MOSS 误以为任务退回了 `accepted`。

**错误**：沿用第 12 节，不新增错误码。判定顺序：`TASK_NOT_FOUND` → `TASK_NOT_IN_CURRENT_SESSION` → `TASK_TERMINAL` → `BINDING_VERSION_CONFLICT` → `STEER_UNSAFE`（只用于 `steer`）。0.2.1-rc.3 上 `steer` 的具体条件见[插件设计 04 §6](../../dsh-plugin/04-module-design.md#6-运行中引导)。

**网关侧**：现有代码无需改动即可对接。建议给 `guideTask` 加返回校验，要求 `task_id`、`session_id` 为非空字符串、`status === "accepted"`、`binding_version` 为非负整数；是否把 `task_status` 交给 MOSS 由网关决定。

## 3. C2 引导与任务结束

**原因**：以 `queue` 方式投递的引导会在 DSH 中另起一轮。规范没有说明任务应该在原轮次结束时结束，还是等引导执行完再结束（Q19）。如果原轮次一结束就报完成，用户会先听到“完成了”，随后 Agent 又开始执行刚才追加的要求。`steer` 在目标轮次恰好结束时也可能自开一轮，情况相同。

**变更**：在 5.4 增加以下规则，并相应补充 10.2：

1. **关联消息**：任务的原提交，加上每一条已受理的引导（`steer` 和 `queue` 都算）。
2. **何时进入终态**：每条关联消息都已处理完，任务才进入终态。“处理完”指该消息所在的轮次已结束，或该消息已离开队列且确认不会执行（例如用户在 DSH 界面删除了它）。
3. **终态取哪一轮的结果**：取最后结束的关联轮次，按 10.2 现有的对应关系得出 `completed`、`failed` 或 `cancelled`。之前轮次的结束不产生终态事件，只作为进展记录，是否汇报按 7.4 的 L1 规则。
4. **中间状态**：有关联轮次在运行时为 `running` 或 `waiting_user`。没有运行中的关联轮次、但仍有引导在 DSH 队列中时为 `queued`，并可再次产生 `task.queued`、`task.started` 事件；这两类事件 `notify` 为 `false`，不播报。
   - 这扩大了 10.2 中 `queued` 的含义：由“任务的 `request_id` 在队列中”改为“任务的原提交或某条引导在队列中”。**请网关确认**是否接受。
5. **插话进入了别的轮次**：如果 `steer` 引导最终出现在不属于该任务的轮次中（例如用户恰好在同一时刻另外提交了工作），这条引导视为已送达但不归属该任务，任务不再等它。插件推送 `session.state_changed`（`task_id` 为 `null`）说明，不改写任务归属（7.3）。
6. **终态不会撤回**：插件已经产生终态事件的任务，再收到引导时返回 `TASK_TERMINAL`。插件受理引导和判断终态在同一顺序中处理，不会出现先报完成、再因引导回到运行中的情况。
7. **取消**（插件建议，请网关确认）：任务只剩排队中的引导时，精准取消就是移除这些排队项，移除后任务为 `cancelled`。任务有运行中的关联轮次时，按 5.5 现有规则处理（0.2.1-rc.3 上返回 `CANCEL_UNSAFE`）。

**效果**：用户追加要求后，只会在最后一轮结束时听到一次完成、失败或取消。

**网关侧**：无需改代码。网关不推断任务状态，只播报插件给出的事件。

## 4. C3 交接摘要的 `goal`

**原因**：规范 6.1 要求“没有证据的内容放入 `unknowns`”，但 `goal` 是单个字符串，没说无法确定时填什么。网关要求 `goal` 必须是字符串（`local-gateway/src/dsh/responses.ts:29`）。如果插件返回 `null` 或省略这个字段，网关会把整份摘要判为不可用（`local-gateway/src/dsh/tools.ts:77`），其余有依据的内容也一起丢掉。

**变更**：在 6.1 增加说明：

1. `goal` 必填，始终是字符串。
2. 无法依据记录确定目标时返回空字符串 `""`，并在 `unknowns` 中加一条说明，例如“无法从记录确定会话目标”。不返回 `null`，不省略字段。
3. 其余数组字段在没有内容时返回空数组（与示例中的 `pending_decisions: []` 一致）。

**网关侧**：现有校验已经接受空字符串，无需改代码。建议 MOSS 把空 `goal` 当作“目标未知”，不要读出“目标是”后面没有内容。可以在工具结果中省略空 `goal`，或在提示词中说明，由网关决定。

## 5. C4 过期 L1 的播报与插话对象

**原因**：L1 关键进展可能在待播队列里积压。按顺序播报时，用户可能听到已经过时的进展，并对着过时的信息插话。插件侧的 L1 分档和频率规则见[插件设计 04 §9.2](../../dsh-plugin/04-module-design.md#92-l1-评估与汇报模式)。

**变更**：在 7.4 增加以下说明。第 1、3 条是网关**可以**采用的行为，不是必须：

1. 网关可以跳过过期的 L1 播报：
   - 待播队列中同一 `task_id` 已有更新的事件时，跳过较旧的 L1；
   - 某任务的引导被受理后，跳过该任务在受理之前产生、尚未播报的 L1。
2. L2 和必报事件（`task.needs_user`、`task.completed`、`task.failed`、`task.cancelled`）不得跳过。
3. 用户对正在播报或刚播报的事件插话时，引导请求使用该事件的 `task_id`。`task_id` 为 `null` 的事件不能直接作为引导对象，MOSS 应先确认用户指的是哪个任务。
4. 被跳过的事件视为已处理，事件游标照常前进。

**插件侧**：无需改动。事件已经带有 `task_id` 和 `level`（7.2）。插件 M2 在 L1 阈值确认前不产生 L1 事件，这一项可以晚于 C1–C3 落地。

**网关侧**（采用时）：

- 待播存储目前没有记录 `task_id` 和 `level`（`local-gateway/host/store.mjs:13`），需要增加这两列。
- 播报给 MOSS 时目前只传摘要文本（`local-gateway/src/moss/client.ts:135`），需要让 MOSS 能拿到被播报事件的 `task_id`，例如放进播报上下文。

## 6. C5 任务列表与设置汇报模式的返回结构

**原因**：网关 README 记录“任务列表、设置模式的完整返回形状仍需与插件核对”。网关的任务列表校验同时接受数组和对象（`local-gateway/src/dsh/client.ts:113`），设置模式只检查返回是对象（`client.ts:122`）。插件 M1 已经实现这两个接口。

**变更**：

1. 5.3 `GET /tasks` 返回 `{ "items": [...] }`。每一项的字段与 5.2 相同。按最近更新时间倒序排列。`limit` 默认 20，最大 100。没有当前绑定、又不指定 `session_id` 时返回空列表。本版本不分页，没有 `has_more`。
2. 8.2 `PUT /reporting-mode` 返回与 8.1 相同的 `{ "mode": "...", "revision": n }`。设置为与当前相同的模式时 `revision` 不变（与 V1.0.1 C3 第 4 条一致）。

**网关侧**：建议把任务列表校验改为只接受带 `items` 数组的对象，并给设置模式加上与查询模式相同的校验（`responses.ts` 已有 `mode`）。

## 7. C6 列出工作区

**原因**：语音创建会话需要 `workspace_id`（4.2），但规范没有列出工作区的接口。网关的创建工具只接受 `workspace_id`（`local-gateway/src/dsh/tools.ts:94`），用户说“在小七项目里新建会话”时，MOSS 不知道有哪些工作区、各叫什么。工作区由用户在 DSH 中添加和命名，标题以 DSH 为准。2026-12-06 项目确认采用本方案（Q14）。

**变更**：在第 4 节增加 `GET /workspaces`：

```json
{
  "request_id": "req-021",
  "data": {
    "items": [
      {
        "workspace_id": "1f0c6a52-8a1e-4c55-9f0e-2b7d3c9e4a10",
        "title": "小七项目",
        "updated_at": "2026-12-06T09:30:00Z"
      }
    ]
  }
}
```

| 字段 | 说明 |
|---|---|
| `workspace_id` | DSH 工作区 ID，不透明字符串，可直接用于 `POST /sessions` |
| `title` | DSH 中的工作区名称。用户在 DSH 改名后随之变化 |
| `updated_at` | 工作区最近更新时间，ISO 8601 UTC |

规则：

1. 返回 DSH 中已登记的全部工作区，按 DSH 中的显示顺序排列。数量通常很少，不分页，没有查询参数。
2. **不返回目录路径**和工作区下的会话列表（3.4、13）。
3. 插件可以通过配置只返回部分工作区，默认不限制。**语音侧能用哪些工作区，由网关的白名单决定**：网关把结果交给 MOSS 之前，按 `QI_WORKSPACE_IDS` 过滤（`local-gateway/host/main.mjs:15`）。
4. 只读，不需要幂等键。DSH 工作区服务不可用时返回 `DSH_UNAVAILABLE`。
5. 9.2 能力查询在 `sessions` 下增加 `workspaces`（boolean），表示插件支持本接口。

**插件侧实现依据**：0.2.1-rc.3 的 `workspaceController` 没有 `list` 方法，插件打开 `follow` 取首帧读取，开销约 0.03 ms（[N7 验证](../../dsh-plugin/10-n7-workspace-validation.md)）。

**网关侧**：增加客户端方法、返回校验和一个只读工具（例如 `qi_list_workspaces`），按白名单过滤后交给 MOSS。`QI_WORKSPACE_IDS` 的用法不变。

## 8. C7 `WORKSPACE_NOT_FOUND`

**原因**：`POST /sessions` 的 `workspace_id` 在 DSH 中不存在或已被删除时，第 12 节没有合适的错误码。用 `INVALID_ARGUMENT` 时，MOSS 分不清是请求写错了还是工作区不在了。网关白名单里的 ID 也可能因为用户在 DSH 删除了工作区而失效。

**变更**：

1. 第 12 节增加一行：`404 | WORKSPACE_NOT_FOUND | 工作区不存在或已被删除`，`retryable` 为 `false`。
2. 适用于 `POST /sessions` 带 `workspace_id` 的请求，以及 `GET /sessions` 带 `workspace_id` 参数的请求（C8）。
3. **`POST /sessions` 的判定顺序**：参数校验 → 工作区是否存在 → 绑定版本（`bind_after_create` 为 `true` 时）→ 创建。工作区不存在时不会创建会话，也不改变绑定。

**网关侧**：把 `WORKSPACE_NOT_FOUND` 加入已知错误码（`local-gateway/src/dsh/client.ts:12`）。MOSS 可以提示“找不到这个工作区，可能已在 DSH 中删除”。

## 9. C8 按工作区查找会话

**原因**：用户常说“继续小七项目里调登录的那个对话”。MOSS 能用 C6 找到工作区，但 4.1 的会话列表只能列出整个 DSH 最近活跃的会话或按内容搜索，列表项也不带所属工作区，无法缩小到某个工作区。会话与工作区的对应关系只在 DSH 工作区列表中（[N7 验证](../../dsh-plugin/10-n7-workspace-validation.md)）。2026-12-06 项目确认采用本方案。

**变更**：

1. 4.1 `GET /sessions` 增加可选参数：

   | 参数 | 类型 | 说明 |
   |---|---|---|
   | `workspace_id` | string | 只返回该工作区中的会话。工作区不存在或已删除时返回 `404 WORKSPACE_NOT_FOUND`（C7） |

   - 可以和 `query` 同时使用：先按内容搜索，再保留该工作区中的结果。
   - 带 `workspace_id` 时**默认不返回 DSH 中已归档的会话**，与 DSH 界面的工作区分组一致。
   - 排序、`limit`（默认 20，最大 20）和 `has_more` 的规则不变。不带 `query` 时，`has_more` 表示该工作区还有更多会话；带 `query` 时沿用 DSH 搜索的 `hasMore`。
   - 不带 `workspace_id` 时，行为与 V1.0 完全相同。
2. 4.1 列表项和 4.3 单个会话增加可选字段 `workspace_id`：会话所属的 DSH 工作区。会话不属于任何工作区时省略。MOSS 可以用 C6 的结果把它说成工作区名称。
3. 能力沿用 C6 的 `sessions.workspaces`：为 `true` 时同时支持本项。

**示例**：`GET /sessions?workspace_id=1f0c6a52-8a1e-4c55-9f0e-2b7d3c9e4a10&query=登录`

```json
{
  "request_id": "req-022",
  "data": {
    "items": [
      {
        "session_id": "dsh-session-007",
        "title": "登录模块修复",
        "updated_at": "2026-12-05T15:20:00Z",
        "running": false,
        "agent_available": true,
        "blank": false,
        "is_bound": false,
        "workspace_id": "1f0c6a52-8a1e-4c55-9f0e-2b7d3c9e4a10"
      }
    ],
    "has_more": false
  }
}
```

**限制**（写入规范说明）：

- `query` 按会话内容的字面匹配，不按意思匹配，DSH 最多返回 20 条。关键词在很多会话中出现时，先搜索、后筛选可能漏掉该工作区中较早的会话。
- 只指定目录、没有指定工作区创建的会话不属于任何工作区，按工作区筛选时找不到，仍可用不带 `workspace_id` 的列表或搜索找到。

**插件侧实现依据**：每次请求读一次工作区列表（约 0.03 ms），用其中的会话 ID 和归档列表筛选。

**网关侧**：`listSessions` 增加 `workspace_id` 参数（`local-gateway/src/dsh/client.ts:105`），列表工具增加对应参数（`local-gateway/src/dsh/tools.ts:88`），并把 `workspace_id` 加入交给 MOSS 的会话字段（`tools.ts:11`）。网关应只用白名单内的工作区 ID 调用。

## 10. 影响范围

| 模块 | 影响 | 需要的改动 |
|---|---|---|
| 小七 DSH 插件 | 引导、任务状态、交接摘要、工作区、会话列表 | M2 按本文实现；C5 已是 M1 的现有行为。[插件设计 04](../../dsh-plugin/04-module-design.md) 已同步 |
| 本地语音网关 | 引导返回、交接摘要、L1 播报、工作区、会话查找 | C1–C3、C5 无需改代码，建议补返回校验；C4 采用时改待播存储和播报上下文；C6 增加工具并按白名单过滤；C7 加入已知错误码；C8 列表工具增加参数和字段 |
| MOSS 提示词 | 引导结果和空 `goal` 的说法 | 由网关负责人决定 |
| 管理前端 | 无 | — |

## 11. 兼容与发布

- C6–C8 是新增内容，其余各项不改变已定义字段或错误码的含义。C2 第 4 条扩大了 `queued` 的含义，网关目前不依赖 `queued` 做判断。
- 网关读到 `capabilities.sessions.workspaces` 为 `false` 或缺失时，不应调用 `GET /workspaces`，也不应给 `GET /sessions` 带 `workspace_id`。
- 插件 M1 中创建会话、引导和交接摘要返回 `CAPABILITY_UNAVAILABLE`，对应能力为 `false`，不存在需要迁移的旧行为。
- 发布顺序：网关负责人确认 V1.0.1 和 V1.0.2 → 插件方一次提交规范正文 V1.0.2，同步[接口导航](../README.md)和项目状态记录 → 插件 M2 按此实现 → 网关补返回校验，按需实现 C4。

## 12. 联调与回归

| 项 | 插件自动测试 | 联调检查 |
|---|---|---|
| C1 | `steer` 和 `queue` 的返回结构；同一幂等键重放返回同一 `guidance_id`，内容不同返回 `IDEMPOTENCY_CONFLICT`；不满足条件时返回 `STEER_UNSAFE`，不自动改为排队；错误判定顺序 | 语音插话后，MOSS 说“已转达”而不是“已完成” |
| C2 | 原轮次结束、排队引导未执行时任务为 `queued`，不产生终态事件；引导轮结束后只产生一次终态事件；引导被删除后按上一轮结果结束；插话自开一轮；插话进入别的轮次时推送会话级事件；终态后引导返回 `TASK_TERMINAL` | 任务执行中用语音追加“再跑一遍测试”，最后只听到一次完成 |
| C3 | 无法确定目标时 `goal` 为 `""`，`unknowns` 有说明，网关校验通过 | 接管一个只有标题、没有可用记录的会话，MOSS 不读出空目标 |
| C4 | 无新增（事件字段已有） | 网关采用后：同一任务的旧 L1 被跳过，引导后的旧 L1 被跳过，L2 和必报事件照播 |
| C5 | 已有 M1 测试覆盖 | 语音查询任务列表、切换模式 |
| C6 | 列出工作区时不含路径；DSH 改名后标题随之变化；配置部分返回时只返回所选工作区 | 用户说出工作区名称，MOSS 能找到对应 ID 并创建会话；白名单外的工作区不出现 |
| C7 | 不存在和已删除的工作区返回 404、`WORKSPACE_NOT_FOUND`、`retryable: false`，不创建会话、不改绑定 | 在 DSH 删除白名单中的工作区后用语音创建会话，MOSS 提示工作区已不存在 |
| C8 | 按工作区筛选只返回该工作区的会话；与 `query` 组合；默认隐藏已归档会话；列表项带 `workspace_id`，不属于工作区的会话省略该字段；不带参数时结果与 V1.0 相同 | 用语音说“继续某项目里关于某事的对话”，MOSS 找到会话、确认后绑定并播报交接摘要 |

回归：网关 `npm test`；插件 `npm --prefix dsh-plugin test`。

## 13. 请网关负责人确认

- C1：返回字段；`status` 表示引导状态、`task_status` 表示任务状态的分工。
- C2：第 2、3 条的终态规则；第 4 条扩大 `queued` 的含义；第 7 条取消规则。
- C3：空字符串加 `unknowns` 说明的做法。
- C4：是否采用，以及采用的时间。
- C5：`GET /tasks` 不分页、`limit` 上限 100。
- C6：接口路径、返回字段、白名单由网关过滤、能力字段 `sessions.workspaces`。
- C7：404、适用范围与判定顺序。
- C8：参数名、默认隐藏已归档会话、列表项增加 `workspace_id`。

确认后由插件方与 V1.0.1 一起提交规范正文更新，并通知网关同步校验。
