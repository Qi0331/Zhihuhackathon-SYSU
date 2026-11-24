# 04. ESP32-S3-Korvo-2 V3.1 参考设计与 MOSS-Live 适配分析

> 更新日期：2026-11-24  
> 项目：小七（Qi），独立实时语音 AI 硬件系统  
> 状态：**官方参考设计分析；Korvo-2 不是当前首选整板或默认采购项**  
> 当前硬件方向：ESP32-S3 自研音频 PCB；Korvo-2 V3.1 用于参考音频拓扑、原理图、PCB 布局及可选实体对照  
> 使用场景：桌面近场 0.3–1 米；语音体验优先，兼顾设备体积

## 一、先说结论

**当前优先推进 ESP32-S3 自研音频 PCB，不直接把 Korvo-2 V3.1 作为小七的默认研发主板。**

Korvo-2 是一块包含 ESP32-S3 主控、双麦克风、ES7210 音频 ADC、ES8311 音频 Codec、NS4150 功放及 AEC 参考采集路径的完整开发板。它的价值在于提供可研究的官方音频拓扑、原理图和 PCB 布局，也可以在需要快速建立实体基准时作为可选对照板。

当前自研板拟参考 Korvo-2 的双麦克风、ES7210、ES8311、NS4150 和 DAC 输出回采路径，再按小七的外壳、接口和麦克风/扬声器位置重新设计。是否额外采购 Korvo-2 实体板尚未决定；它不是自研板设计的前置条件，也不是当前必须采购的主板。

**重要限制：** Korvo-2 的硬件基础不等于已经兼容 MOSS-Live 或实现自然打断。无论参考板还是自研板，都需要开发固件、重采样、AEC、云端 WSS、播放进度回执，并完成真实声学和系统验证。

## 二、尺寸与开发板定位

官方 V3.1 PCB 布局图标注主板外形为 **80 × 115 mm（宽 8 cm × 长 11.5 cm）**。

- 这是裸 PCB 外形尺寸，不是含扬声器、线材、支撑柱和音腔的整机尺寸。
- 开发板比常见小型 ESP32-S3 通用开发板大，因为它包含音频电路、调试与外围接口。
- 面向近场桌面产品，可以先以整块开发板验证；是否直接装入最终外壳，要根据外壳尺寸和麦克风/扬声器布局判断。

尺寸来源：[乐鑫官方 V3.1 PCB 布局图](https://dl.espressif.com/dl/schematics/PCB_ESP32-S3-Korvo-2_V3.1_20221104.pdf)。

## 三、板载部件和作用

| 部件 | 数量 | 实际作用 |
|---|---:|---|
| ESP32-S3-WROOM-1 | 1 | 主控、Wi-Fi、音频任务、播放状态机 |
| 板载麦克风 | 2 × MSM381A3729H9BPC | 模拟输出、全向、顶部声孔 MEMS；接入 ES7210 |
| ES7210 | 1 | 四通道模拟音频采集 ADC，可接入双麦克风与 AEC 回声参考 |
| ES8311 | 1 | 音频 Codec，提供单声道 DAC 等功能 |
| NS4150 | 1 | 3 W 单声道 Class-D 扬声器功放 |
| AEC 参考采集电路 | 1 组 | 将 DAC 或功放输出路径参考经 ES7210 采回 |
| 供电、USB-UART、按键、扩展接口 | 若干 | 研发时供电、烧录、调试和扩展 |

乐鑫官方原理图的 AMICx2 电路使用两颗 MSM381A3729H9BPC 模拟 MEMS 麦克风，分别接入 ES7210 的麦克风输入通道。制造商数据手册标注其典型灵敏度 -38 dBV、SNR 65 dBA、PSRR 70 dB、AOP 123 dB SPL。它是 Korvo-2 的原配参考麦克风，也是自研板可回退的低风险备选；当前自研板首板优先候选已调整为 Syntiant SPK01A0LR5H-1 × 2，主要考虑其更高的 SNR/AOP 和语音带宽指标。SPK01A0 是底部声孔，必须重新设计 PCB 声孔、密封垫和外壳声道，不能直接复制 Korvo-2 的顶部声孔布局。

乐鑫官方注明：AEC 参考有两种兼容方案——ES8311 DAC 输出或 NS4150 功放输出；**DAC 输出是默认且推荐选项**，经 ES7210 的 ADC_MIC3P/ADC_MIC3N 采集。该电路只是提供回声参考，不是“自动消回声芯片”，仍需 ESP-SR AEC 算法。

该板主控模组的实际 Flash/PSRAM 配置必须按采购实物版本核对，不应将现有 YD-ESP32-23 的 N16R8 参数直接写成 Korvo-2 的既定配置。

## 四、MOSS-Live 接入可行性

MOSS-Live 当前官方 standard 默认音频规格：

| 方向 | 格式 | 采样率 | 声道 |
|---|---|---:|---|
| 小七 → MOSS | PCM S16LE | 16 kHz | 单声道 |
| MOSS → 小七 | PCM S16LE | 48 kHz | 单声道 |

MOSS 在云端运行；Korvo-2 只负责音频采集、处理、网络通信和播放，不需要在 ESP32-S3 上运行 MOSS 大模型。

### 4.1 采样率：可设计适配，但不是无改造直连

Korvo-2 的 ES7210 与 ES8311 共用 MCLK / SCLK / LRCK 时钟线，不能按“上行硬件 16 kHz、下行硬件 48 kHz，各走各的时钟”的假设配置。

**初步工程方案：**
1. ES7210 与 ES8311 使用共同的 48 kHz 音频工作时钟。
2. ES7210 采集两路麦克风 + 一路 DAC 参考。
3. 将所有采集通道同步重采样为 16 kHz，保持通道相对时序。
4. 组织为 ESP-SR AFE 的双麦克风 + 参考输入格式（MMNR 中 N 为未用通道）。
5. ESP-SR 输出处理后的 16 kHz 单声道 PCM，再上传 MOSS。
6. MOSS 的 48 kHz 下行 PCM 通过 ES8311 → NS4150 → 外接扬声器播放。

这是有依据的技术设计，不是已完成的 Korvo-2 实机兼容测试。需要核对 ES7210 真实通道映射、时钟驱动、PCM 位宽、采样率转换质量和 CPU/内存使用情况。不能只凭“芯片支持 48 kHz”就宣称全部软件接入已完成。

### 4.2 真正全双工：具备硬件前提，软件必须配合

板上具有独立的采集 ADC 与播放 DAC 路径，可以研究同时录音和播音。必须确保：
- 麦克风 RX 在扬声器 TX 播放时不停止；
- AEC 的参考信号持续有效；
- 网络上传、下载和本地播放彼此解耦；
- 播放停止不关闭麦克风；
- DMA 和音频队列不会无限积压。

### 4.3 MOSS 的自然打断：模型决定，硬件执行

Korvo-2 **不会开箱自动拥有 MOSS-Live 的语义打断功能**。推荐的职责划分：

- ESP-SR AEC：尽量消除扬声器自身的声音。
- MOSS-Live：根据连续上行语音和交互上下文决定是否真正打断。
- 小七固件：收到服务端 response.audio.stop 后，尽快停止旧回答，清空相应旧音频队列，防止新旧音频混播。
- 播放同步器：依据实际播放状态发送 playback.chunk.completed、playback.stopped 等回执。
- 云端 Voice Gateway：保存 API Key、转发 MOSS 原生事件、管理会话和设备。

**重点区别：** 模型下发 response.audio.stop 是打断控制信号；response.interrupted 是后续终态事件；response.audio.done 是服务端音频发送结束，不等于设备已播放完成。

**当前结论：** 从板载音频硬件与官方协议角度，Korvo-2 具备实现完整链路的技术基础；但“稳定自然打断”“区分嗯/真正插话”“播放进度精确到约 20 ms”等体验指标都需要实机测量，不能当成产品能力承诺。

## 五、Korvo-2 为什么适合作为参考设计

已有 YD-ESP32-23 + INMP441 + MAX98357A 可作为旧硬件对照，但它与当前拟设计的模拟麦克风 + ES7210 + ES8311 + DAC 回采拓扑不同。Korvo-2 的价值主要在于提供一套可研究的官方板级实现：

1. 双麦克风、ADC、Codec、功放和参考回采已经集成，便于理解各模块之间的连接关系。
2. 官方提供原理图、PCB 布局和开发指导，可作为自研板设计审查的依据。
3. 可以用来建立一组实体对照数据，帮助区分算法、驱动和自研 PCB 布局造成的问题。
4. 其 80 × 115 mm 开发板尺寸和既有接口不一定符合小七最终结构，因此不能仅因音频拓扑完整就默认整板适合产品。

**当前选择自研板的原因：** 小七已经明确要围绕桌面近场场景设计自己的板卡和结构。自研板可以在参考 Korvo-2 电路的同时，按目标外壳、麦克风间距、扬声器位置和必要接口重新布局。代价是必须自行承担原理图审查、PCB bring-up 和声学验证，不能假设复制器件清单就能复制 Korvo-2 的效果。

因此，Korvo-2 是重要参考设计和可选对照平台，不是当前默认主板。

## 六、Korvo-2 实体对照板的可选采购清单

**当前不把 Korvo-2 列为必须采购项。** 如果团队认为实体对照板能显著缩短音频验证时间，再单独评估采购：

| 物品 | 数量 | 说明 |
|---|---:|---|
| ESP32-S3-Korvo-2 **V3.1** | 1 | 可选对照开发板；采购前确认 PCB 修订版和实际存储配置 |
| 4 Ω / 3 W 扬声器 | 1 | 与板卡输出匹配的测试负载，型号仍需试听 |
| 匹配的两针 2.00 mm 插头线 | 1 | 先核对板上扬声器接口规格 |
| Micro USB 数据线 | 按需 | 依官方板卡指南用于供电/调试 |
| 稳定的 5 V 电源 | 1 | 规格以官方板卡要求及实测负载为准 |

如果不采购 Korvo-2，仍可通过官方原理图和 PCB 布局文件开展自研板设计审查。采购实体板的价值是增加对照实验能力，而不是让自研板方案成立的必要条件。

扬声器“4 Ω / 3 W”仅是第一轮测试规格，不是最终定型；后续应针对语音清晰度、声压、频率响应和音腔实测选型。

## 七、自研板、Korvo-2 与最终产品的关系

**当前研发路线：** 先完成 ESP32-S3 自研音频板的器件审查、原理图和 PCB 设计，再进行首板 bring-up。自研板应重点参考 Korvo-2 的模拟音频前端、时钟、DAC 回采、功放和布局资料。

**Korvo-2 的可选作用：** 如果团队决定采购实体板，可先用它验证 ES7210/ES8311 的驱动、通道映射、DAC 回采和 ESP-SR AEC，作为自研板的对照基准；但这不是当前方案的前置步骤。

**自研板的验证责任：** 即使参考 Korvo-2 的原理图，改变麦克风型号、位置、供电、布线、功放外围和外壳音腔后，都必须重新验证 AEC、双讲、底噪、失真和目标距离拾音效果。不能把 Korvo-2 的任何实测结果直接当成自研板的验收结果。

## 八、阶段验收与风险清单

| 验证项 | 预期验收证据 |
|---|---|
| 48 kHz 同步音频采集/播放 | 双麦克风、参考通道和扬声器可以持续同时工作 |
| 16 kHz AFE 输入适配 | 所有采集通道重采样后同步，采样无异常 |
| AEC 双讲 | 小七播放时能保留 0.3–1 米用户讲话，并抑制自身回声 |
| 网络与模型接入 | 设备经云端 WSS 连续接收/上传 PCM，API Key 不落到固件 |
| 原生打断 | MOSS 发出 stop 后旧播放立即停止，用户新输入不丢失 |
| 播放回执 | 已播与未播音频不混淆，分 chunk 回执可核验 |
| 稳定性 | 长时间播放与采集并行运行，记录 CPU、RAM、抖动和丢帧 |
| 外壳 | 扬声器音腔、麦克风开孔和固定结构不会明显破坏 AEC |

尚未完成任何上述实机验收；不要在讨论中将可行性评估误写为已完成测试。

## 九、官方依据

- [Korvo-2 V3.1 官方开发板指南](https://docs.espressif.com/projects/esp-adf/en/latest/multimedia-boards/dev-boards/user-guide-esp32-s3-korvo-2.html)
- [Korvo-2 V3.1 PCB 尺寸及布局](https://dl.espressif.com/dl/schematics/PCB_ESP32-S3-Korvo-2_V3.1_20221104.pdf)
- [Korvo-2 V3.1 官方原理图](https://dl.espressif.com/dl/schematics/SCH_ESP32-S3-Korvo-2_V3.1.2_20240116.pdf)
- [ESP-IDF ESP32-S3 I2S 官方文档](https://docs.espressif.com/projects/esp-idf/en/latest/esp32s3/api-reference/peripherals/i2s.html)
- [ESP-SR AFE 官方文档](https://docs.espressif.com/projects/esp-sr/en/latest/esp32s3/audio_front_end/README.html)
- [乐鑫麦克风设计指南](https://docs.espressif.com/projects/esp-sr/zh_CN/latest/esp32s3/audio_front_end/Espressif_Microphone_Design_Guidelines.html)
- [ESP-SR ESP32-S3 AEC 官方文档](https://docs.espressif.com/projects/esp-sr/en/latest/esp32s3/acoustic_echo_cancellation/README.html)
- [敏芯微 MSM381A3729H9BPC 产品页](https://www.memsensing.com/product/176.html)
- [Syntiant SiSonic 模拟麦克风产品目录](https://www.syntiant.com/platform/sensors-and-microphones/mems/)
- [SPK01A0LR5H-1（Raptor）数据手册 Rev B-1](https://static1.squarespace.com/static/6488b0b8150a045d2d112999/t/674f627e6bc4e37ca8bbdc72/1733255808364/Raptor_SPK01A0LR5H_datasheet_Rev%2BB-1_Syntiant.pdf)
- [MSM381A3729H9BPC 数据手册（V1.1）](https://uploadcdn.oneyac.com/attachments/files/brand_pdf/memsensing/9B/12/MEMSensing-MSM381A3729H9BPC.pdf)
- [MOSS-Live 官方实时接口](https://platform.moss.cn/docs/reference/moss-live/)
- [MOSS-Live 模型能力说明](https://platform.moss.cn/docs/models/moss-live-1.0)

## 十、当前讨论结论及下一步

- **当前硬件主线**：ESP32-S3 自研音频 PCB。
- **Korvo-2 定位**：官方参考设计和可选实体对照板，不是首选整板或默认采购项。
- **自研板拟定音频拓扑**：双模拟 MEMS 麦克风 + ES7210 + ES8311 + NS4150 系列功放 + ES8311 DAC 输出回采 AEC。
- **采样率设计**：初步按 48 kHz 设备侧音频时钟采集/播放，并将麦克风与参考通道同步重采样至 16 kHz ESP-SR AEC/上行；首轮优先验证直接 AEC API，若采用 AFE 再按其 input_format 组织数据；具体配置待数据手册审查和首板验证。
- **尚未冻结**：主控模组完整订货号、麦克风最终型号（首板优先候选 SPK01A0LR5H-1 × 2，尚待样品/供货/底部声孔结构核验；Korvo 原配 MSM381A3729H9BPC × 2 为参考备选）、功放准确型号、回采外围、电源、时钟、GPIO、PCB 层叠和声学结构。
- **本阶段**：先完成器件审查和设计讨论，不修改固件或部署系统；是否采购 Korvo-2 实体板另行决定。
