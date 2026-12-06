# 小七 ST7789 固件交接

当前实测板使用 ESP32-S3、ES7210 / ES8311 和 240 × 320 ST7789 屏幕。硬件同学交付的 ESP-IDF 工程在 [st7789](st7789/)。

| 想查看的内容 | 入口 |
| --- | --- |
| 当前屏幕、芯片与板型配置 | [sdkconfig](st7789/sdkconfig) |
| 板级引脚、外设及初始化 | [qi-aec-lcd](st7789/main/boards/qi-aec-lcd/) |
| 板子与本地网关的音频协议 | [moss_protocol.cc](st7789/main/protocols/moss_protocol.cc) |
| 工程入口与许可证 | [CMakeLists.txt](st7789/CMakeLists.txt) · [LICENSE](st7789/LICENSE) |
| 电脑上的语音网关、外放打断和个人记忆 | [板端联调指南](https://github.com/Qi0331/Zhihuhackathon-SYSU/blob/feat/st7789-qi-memory/local-gateway/st7789/README.md) |

## 来源与验证

2026-12-06 从《小七-ST7789-网关交接包(1)》里的 `source/xiaoqi-color-source.zip` 导入完整的 `firmware/` 子目录，共 1,470 个文件。内层源码包 SHA-256 为 `bc16b562b62f844dc093ba04ff2702fa9379d25aed0848a45871361486125d5f`。逐文件核对了 Git 对象与原包的字节内容。保留交接版本的上游文档、各板型资源、依赖锁和许可证。

本次网关调试在电脑端实现回声处理和 Qi Mem。串口配对设置网关地址和设备令牌。当前板上测试沿用硬件同学交付的固件，未在本次导入中重新编译、烧录或回读 Flash。

## 从源码构建

在已配置 **ESP-IDF 5.5.6** 的终端进入 `firmware/st7789`，保留交接包的 `sdkconfig`，运行 `idf.py build`。当前配置选中 `CONFIG_BOARD_TYPE_QI_AEC_LCD` 和 `CONFIG_QI_DISPLAY_ST7789_240X320`。上游说明也涉及其他屏幕和历史板型，核对这块板时以随包配置为准。
