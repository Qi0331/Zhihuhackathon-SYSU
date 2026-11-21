# 02. ESP32-S3 音频与硬件选型评估

> 调研基准日期：2026-11-19  
> 状态：现有硬件已盘点；音频前端和 AEC 路线待实测

> **2026-11-21 决策更新：** 随着小七明确为 0.3–1 米近场桌面使用、优先追求语音体验，当前首选研发平台调整为 **ESP32-S3-Korvo-2 V3.1**。其板载双麦克风、ES7210 / ES8311 / NS4150 与硬件 AEC 参考路径比现有单麦克风方案更便于开展集成测试；旧方案保留为备用/对照。本文以下历史路线比较保留为调研记录，并**不代表仍坚持优先用旧板**。详细说明见 [04 Korvo-2 V3.1 调研](04-korvo2-v3.1-moss-live-hardware-evaluation.md)。


## 1. 结论摘要

**当前不建议更换 ESP32-S3 主控，也不建议立刻把全部音频模块换成 Codec 方案。**

推荐先保留现有 ESP32-S3-N16R8、INMP441、MAX98357A 和扬声器，完成一轮软件播放参考 AEC 验证。若单麦克风软件参考路线在目标音量、距离和双讲场景下达不到指标，再以 Espressif ESP32-S3-Korvo-2 V3.1 为参考，升级为双麦克风 + 独立 ADC/Codec + 硬件回采参考的音频前端。

## 2. 当前已有硬件

根据此前项目硬件记录，当前基线为：

| 部件 | 当前型号/规格 | 初步判断 |
|---|---|---|
| 开发板 | YD-ESP32-23 2022-V1.3 | 保留，先确认实物原理图与 GPIO |
| 主控模组 | ESP32-S3-N16R8 | 保留 |
| Flash | 16 MB | 当前原型足够 |
| PSRAM | 8 MB | 当前 AFE、网络和缓冲验证的合理起点 |
| 麦克风 | INMP441 数字 I2S 麦克风 | 原型保留；量产选型重新评估 |
| 功放 | MAX98357A I2S Class-D | 原型保留 |
| 扬声器 | 8 Ω、3 W | 原型保留，需实测声学效果 |
| OLED | 0.91 英寸 SSD1306，128×32 | 保留 |
| 按键 | 3 个轻触按键 | 保留 |
| LED | 16×16 点阵 | 可保留，注意独立供电和电源噪声 |

此前小智 bread-compact-wifi 参考接线记录：
- INMP441：WS GPIO4、SCK GPIO5、SD GPIO6。
- MAX98357A：DOUT GPIO7、BCLK GPIO15、LRCLK GPIO16。
- OLED：SDA GPIO41、SCL GPIO42。

这些 GPIO 是参考设计记录，不能未经实物核对就认定为 YD-ESP32-23 最终接线。需要检查原理图、排针、电源、启动绑带脚、板载 LED 和按键占用。

## 3. ESP32-S3 主控是否需要更换

ESP32-S3 具备双核 Xtensa LX7、512 KB 片上 SRAM、两个 I2S 控制器和 Wi-Fi。当前 N16R8 模组的 16 MB Flash / 8 MB PSRAM 对 MVP 的 AFE、网络和音频缓冲验证是合理起点。

MOSS-Live 的语音理解和生成在云端完成，ESP32-S3 不承担大模型推理。主要负载是：
- I2S RX/TX 与 DMA；
- ESP-SR AFE/AEC/VAD；
- 16 kHz / 48 kHz 重采样；
- PCM 队列、播放同步；
- Wi-Fi、TLS、WSS；
- OLED、按键和 LED 状态。

因此，当前没有证据表明需要仅为 MOSS-Live 更换更强主控。先测量内部 RAM 最低余量、PSRAM 使用量、任务栈水位、CPU 占用和音频丢帧。

## 4. I2S 与采样率架构

MOSS 默认：
- 麦克风上行：16 kHz、单声道、PCM16。
- 扬声器下行：48 kHz、单声道、PCM16。

ESP32-S3 有两个 I2S 控制器。建议评估：
- I2S0：INMP441 RX，16 kHz。
- I2S1：MAX98357A TX，48 kHz。

这样可以让采集和播放使用各自的采样时钟。若使用同一个 I2S 控制器的配对全双工通道，标准全双工通道会共享 BCLK/WS，不应假设它们可以分别设置 16 kHz 和 48 kHz。

ESP-IDF 文档也说明 I2S 数据传输通过 DMA 完成，DMA 完成回调可用于追踪发送进度；但 DMA 完成并不等于扬声器端的声学输出瞬间完成，仍需测量 Codec/功放延迟。

## 5. AEC：关键不是有没有 Codec，而是有没有正确的播放参考

ESP-SR AFE 的输入格式定义：
- M：麦克风通道。
- R：播放参考通道。
- N：未使用通道。

AFE 输入数据必须按通道交错排列，官方示例使用 16 kHz、16-bit PCM。

因此，AEC 输入可设计为：
- MR：一个麦克风 + 一个播放参考；
- MMR：两个麦克风 + 一个播放参考。

播放参考 R 不一定必须来自额外的 ADC 回采硬件。只要设备能够准确取得送入扬声器播放链路的数字 PCM，就可以尝试软件构造参考信号。但它必须与实际播放路径进行时间对齐，不能仅把模型刚收到的音频或尚未经过音量处理的原始音频直接当作可靠参考。

### 5.1 现有硬件的软件参考路线

当前 INMP441 + MAX98357A 的音频数据流：

1. 从 MOSS 接收 48 kHz PCM。
2. 应用音量、淡入淡出等播放处理。
3. 将最终送入 I2S TX 的 PCM 送入播放队列。
4. 从同一播放数据生成参考副本，重采样为 16 kHz。
5. 使用时间戳、DMA 提交/完成信息和延迟校准维护参考环形缓冲区。
6. 麦克风以 16 kHz 采集并转换为 AFE 所需格式。
7. 将麦克风 M 与参考 R 按时间对齐并交错，送入 ESP-SR FD AEC。
8. 将 AEC 输出的单声道 16 kHz PCM 上传 MOSS。

重要要求：
- 参考必须来自实际提交给 I2S TX 的同一份播放信号。
- 音量、重采样和静音处理应在参考分支之前或以完全一致的方式应用。
- 参考缓冲区必须记录采样时刻或播放序号。
- 不能只依赖一个没有时序信息的 FIFO。
- AEC 的参考延迟、双讲和扬声器非线性失真需要实测。
- 设备中断时清空旧播放数据，但不能停止麦克风 RX 和 AEC。

### 5.2 小智源码中的可借鉴实现

已核对小智 v2.5.2：

**bread-compact-wifi**
- config.h 默认 AUDIO_I2S_METHOD_SIMPLEX。
- 输入 16 kHz，输出 24 kHz。
- 麦克风 RX 与扬声器 TX 使用独立 I2S 通道。
- 该配置没有打开 AUDIO_INPUT_REFERENCE。
- 默认 NoAudioCodecSimplex 不提供 AEC 播放参考，因此不能直接作为小七设备端 AEC 的现成配置。

**esp32-s3-box-lite 的 BoxAudioCodecLite**
- 有 input_reference 配置。
- 使用 ref_buffer_ 缓存播放 PCM。
- Write() 将实际播放 PCM 写入参考缓存。
- Read() 读取麦克风数据，并把参考数据交错到 AFE 输入中。
- 源码注释明确说明该板没有硬件回采，因此使用播放缓冲实现回声消除。

这是现有硬件可以尝试软件参考 AEC 的直接参考。

但该实现的 CreateDuplexChannels() 断言输入采样率与输出采样率相等。MOSS 默认 16 kHz 上行、48 kHz 下行，因此不能原样移植。小七需要额外的 48 kHz → 16 kHz 参考重采样、时序队列和延迟校准。

源码：
- [小智 v2.5.2 音频架构说明](https://github.com/78/xiaozhi-esp32/blob/v2.5.2/main/audio/README.md)
- [bread-compact-wifi 配置](https://github.com/78/xiaozhi-esp32/blob/v2.5.2/main/boards/bread-compact-wifi/config.h)
- [NoAudioCodec 实现](https://github.com/78/xiaozhi-esp32/blob/v2.5.2/main/audio/codecs/no_audio_codec.cc)
- [BoxAudioCodecLite 实现](https://github.com/78/xiaozhi-esp32/blob/v2.5.2/main/boards/espressif/esp32-s3-box-lite/box_audio_codec_lite.cc)
- [AfeAudioEngine 实现](https://github.com/78/xiaozhi-esp32/blob/v2.5.2/main/audio/engines/afe_audio_engine.cc)

## 6. 当前麦克风 INMP441 是否需要换

INMP441 官方数据：
- 24-bit I2S 数字输出；
- 典型 SNR 61 dBA；
- 频率响应约 60 Hz–15 kHz；
- 官方资料定位为近场应用。

TDK 产品中心目前将 INMP441 标记为 Production (NRND)，即仍有产品资料但不推荐用于新设计。此前买到的模块是否为原厂芯片、实际批次和长期供货情况尚未验证。

建议：
- MVP：继续用现有模块，避免在算法验证前增加采购成本。
- 产品定型：重新评估在供型号、灵敏度一致性、SNR、AOP、底噪和声学安装。
- 远场需求：优先研究双麦克风阵列和麦克风间距/方向，而不是只追求单个麦克风的 SNR 数字。
- 不建议直接换成 ICS-43434：TDK 当前产品页将其标记为 EOL。

可列入候选但不能直接定型的器件：Knowles SPH0645LM4H-B 等 I2S 数字 MEMS 麦克风。必须先核对当前供货状态、模块真实性和长期可采购性，再做实测对比。

## 7. MAX98357A 与扬声器是否需要换

MAX98357A 是 I2S 数字输入 Class-D 功放：
- 支持 I2S 输入；
- 支持 16/24/32-bit 数据；
- 支持 8–96 kHz 采样率；
- 工作电压 2.5–5.5 V；
- 官方标称 5 V、4 Ω 条件下可达 3.2 W；
- SD_MODE 引脚可用于关断。

初步判断：
- 当前原型继续使用 MAX98357A。
- SD_MODE 如果能接到 ESP32 GPIO，可作为快速硬件静音/关断控制。
- 中断时可以先快速淡出或静音，再清理 DMA 和软件队列。
- 功放关断不是播放参考；MAX98357A 本身不会向 ESP32 返回扬声器实际输出。
- 8 Ω、3 W 扬声器可以先保留，实际声压、失真、腔体和音量余量要一起测试。

AEC 效果往往更受麦克风/扬声器位置、外壳共振、声学隔离和播放音量影响，不能只通过换更大功率功放解决。

## 8. 候选硬件路线比较

### 路线 A：保留现有硬件，软件构造播放参考（首选 MVP）

组成：
- ESP32-S3-N16R8；
- 单个 INMP441；
- MAX98357A；
- 现有扬声器；
- 软件参考缓冲区与 48 kHz → 16 kHz 重采样。

优点：
- 不需要立即采购新主控和音频板；
- 可快速验证 MOSS + ESP-SR AEC；
- 能直接暴露真正的时序同步问题。

缺点：
- 单麦克风远场能力有限；
- 软件参考对延迟、缓冲和 DMA 同步要求高；
- 当前 INMP441 的长期供货状态不理想。

### 路线 B：保留主控，升级为双麦克风 + 软件参考（备选）

组成：
- ESP32-S3-N16R8；
- 两个匹配的数字麦克风；
- MAX98357A；
- 软件播放参考 R；
- AFE 输入 MMR。

优点：
- 有机会改善方向性、噪声抑制和远场拾音；
- ESP-SR AFE 支持最多双麦克风处理。

缺点：
- 需要合理麦克风间距、方向和机械结构；
- 两个麦克风灵敏度和相位差需要验证；
- 通道、缓冲、处理负载和调试复杂度上升；
- 双麦克风并不自动保证更好的 AEC。

### 路线 C：参考 Espressif ESP32-S3-Korvo-2 V3.1 音频架构

官方开发板采用：
- 双麦克风阵列；
- ES7210 多通道音频 ADC；
- ES8311 音频 Codec；
- NS4150 3 W Class-D 功放；
- 官方设计的 AEC 回声参考采集路径。

Espressif 文档说明：
- ES7210 可用于麦克风阵列，也可采集 AEC 参考信号；
- AEC 参考可以取自 ES8311 DAC 输出或 PA 输出；
- 参考信号通过 ES7210 的额外 ADC 输入采集后送给 ESP32-S3。

优点：
- 官方有完整的参考电路和硬件路径；
- 适合作为 AEC 与双麦克风性能基准；
- 更接近产品化的音频前端设计。

缺点：
- 硬件成本、体积、功耗和电路复杂度更高；
- 不一定适合直接作为小七最终外观和结构；
- 需要重新设计板级驱动、供电、麦克风声学结构和引脚分配。

建议：如有预算，可把 ESP32-S3-Korvo-2 V3.1 作为独立参考测试板，而不是立即放弃现有 YD-ESP32-23。也可以只借鉴其 ES7210 + ES8311 + PA 回采的原理图和 AEC 路径。

## 9. 当前硬件推荐决策

| 部件 | 当前建议 | 是否立即更换 |
|---|---|---|
| ESP32-S3-N16R8 | 保留 | 否 |
| YD-ESP32-23 | 作为现有原型主板 | 否，先核对原理图 |
| INMP441 | 保留用于 MVP | 暂不更换；量产重新选型 |
| MAX98357A | 保留用于 MVP | 暂不更换 |
| 8 Ω / 3 W 扬声器 | 保留并做声学测试 | 暂不更换 |
| OLED / 按键 | 保留 | 否 |
| 16×16 LED 点阵 | 保留，但独立规划供电 | 暂不更换 |
| 第二个麦克风 | 作为远场方案候选 | 先测试单麦克风 |
| ES7210 / ES8311 / PA 方案 | 作为升级和对照路线 | 暂不采购整套量产方案 |

## 10. 硬件设计还必须考虑的事项

1. 麦克风与扬声器的物理距离、朝向和外壳隔离。
2. 麦克风开孔、底部声孔密封和壳体结构。
3. 功放 MUTE/SHUTDOWN 的 GPIO 控制。
4. ESP32、功放、LED 点阵供电的电源完整性。
5. 大电流 LED 与音频模拟/麦克风供电的噪声隔离。
6. 5 V 功放与 LED 的电流预算，不能只依靠开发板 USB 供电。
7. DMA 缓冲和实时任务栈优先使用适合 DMA/实时访问的内部 RAM。
8. Wi-Fi 发射、功放开关噪声和麦克风底噪的联合测试。

## 11. 官方资料

- [ESP32-S3 系列数据手册](https://documentation.espressif.com/esp32-s3_datasheet_en.pdf)
- [ESP-IDF ESP32-S3 I2S 文档](https://docs.espressif.com/projects/esp-idf/en/latest/esp32s3/api-reference/peripherals/i2s.html)
- [ESP-SR AFE 输入格式与 API](https://docs.espressif.com/projects/esp-sr/en/latest/esp32s3/audio_front_end/README.html)
- [ESP32-S3-Korvo-2 V3.1 官方硬件说明](https://docs.espressif.com/projects/esp-board-manager/en/latest/references/boards/esp32_s3_korvo_2_3.html)
- [INMP441 官方数据手册](https://invensense.tdk.com/wp-content/uploads/2015/02/INMP441.pdf)
- [INMP441 TDK 产品状态](https://product.tdk.com/en/search/sw_piezo/mic/mems-mic/info?part_no=INMP441)
- [MAX98357A 官方资料](https://www.analog.com/en/products/MAX98357A.html)
- [Knowles SPH0645LM4H-B 数据手册（候选）](https://www.knowles.com/docs/default-source/model-downloads/sph0645lm4h-b-datasheet-rev-c.pdf)

## 12. 需要实测后才能冻结的事项

- 当前 INMP441 模块的真实信噪比、底噪和远场拾音距离。
- MAX98357A 输出路径的实际延迟和关断行为。
- 软件参考在 48 kHz → 16 kHz 后能否稳定对齐。
- MR 单麦克风 AEC 的双讲和不同音量表现。
- MMR 双麦克风是否在目标外壳中显著优于 MR。
- 是否值得采用 ES7210/ES8311 硬件参考路径。
- 最终扬声器、腔体和麦克风开孔设计。
