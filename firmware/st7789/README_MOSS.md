# 小七 MOSS-Live 固件测试版 V0.1

工程版本 `2.2.4-qi-moss-0.1`，ESP-IDF 5.5.6。基于你已确认屏幕和扬声器可用的 V0.2.3；完整接入包中的 `README.zh-CN.md` 提供启动与配置步骤。

默认 `CONFIG_QI_MOSS_ENABLE=y`，连接电脑本地网关。原小智协议源码保留供回退，但 MOSS 构建跳过小智 OTA 激活与自动更新，不会仅靠替换原小智服务器 URL 来接入 MOSS。

## 硬件

ESP32-S3 N16R8。音频模块：ES7210+ES8311+NS4150B，3V3 供电，EN 固定 3V3，GND 共地；SDA17、SCL18、MCLK16、BCLK9、WS4、模块 DO→GPIO8、模块 DI→GPIO10。ES8311 7 位地址 0x18，ES7210 7 位地址 0x41（驱动传入 8 位地址 0x82）。扬声器接 SPK 两端。

SH1106 SPI OLED：SCK12、MOSI13、RES15、DC14、CS11、VCC3V3、GND。GPIO21 不接。旧灯阵不启用。唤醒语保留“你好小七”。

## 编译

在 ESP-IDF 5.5.6 PowerShell 中进入本目录，保留 sdkconfig 后运行 `idf.py build`。组件管理器按依赖锁定文件获取组件。默认烧录 APP 地址为 0x20000，16MB Flash，DIO/80MHz。

修改播放队列结构或从另一个目录同步源码时，使用一个新的构建目录，例如 `idf.py -B build-receipt build`。避免在编译过程中替换头文件。烧录前运行 `python scripts/check_pcm_layout.py build-receipt/esp-idf/main`，检查四个模块中的播放对象大小和回调偏移是否一致。检查依赖 ESP32-S3 工具链的 readelf 和对象文件调试信息。

如果屏幕显示说话中，音频却在首批帧后停止，应核对网关是否收到第一条有效播放回执。只发出 24 帧且未收到回执时，设备最多能播约 480 毫秒。不要用提前确认播放绕过故障。

本次开发不自动刷写设备。完整接入包提供 APP 和合并 BIN；需要保留原 Wi-Fi 配置时只写 APP，合并文件的填充区域可能覆盖 NVS。

## 网关与录放音

固件向本地网关持续上传 16 kHz/单声道/16 位 PCM，包括静音；播放期间不停止收音。网关下发 24 kHz PCM，每个局域网帧最多 20 ms。MOSS API Key 只放在电脑端。

新 `MossProtocol` 收到回复 epoch 后启用播放；收到对应 stop 后清空待播队列和 DMA 缓冲，旧 epoch 不再进入扬声器。`RealtimePcmSink` 用 DMA EOF 生成播放回执，不把网络接收或写入软件缓存当成播放完成。中途停播进度以已完成 5 ms DMA 块计，可能保守少计不到一个块；实际声学延迟仍需验证。

电脑网关必须把官方 `response.audio.context` 和下一段二进制音频配对，并把设备的 epoch/frame 回执映射成 `playback.chunk.completed`、`playback.completed`、`playback.stopped`。网关和固件必须使用同一版 Qi PCM v1 协议。

## 串口配置

UART 115200，每条命令一行，使用 LF 结束：

```text
MOSS URL ws://电脑局域网IPv4:8765/device
MOSS TOKEN 本地设备令牌
MOSS INFO
MOSS SLOTS 已确认MIC1槽 已确认MIC2槽或-1 已确认REF槽或-1
MOSS REBOOT
```

令牌为电脑网关生成的本地设备令牌，不能填 MOSS API Key。URL 和令牌写入独立 `moss` NVS 命名空间；不会删除 Wi-Fi。`MOSS INFO` 不打印令牌内容。槽号在重启后生效。

## AEC 验收边界

保留默认 MIC1=0、MIC2=-1、REF=-1；slot0 仍未被实测证明就是板上 MIC1。固件包含设备端 AEC 支持，参考缺失时 AEC 不启用。正确配置 REF 后才使用 MR/MMR，服务器端 AEC 关闭。

不能凭模块商品名称或单路峰值判定参考槽号。需要结合厂商通道定义、已知播放波形和隔离声学测试确认参考路径，再测试扬声器双讲。完整接入包含离线测试音模式和可选的处理后麦克风 WAV 录制。

当前范围为固件代码、编译和网关模拟测试；真实 MOSS 云端、麦克风、AEC 与实际打断延迟尚需设备和 API Key 联调。DSH/后台任务和摄像头不在本版实现范围。

协议依据：https://platform.moss.cn/en/docs/reference/moss-live
