> 历史版本归档：以下内容仅描述修改前的灯阵固件，新版请参阅 README_QI_NEW_HARDWARE.md。

# 小七最终版源码（25 款点阵表情）

此源码对应 `xiaoqi-25-faces-merged.bin` 最终固件。基于小智 ESP32 2.2.4，使用 ESP-IDF 5.5.6 编译通过。

## 已实现功能

- 自定义唤醒词：**你好小七**（拼音 `ni hao xiao qi`），中文 MultiNet 7 模型，阈值 20%。
- 待机、聆听、思考、说话：各 5 款，共 20 款。
- 联网 / 激活：设计稿第 1、2、3 款。
- 升级：设计稿第 3 款；故障：设计稿第 1 款。
- 进入状态时随机选择，同一组不连续重复；状态持续期间播放所选表情的小动画。
- 开机及连接阶段使用联网组；收到 STT 识别文字后显示思考表情，到回答开始时切换。思考超过 30 秒会自动解除。
- 保留原有 OLED、麦克风、喇叭和按键功能。嘴型为定时动画，不按音量同步。

## 硬件及接线

目标板：ESP32-S3 N16R8，16MB Flash、8MB Octal PSRAM；Wi-Fi 面包板版，无 ML307。
OLED：SSD1306 128×32，SDA=GPIO41，SCL=GPIO42。
麦克风：WS=GPIO4、SCK=GPIO5、DIN=GPIO6。
功放：DIN=GPIO7、BCLK=GPIO15、LRC=GPIO16。

LED：两颗 HT16K33A 驱动的 16×16 矩阵。
GPIO8 → 电平转换板 LV1 / HV1 → SDA；GPIO9 → LV2 / HV2 → SCL。
开发板 3V3 → LV；5V → HV 和矩阵 +5V；所有 GND 共地。
矩阵供电需满足其电流需求。

默认将地址较小的驱动映射为上半 8 行，另一个为下半 8 行。
如果实物显示错位或方向不符，调整 `matrix_face.h` 的 `Flush()` 行列映射。

## 编译

1. 解压整个文件夹到英文路径。
2. 打开 **ESP-IDF 5.5.6 PowerShell**；用 `idf.py --version` 确认版本。
3. `cd` 到本文件所在目录（同级可看到 `CMakeLists.txt` 和 `main`）。
4. 包内已保留最终 `sdkconfig`，可以直接执行：

```powershell
idf.py build
```

首次编译会依据 `dependencies.lock` 下载依赖，需要联网。
包内不包含 `build`、自动下载的 `managed_components` 或编译工具。

如需重新选择芯片，先执行 `idf.py set-target esp32s3`，再运行 `idf.py menuconfig`，确认：

- Xiaozhi Assistant → Board Type：Bread Compact WiFi（面包板）。
- OLED Type：SSD1306 128*32。
- Wake Word Implementation Type：Multinet model (Custom Wake Word)。
- 自定义拼音：`ni hao xiao qi`；显示文字：`你好小七`；阈值：20。
- ESP Speech Recognition：中文命令模型 `mn7_cn`。
- Flash：16MB；PSRAM：Octal。

请勿使用 Arduino IDE 或 ESP-IDF 5.4 编译；本工程的依赖配置要求 IDF 至少 5.5.2，最终构建使用 5.5.6。

## 烧录及合并固件

编译成功后，在工程根目录执行：

```powershell
idf.py flash monitor
```

需要完整烧录程序和模型资源，不能只把 `build/xiaozhi.bin` 写到 0x0。

若需生成供 Flash Download Tool 使用的单文件固件：

```powershell
cd build
python -m esptool --chip esp32s3 merge_bin -o ../xiaoqi-final-merged.bin "@flash_args"
```

生成的 `xiaoqi-final-merged.bin` 烧录地址为 **0x0**。烧录完成按 RST。

## 本次修改位置

- `main/boards/bread-compact-wifi/matrix_face.h`：点阵总线、状态分组、随机选择与刷新。
- `main/boards/bread-compact-wifi/matrix_face_patterns.h`：25 款像素数据、小动画和避免重复的选择函数。
- `main/boards/bread-compact-wifi/compact_wifi_board.cc`：初始化点阵。
- `main/application.cc`：思考状态触发与解除。
- `sdkconfig`、`sdkconfig.defaults.esp32s3`：最终硬件、模型及唤醒词配置。
- `scripts/build_default_assets.py`：Windows 下以 UTF-8 读取配置，防止自定义中文唤醒文字乱码。
- `docs/matrix-face-final-selection.json`：最终保留的 25 款设计数据。

## 验证记录

ESP-IDF 5.5.6 编译通过；25 款关键帧、2500 帧绘制及随机选择不连续重复检查通过。
已核对最终应用中的 25 款像素数据、唤醒拼音与中文文字、合并固件程序和资源位置。
本次版本尚无实机表情及唤醒效果验证记录。

`tests/test_face_patterns.cpp` 可用支持 C++17 的本机编译器单独编译运行，用于检查关键帧、动画和随机选择函数。
