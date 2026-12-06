# DSH 原生交互语音适配草案

状态：2026-12-07 工作区实现草案，尚未冻结。普通单选待决问题→语音回答→原生等待解除→任务完成→主动完成播报的真实闭环已通过；审批/取消的口头确认仅自动化通过，尚未真实验收。用户已明确要求副任务从提问、回答、必要确认到完成全程语音操作。沿用架构 V1.1 与既有 HTTP/SSE，不另建业务服务。

## 目标与实现选择

使用 DSH 0.2.2-rc.5 公开的进程内 `connection` / `typertGateway` owner 事件流接收真实原生请求。该流可重投现有 pending，请求按不透明 ID 精确回答。普通 steer/queue 不会解除原生问题；桌面自动点击依赖焦点，也不能满足用户继续主任务的目标，因此两者不作为答复通道。

只接入当前绑定主会话，未绑定事件不回复、不自动 `next`。绑定变化使旧公开 ID 失效，重新读取原生 pending。单次原生审批只映射允许一次/拒绝；作为问题出现的权限请求须完整说明原生许可范围，不生成永久授权选项。真正的身份验证、外部系统不提供程序接口等能力边界不得伪称支持。

## HTTP 与工具候选

- `GET /interactions`：返回 `session_id`、`binding_version` 和 `items`。
- `POST /interactions/{interaction_id}/response`：必填 `expected_binding_version` 与 `Idempotency-Key`。
- 普通问题：`kind: question`、`answers: [{id,selected:[原选项标签],custom?}]`。问题结构包括 ID、正文、可选说明、选项、多选约束及审批性质；原生 ID 不暴露。
- 原生审批：`kind: approval`、`decision: allow_once | deny`。插件原子占用待答项，避免不同幂等键双答。
- 结果为 `accepted: true, status: submitted`，仅说明已提交原生通道；桌面与语音竞争时，RPC 成功可能为 no-op，不能等同本次答案已采纳。
- 工具为 `qi_list_interactions`、`qi_answer_question`、`qi_decide_approval`；保留既有工具与绑定保护。

## 语音确认

普通问题根据新的用户回答提交。审批与取消先准备固定目标、绑定版本及参数的确认记录，向用户说明具体操作，再要求口头确认短码。只有提示对应音频实际播完、随后出现新的语音活动和最终用户转写，才允许消费确认；同轮模型自批、旧转写修订、换 call ID、断连或绑定变化不能解锁。默认不保存原始音频或完整用户转写。

## 本轮验收

原生问题查询与语音回答、单次审批同意/拒绝、语音取消确认；另验证幂等、不同键竞争、桌面抢先回答、绑定切走再切回、过期/断连确认。通过状态必须逐项更新，不能把接口存在或 `submitted` 当成端到端通过。

本轮插件 73/73、网关 130/130 自动化回归通过。真实用户口头选择“桌面可靠性优先”，原生 pending 清空、任务恢复并生成 [9 项验收清单](../development/NEXT_ACCEPTANCE_CHECKLIST_2026-12-07.md)，用户确认听到完成播报。其他原生问题类型、真实审批/取消确认、桌面抢答及断连仍待逐项实测；详见[联调记录](../development/DSH_DESKTOP_INTEGRATION_2026-12-07.md)。

[现行协议索引](README.md) · [架构 V1.1](../PRODUCT_ARCHITECTURE_V1.1.md)
