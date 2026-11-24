# 小七（Qi）实时语音 AI 硬件系统

小七是知乎黑客松全国赛中的独立实时语音 AI 硬件项目。当前目标是以 MOSS-Live 为首选实时语音引擎，以 ESP32-S3 为设备终端，以云端服务作为语音会话、设备连接和业务能力的中枢。

项目重点不是普通语音问答，而是自然实时交互：全双工采集与播放、原生语义打断、准确的音频播放进度管理，以及可持续扩展的个人知识库和长期记忆。

## 项目资料入口

- [项目现阶段总览与决策记录](docs/PROJECT_STATUS_AND_DECISIONS.md)
- [团队协作与开发规范（v0.2）](docs/development/TEAM_COLLABORATION_AND_DEVELOPMENT.md)
- [个人知识库与主动记忆需求文档（讨论稿 v0.5）](docs/requirements/01-personal-knowledge-and-proactive-memory.md)
- [ESP32-S3 自研音频板方案讨论稿（v0.2）](docs/hardware/01-esp32-s3-custom-audio-board.md)
- [前期技术调研总览](docs/research/README.md)

## 技术调研

- [01 MOSS-Live 与云端实时语音架构](docs/research/01-moss-live-and-cloud-architecture.md)
- [02 ESP32-S3 音频与硬件选型评估](docs/research/02-esp32s3-audio-hardware.md)
- [03 MVP、风险与分阶段验收计划](docs/research/03-mvp-validation-and-risks.md)
- [04 Korvo-2 V3.1 介绍与 MOSS-Live 适配分析](docs/research/04-korvo2-v3.1-moss-live-hardware-evaluation.md)
- [05 知乎 S3 开放能力与 API 接入调研](docs/research/05-zhihu-s3-open-platform-api-inventory.md)
- [06 小七知识库与长期记忆架构建议](docs/research/06-knowledge-base-and-personal-memory-architecture.md)
- [07 Meta Muse 与开源个人 Agent 项目调研](docs/research/07-meta-muse-and-open-source-agent-references.md)
- [知乎开放平台资料索引与来源摘录](docs/research/zhihu-platform/README.md)

## 当前阶段

**阶段：产品需求讨论、技术调研、架构论证与硬件方案准备。**

目前只维护需求、调研、架构建议和硬件设计基线，尚未进入正式固件或云端服务开发。所有硬件和技术建议均为阶段性结论，需经原理图审查和实机测试后才能冻结。

## 当前阶段性方向

1. MOSS-Live 1.0 是首选实时语音引擎；优先验证原生实时交互、语义打断和播放回执。
2. 设备通过 WSS 只连接小七自己的 Voice Gateway；MOSS API Key 和知乎凭证只保存在云端。
3. 当前优先推进 ESP32-S3 自研音频 PCB；Korvo-2 V3.1 作为重要参考设计和可选对照平台，尚未冻结最终硬件。
4. 自研板拟采用 ESP32-S3 模组 + ES7210 + ES8311 + NS4150 系列功放 + 双模拟差分 MEMS 麦克风；麦克风优先候选为英飞凌 IM73A135V01 × 2，参考 Korvo-2 的 DAC 回采路径并由 ESP-SR 执行软件 AEC。
5. 目标场景为桌面近场 0.3–1 米；硬件具备全双工/AEC 的设计基础不代表实际效果已经验证。
6. 当前不考虑 ESP32-P4；是否需要更高性能主控以后只根据实测瓶颈重新评估。
7. 云端建议设置长期运行的 Voice Gateway；MVP 采用模块化单体，不急于拆微服务。
8. 小智 v2.2.4 / v2.5.2 仅作为底层音频、AEC/AFE、编解码和驱动参考，不继承其整体业务架构。
9. 知乎 API 作为外部知识来源按需使用；凭证只保存在云端。
10. 个人资料第一版只支持用户主动上传；长期记忆需要主动发现候选信息并适时询问用户。具体需求见需求文档。

## 当前硬件记录

**当前拟推进的自研板方向（方案讨论中，未冻结）：**
- ESP32-S3-WROOM-1-N16R8 作为主控模组候选，具体订货号与存储配置待核对。
- ES7210 多通道音频 ADC。
- ES8311 音频 Codec / DAC。
- NS4150 系列扬声器功放，优先参考 Korvo-2 V3.1 的具体设计。
- 两颗英飞凌 IM73A135V01 模拟差分 MEMS 麦克风作为优先候选；该型号为底部声孔，供电范围 1.52–3.00 V，PCB 声孔与低噪声供电必须按数据手册设计。
- Korvo-2 V3.1 原理图使用两颗敏芯微 MSM381A3729H9BPC，作为官方参考器件保留，不作为自研板默认选型。
- 4 Ω / 3 W 扬声器作为第一轮测试规格，型号待试听。
- ES8311 DAC 输出回采至 ES7210 额外 ADC 通道作为首选 AEC 参考；ESP-SR 在 ESP32-S3 上运行全双工软件 AEC。

**参考平台：**
- ESP32-S3-Korvo-2 V3.1，作为音频拓扑、原理图和 PCB 布局参考；是否采购实体板尚未确认。

**已有旧硬件/对照平台：**
- YD-ESP32-23 2022-V1.3；
- ESP32-S3-N16R8，16 MB Flash、8 MB PSRAM；
- INMP441 麦克风、MAX98357A 功放、8 Ω / 3 W 扬声器；
- 0.91 英寸 SSD1306 OLED、3 个轻触按键、16×16 LED 点阵。

旧硬件保留作对照，不代表当前自研板主线。IM73A135V01 仍是优先候选而非已冻结采购项；需完成差分输入、电源、底部声孔、配对和实机声学验证。现有资料中的 GPIO 接线仍需按实物原理图复核。

## 项目边界

- 小七是独立项目，不依赖 MuSSE、iWiki 或其他既有个人知识库系统。
- 正式运行不依赖 Windows 本地服务。
- 不把 MOSS API Key 或知乎密钥写入固件、前端或 Git。
- 不直接复制小智的服务端协议或 Application 状态机。
- 不把“模型已生成、云端已发送、DMA 已提交”和“用户实际听到”视为同一个播放状态。
- 不在当前阶段擅自初始化正式固件工程、部署云端服务或宣称硬件验证完成。

## 证据与状态说明

文档使用以下区分：

- **官方已确认：** 有当前官方文档、芯片数据手册或指定版本源码直接支持。
- **阶段性建议：** 根据已知能力提出的推荐，尚未在小七实机验证。
- **待验证：** 需要通过真实硬件、网络、API 或用户测试确认。
- **未冻结：** 尚未做最终产品或技术决策。

所有 API 凭证、个人数据和真实用户资料均不得提交到仓库。
