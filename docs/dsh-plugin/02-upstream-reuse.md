# 02 dsh-moss-live 复用分析

> 状态：静态源码审查（2026-12-06）；未安装、未运行
> 审查版本：[dsh-moss-live 7b105402](https://github.com/HudsonHuang/dsh-moss-live/tree/7b105402db0c62920022169b9f3c57216507015d)（package 0.1.5，2026-12-03，MIT）
> 文中行号均指该提交中的上游文件。历史版本 f967e… 的行为对照见 [开源复用调研](../research/08-open-source-reuse-and-plugin-gaps.md)。

## 1. 上游结构

dsh-moss-live 把三层放在一个插件里：

| 层 | 文件 | 规模 | 作用 |
|---|---|---|---|
| DSH 宿主侧 | `index.js` | 833 行 | `apply(ctx)`；点电话按钮时把当前会话记为绑定会话（只存内存）；任务执行器；本机鉴权；通话记录；沙箱会话 |
| MOSS 中继 | `vendor/runtime/server.mjs` | 611 行 | 在 127.0.0.1:17861 代持 MOSS Key；注册 `dsh_task` / `dsh_tasks`；结果回传状态机；长任务旁白补播；按 `call_id` 取消 |
| 通话面板 | `client.js`、`vendor/web/` | 约 2,500 行 | 电话按钮、iframe 通话页、浏览器采集与播放、本地打断检测、通话历史 |

任务模型是“一问一答”：一次 `dsh_task` 调用对应一次 `prompt`，然后分段 `wait`（最多 15 分钟），取最后一条 assistant 文本念出来。上游**没有**持久任务表、事件流、绑定版本、跨通话的持续监督、交接摘要和知识/记忆授权。

小七把这三层拆开：MOSS 中继和面板的职责由本地语音网关承担（网关代码是独立编写的，没有复制上游源码）；只有宿主侧对应“小七 DSH 插件”。

## 2. 直接复用（宿主侧）

| 复用点 | 上游位置 | 在小七插件中的用法 | 必要改动 |
|---|---|---|---|
| 插件骨架：`name`、`inject`、`apply(ctx, config)`、`ctx.effect` 清理 | `index.js:85–86`、`:570`、`:666–670` | 插件入口与生命周期 | `inject` 只保留需要的服务 |
| 路由注册 `ctx.webServer.register({kind, path, handler})` | `:672`、`:741`、`:779` | 注册 `/api/qi/v1/dsh` 前缀路由 | 显式设置 `auth`（见 [04 §1](04-module-design.md#1-http-层鉴权与公共协议)）；上游未设置，使用的是默认的 `required` |
| 本机来源与 Token 校验 `localRequestAllowed` | `:338–349` | loopback 判断与防时序攻击比较 | 改为 `Authorization: Bearer`；**删除** Origin 为 `dsh-app://` 或宿主 Origin 就放行的分支，契约 2.3 第 4 条不允许用 Origin 代替身份认证 |
| Token 文件 `resolveRelayToken` | `:305–327` | 生成并保存插件 API Token（权限 600，放在用户数据目录） | Token 文件不可写时，上游会退化为“每次启动随机生成”；小七应改为 `/health` 报 `unavailable` 并提示，不悄悄换 Token |
| 数据目录解析 `resolveCallsDir` | `:113–121` | 按 `DSH_HOME` 或 `~/.dsh` 确定插件数据目录 | 子目录改为 `qi-dsh-plugin/` |
| 提交任务 `runInSession` 中的 `prompt` 调用 | `:493–499` | `POST /tasks` 的执行步骤：`requestId`、`mode:'queue'`、`clientTimeZone` | `requestId` 改为在提交前写入任务表（见 [04 §5](04-module-design.md#5-任务服务映射与状态机)）；去掉 urgent 分支与 `onAbort` 取消 |
| 提取回复 `extractReply` | `:239–251` | 从 assistant/message 记录中提取文本，作为结果摘要的素材 | 只取归属于目标任务轮次的记录；截断至契约上限 |
| `input-required` 识别 | `:512–514` | 判断需要用户介入（L2）的依据之一 | 以 `state().pendingInput` 为主，见 [03](03-dsh-native-api.md) |
| 写会话的消息必须带 `id` `assertSurfaceMessage` | `:362–369` | 小七原则上不向用户会话追加消息；若追加，必须满足这一校验 | 上游 0.1.4 因追加的消息缺少 `id`，整个 profile 的 `session_search` 都无法使用，并为此提供了 `bin/repair-sessions.mjs` |
| 宿主契约测试思路 | `test/host-contract.test.mjs`、`lib/mock-moss.mjs` | 用替身宿主固定 `sessionController` 等的调用形状 | 改为针对小七使用的接口：`list/search/create/prompt/updateQueue/cancel/state/follow` |
| 自检脚本 | `bin/doctor.mjs`、`bin/selftest.mjs` | 检查 Node 版本、依赖、路由、Token，并离线演练一遍链路 | 删去 MOSS 握手部分，加入原生接口探测 |
| 错误提示风格 `describeStartError` | `:60–83` | 启动失败时给出用户能照着做的修复提示 | 改写为插件自身的错误 |

## 3. 改造后参考

| 上游内容 | 位置 | 处理 |
|---|---|---|
| 提交给主 Agent 的提示 `buildDispatchPrompt` | `:212–236` | 可以参考“回复口语化、结论在前、由主 Agent 决定是否委派子代理”。但小七的任务会出现在用户自己的 DSH 会话里，附加文字要短、可识别，且不能与用户的手动输入混淆。是否加“（小七语音）”之类的前缀见待决问题 Q12 |
| 沙箱会话：`sessionController.create({cwd})` + `workspaceController.archiveSession` | `:712–736`、`:813–832` | 作为联调和自动化测试的隔离会话，避免往用户真实会话里写测试任务；不作为产品功能，也不对网关开放 |
| 分段等待 `waitWithLateRecovery` | `:266–282` | 只用于测试或诊断中等待会话安静；`wait` 看的是整个会话，不能作为任务级状态的依据 |
| 子代理调用方式 `runInSubagent` | `:419–459` | 默认不使用（契约 5.1）；保留为原生接口用法参考 |

## 4. 不复用

| 上游行为 | 位置 | 原因 |
|---|---|---|
| 自带的 MOSS 中继、浏览器通话页、电话按钮面板 | `vendor/`、`client.js`、`/speech/*` 路由 | 本地语音网关是唯一的 MOSS 客户端；装插件时不能再起第二套语音入口 |
| `dsh_task` / `dsh_tasks` 工具 | `server.mjs:235`、`:250` | 已由网关的 14 个 `qi_*` 工具与 V1.0 契约替代 |
| “马上/立刻”时 `cancel({sessionId})` | `index.js:478–485` | 这是会话级取消：如果当前轮次是用户在 DSH 里手动提交的，也会被停掉。违反契约 5.5。小七中，“马上做”对应运行中引导（steer） |
| 工具调用被中止时 `onAbort → cancel({sessionId})` | `:487–490` | 语音打断不等于取消工作（V1.1 第 4 节） |
| 主会话不可用时退回子代理 | `:547–562` | 契约 5.1 默认交给绑定会话的主 Agent，不新建子智能体 |
| 按任务文本去重、缓存结果 120 秒 | `server.mjs:253`、`:427` | 改用 `Idempotency-Key`；用户把同一句话说两遍，可能就是想再执行一次 |
| 打开通话即绑定，绑定只存内存 | `index.js:690` | 需要持久化的 `binding_version` 和版本比较 |
| 一次工具调用一直等到结果（最多 15 分钟） | `:501–510` | 小七提交后立即返回 `accepted`，进展经 SSE 推送 |
| 通话结束后向用户会话追加记录 | `:610–622` | 默认不向用户会话写入 |
| MOSS 记忆设为 `memory_scope:'session'` | `server.mjs:466` | MOSS 记忆配置未定，不跟随上游（属网关范围） |
| 未结束任务的状态汇总 `statusText` | `server.mjs:236–249` | 由 `GET /tasks` 和事件替代 |

## 5. 许可证与引入方式

- 上游仓库为 MIT（`LICENSE`）。`vendor/` 中另有 MOSS 官方 browser-demo 的 MIT 声明（`vendor/LICENSE`）；小七不引入 `vendor/`，因此不涉及这份。
- 建议逐个移植第 2 节列出的函数，并在每个文件头写明：上游仓库、commit `7b105402`、原始版权声明和改动摘要。项目内另附第三方许可证清单。
- 上游运行时依赖只有 `@mossai/mosslive` 和 `ws`，都属于中继部分，小七插件不需要。新增依赖要单独审查许可证。
- 这是建议，最终方式（新建工程或 fork）需团队确认，见待决问题 Q16。

## 6. 给本地语音网关的经验（参考，不属于插件范围）

上游 0.1.5 根据 2026-12-03 的实机日志修了几处 MOSS 交互问题。按[网关开发指引](../../local-gateway/AGENTS.md)，插件开发者不在 `local-gateway/` 中实现插件业务，因此以下内容只作为参考，转交网关负责人评估。“未发现”是指对 `main` 的静态检索结果，并非经过运行验证。

| 经验 | 上游位置 | 小七网关现状（静态检索） |
|---|---|---|
| MOSS 正在说话时，推迟请求念工具结果（`response.create`），最多等 10 秒；否则会让刚被打断的话重新播起来 | `server.mjs` `flushResponseCreate` | TS 网关未发现推迟逻辑 |
| 收到 `response.interrupted` 时也立刻停播并回报 `playback.stopped` | CHANGELOG 0.1.5 | `local-gateway/src/moss/playback.ts` 只处理 `response.audio.started/done/stop`；板端 `st7789/gateway/bridge.py` 已处理 |
| 单独识别 402（余额不足）和 429（限流） | CHANGELOG 0.1.5 | TS 网关未发现 |
| 定期探测，发现半开连接 | `server.mjs` 25 秒 ping | TS 客户端使用的 Node 内置 WebSocket 没有 ping 接口；上游中继放行页面发出的 `ping` 动作，应用层心跳是否可用需按官方文档核实 |
| 发现前台模型没调工具就自行回答，记录并提醒一次 | `server.mjs` `maybeFlagInline` / `nudgeDelegation` | 未发现。对小七的意义：防止 MOSS 自己编造“测试已通过”之类的结果 |
| 提示词规则：先澄清再交给后台、不解释后台机制、不说“我看不到历史” | `index.js:124–146` | 可改写进小七的提示词；“马上/立刻”应映射到 `qi_guide_task`（steer），而不是取消 |
