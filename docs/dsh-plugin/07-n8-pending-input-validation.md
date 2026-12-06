# N8 待处理输入验证

2026-12-06 在 Windows 本机用已安装的 DSH 桌面版 **0.2.1-rc.3** 内置宿主与 **Node 24.21.0** 验证。使用隔离 Web profile、固定模型输出和测试专用答复方。审批生命周期、`ask_user_question`、晚到答复接纳、投影和跟随流均由真实宿主执行。测试分别使用默认阻塞式提问与专用的定时提问 preset。 [复跑命令](../../dsh-plugin/README.md#回归验证)

| 路径 | 实测刷新与恢复行为 |
|---|---|
| 审批 | 原生 `approval/asked` 记录审批请求 ID 和本次工具 `callId`。等待期间新开 `follow`，用快照和缺页即可恢复未决定的审批。批准后还未收到 `tool/result` 时重连，已能用相同请求 ID 的 `approval/decided` 清除等待。 |
| 默认阻塞式提问 | 原生 `ask_user_question` 已进入 `user-questions/request` 时，开局快照和 `projections()` 的 `userQuestions.active` 仍为空。透传观测能看见实际请求，并在正常答复或轮次取消时清除。该请求没有 `wait.callId`。空问题的无效工具调用仍写出 `tool/call`，未进入请求链。 |
| 定时提问，前台答复 | `user-questions/request` 带 `wait.callId`。等待时重新建立 `follow`，快照投影含相同 `callId` 的 `open`，该次投影 `asOfSeq` 与快照 `cursor` 一致。前台答复生成 `tool/result` 后，新的投影已移除待答项。 |
| 定时提问，退出前台等待后补答 | 跟随器在等待中断开，定时工具仍正常返回 pending，原轮次结束。重连后开局投影和单独读取的投影都返回 `continued`。原生 `userQuestions.answer` 的答复被接纳为带同一 `callId` 的 `user-question-reply` 后，投影清除了待答项。 |

当前版本没有 `state()` 或 `observeState()`。默认阻塞式提问的测试说明，重复读取投影无法补上开始跟踪前已经发生的前台请求。M1 设计采用会话事件、按需投影和对原生提问请求的透传观测；遇到无法恢复的前台等待时省略 `pending_input`。定时提问超时后仍可答复，任务可继续运行或结束。 [宿主适配与恢复设计](04-module-design.md#83-待处理输入与队列更新)

## 单机读取采样

每组预热 20 次，串行采样 200 次。测量的是宿主进程内一次调用的墙钟耗时，包含该调用返回前的等待，使用两条短测试会话。

| 实际读取方法 | P50 | P95 |
|---|---:|---:|
| 默认提问前台等待期间的 `projections({ sessionId })` | 0.219 ms | 0.327 ms |
| 空闲后的 `projections({ sessionId })` | 0.194 ms | 0.253 ms |
| 空闲时的 `list({})` | 1.509 ms | 2.136 ms |

采样用于核对按需读取的代价。N8 所述重连是同一宿主内 `follow` 关闭后重新打开。插件热重载及网关 L2/SSE 行为见后续验收。长会话、多会话并发与真实 UI 答复留待联调。 [M1 验收记录](08-m1-host-validation.md)
