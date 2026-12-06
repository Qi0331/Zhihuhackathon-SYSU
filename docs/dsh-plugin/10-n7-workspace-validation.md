# N7 工作区校验验证

> 状态：**本机 DSH 0.2.1-rc.3 已实测**（2026-12-06）。Q14 已按第 4 节确认，其中新增接口和错误码写入 [V1.0.2 草案](../protocols/changes/2026-12-06-gateway-dsh-api-v1.0.2.md)，待网关确认。

在 Windows 本机用 DSH 桌面版 **0.2.1-rc.3** 内置宿主与 Node **24.21.0** 测试，使用隔离 profile 和固定输出的本地模型替身，不产生模型费用。工作区登记、会话创建和工作区列表都由真实宿主执行。测试只在临时目录登记测试工作区。同一脚本连续跑了两次，结论相同。 [复跑命令](../../dsh-plugin/README.md#回归验证)

## 1. 宿主提供的工作区接口

- **方法**：`workspaceController` 提供 `follow`、`create`、`initializeDefault`、`rename`、`delete`、`insertBefore`、`insertSessionBefore`、`archiveSession`、`unarchiveSession`、`pinSession`、`unpinSession`。**没有 `list` 或 `get`**，读取工作区列表要打开 `follow`，取第一帧 `baseline` 后关闭。
- **列表内容**：`baseline` 含 `items`、`archivedSessionIds`、`pinnedSessionIds`。每个工作区有 `workspaceId`、`path`、`title`、`sessionIds`、`createdAt`、`updatedAt`。远程调用按访问控制过滤；插件在宿主进程内调用时不过滤。
- **工作区 ID**：DSH 生成的 UUID。工作区按目录登记，同一目录重复登记返回同一个 ID。默认标题是目录名，用户可以在 DSH 里改名。
- **会话与工作区**：`sessionController.list` 的条目不含工作区信息。会话属于哪个工作区，要看工作区的 `sessionIds`。

## 2. 实测结果

| 场景 | 结果 |
|---|---|
| 用 `workspaceId` 和插件指定的 `sessionId` 创建会话 | 使用指定的 ID，会话加入该工作区 |
| 同一请求重试，会话还是空白 | 返回同一个会话，不会重复创建 |
| 同一请求重试，会话已经运行过一轮 | DSH 另建一个新 ID 的会话，也加入该工作区 |
| 只给 `cwd`，目录与某个工作区相同 | 不会加入该工作区 |
| 不存在或已删除的 `workspaceId` | `workspace/not-found` |
| 同时给 `workspaceId` 和 `cwd` | `gateway/bad-request` |
| 对不存在的目录登记工作区 | `workspace/invalid-path` |

读取一次工作区列表（打开 `follow`、取首帧、关闭），预热 20 次后采样 200 次：两次运行的 P50 为 0.034 / 0.021 ms，P95 为 0.056 / 0.033 ms。

## 3. 对 `POST /sessions` 的影响

1. **校验**：创建前读取工作区列表，`workspace_id` 必须已在 DSH 登记。读取开销可以忽略，每次创建都读一次即可，不需要缓存。
2. **不替用户登记工作区**：插件不调用 `workspaceController.create`，也默认拒绝 `cwd`。工作区由用户在 DSH 里添加，避免语音创建任意本地路径（契约 4.2）。
3. **防止重复创建**：插件先生成 `sessionId` 并写入幂等记录，再调用 `create({ workspaceId, sessionId })`。重试时如果这个会话已经存在，直接沿用，不再调用 `create`。原因是会话一旦运行过一轮，再调用 `create` 会另建一个会话（第 2 节）。
4. **会话已创建但加入工作区失败**（`session/workspace-attach-failed`）：会话本身可用，工作目录也正确，只是不显示在该工作区下。候选处理是继续按请求绑定，并记录日志，待定。

## 4. Q14 方案

2026-12-06 项目确认：

1. **存在性**以 DSH 登记为准，插件每次创建前核对。
2. **语音侧授权**沿用网关已有的白名单 `QI_WORKSPACE_IDS`（`local-gateway/host/main.mjs:27`，只允许名单内的工作区创建会话）。插件默认不再设第二份白名单，保留可选配置。
3. **错误码**：工作区不存在或已删除时返回 `404 WORKSPACE_NOT_FOUND`，与 `SESSION_NOT_FOUND` 一致，MOSS 能明确告诉用户“找不到这个工作区”（[V1.0.2 C7](../protocols/changes/2026-12-06-gateway-dsh-api-v1.0.2.md#8-c7-workspace_not_found)）。
4. **MOSS 按名称找工作区**：契约新增 `GET /workspaces`，返回 DSH 已登记工作区的 ID 和标题，不返回目录路径；网关按白名单过滤后交给 MOSS。标题以 DSH 为准，用户在 DSH 改名后语音侧自动更新（[V1.0.2 C6](../protocols/changes/2026-12-06-gateway-dsh-api-v1.0.2.md#7-c6-列出工作区)）。未采用的方案是在网关配置“名称=ID”，用户改名后需手动同步。

5. **在工作区中找会话**：`GET /sessions` 增加可选参数 `workspace_id`，可与内容搜索组合，默认隐藏 DSH 中已归档的会话；会话列表项带所属工作区 ID（[V1.0.2 C8](../protocols/changes/2026-12-06-gateway-dsh-api-v1.0.2.md#9-c8-按工作区查找会话)）。这样用户说“继续某项目里关于某事的对话”时，MOSS 能先找工作区、再在其中找会话。

第 3–5 条是接口变更，网关确认 V1.0.2 后生效。在此之前插件不提供 `GET /workspaces`；工作区不存在时暂时返回 `INVALID_ARGUMENT`，因为网关只接受已知错误码（`local-gateway/src/dsh/client.ts:12`）。

## 5. 限制

- 隔离 profile 开始时没有工作区。按源码说明，桌面版首次使用会初始化一个默认工作区（`initializeDefault`），本次未在用户的真实 DSH 中核对。
- 按工作区筛选会话时默认隐藏 DSH 中已归档的会话（C8）；不带 `workspace_id` 的全局会话列表是否也隐藏，本次未定。
- DSH 界面里新建的会话是否都归在某个工作区下，需要在用户的真实 DSH 中核对。
