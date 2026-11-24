# 前期技术调研

> 项目：小七（Qi）实时语音 AI 硬件系统  
> 更新日期：2026-11-24  
> 阶段：技术研究、产品需求讨论与架构设计，未进入代码实现

## 调研目标

围绕 MOSS-Live、ESP32-S3、ESP-SR、小智开源实现、云端实时语音服务、知乎开放能力和个人知识库，确认一条能够实现自然实时对话、全双工采集与播放、语义打断、精确播放同步和个人化知识服务的可行路线。

本项目是独立项目，不继承 MuSSE、iWiki 或其他个人知识库系统。

## 文档目录

| 文档 | 内容 |
|---|---|
| [项目现阶段总览与决策记录](../PROJECT_STATUS_AND_DECISIONS.md) | 汇总当前产品目标、阶段性选择、未验证事项和下一步 |
| [01 MOSS-Live 与云端实时语音架构](01-moss-live-and-cloud-architecture.md) | 官方协议、音频格式、事件、打断、播放回执、云端网关 |
| [02 ESP32-S3 音频与硬件选型评估](02-esp32s3-audio-hardware.md) | 现有硬件、AEC 参考信号、I2S、麦克风、功放和候选路线 |
| [03 MVP、风险与分阶段验收计划](03-mvp-validation-and-risks.md) | 技术风险、实验设计、阶段目标和量化验收 |
| [04 Korvo-2 V3.1 介绍与 MOSS-Live 适配分析](04-korvo2-v3.1-moss-live-hardware-evaluation.md) | Korvo-2 板载音频拓扑、尺寸、双麦克风 AEC、采样率适配和参考设计 |
| [05 知乎 S3 开放能力与 API 接入调研](05-zhihu-s3-open-platform-api-inventory.md) | 赛事 API、HTTP/MCP、OAuth、额度、限制和接入优先级 |
| [06 小七知识库与长期记忆架构建议](06-knowledge-base-and-personal-memory-architecture.md) | 早期架构建议；产品需求以最新需求文档为准 |
| [07 Meta Muse 与开源个人 Agent 项目调研](07-meta-muse-and-open-source-agent-references.md) | Meta 官方 Muse、nanoMuse、muse-agent 的产品思路 |
| [个人知识库与主动记忆需求文档（讨论稿 v0.5）](../requirements/01-personal-knowledge-and-proactive-memory.md) | 用户主动上传资料、长期记忆、主动发现与询问的产品需求 |
| [知乎开放平台资料索引](zhihu-platform/README.md) | 用户上传的赛事指南、CLI Skill 版本和来源入口 |

## 硬件设计基线

- [ESP32-S3 自研音频板方案讨论稿（v0.2）](../hardware/01-esp32-s3-custom-audio-board.md)：记录 0.3–1 米桌面近场场景下的 S3 自研板方向、ES7210/ES8311/NS4150 音频拓扑、SPK01A0LR5H-1 双麦克风首板候选（MSM381A3729H9BPC 为 Korvo 参考备选）、乐鑫 ESP-SR AEC、DAC 回采和实机验证计划。
- 当前优先推进 ESP32-S3 自研音频 PCB；Korvo-2 V3.1 作为参考设计和可选对照平台。BOM、原理图、PCB 和声学结构均未冻结。
- 当前不考虑 ESP32-P4；若后续实测出现明确的算力或外设瓶颈，再重新讨论主控升级。

## 官方麦克风与 AEC 参考资料

- [乐鑫 ESP-SR 麦克风设计指南](https://docs.espressif.com/projects/esp-sr/zh_CN/latest/esp32s3/audio_front_end/Espressif_Microphone_Design_Guidelines.html)：麦克风灵敏度、SNR、PSRR、双麦克风间距、阵列相位差、声学密封和回声参考设计建议。
- [ESP-SR ESP32-S3 AEC 官方文档（中文版）](https://docs.espressif.com/projects/esp-sr/zh_CN/latest/esp32s3/acoustic_echo_cancellation/README.html)：SR/FD/VOIP AEC 模式、16 kHz 输入、单通道资源基准。
- [ESP-SR AEC API 头文件 esp_aec.h](https://github.com/espressif/esp-sr/blob/master/include/esp32s3/esp_aec.h)：多麦克风配置字段与数据排列说明。
- [ESP-SR AFE 输入格式](https://docs.espressif.com/projects/esp-sr/en/latest/esp32s3/audio_front_end/README.html)：MMNR 通道含义和交错输入要求。
- [Everest Semiconductor ES7210 数据手册 Rev23.0（2024-05）](https://uploadcdn.oneyac.com/attachments/files/brand_pdf/everest-semi/7E/25/ES7210L.pdf)：四通道模拟 ADC、PGA 输入阻抗和电源条件。
- [Syntiant SiSonic 模拟麦克风产品目录](https://www.syntiant.com/platform/sensors-and-microphones/mems/)：SPK01A0LR5H-1 的官方产品信息。
- [SPK01A0LR5H-1（Raptor）数据手册 Rev B-1](https://static1.squarespace.com/static/6488b0b8150a045d2d112999/t/674f627e6bc4e37ca8bbdc72/1733255808364/Raptor_SPK01A0LR5H_datasheet_Rev%2BB-1_Syntiant.pdf)：单端模拟麦克风详细规格。
- [SPK01A0LR5H-1 DigiKey 香港产品页](https://www.digikey.hk/en/products/detail/syntiant/SPK01A0LR5H-1/26812492)：经销商产品状态和供货参考。
- [敏芯微 MSM381A3729H9BPC 产品页](https://www.memsensing.com/product/176.html)：Korvo 原配参考备选。
- [MSM381A3729H9BPC 数据手册（V1.1）](https://uploadcdn.oneyac.com/attachments/files/brand_pdf/memsensing/9B/12/MEMSensing-MSM381A3729H9BPC.pdf)：Korvo 原配模拟 MEMS 麦克风规格。

## 当前知识系统需求

- 个人资料第一版只支持用户主动上传，不自动连接网盘、邮箱或扫描本地文件。
- 同时需要个人文档知识库和个人长期记忆，两者不能混为一谈。
- 长期记忆需要主动发现值得保存的信息，并在适当时候询问用户；具体询问方式后续讨论。
- 知乎知识库和知乎搜索是外部知识来源，不自动变成用户个人资料或个人事实。
- 产品需求见 [个人知识库与主动记忆需求文档](../requirements/01-personal-knowledge-and-proactive-memory.md)。

## 产品需求与架构建议的关系

requirements 目录中最新的产品需求文档优先于较早形成的架构设想。当前只确定用户体验和功能边界，暂不冻结个人知识库与长期记忆的技术栈。

## 证据等级

- **官方已确认：** 官方文档、数据手册或明确版本源码可以直接证明。
- **阶段性建议：** 根据官方接口和硬件能力推导出的推荐，尚未在小七实机验证。
- **待验证：** 目前缺少充分证据，不能当成事实或冻结设计。

## 当前关键结论

1. MOSS-Live 1.0 通过 WebSocket 提供原生实时语音交互；现有调研快照记录默认上行 16 kHz、下行 48 kHz PCM16。
2. response.audio.stop、response.interrupted、response.audio.done 与客户端播放回执承担不同职责，不能混为一谈。
3. 设备端必须独立管理麦克风采集、模型会话和扬声器播放状态。
4. ESP-SR 的全双工 AEC 应使用与实际播放链路同步的参考信号；Korvo-2 官方默认推荐的 ES8311 DAC 输出回采路径是自研板首选参考设计。
5. ESP32-S3 是当前设备主控方向；拟自研双麦克风音频 PCB，Korvo-2 V3.1 提供参考音频拓扑和布局资料。
6. 首板麦克风优先候选为 SPK01A0LR5H-1 × 2，采用底部声孔结构；Korvo 原配 MSM381A3729H9BPC × 2 保留为参考备选。乐鑫 ESP-SR 指南建议双麦克风间距 4–6.5 cm，阵列相位差不超过 10°。双麦克风、ES7210、ES8311、功放和 DAC 回采提供 AEC 设计基础，但实际效果必须在目标外壳和 0.3–1 米场景下实测。
7. 云端需要长期运行的 Voice Gateway；MVP 阶段采用模块化单体，不急于拆微服务。
8. 小智 v2.5.2 的音频实现可供组件级参考，但其整体业务架构不作为小七基础。
9. 知乎开放能力需要真实凭证和接口测试后才能确认可用范围；目前未配置凭证、未调用实际 API。
10. 个人资料主动上传，长期记忆支持主动发现与询问；技术栈尚未冻结。

## 当前不做的事情

- 不编写正式固件或云端服务代码。
- 不初始化正式工程模板。
- 不冻结最终硬件 BOM、原理图或 PCB；应先完成器件审查、原理图审查和首板验证。
- 不将小智整体工程复制为小七项目基础。
- 不在缺少实测依据时宣称 AEC、自然打断或播放同步已经达到产品要求。

## 文档更新规则

后续发现与现有结论冲突的官方文档、协议变化或实测结果时，应更新对应文档，并记录日期、资料版本、旧结论、新证据、结论变化及原因，以及对硬件或架构决策的影响。
