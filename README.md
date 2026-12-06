# 小七（Qi）｜N+1 工作流控制

小七是知乎黑客松全国赛独立实时语音 AI 硬件项目。通过全双工语音利用用户的听觉注意力，在不改变原有电脑工作方式的基础上，增加一个可并行监督和控制的智能体工作流。

**当前唯一产品架构基线：[小七全国赛产品架构 V1.1（2026-11-27）](docs/PRODUCT_ARCHITECTURE_V1.1.md)。** 旧云端部署方案已被替代；以下为目标架构，不代表全部功能已实现。

## 网关联调入口

| 我想做什么 | 从哪里开始 |
| --- | --- |
| 查看硬件同学交付的 ESP-IDF 工程 | [固件源码与板型配置](firmware/README.md) |
| 用小七的麦克风和喇叭对话，测试打断和个人记忆 | [ST7789 板端启动与实测指南](local-gateway/st7789/README.md) |
| 连接桌面网关与 DSH 插件，验证工具和事件汇报 | [桌面网关联调指南](local-gateway/EVENING_TEST.md) |
| 安装、启动和使用 DSH 插件与桌面语音网关 | [插件 README：首次配置、N+1 用法与排错](dsh-plugin/README.md) |
| 核对分支、已验证项目和下一轮验收 | [开发交接](local-gateway/DEVELOPMENT_HANDOFF.md) |
| 查看本轮语音选择后的下一轮验收草案 | [桌面可靠性优先：9 项清单（Draft）](docs/development/NEXT_ACCEPTANCE_CHECKLIST_2026-12-07.md) |

## 核心体验

- 通过统一语音助手创建或接管一个 DSH 工作会话，任务运行中主动接收关键进展。
- 支持语音检索与切换会话、工作流交接摘要、追问、过程引导和精准取消；同时保留电脑端查看与手动操作。
- 简要/详细双汇报模式仅通过重要性筛选改变主动汇报频率，支持语音切换；不改变单次汇报详略。语音结束后工作继续，符合策略的关键事件可触发主动汇报。
- 可自然聊天、查询个人资料与长期记忆；只有小七当前绑定的工作会话获得额外知识和记忆工具权限。
- 知乎 CLI / Skill 作为 DSH 的外部工作工具。全国赛只适配 DSH；其他 Agent 与商业化愿景留待后续。

## 部署与组成

| 部署区域 | 模块 |
|---|---|
| 实体设备 | ESP32-S3、麦克风（数量待定）、音频处理/AEC、功放、扬声器、屏幕 |
| 用户本地电脑 | 连接管理前端、本地语音网关、自研 DSH 插件、DSH、知乎 CLI、个人知识库、Qi Mem |
| 第三方云端 | MOSS-Live、DeepSeek API、知乎开放平台 |

不额外部署自研云端服务器；运行依赖本地电脑及外部服务网络连接。硬件协议、进程组织、事件判断算法、MOSS 记忆协作均待验证。

## 项目资料入口

- [项目介绍 V2.0：PA + 开发者工作流](docs/PRODUCT_INTRODUCTION_V2.md)（产品介绍材料；技术架构仍以 V1.1 为准）

- [产品架构 V1.1：模块、边界、控制闭环与架构图](docs/PRODUCT_ARCHITECTURE_V1.1.md)
- [现阶段总览与决策记录（含过期信息替代对照）](docs/PROJECT_STATUS_AND_DECISIONS.md)
- [个人知识库与主动记忆需求（v0.6）](docs/requirements/01-personal-knowledge-and-proactive-memory.md)
- [ESP32-S3 自研音频板方案（v0.3）](docs/hardware/01-esp32-s3-custom-audio-board.md)
- [团队协作规范（v0.3，具体分工待定）](docs/development/TEAM_COLLABORATION_AND_DEVELOPMENT.md)
- [跨模块接口规范导航](docs/protocols/README.md)
- [现行技术调研导航](docs/research/README.md)
- [开源复用与社区插件功能差距](docs/research/08-open-source-reuse-and-plugin-gaps.md)
- [本地语音网关开发说明](local-gateway/README.md)
- [小七板载麦克风：ST7789 语音网关、个人记忆与外放打断复测](local-gateway/st7789/README.md)
- [今晚网关联调：启动命令、配置和验收场景](local-gateway/EVENING_TEST.md)
- [网关开发交接与下一任务（009）](local-gateway/DEVELOPMENT_HANDOFF.md)

- [架构图导航](docs/architecture/README.md)
- [历史归档（仅供追溯）](docs/archive/README.md)

## 当前硬件记录

优先自研 ESP32-S3 音频 PCB；Korvo-2 V3.1 是参考和可选对照，不是默认采购项；不考虑 ESP32-P4。候选 ESP32-S3-WROOM-1-N16R8、ES7210、ES8311、NS4150 系列、模拟 MEMS 麦克风（单麦或双麦待定）、DAC 回采 AEC、4 Ω / 3 W 扬声器。具体器件、BOM、PCB、屏幕和声学设计需审查及实测。旧 YD-ESP32-23 单麦克风方案保留作为对照。

## 项目状态及边界

2026-12-07 追加 N+1 全语音联调：普通问题播报、用户口头选择、原生等待解除、任务继续和主动完成播报的真实闭环已通过，产出 9 项验收清单。最新插件 **73/73**、网关 **130/130** 回归通过。新增接口处于[工作区草案](docs/protocols/DSH_VOICE_INTERACTIONS_DRAFT.md)，审批/取消的口头确认已编码并自动化通过，尚未真实验收。[最新证据](docs/development/DSH_DESKTOP_INTEGRATION_2026-12-07.md)

产品层架构已确认；本轮 DSH—网关业务联调用例已通过。2026-12-07 使用电脑内置麦克风与 AirPods 完成一条 MOSS—网关—DSH 语音任务，用户确认听到完成答复。[单任务语音闭环证据](docs/development/DSH_DESKTOP_INTEGRATION_2026-12-07.md)。全双工及 AEC、断线恢复、长期运行、知乎实际调用、会话级知识权限和设备端完整联合验收仍待完成。

截至 2026-12-06，DSH 接口契约、工具运行时、HTTP 客户端、业务工具、事件订阅及桌面宿主已合入 main。[桌面宿主 PR #10](https://github.com/Qi0331/Zhihuhackathon-SYSU/pull/10)

本地 [DSH 插件](dsh-plugin/README.md) 已补并发幂等、任务恢复、同步完整性及自动发现 CLI 中文路径修复；插件 **47/47**、网关 **55/55** 项本地测试通过，2026-12-07 再跑插件测试仍为 **47/47**。另在真实 DSH **0.2.2-rc.5** 上完成 **10/10** 阶段业务联调：隔离会话创建与绑定、并发幂等、短任务、SSE 完成及游标回放、真实网关工具、排队取消、运行中引导、活动取消和原绑定恢复。[复现命令与验证边界](dsh-plugin/README.md#真实-dsh-业务联调)。业务脚本与上述单任务语音验证为两组独立证据，均不代表全部产品场景通过。

板端语音见 [PR #11](https://github.com/Qi0331/Zhihuhackathon-SYSU/pull/11)；[个人记忆 PR #12](https://github.com/Qi0331/Zhihuhackathon-SYSU/pull/12) 基于 #11，包含完整板端测试入口。已在实机观察到 MOSS 对话与本地保存回执。新版自动保存、重开存档和自然提问已通过本地回归，用户于 2026-12-06 反馈本轮板端记忆复测通过。

小七独立于 MuSSE（前校赛项目）、iWiki；正式固件采用独立小七工程（方案 B），选择性复用小智底层固件（v2.6.0 优先研究，v2.5.2 对照，最终版本未冻结），并以 dsh-moss-live 社区插件为 MOSS/DSH 接入改造基础；不继承原业务架构。具体复用范围、许可与实机联调待验证。不得将模型已生成、网络已发送、DMA 已提交与用户实际听到混为一谈。API 凭证与真实个人数据不得提交 Git、写入固件、前端源码或日志。

现行文档与历史归档分离；默认只阅读现行目录。旧版完整快照及 V1.0 架构位于 `docs/archive/`，与当前架构冲突时以 V1.1 为准。
