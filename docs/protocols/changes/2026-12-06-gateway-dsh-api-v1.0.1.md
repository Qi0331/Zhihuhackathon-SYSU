# 接口变更说明：网关—DSH 插件接口 V1.0.1

> **状态：草案，待网关负责人确认**（2026-12-06）。确认前不修改接口规范正文，双方都不按本文单方面改变行为。
> 提出方：小七 DSH 插件｜需确认方：本地语音网关
> 目标文档：[网关—DSH 插件接口规范 V1.0](../LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md)
> 来源：[插件设计待决问题](../../dsh-plugin/05-implementation-and-validation.md#5-待决问题) Q1、Q18，以及 Q8 中的默认值与重启恢复
> 流程依据：[团队协作规范第 3 节](../../development/TEAM_COLLABORATION_AND_DEVELOPMENT.md#3-接口变更)

## 1. 变更概览

| 编号 | 内容 | 规范章节 | 兼容性 |
|---|---|---|---|
| C1 | `/sync` 增加事件游标字段 `event_cursor` | 9.3 | 新增字段；网关现有代码只需配置字段名 |
| C2 | `NO_BOUND_SESSION` 定为 HTTP 409，列入错误码表，明确适用范围 | 3.3、5.1、12 | 网关按错误码处理，不看状态码，无需改代码 |
| C3 | 汇报模式默认 `brief`（简要），重启后保留上次设置 | 8.2 第 6 条 | 填补规范留空项；网关无需改代码 |

版本：规范文档由 V1.0 改为 V1.0.1。三项都不改变已定义字段或错误码的含义，`/health` 返回的 `api_version` 仍为 `"1.0"`。

## 2. C1 `/sync` 事件游标字段

**原因**：规范 9.3 只要求 `/sync` 返回“最近事件游标”，没有规定字段名。网关因此用环境变量 `QI_SYNC_CURSOR_FIELD` 配置字段名：不配置时网关无法启动（`local-gateway/host/main.mjs:14`），快照里缺这个字段时报错（`local-gateway/host/store.mjs:24`）。插件实现 `/sync` 需要一个确定的名字。

**变更**：在 9.3 增加字段说明：

| 字段 | 类型 | 说明 |
|---|---|---|
| `event_cursor` | string，必填 | 插件事件日志中的位置。网关原样把它作为 `GET /events` 的 `Last-Event-ID`，以接收快照之后的事件。按 3.4 为不透明字符串，只含可打印 ASCII，不含空格 |

规则：

1. 取值为生成快照时，事件日志中最新一条事件的 `event_id`。
2. 日志为空时，返回插件自定义的“日志起点”游标，**不返回 `null`**。插件收到这个游标作为 `Last-Event-ID` 时，从第一条事件开始推送。
   - 原因：如果返回 `null`，网关会不带 `Last-Event-ID` 连接 `/events`（`local-gateway/src/dsh/events.ts:65`、`local-gateway/src/dsh/client.ts:100`），插件此时只推送实时事件，`/sync` 与 SSE 建立之间产生的事件会丢失。
3. 插件先确定游标，再生成快照（或在同一事务中完成）。快照至少反映游标及之前的全部事件；游标之后的事件可能已部分反映在快照中。网关重放这些事件时照常按 `event_id` 去重，并在播报前核对当前绑定（7.1、7.2）。
4. 游标早于最早可恢复事件时，`/events` 按 7.1 发送 `stream.resync_required`。

示例（其他字段省略）：

```json
{
  "request_id": "req-020",
  "data": {
    "event_cursor": "evt-000000000042"
  }
}
```

**网关侧**：现有代码配置 `QI_SYNC_CURSOR_FIELD=event_cursor` 即可对接。规范确认后，是否把它改为默认值或去掉这个配置项，由网关负责人决定。网关对 `null` 的兼容处理可以保留。

## 3. C2 `NO_BOUND_SESSION`

**原因**：规范 3.3 用它作错误示例，5.1 要求“必须存在当前绑定会话”，但第 12 节错误码表没有这一项，HTTP 状态未定。

**变更**：

1. 第 12 节增加一行：`409 | NO_BOUND_SESSION | 当前没有绑定 DSH 工作会话`，`retryable` 为 `false`。
2. **适用范围**：只用于需要“当前绑定会话”、而请求本身没有指定会话的操作。V1.0 中只有 `POST /tasks`。
3. **判定顺序**：先核对 `expected_binding_version`，不一致返回 `BINDING_VERSION_CONFLICT`；一致且未绑定时返回 `NO_BOUND_SESSION`。这样网关收到 `NO_BOUND_SESSION` 时，可以确定自己看到的绑定状态是最新的。
4. **以下情况不使用它**：
   - `GET /binding`：未绑定时照常返回 200（4.4）；
   - `POST /binding/unbind` 时已经没有绑定：按幂等成功处理，返回 `bound: false`，版本不变（与 4.5 第 7 条一致）；
   - `GET /tasks` 不带 `session_id`：返回空列表；
   - 引导、取消：任务所属会话已不是当前绑定时，沿用 `TASK_NOT_IN_CURRENT_SESSION`。

**为什么是 409**：它表示请求与当前绑定状态冲突，和 `BINDING_VERSION_CONFLICT`、`TASK_NOT_IN_CURRENT_SESSION` 一致。其他候选不合适：

| 候选 | 不用的原因 |
|---|---|
| 5xx（如 502） | 不是插件或 DSH 故障；与 `retryable: false` 矛盾；日志里容易被当成宿主异常 |
| 404 | 与 `SESSION_NOT_FOUND`、`TASK_NOT_FOUND` 混淆 |
| 412 | 用于 `If-Match` 这类条件请求头 |
| 422 | 已用于 `CAPABILITY_UNAVAILABLE`（环境不支持） |

**网关侧**：`local-gateway/src/dsh/client.ts` 已把 `NO_BOUND_SESSION` 列为已知错误码，按 `code` 和 `retryable` 处理，无需改代码。

## 4. C3 汇报模式默认值与重启恢复

**原因**：规范 8.2 第 6 条把默认值、持久化范围和重启恢复策略留给双方确认。2026-12-06 项目确认：默认简要，重启保留上次设置。

**变更**：将 8.2 第 6 条改为：

1. 插件首次启动、从未设置过模式时，有效模式为 `brief`。
2. 设置后的模式由插件持久保存；插件或 DSH 重启后恢复上次设置。网关重启不影响模式。
3. 模式对插件全局生效，切换或解除绑定不会重置。（插件方建议，请网关确认）
4. `revision` 与模式一起持久保存，只增不减，重启后不回退；设置为与当前相同的模式时 `revision` 不变。（插件方建议，请网关确认）

**网关侧**：网关不保存模式，每次通过 `GET /reporting-mode` 读取（`local-gateway/src/dsh/tools.ts:119`），无需改代码。

## 5. 影响范围

| 模块 | 影响 | 需要的改动 |
|---|---|---|
| 小七 DSH 插件 | `/sync`、`POST /tasks`、汇报模式 | M1 按本文实现；[插件设计 04](../../dsh-plugin/04-module-design.md) 已同步 |
| 本地语音网关 | `/sync` 解析、错误处理 | 配置 `QI_SYNC_CURSOR_FIELD=event_cursor`，代码无需改动 |
| 联调文档 | [桌面联调指南](../../../local-gateway/EVENING_TEST.md)中“由插件提供游标字段名” | 确认后改为固定值 |
| 管理前端 | 无 | — |

## 6. 兼容与发布

- 三项都不改变已定义字段或错误码的含义，网关现有代码可以直接对接。
- 插件在 M1 之前没有实现 `/sync`、`POST /tasks` 和汇报模式接口，不存在需要迁移的旧行为。
- 发布顺序：网关负责人确认 → 插件方提交规范正文 V1.0.1，同步[接口导航](../README.md)和项目状态记录 → 插件 M1 按此实现 → 网关更新配置示例和联调文档。
- 后续的 [V1.0.2 草案](2026-12-06-gateway-dsh-api-v1.0.2.md)在本文基础上修改。两份同时确认时，规范正文一次更新到 V1.0.2。

## 7. 联调与回归

| 项 | 插件自动测试 | 联调检查 |
|---|---|---|
| C1 | 日志为空、有事件、早期事件已清理三种情况下的 `event_cursor`；用起点游标连接 `/events`，能收到 `/sync` 之后产生的事件 | 网关启动后显示“DSH 快照已同步”，并收到随后的事件 |
| C2 | 未绑定时提交任务返回 409、`NO_BOUND_SESSION`、`retryable: false`；版本不一致时先返回 `BINDING_VERSION_CONFLICT`；解除已无的绑定返回成功 | 未绑定时用语音提交任务，MOSS 提示需要先选择会话 |
| C3 | 全新数据目录返回 `brief`；设为 `detailed` 后重启插件仍为 `detailed`，`revision` 不回退；重复设置 `revision` 不变 | 语音切换模式后重启 DSH，再查询模式 |

回归：网关 `npm test`；插件 `npm --prefix dsh-plugin test`。

## 8. 请网关负责人确认

- C1：字段名 `event_cursor`；日志为空时不返回 `null`；先取游标、后生成快照。
- C2：409；适用范围；判定顺序。
- C3：第 3、4 条（作用范围、`revision` 规则）。

确认后由插件方提交规范正文更新，并通知网关同步配置。
