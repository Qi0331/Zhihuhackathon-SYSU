# 02. ESP32-S3 音频与硬件选型评估

> 调研基准日期：2026-11-19；决策状态更新：2026-11-24  
> 状态：硬件路线比较资料；当前方案以 ESP32-S3 自研音频板讨论稿为准，器件与电路仍待审查

> **2026-11-24 决策更新：** 当前优先推进 **ESP32-S3 自研音频 PCB**，不再将 Korvo-2 V3.1 作为小七的首选整板或默认采购项。Korvo-2 保留为官方参考设计和可选对照平台，用于研究双麦克风、ES7210、ES8311、NS4150 及 DAC 回采 AEC 拓扑。此前将 Korvo-2 定为首选研发板的内容属于 2026-11-21 的阶段性决策，现已被本次自研板决策取代。详见 [自研音频板方案](../hardware/01-esp32-s3-custom-audio-board.md) 和 [04 Korvo-2 参考设计评估](04-korvo2-v3.1-moss-live-hardware-evaluation.md)。


## 1. 结论摘要

**当前硬件主线是 ESP32-S3 自研音频 PCB，不是直接采用 Korvo-2 整板，也不是继续以旧单麦克风硬件作为目标产品方案。**

自研板拟采用 ESP32-S3 模组、两颗匹配的模拟 MEMS 麦克风、ES7210、ES8311、NS4150 系列功放，并参考 Korvo-2 的 ES8311 DAC 输出回采 AEC 路径。现有 YD-ESP32-23 + INMP441 + MAX98357A 保留为旧硬件对照/备用平台。Korvo-2 可选购作实体对照板，但不是当前必须采购的研发主板。完整设计基线见 [ESP32-S3 自研音频板方案](../hardware/01-esp32-s3-custom-audio-board.md)。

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

若使用 AFE，输入数据按其 input_format 定义的通道顺序交错排列，官方示例使用 16 kHz、16-bit PCM。四通道示例 `MMNR` 表示两路麦克风、一个未使用通道和一路播放参考；三通道场景可用 `MMR` 表达两路麦克风和一路参考，但最终字符串必须与实际输入通道数、slot 顺序和所用 ESP-SR 版本一致。

若使用直接 AEC API，则麦克风和参考数据按 API 分别传入，多麦克风输入缓冲采用按通道分块/平面排列；不能将 AFE 的交错 `MMNR` 数据直接传给直接 AEC API。

播放参考 R 不一定必须来自额外的 ADC 回采硬件。只要设备能够准确取得送入扬声器播放链路的数字 PCM，就可以尝试软件构造参考信号。但它必须与实际播放路径进行时间对齐，不能仅把模型刚收到的音频或尚未经过音量处理的原始音频直接当作可靠参考。

### 5.1 现有硬件的软件参考路线

当前 INMP441 + MAX98357A 的音频数据流：

1. 从 MOSS 接收 48 kHz PCM。
2. 应用音量、淡入淡出等播放处理。
3. 将最终送入 I2S TX 的 PCM 送入播放队列。
4. 从同一播放数据生成参考副本，重采样为 16 kHz。
5. 使用时间戳、DMA 提交/完成信息和延迟校准维护参考环形缓冲区。
6. 麦克风以 16 kHz 采集。
7. 若使用直接 AEC API，将麦克风 M 与参考 R 按时间对齐后分别传入；多麦克风时按 API 要求使用按通道分块的缓冲布局。若改用 AFE，则再按对应版本的 input_format 交错组织，不能把 AFE 数据布局直接用于 AEC API。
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

## 6. 麦克风选型：首板优先候选 SPK01A0LR5H-1 × 2

现有 INMP441 是 I2S 数字麦克风，只保留在旧硬件上作对照。当前自研板拟采用 ES7210 模拟输入，因此新板应选择模拟输出 MEMS 麦克风，不能把 INMP441 直接接到 ES7210。

### 6.1 首板优先候选

**首板优先评估两颗同型号、同批次的 Syntiant SPK01A0LR5H-1（Raptor）。**

其数据手册 Rev B-1（2024）给出：
- 单端模拟输出、全向、底部声孔；
- 典型灵敏度 -38 dBV/Pa，范围 -39 至 -37 dBV/Pa；
- 典型 SNR 71.8 dBA；
- AOP 130 dB SPL（10% THD）；
- LFRO 17 Hz；
- 高频平坦度 +3 dB 相对 1 kHz，标称至 16 kHz；
- PSRR 77 dB；
- 2.75 V 供电时典型电流 175 µA；
- AC 耦合负载电阻不低于 7 kΩ，输出负载电容不高于 230 pF。

相比 Korvo-2 原配 MSM381A3729H9BPC（典型 SNR 65 dBA、AOP 123 dB SPL），SPK01A0 的 SNR 和 AOP 更高，且保持单端模拟输出，更适合当前以语音质量优先的自研板路线。

### 6.2 必须处理的硬件兼容问题

SPK01A0 是底部声孔，PCB 必须设计对应声孔、密封垫和外壳声道。制造商给出的建议为 PCB 声孔直径 0.6–1.0 mm、垫圈腔体直径至少 1.0 mm、外壳开孔直径 1.0–1.5 mm。Pin 2 是测试 NC 引脚，不能在其下方铺地；必须按数据手册 land pattern 设计。

SPK01A0 要求 AC 耦合后的负载阻抗不低于 7 kΩ。ES7210 Rev23.0 数据手册列出：PGA 增益 15 dB 及以上时输入阻抗约 6 kΩ，12 dB 及以下约 24 kΩ；VDDA 低于 2 V 时，麦克风应用又要求 PGA 至少 21 dB。因此首版优先评估 VDDA=3.3 V、VDDD=3.3 V，避免被迫进入 6 kΩ 输入档；但低 PGA 增益下的采集电平和系统 SNR 仍需实测。若需要高增益，需评估低噪声缓冲/前置放大器或替代麦克风，不能默认直连兼容。

### 6.3 Korvo-2 原配麦克风作为备选

Korvo-2 V3.1 官方原理图采用两颗 MSM381A3729H9BPC。该型号为顶部声孔、单端模拟输出，优点是可以最大程度复用 Korvo 的麦克风前端和布局。若 SPK01A0 底部声孔结构不适配外壳，或样品/供货/输入网络验证失败，可回退到该型号；但其典型 SNR 和 AOP 低于 SPK01A0，不能把两种型号的声学结构和外围电路直接互换。

### 6.4 双麦克风布局

乐鑫指南建议双麦克风中心间距 4–6.5 cm、连线平行于产品水平方向；同阵列使用同厂同型号，阵列内灵敏度差异小于 3 dB，相位差控制在 10° 以内。小七首板可先以 50 mm 中心间距为布局起点，再结合外壳、声孔和声学测试调整。

### 6.5 AEC 不是靠麦克风型号单独解决

双麦克风可以提供两路近端语音信号，但不能自动消除扬声器回声。AEC 必须同时具备：
- 与播放链路相关、连续稳定的参考信号；
- 参考与麦克风数据之间正确的时间关系；
- ESP-SR AEC 软件处理；
- 合理的麦克风/扬声器布局和低失真播放链路。

乐鑫 ESP-SR 为 ESP32-S3 提供全双工 AEC 模式，官方一般建议从 `AEC_MODE_FD_LOW_COST` 开始。直接 AEC API 示例目前展示的是单麦克风配置；虽然配置结构包含 `mic_num`，小七双麦克风 FD 配置仍需在选定的 ESP-SR 版本中编译和实测。AFE 文档说明其 AEC 最多支持双麦克风，四通道示例格式 `MMNR` 按通道交错排列；直接 AEC API 则按通道分块排列，两者不能混用。真实 ES7210 slot 映射必须另行核实，不能把示例格式当成硬件引脚定义。

### 6.6 ESP32-S3 资源基准与限制

乐鑫中文版 AEC 文档给出的 ESP32-S3 @ 240 MHz 单通道基准：
- FD_LOW_COST：内部 RAM 30.9 KB、PSRAM 90.0 KB、6.28 ms / 32 ms 帧、CPU 19.6%；
- FD_HIGH_PERF：内部 RAM 20.3 KB、PSRAM 126.2 KB、8.08 ms / 32 ms 帧、CPU 25.3%。

这组数据是单通道基准，不能按比例简单推算双麦克风资源。小七还要同时运行 Wi-Fi、WSS、播放和 DMA，必须实测完整负载。英文版 AEC 页面测试环境文字与中文版存在不一致，项目按 ESP32-S3 中文版数据作为参考。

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

以下路线比较用于保留技术论证过程。**当前决策不是路线 A、B 或直接购买路线 C，而是路线 D：基于 ESP32-S3 的自研音频 PCB。**

### 路线 A：旧硬件单麦克风 + 软件播放参考（历史对照路线）

组成：
- 现有 ESP32-S3-N16R8；
- 单个 INMP441；
- MAX98357A；
- 现有扬声器；
- 软件参考缓冲区与 48 kHz → 16 kHz 重采样。

用途：
- 保留已有硬件投入；
- 作为软件参考 AEC 的低成本基准；
- 用于对照硬件回采路线的实际效果。

局限：
- 单麦克风的方向性与空间噪声抑制能力有限；
- 软件参考对延迟、缓冲和 DMA 同步要求高；
- 该路线不是当前自研板目标拓扑。

### 路线 B：旧主控 + 双数字麦克风 + 软件参考（备选研究路线）

组成：
- ESP32-S3-N16R8；
- 两个匹配的数字麦克风；
- MAX98357A；
- 软件播放参考 R；
- 两路麦克风 + 一路播放参考；直接 AEC API 按通道分块排列，AFE 则按实际通道数配置交错 input_format。

优点：
- 有机会改善方向性、噪声抑制和远场拾音。

局限：
- 需要重新设计麦克风接口和声学结构；
- 两个麦克风灵敏度和相位差需要验证；
- 通道、缓冲、处理负载和调试复杂度上升；
- 双麦克风并不自动保证更好的 AEC；
- 与当前拟采用的 ES7210 模拟输入架构不同。

### 路线 C：直接采用 ESP32-S3-Korvo-2 V3.1 整板（可选对照平台）

官方开发板采用：
- 双麦克风阵列；
- ES7210 多通道音频 ADC；
- ES8311 音频 Codec；
- NS4150 3 W Class-D 功放；
- 官方设计的 AEC 回声参考采集路径。

优点：
- 官方提供完整参考电路和板级资料；
- 可作为双麦克风、硬件回采 AEC 和 MOSS 音频适配的实体对照平台；
- 能降低首轮音频硬件 bring-up 的工作量。

局限：
- 板卡尺寸、接口和布局受现成开发板约束；
- 与小七最终结构不一定匹配；
- 采购 Korvo-2 并不能替代自研板的器件、布局和声学验证。

当前定位：**参考设计和可选对照板，不是小七当前首选整板，不是必须采购项。**

### 路线 D：ESP32-S3 自研音频 PCB（当前优先方向）

拟采用：
- ESP32-S3 模组；
- 两颗匹配的模拟 MEMS 麦克风；
- ES7210 多通道音频 ADC；
- ES8311 音频 Codec / DAC；
- NS4150 系列功放；
- ES8311 DAC 输出回采作为首选 AEC 参考；
- USB-C 供电、调试接口和必要的人机交互接口。

优点：
- 音频拓扑参考 Korvo-2 的成熟设计，同时可按小七外壳、麦克风位置和接口重新布局；
- 不必将 80 × 115 mm 的开发板尺寸直接带入产品；
- 可围绕小七实际功能裁剪不需要的接口和外围。

风险与代价：
- 需要自行完成原理图审查、PCB 布局、打样、焊接和硬件 bring-up；
- 模拟麦克风前端、DAC 回采、电源噪声、射频净空和声学结构必须重新验证；
- 不能假设自研板会自动达到 Korvo-2 的音频表现。

**当前建议：先完成自研板器件与原理图审查，再决定投板；Korvo-2 实体板是否采购，作为独立的成本/进度权衡。**

## 9. 当前硬件推荐决策

| 部件 | 当前建议 | 状态 |
|---|---|---|
| 主控 | ESP32-S3 模组；N16R8 可作为候选，具体订货号待核对 | 方向已定，型号未冻结 |
| 音频 ADC | ES7210 | 推荐方向，待数据手册与电路审查 |
| 音频 Codec / DAC | ES8311 | 推荐方向，待时钟与接口审查 |
| 功放 | NS4150 系列，优先参考 Korvo-2 具体电路 | 型号/外围待核对 |
| 麦克风 | SPK01A0LR5H-1 × 2 | 首板优先候选；底部声孔和 ES7210 输入兼容性待核验 |
| AEC 参考 | ES8311 DAC 输出回采至 ES7210 额外 ADC 通道 | 首选设计方向，待电路审查和实测 |
| 扬声器 | 4 Ω / 3 W 作为第一轮测试规格 | 型号待试听 |
| 电源 | USB-C 5 V 输入及板上多路稳压 | 方案未定 |
| Korvo-2 V3.1 | 官方参考设计/可选实体对照板 | 非必需采购 |
| 旧 YD-ESP32-23 + INMP441 + MAX98357A | 保留为旧硬件对照/备用平台 | 不作为新板主线 |

具体设计、PCB 和验证要求以 [ESP32-S3 自研音频板方案](../hardware/01-esp32-s3-custom-audio-board.md) 为准。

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
- [乐鑫 ESP-SR 麦克风设计指南](https://docs.espressif.com/projects/esp-sr/zh_CN/latest/esp32s3/audio_front_end/Espressif_Microphone_Design_Guidelines.html)
- [ESP-SR ESP32-S3 AEC 官方文档（中文版）](https://docs.espressif.com/projects/esp-sr/zh_CN/latest/esp32s3/acoustic_echo_cancellation/README.html)
- [ESP-SR AEC API 头文件 esp_aec.h](https://github.com/espressif/esp-sr/blob/master/include/esp32s3/esp_aec.h)
- [Everest Semiconductor ES7210 数据手册 Rev23.0（2024-05）](https://uploadcdn.oneyac.com/attachments/files/brand_pdf/everest-semi/7E/25/ES7210L.pdf)
- [Syntiant SiSonic 模拟麦克风产品目录](https://www.syntiant.com/platform/sensors-and-microphones/mems/)
- [SPK01A0LR5H-1（Raptor）数据手册 Rev B-1](https://static1.squarespace.com/static/6488b0b8150a045d2d112999/t/674f627e6bc4e37ca8bbdc72/1733255808364/Raptor_SPK01A0LR5H_datasheet_Rev%2BB-1_Syntiant.pdf)
- [SPK01A0LR5H-1 DigiKey 香港产品页](https://www.digikey.hk/en/products/detail/syntiant/SPK01A0LR5H-1/26812492)
- [敏芯微 MSM381A3729H9BPC 产品页（Korvo 参考备选）](https://www.memsensing.com/product/176.html)
- [MSM381A3729H9BPC 数据手册（V1.1）](https://uploadcdn.oneyac.com/attachments/files/brand_pdf/memsensing/9B/12/MEMSensing-MSM381A3729H9BPC.pdf)
- [INMP441 官方数据手册](https://invensense.tdk.com/wp-content/uploads/2015/02/INMP441.pdf)
- [INMP441 TDK 产品状态](https://product.tdk.com/en/search/sw_piezo/mic/mems-mic/info?part_no=INMP441)
- [MAX98357A 官方资料](https://www.analog.com/en/products/MAX98357A.html)
- [Knowles SPH0645LM4H-B 数据手册（候选）](https://www.knowles.com/docs/default-source/model-downloads/sph0645lm4h-b-datasheet-rev-c.pdf)

## 12. 需要实测后才能冻结的事项

- 当前 INMP441 模块的真实信噪比、底噪和远场拾音距离。
- MAX98357A 输出路径的实际延迟和关断行为。
- 软件参考在 48 kHz → 16 kHz 后能否稳定对齐。
- MR 单麦克风 AEC 的双讲和不同音量表现。
- 双麦克风 + 参考的 AEC 在目标外壳中是否显著优于单麦克风 + 参考；
- SPK01A0LR5H-1 样品的灵敏度/频响/配对一致性、底部声孔结构、ES7210 的 VDDA/VDDD 电源条件、输入阻抗与 PGA 配置；
- MSM381A3729H9BPC 是否作为底部声孔方案失败后的参考备选。
- ES7210/ES8311 DAC 回采 AEC 相比旧板软件参考 AEC，在目标外壳、目标音量和 0.3–1 米场景下能否带来可测量的改善。
- 最终扬声器、腔体和麦克风开孔设计。
