# 小七（Qi）实时语音 AI 硬件系统

小七是一个独立的实时语音 AI 硬件项目，以 MOSS-Live 为首选实时语音引擎，以 ESP32-S3 为设备终端，以自建云端服务为会话与设备交互中枢。

本项目不依赖 MuSSE、iWiki 或其他既有个人知识库系统，也不把小智 ESP32 的整体业务架构作为强制基础。小智仅作为底层音频、驱动和硬件实现的参考来源。

## 需求文档

- [个人知识库与主动记忆需求文档（讨论稿 v0.1）](docs/requirements/01-personal-knowledge-and-proactive-memory.md)

## 当前阶段

**阶段：前期技术调研与架构论证。**

当前只维护产品需求、技术调研、架构论证和验证计划，尚未进入固件或云端服务开发。

## 文档入口

- [前期调研总览](docs/research/README.md)
- [MOSS-Live 与云端实时语音架构](docs/research/01-moss-live-and-cloud-architecture.md)
- [ESP32-S3 音频与硬件选型评估](docs/research/02-esp32s3-audio-hardware.md)
- [MVP、风险与分阶段验收计划](docs/research/03-mvp-validation-and-risks.md)
- [Korvo-2 V3.1 介绍与 MOSS-Live 适配分析（当前首选研发板）](docs/research/04-korvo2-v3.1-moss-live-hardware-evaluation.md)
- [知乎 S3 开放能力与 API 接入调研](docs/research/05-zhihu-s3-open-platform-api-inventory.md)
- [小七知识库与长期记忆架构建议](docs/research/06-knowledge-base-and-personal-memory-architecture.md)
- [Meta Muse 与开源个人 Agent 项目调研](docs/research/07-meta-muse-and-open-source-agent-references.md)
- [个人知识库与主动记忆需求文档（讨论稿）](docs/requirements/01-personal-knowledge-and-proactive-memory.md)
- [知乎开放平台资料索引与来源摘录](docs/research/zhihu-platform/README.md)

## 当前技术判断（暂定）

1. MOSS-Live 1.0 是首选实时语音引擎，优先使用其原生实时对话、语义打断和播放进度回执机制。
2. 优先验证 ESP32-S3-Korvo-2 V3.1 整板音频方案；开发板本身包含 ESP32-S3、双麦克风、音频 ADC/Codec 和功放，不需要额外搭配另一块 ESP32 主板。
3. 云端设置独立 Voice Gateway，负责设备连接、MOSS 协议适配、会话管理和播放同步。
4. 固件以 ESP-IDF 为基础，ESP-SR 用于本地 AFE/AEC/VAD/WakeNet 能力；小智 v2.5.2 仅做组件级参考。
5. 以 Korvo-2 的双麦克风 + ES7210 硬件 AEC 参考路径为当前首选研发路线；原有 INMP441 + MAX98357A 组合保留为对照/备用。
6. 先用 Korvo-2 验证 MOSS-Live 接入、AEC 和实时打断；如果主板尺寸及接口符合产品需要，可以直接沿用整板，并非必须自研 PCB。
7. 个人资料第一版仅支持用户主动上传；小七需要个人文档知识库和可管理的长期记忆。长期记忆应能主动发现候选信息并适时向用户确认。知乎 API 作为外部知识来源，不自动导入用户私人资料。
8. 知乎 Access Secret、OAuth App Key、用户 OAuth Token 和 MOSS API Key 均只保存在云端，不进入设备固件、前端或 Git 仓库。

## 硬件状态

**当前首选研发板（建议采购，尚未确认已购）：** ESP32-S3-Korvo-2 V3.1，裸板约 80 × 115 mm，板载 ESP32-S3、双麦克风、ES7210、ES8311、NS4150 和 AEC 参考采集路径。详见 [04 Korvo-2 硬件评估](docs/research/04-korvo2-v3.1-moss-live-hardware-evaluation.md)。

**现有旧硬件/备用对照：**
- 开发板：YD-ESP32-23 2022-V1.3
- 模组：ESP32-S3-N16R8，16 MB Flash、8 MB PSRAM
- 麦克风：INMP441
- 功放：MAX98357A
- 扬声器：8 Ω、3 W
- 显示：0.91 英寸 OLED，SSD1306，128×32
- 按键：3 个轻触按键
- 另有 16×16 LED 点阵交互部件

旧硬件保留作备用/对照，不代表当前首选路线。具体接线、引脚冲突和 AEC 效果仍需实物复核。

## 项目边界

- 不把 MOSS API Key 编译进设备固件。
- 不依赖 Windows 本地服务作为正式运行架构。
- 不直接复制小智的服务端协议或 Application 状态机。
- 不在调研阶段擅自初始化工程、提交固件或部署服务。
- 不将模型已生成、云端已发送、DMA 已提交和用户实际听到视为同一个播放状态。

## 调研文档说明

调研文档区分：
- **官方已确认**：由当前官方文档、芯片数据手册或指定版本源码直接支持。
- **工程推断**：基于已确认能力提出的架构建议，尚未在小七实机验证。
- **待验证**：必须通过真实硬件、真实网络或 MOSS 会话测试确认。

文档中的架构和硬件建议均为阶段性结论，不代表最终产品设计已经冻结。
