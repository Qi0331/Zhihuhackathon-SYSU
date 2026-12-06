# M0 宿主核对结果

2026-12-06 在本机 Windows 上用已安装的 DSH 桌面版 **0.2.1-rc.3** 内置宿主、Node **24.21.0** 执行。测试用独立 Web profile 和专用会话，模型输出与审批答复来自本地测试替身。会话控制、审批审计、事件跟随和 HTTP 处理由真实 DSH 宿主执行。这个版本是本次实测基线。 [安装及复跑入口](../../dsh-plugin/README.md)

| 核对项 | 本机结果 |
| --- | --- |
| N1 原生方法 | 核对 `list`、`search`、`create`、`resolveAgent`、`prompt`、`updateQueue`、`cancel`、`control`、`page`、`follow`、`projections`。设计所引源码中的 `state`、`observeState`、`wait`、`events`、`observeEvent` 在该宿主的 Session Controller 上缺失。`control(signal)` 首帧为 `baseline`，`projections({ sessionId }, signal)` 可返回 `sequenced` 投影和 `asOfSeq`。 |
| N2 进程内身份 | 直接调用时 `ctx.invocation` 为 `undefined`，`remoteAccess.allows` 放行，`list/search` 均返回测试会话，`prompt` 的用户消息带 `source.rpcId`。该消息省略 `source.principal`。本机源码表明非所有者的 Remote 调用按当次请求的 action 和资源重新评估权限，缺少策略时拒绝。测试 profile 为 `search` 单独启用了内存索引。 |
| N3 轮次与结束原因 | 实测 `turn/end.data.reason.kind` 有 `completed`、`aborted`、`max-tokens`、`error`、`blocked`。`blocked` 来自宿主拒绝进入模型步骤。首步被拒绝时仍有 `turn/end`，提交缺少持久化的 `user/message`，仅靠该轮的结束事件无法归属请求。会话级 `cancel` 中止了活动轮次，原排队提交留在 `inbox` 中，直到新提示唤醒才继续。 |
| N4 消息归属 | 三条排队提交分别进入三轮。两条同一步接收的 `steer` 各有一条 `user/message`，可单独读取 `source.rpcId`。`inbox` 投影能核对待处理提交及 `itemId`，`updateQueue` 按该项移除成功，重复 `requestId` 的排队提交只出现一条用户消息。 |
| N5 跟随与补页 | 重连的 `follow` 先返回带 `cursor` 的快照。传入 `afterSeq` 不改变开局快照行为。`page` 以快照 `cursor` 作为必填的 `throughSeq`，以首条 `event.seq` 为排他的 `beforeSeq`，页返回 `records` 和 `hasMore`。测试用三个补页拼出连续缺口，随后实时流从 `cursor + 1` 开始。 |
| N9 路由认证 | 在真实宿主内用 `anonymous` 注册，独立 Token 可在没有 DSH Peer 的情况下获得 `200`。缺失或错误 Token、仅提供 Origin 均得到插件的 `401 AUTH_REQUIRED`。三种转发头各得到 `403 LOCAL_ONLY`。非 loopback 监听和来源的拒绝分支通过宿主替身测试覆盖。 |
| N11 工具事件 | `tool/call` 先于 `approval/asked` 和工具执行，审批记录带 `callId`。两项工具先后反向完成时，`tool/result` 仍按模型给出的顺序落入事件流。最终复跑中，四个工具事件从宿主发出会话事件到测试跟随器读到的耗时约 0.03–0.86 ms。这是单机进程内采样。 |

## 对 M1 的约束

- 会话跟随使用快照边界和 `page` 补齐事件；排队以 `inbox` 为证据。仅当 `user/message.source.rpcId` 与已打开的轮次相符时推进到 `running`。对首步被拒绝且证据无法归属的提交，任务状态可进入 `unknown`，保留会话级事实。 [模块详细设计](04-module-design.md#54-状态的证据)
- 保持运行中精准取消关闭。`cancel` 以会话为目标，宿主接口无法要求只取消特定轮次。对排队提交，可按核实过的队列项进行移除。 [精准取消设计](04-module-design.md#7-精准取消)
- 0.2.1-rc.3 的 `search` 在默认 Web profile 中受 `openAt: never` 限制，正式部署的索引设置待 M1 验证。审批和提问的原生恢复行为已在 M1 前补查。 [N8 待处理输入验证](07-n8-pending-input-validation.md)

M0 bundle 已在隔离 profile 安装并通过 `doctor`。网关 009 的真实工作流验收仍依赖 M1 的业务接口。 [阶段安排](05-implementation-and-validation.md)
