# 小七（Qi）｜N+1 工作流控制

小七是知乎黑客松全国赛独立实时语音 AI 硬件项目。通过全双工语音利用用户的听觉注意力，在不改变原有电脑工作方式的基础上，增加一个可并行监督和控制的智能体工作流。

**当前唯一产品架构基线：[小七全国赛产品架构 V1.0（2026-11-27）](docs/PRODUCT_ARCHITECTURE_V1.0.md)。** 旧云端部署方案已被替代；以下为目标架构，不代表全部功能已实现。

## 核心体验

- 通过统一语音助手创建或接管一个 DSH 工作会话，任务运行中主动接收关键进展。
- 支持语音追问、过程引导、任务取消；同时保留电脑端查看与手动操作。
- 可自然聊天、查询个人资料与长期记忆；只有小七当前绑定的工作会话获得额外知识和记忆工具权限。
- 知乎 CLI / Skill 作为 DSH 的外部工作工具。全国赛只适配 DSH；其他 Agent 与商业化愿景留待后续。

## 部署与组成

| 部署区域 | 模块 |
|---|---|
| 实体设备 | ESP32-S3、双麦克风、音频处理/AEC、功放、扬声器、屏幕 |
| 用户本地电脑 | 连接管理前端、本地语音网关、自研 DSH 插件、DSH、知乎 CLI、个人知识库、Qi Mem |
| 第三方云端 | MOSS-Live、DeepSeek API、知乎开放平台 |

不额外部署自研云端服务器；运行依赖本地电脑及外部服务网络连接。硬件协议、进程组织、事件判断算法、MOSS 记忆协作均待验证。

## 项目资料入口

- [产品架构 V1.0：模块、边界、控制闭环与架构图](docs/PRODUCT_ARCHITECTURE_V1.0.md)
- [现阶段总览与决策记录（含过期信息替代对照）](docs/PROJECT_STATUS_AND_DECISIONS.md)
- [个人知识库与主动记忆需求（v0.6）](docs/requirements/01-personal-knowledge-and-proactive-memory.md)
- [ESP32-S3 自研音频板方案（v0.2）](docs/hardware/01-esp32-s3-custom-audio-board.md)
- [团队协作规范（v0.2，具体分工待定）](docs/development/TEAM_COLLABORATION_AND_DEVELOPMENT.md)
- [现行技术调研导航](docs/research/README.md)

- [架构图导航](docs/architecture/README.md)
- [历史归档（仅供追溯）](docs/archive/README.md)

## 当前硬件记录

优先自研 ESP32-S3 音频 PCB；Korvo-2 V3.1 是参考和可选对照，不是默认采购项；不考虑 ESP32-P4。候选 ESP32-S3-WROOM-1-N16R8、ES7210、ES8311、NS4150 系列、双模拟 MEMS 麦克风、DAC 回采 AEC、4 Ω / 3 W 扬声器。具体器件、BOM、PCB、屏幕和声学设计需审查及实测。旧 YD-ESP32-23 单麦克风方案保留作为对照。

## 项目状态及边界

产品层架构已确认；MOSS/DSH 联调、会话接管、关键事件汇报、全双工及 AEC、知乎实际调用、会话级知识权限等仍待验证。现有仓库文档及候选设计不是交付完成证明。

小七独立于 MuSSE（前校赛项目）、iWiki；小智仅作底层实现参考。不得将模型已生成、网络已发送、DMA 已提交与用户实际听到混为一谈。API 凭证与真实个人数据不得提交 Git、写入固件、前端源码或日志。

现行文档与历史归档分离；默认只阅读现行目录。历史完整快照位于 `docs/archive/pre-v1.0/`，与当前架构冲突时以 V1.0 为准。
