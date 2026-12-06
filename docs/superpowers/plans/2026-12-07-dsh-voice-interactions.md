# DSH 全语音交互 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 用户通过语音回答副任务原生问题，并通过语音确认审批或精准取消，保持主任务不受干扰。

**Architecture:** 保留现有单绑定 HTTP/SSE。插件桥接 DSH 原生 owner 交互流，网关工具传递具体 pending ID，宿主用真实输入事件与本地播放证据限制确认。

**Tech Stack:** 现有 Node.js >=22.19.0、JavaScript、TypeScript、DSH 0.2.2-rc.5、MOSS-Live；不新增依赖。

**Spec:** [接口与边界草案](../../protocols/DSH_VOICE_INTERACTIONS_DRAFT.md)。用户确认的是全语音目标；此接口仍为工作区草案。

## Global Constraints

- 仅当前绑定主会话；ID 不透明，写操作必需版本与幂等键。
- 不绕过原生审批、不自行回答用户选择、不提供永久授权。
- 不提交凭证、原始音频或私人正文；本轮不自动提交 Git。
- 新能力完成测试和真实验收前不得标为已验证。

## Review Focus

- 已等待的原生问题能够重投，重投不等于新问题。
- 桌面先回答、原生取消与语音提交竞争不能双答。
- 切走再切回不能重用旧绑定版本或旧公开 ID。
- 模型同轮自批与迟到的用户转写不能执行审批或取消。
- 本地实际播放与服务端接收确认分别记录。

## Task 1: 原生桥接与 HTTP

Files: `dsh-plugin/src/host/interactions.js`、`routes.js`、`index.js`；新增桥接和路由测试。

- [x] 写失败测试：原生 pending 重投、精确答复、双答竞争、绑定变化、问题校验和能力缺失。
- [x] 实现 `createInteractionBridge({connection,typertGateway,store})`，提供 list/respond/dispose，并接入认证与幂等路由。
- [x] 插件 `npm test` 全量通过。

## Task 2: 网关客户端与工具

Files: `local-gateway/src/dsh/{client,responses,tools}.ts`、新增 `test/dsh-interactions.test.mjs`。

- [x] 写失败测试：HTTP 映射、同操作重试、嵌套参数冻结、返回字段白名单。
- [x] 增加 listInteractions/respondToInteraction 与三项工具，不将 submitted 描述为已采纳。
- [x] 网关 `npm test` 全量通过。

## Task 3: 语音确认和宿主接线

Files: `host/voice-confirmation.mjs`、`host/main.mjs`、`host/audio.mjs`、`src/moss/tools.ts`；对应独立测试。

- [x] 写失败测试：播放前语音、同轮自批、旧转写、超时、跨连接和重复确认均不执行。
- [x] 工具事件进入时快照用户输入；以明确文本短码关联提示音频，再接受后续语音确认。
- [x] 移除业务流程对终端确认码的依赖；重新核对执行目标、绑定与 pending 后才调用保存的操作。

## Task 4: 真实任务复测与记录

- [x] 在可恢复条件下加载插件，核对新能力实际存在。
- [x] 用户以语音回答验收优先级，核对 DSH 原生等待解除与真实产物。
- [x] 验证普通问答至主动完成通知，分别记录实际通过和未覆盖项。
- [ ] 真实审批/取消口头确认尚待单独验收；本轮已编码并通过自动化，不标为真实通过。
- [x] 更新状态索引与边界，退出测试音频并按所有权恢复原绑定及汇报模式。
