# 小七（Qi）｜桌面语音 AI 助手

## [▶ 观看小七当前版本的演示视频（哔哩哔哩）](https://b23.tv/okMwX1E)

[![小七实体设备与工作台界面，点击观看当前版本演示视频](docs/images/qi-demo-poster.png)](https://b23.tv/okMwX1E)

小七是中山大学队为知乎黑客松全国赛制作的一台桌面语音助手。你可以一边在电脑上写代码，一边通过桌上的小七与 AI 对话。小七通过麦克风听你说话，用扬声器回应，并通过电脑上的本地网关连接个人记忆和开发工具。

我们希望小七能帮你处理两件日常工作：

- **找回之前说过的信息。** 比如上次讨论项目时提过一个偏好，下次再聊时，小七可以借助本地的 Qi Mem 长期记忆找回这条线索。
- **跟进交给 AI 的任务。** 当开发工具 DSH 在后台执行任务时，我们希望你能直接问小七“刚才的任务做到哪一步了？”，听完进展再决定下一步，让手和视线留在当前工作上。

[阅读完整产品介绍](docs/PRODUCT_INTRODUCTION_V2.md) · [查看产品架构与实现边界](docs/PRODUCT_ARCHITECTURE_V1.1.md)

## 网关联调入口

[Windows 私有目录配置与 MOSS 429 复测](docs/dsh-plugin/34-storage-and-moss-handshake.md)（合成数据及本地握手验证通过，真实云端待验）

| 我想做什么 | 从哪里开始 |
| --- | --- |
| 查看硬件同学交付的 ESP-IDF 工程 | [固件源码与板型配置](firmware/README.md) |
| 用小七的麦克风和喇叭对话，测试打断和个人记忆 | [ST7789 板端启动与实测指南](local-gateway/st7789/README.md) |
| 安装 M2 插件并检查 DSH 本机连接 | [DSH 插件安装与自检](dsh-plugin/README.md) |
| 在新电脑运行小七 | [下载与首次配置](local-gateway/st7789/README.md#新电脑准备) · [随仓库分发的 Qi Mem 内核](local-gateway/st7789/qi-mem/README.md) |
| 启用 DeepSeek 整理长期记忆 | [模式选择、Key 配置与实测示例](local-gateway/st7789/README.md#选择记忆模式) |
| 连接桌面网关与 DSH 插件，验证工具和事件汇报 | [桌面网关联调指南](local-gateway/EVENING_TEST.md) |
| 核对分支、已验证项目和下一轮验收 | [开发交接](local-gateway/DEVELOPMENT_HANDOFF.md) |
| 准备 DSH 与板端网关的软件集成、真实语音测试和上板交接 | [M4 任务与验收计划](docs/dsh-plugin/18-m4-software-integration-plan.md) |
| 不接板复测 DSH 工作流工具 | [模拟设备与回退](local-gateway/st7789/README.md#dsh-工作流工具) · [M4-1 至 M4-3 宿主矩阵与结果](docs/dsh-plugin/19-m4-workflow-validation.md) |
| 复测主动汇报、原生单选与操作确认 | [M4-4 至 M4-6 模拟语音与真实工作模型记录](docs/dsh-plugin/20-m4-voice-validation.md) |
| 用模拟设备跑一轮真实语音写码任务 | [首次实测](docs/dsh-plugin/32-software-dialogue.md) · [Flash 摘要与 MOSS 提交回复](docs/dsh-plugin/33-flash-integration.md)（已移除网关固定回执，未上板） |
| 从干净检出复现 S1，检查权限、回退和上板条件 | [M4-7 至 M4-9 故障回归、自检与上板交接](docs/dsh-plugin/21-m4-recovery-and-handoff.md) |
| 了解小七如何把 DSH 的工作说明转成语音汇报 | [业务汇报设计](docs/dsh-plugin/22-native-progress-voice-design.md) · [实施与验收计划](docs/dsh-plugin/23-native-progress-voice-plan.md) · [阶段 1 原生说明观察](docs/dsh-plugin/24-native-progress-observation.md) · [阶段 2 终态摘录与查询验收](docs/dsh-plugin/25-terminal-result-validation.md) · [阶段 3 运行中进展与双模式验收](docs/dsh-plugin/26-running-progress-validation.md) · [阶段 4 真实语音对照与听辨](docs/dsh-plugin/27-voice-comparison.md)（听感有缺口，实体板待验） |
| 查看 4B 语音摘要方案 | [DeepSeek Flash V2 提示词设计](docs/dsh-plugin/28-flash-voice-summary-design.md) · [实施与验收计划](docs/dsh-plugin/29-flash-voice-summary-plan.md) · [首轮实测](docs/dsh-plugin/30-flash-voice-summary-validation.md) · [自然口语六题复测](docs/dsh-plugin/31-natural-voice-retest.md)（已收集听感反馈，待复核开头节奏与话题过渡） |

## 产品设计中的核心体验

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
- [知识空间方案 B](docs/dsh-plugin/35-knowledge-spaces-design.md) · [实施计划](docs/dsh-plugin/36-knowledge-spaces-plan.md) · [K0 / K1 本机验证](docs/dsh-plugin/37-knowledge-spaces-k0-k1.md) · [K2 / K3 工作台与受控查询验证](docs/dsh-plugin/39-knowledge-spaces-k2-k3.md) · [K4 前两轮验收](docs/dsh-plugin/40-knowledge-spaces-k4.md)（B11、B13 仍有限制，预览默认开启，待联审）
- [ESP32-S3 自研音频板方案（v0.3）](docs/hardware/01-esp32-s3-custom-audio-board.md)
- [团队协作规范（v0.3，具体分工待定）](docs/development/TEAM_COLLABORATION_AND_DEVELOPMENT.md)
- [跨模块接口规范导航](docs/protocols/README.md)
- [现行技术调研导航](docs/research/README.md)
- [开源复用与社区插件功能差距](docs/research/08-open-source-reuse-and-plugin-gaps.md)
- [小七 DSH 插件设计与验证](docs/dsh-plugin/README.md) · [M3 剩余任务与验收计划](docs/dsh-plugin/15-m3-completion-plan.md)
- [本地语音网关开发说明](local-gateway/README.md)
- [小七板载麦克风：ST7789 语音网关、个人记忆与外放打断复测](local-gateway/st7789/README.md)
- [今晚网关联调：启动命令、配置和验收场景](local-gateway/EVENING_TEST.md)
- [网关开发交接与下一任务（009）](local-gateway/DEVELOPMENT_HANDOFF.md)

- [架构图导航](docs/architecture/README.md)
- [历史归档（仅供追溯）](docs/archive/README.md)

## 当前硬件记录

优先自研 ESP32-S3 音频 PCB；Korvo-2 V3.1 是参考和可选对照，不是默认采购项；不考虑 ESP32-P4。候选 ESP32-S3-WROOM-1-N16R8、ES7210、ES8311、NS4150 系列、模拟 MEMS 麦克风（单麦或双麦待定）、DAC 回采 AEC、4 Ω / 3 W 扬声器。具体器件、BOM、PCB、屏幕和声学设计需审查及实测。旧 YD-ESP32-23 单麦克风方案保留作为对照。

## 项目状态及边界

产品层架构已确认；MOSS/DSH 联调、会话接管、关键事件汇报、全双工及 AEC、知乎实际调用、会话级知识权限等仍待验证。现有仓库文档及候选设计不是交付完成证明。

截至 2026-12-06，DSH 接口契约、工具运行时、HTTP 客户端、业务工具、事件订阅及桌面宿主已合入 main。下一项业务网关验收是使用真实插件跑通工作流。[桌面宿主 PR #10](https://github.com/Qi0331/Zhihuhackathon-SYSU/pull/10)

小七插件 M2 已在本机 DSH 0.2.1-rc.3 与网关完成 HTTP/SSE 联合回归，覆盖工作区、会话创建、引导、排队取消、交接摘要和 L1 汇报。009 的真实语音与设备另行验收。 [M2 宿主验证结果](docs/dsh-plugin/11-m2-host-validation.md)

M3 已用固定替身验证会话授权、直接子代理、Agent 重建和插件热重载。[Q11 V1.0](docs/protocols/DSH_KNOWLEDGE_MEMORY_Q11.md) 已在 DSH 0.2.2-rc.5 上验证 `deepseek-flash` 自主查询隔离 Qi Mem 存档。[M3-1 / M3-2 复验](docs/dsh-plugin/16-m3-retrieval-and-isolation.md)发现默认继承权限下的仿真凭证和存档可被未绑定会话打开，继续限用合成数据。[工作经历候选与软件回归](docs/dsh-plugin/17-m3-experience-and-delivery.md)已完成本机验证，候选审核默认关闭。M3-3 板端验收暂缓。M3-5 已在隔离 DSH 宿主验证工作台代理、受控资料查询与撤权。预览默认开启，工作区仍需授权。[配置](dsh-plugin/README.md#q11-记忆查询) · [Q11 验证与限制](docs/dsh-plugin/14-q11-validation.md) · [M3 替身验证](docs/dsh-plugin/13-m3-stub-validation.md)

板端语音见 [PR #11](https://github.com/Qi0331/Zhihuhackathon-SYSU/pull/11)；[个人记忆 PR #12](https://github.com/Qi0331/Zhihuhackathon-SYSU/pull/12) 基于 #11，包含完整板端测试入口。已在实机观察到 MOSS 对话与本地保存回执。新版自动保存、重开存档和自然提问已通过本地回归，用户于 2026-12-06 反馈本轮板端记忆复测通过。

小七独立于 MuSSE（前校赛项目）、iWiki；正式固件采用独立小七工程（方案 B），选择性复用小智底层固件（v2.6.0 优先研究，v2.5.2 对照，最终版本未冻结），并以 dsh-moss-live 社区插件为 MOSS/DSH 接入改造基础；不继承原业务架构。具体复用范围、许可与实机联调待验证。不得将模型已生成、网络已发送、DMA 已提交与用户实际听到混为一谈。API 凭证与真实个人数据不得提交 Git、写入固件、前端源码或日志。

现行文档与历史归档分离；默认只阅读现行目录。旧版完整快照及 V1.0 架构位于 `docs/archive/`，与当前架构冲突时以 V1.1 为准。
