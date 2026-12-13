# 历史说明：小七新硬件适配 V0.2.3

> 本文件以下内容是 2026-11-30 的旧版记录。当前工程已升级为 MOSS-Live 接入测试版 V0.1，默认启用本地 PCM 网关；当前用法、源码改动和验证范围请看 [README_MOSS.md](README_MOSS.md)。旧说明中的“尚未实现 MOSS”“保留小智协议”等描述不适用于当前 MOSS 构建。

当前用户已确认可发声的接法：VCC→3V3，EN→3V3常开，DO→GPIO8，DI→GPIO10。纯 ES8311 循环测试音以及恢复正常程序后的语音配网提示均已由用户确认有声。本版移除临时测试循环，恢复正常小七程序；完整联网对话、麦克风通道与 AEC 仍需逐项验收。不能把播放通过等同于全部语音功能通过。

接线重要更正（依据厂家飞书说明书 5.2/5.3/6.3）：此模块 DI/DO 按开发板视角命名，DO 接 ESP32 的 DOUT（本工程 GPIO8），DI 接 ESP32 的 DIN（本工程 GPIO10）。此前表格将二者反接，已修正。厂家还说明部分同款 ESP32-S3 板的 5Vin 需 IN-OUT 焊盘连通才可输出 USB 5V；没有确认该供电路径时，可按厂家指引先用开发板 3V3 给模块 VCC 供电进行小音量验证，EN 也可暂接 3V3 常开，GND 必须共地。不得在上电时短接焊盘或改线。

2026-11-30 实机验证：本版已通过 COM7 烧录及校验，启动日志确认 SH1106、ES8311、ES7210 初始化并进入 Wi-Fi 扫描；用户确认 OLED 文字和图标正常。此前修复音频地址后的完整启动日志也确认 60 秒联网超时后进入配网模式、播放设备打开成功。实际联网对话、唤醒、麦克风通道及扬声器声学效果仍需配网后检查。

本工程由上传的 xiaoqi-final-source.zip 修改而来。原 CMake 工程版本为 2.2.4，原构建记录为 ESP-IDF 5.5.6；不是此前调研的 v2.5.2。保留原 Wi-Fi、唤醒词（你好小七）、按键、音量和小智协议；新板不启动灯阵、状态 LED 或灯具 MCP 工具。移除原灯阵实现、表情数据、专用测试与应用层调用，旧板型仍可用于原硬件回退。原二进制的哈希清单已移除，因为不再对应本源码。历史说明见 docs/legacy-build-notes.md，不能用作新版烧录指引。

## 硬件与接线

使用通用 ESP32-S3 16MB Flash / 8MB PSRAM 开发板、照片中的 ES7210+ES8311+NS4150B AEC CODEC AUDIO V1.1.0、七针 3.3V SPI OLED 和 4Ω/3W 扬声器。2026-11-30 用户确认 OLED 驱动为 SH1106，本版将默认配置改为 SH1106 128×64，使用项目已包含的专用 SH1106 驱动，以页寻址写入显存并处理两列偏移。此前按 SSD1309 初始化时出现亮点或乱码。SSD1309、SSD1306 和旧 ST7789 仍可在 menuconfig 中选择。

先断电接线，确认开发板实际引脚可用、音频模块 I/O 为 3.3V 逻辑且具备适合的电源。不要保留原 INMP441/MAX98357A/LED 灯阵接线。

| 音频模块 | ESP32-S3 |
|---|---|
| GND | GND |
| VCC | 3V3（当前实测接法） |
| EN | 3V3（当前保持常开，与GPIO7断开） |
| SDA | GPIO17 |
| SCL | GPIO18 |
| MCK | GPIO16 |
| BCK | GPIO9 |
| DO | GPIO8 |
| WS | GPIO4 |
| DI | GPIO10 |

本版将此前讨论的 PA_EN GPIO48 改到 GPIO7（避免板载 RGB LED），WS GPIO45 改到 GPIO4（避免启动绑带）。其他音频引脚不变。扬声器接模块 SPK 两端，不将任何扬声器端子接地；功放为差分输出。确认 1.25 mm 插头的实际系列与针序。5V 电源须具备足够余量，避免从弱 USB 端口驱动满功率扬声器；外部供电不得反灌 USB。

| 七针 OLED（SPI 模式） | ESP32-S3 |
|---|---|
| GND | GND |
| VCC | 3.3V |
| D0/SCK | GPIO12 |
| D1/MOSI | GPIO13 |
| RES/RST | GPIO15 |
| DC | GPIO14 |
| CS | GPIO11 |


OLED 无背光，GPIO21 留空；断电接线并确认模块已选择 SPI 模式。BOOT 使用 GPIO0，按压说话使用 GPIO47。当前 qi-aec-lcd 固件通过 GPIO1、GPIO2 接旋转编码器调节音量。

## 编译烧录

使用 ESP-IDF 5.5.6（原项目记录版本）。在已安装 ESP-IDF 的终端打开本工程根目录。保留已提供的 sdkconfig，不必先 set-target（已设置 esp32s3）。

```sh
idf.py menuconfig
idf.py build
idf.py -p COM3 flash monitor
```

COM3 只是示例，以设备管理器显示的端口为准；本次实测端口为 COM7。menuconfig 中 Board Type 应选择 `Qi ES7210 + ES8311 + SPI display (prototype)`，屏幕选项 `Qi SPI display controller` 选择 `SH1106 128x64 SPI OLED (confirmed hardware)`。确认 Flash/PSRAM 与实物匹配，否则重新配置分区及 PSRAM。依赖需联网获取。本次使用 ESP-IDF 5.5.6 进行构建和串口启动验证；实际显示及声学表现需结合实物检查。

## ES7210 四通道验证与 AEC

沿用工程自带 BoxAudioCodec 的共享时钟及 TX STD/RX TDM 配置，输入输出均为 24kHz，由现有 AudioService 将采集音频同步重采样到 16kHz。实机扫描发现 ES8311 的 7 位地址为 0x18、ES7210 为 0x41。原驱动的 ES7210 默认 8 位地址 0x80 对应 7 位 0x40，导致写寄存器失败、构造断言和反复重启；本版在板级 config.h 中将 AUDIO_CODEC_ES7210_ADDR 设为 (0x41 << 1)，以符合 esp_codec_dev 接收 8 位地址的约定。修复后串口确认两个音频芯片均初始化成功，并进入 Wi-Fi 扫描及超时配网流程。其他模块可能采用不同地址、TDM 格式或 MCLK 要求，需按实物核对。

默认先采集 slot0（不是已确认的 MIC1），第二麦与参考关闭，设备端 AEC 未启用。新驱动读取四个 TDM slot，并根据映射选出 M/MM/MR/MMR。每秒输出 `TDM peaks: s0=... s1=... s2=... s3=...`，便于检查。峰值只用于初筛，不足以证明回采或通道映射；需要原理图与隔离声学实验、波形/相关性检查。初次测试使用低音量，避免自激和误打断。

1. 检查 I2C 扫描是否能发现 ADC 和 Codec，检查屏幕、按键与 Wi-Fi。
2. 逐个靠近麦克风讲话，观察四路峰值；在安静条件下以低音量播放已知测试音频，结合原理图识别参考通道。
3. 在 menuconfig 将 QI_MIC1_SLOT、QI_MIC2_SLOT、QI_REFERENCE_SLOT 设置为确认的不同槽号（0–3，-1 表示禁用可选通道）。
4. 确认参考确实来自播放路径且不削波后，开启 Use Audio Noise Reduction 与 Enable Device-Side AEC；保持 Server-Side AEC 关闭。必要时先测试 MR，再测试 MMR，验证 ESP-SR 模型支持及重采样是否接受三通道。
5. 重新编译烧录，测试播放期间插话、回声残留、双讲保真和停止播放延迟。确认后关闭 QI_AUDIO_SLOT_LOG 以减少日志。

示例映射（仅示例，不是此商品实测值）：M1=0、M2=1、R=2。禁止直接照抄为实际硬件结论。

## 本地网关范围

本次为硬件迁移版本，原工程仍使用小智的网络协议（Opus/原 WebSocket、MQTT 等）。未实现小七 V1.1 的本地 PCM 网关、MOSS-Live 事件适配、实际播放回执或 DSH 工具联调，也未证明自然语义打断可用。不能仅替换 URL 就接入 MOSS-Live。后续在硬件验证后独立增加本地网关协议与播放控制。

## 验证状态

仅进行了源文件静态检查、板型选择与 GPIO 分配检查、压缩包完整性检查。未运行 ESP-IDF 编译、烧录、音频/显示实机测试；本工程不是已验证的 BIN 固件。

## V0.2 屏幕验收

开机日志应出现 `SSD1309-compatible SPI OLED 128x64 (candidate)` 与 `Adding OLED display`。SPI 无读回，日志成功不代表屏幕已经点亮。若黑屏，先查 3.3V、GND、RES、CS、DC、SPI 模式及实际芯片规格；不要盲目修改音频驱动。OLED 采用项目原有 128x64 单色 UI，不支持全彩。旧 ST7789 仅在选择对应配置后使用 GPIO21 背光。参考同类 M154 产品资料：https://www.surenoo.com/products/20991710 （仅为型号推断依据）。
