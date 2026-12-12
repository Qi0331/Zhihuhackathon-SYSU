# 小七 ST7789 语音网关

用小七板载麦克风和喇叭测试 MOSS 对话、字幕、表情与播放打断。从团队的《小七-ST7789-网关交接包(1)》导入 Python 网关、配置脚本及原有 21 项测试。设备通过局域网 Qi PCM v1 连接本进程，本进程建立 MOSS 会话。本入口覆盖板端语音链路；DSH 工具与事件订阅见[业务网关](../README.md)，两条链路的统一会话接入仍待开发。

固件由硬件组交付，电脑端网关通过局域网连接板子。[固件源码与板型配置](../../firmware/README.md)

## 个人记忆

在已经配置好本地环境的测试电脑上，运行 `.\start-gateway.ps1 -Memory local`（普通语音入口继续使用 MOSS Key）。看到 `Qi Mem ready (local)` 后，让小七依次听下面几句。每句等它答完再说。

| 想做什么 | 对小七说 |
| --- | --- |
| 保存 | 我平时喜欢喝乌龙茶。 |
| 跨会话查找 | 结束对话，重新唤醒后问“我喜欢喝什么茶？”。 |
| 查看最近三条 | 你现在记住了我什么？ |
| 更正 | 把记忆“我平时喜欢喝乌龙茶”改成“我喜欢红茶”。口述时直接念内容。 |
| 删除 | 忘记，我喜欢红茶。再开启新对话，问“我喜欢喝什么茶？”。 |

看到网关窗口显示 `Qi Mem save | 已保存` 或 `已经保存过`，即可结束对话。屏幕也会显示本地回执。若窗口没有保存回执，请核对屏幕上的转写。

日常对话也可以使用记忆。说“我平时喜欢喝乌龙茶”，网关收到完整转写后直接保存，不打断对话询问。若这句话不想保存，可以在同一句里说“这件事别记”。说“以后都叫我小林”可以直接保存这个称呼。重启后问“我喜欢喝什么茶？”，网关会按主题查找。说法更灵活时，MOSS 可以根据语义选择查询关键词，也可以识别值得长期保存的自述。记忆来自本轮用户转写。屏幕显示本机结果，语音复述依赖 MOSS 发起工具调用。此模式沿用现有 MOSS 会话，无需 DeepSeek Key。

网关收到当前最终转写后直接执行明确命令，即使 MOSS 没有调用工具也能写入。工具调用复用同一份结果，更正和删除需要原文匹配。查找使用关键词，最多把三条匹配项及来源、时间返回当前 MOSS 语音会话。存档位于 `%LOCALAPPDATA%\XiaoQi\memory\board.json`，仅适合单用户绑定设备。在同一 Windows 用户下使用该设备的人能操作这份存档。已经送进当前语音会话的文字会保留在该会话上下文中。

### 选择记忆模式

| 启动参数 | 保存时 | 询问时 |
| --- | --- | --- |
| `-Memory local` | 本机规则识别偏好；遇到带标点的混合自述，仅保留能独立识别的稳定片段 | Qi Mem 关键词检索 |
| `-Memory deepseek` | 在后台用 Qi Mem 的 AtomicFactExtractor 和 SemanticCoverageReviewer 拆分、复核事实，再筛选长期信息，整轮成功后才替换本机存档 | 从本机召回候选并用 DeepSeek 按问题选取证据，最多三条交给 MOSS |

两个模式均由 MOSS-Live 处理板载麦克风音频、对话与播报，共用本机存档。启用 DeepSeek 时，网关会发送进入分析的用户转写、候选事实，关系判断和融合也可能发送已有事实。个性化查询会发送问题及最多十二条候选记录，候选可包含近期记忆。DeepSeek 收到的是文本。明确保存的事项可包含短期安排；自动记忆按长期价值筛选。同句免记在本机优先处理。

在已配置的测试电脑上运行 `.\start-gateway.ps1 -Memory deepseek`，按隐藏提示输入两个服务的 Key。模型默认 `deepseek-flash`，可用 `ROAM_LLM_MODEL` 指定账户支持的模型。提取、复核、筛选及关系判断可能分多次请求，耗时和用量需实测。云端处理在线程中执行，记忆工具的回答可能稍后返回。语音和屏幕回执分别核对，保存成功以后再测跨会话查询。

建议用测试事实验收，例如说“我以前喝咖啡，现在改喝乌龙茶，今晚想早点睡”。检查保留的事实及时间含义，重启后问“按我现在的口味点一杯”。再说一句带“别记”的偏好，复核存档。2026-12-06，测试者按板端指南启用 DeepSeek 后反馈本轮可用。另有 40 项本地自动化测试通过，模型相关用例使用真实 Qi Mem 核心和模拟模型响应。抽取准确率、实际用量和端到端延迟尚无量化数据。

### 新电脑准备

1. 在 Windows 安装 Python 3.13（64 位）。下载[正式仓库 main ZIP](https://github.com/Qi0331/Zhihuhackathon-SYSU/archive/refs/heads/main.zip)，完整解压，在 `local-gateway/st7789` 文件夹打开 PowerShell。Qi Mem 源码已包含在 [qi-mem/](qi-mem/README.md)。
2. 运行下面的命令。首次启动会在 `gateway/.venv` 创建环境并从 Python 包源安装网关和记忆依赖，包括 PyTorch，需要联网及足够的磁盘空间。按提示输入 MOSS 和 DeepSeek Key。要使用本地记忆模式，将 `deepseek` 改成 `local`，只需 MOSS Key。

```powershell
.\start-gateway.ps1 -Memory deepseek
```

3. 换电脑时，用 USB 接上小七，让两者连到同一可互访的局域网。在同一文件夹打开第二个 PowerShell，运行 `.\configure-device.ps1 -Port COM7 -GatewayIP 192.168.1.23`。请把示例串口和 IP 替换为这台电脑的实际值。网关窗口出现 `Device connected` 后即可用小七说话，已有配套固件可继续使用。

后续在同一目录运行启动命令即可。原电脑的记忆继续使用原存档，新电脑首次启动使用独立存档。已有开发环境可通过 `QI_MEM_ROOT` 和 `QI_MEM_PYTHON` 分别覆盖内核位置和预装依赖的解释器。普通部署可直接使用脚本默认值。

## 主动提醒（实验）

单用户提醒使用独立的 `%LOCALAPPDATA%\XiaoQi\reminders\reminders.db`，不写入
`board.json`，也不伪装成 DSH 事件。启动时加 `-Reminders`；MOSS 通过
`personal_reminder` 工具创建/确认/查询/取消，到期后由本地调度器主动发起
`session.commentary.append`。完整调用链、数据格式和实机验证边界见
[REMINDERS.md](REMINDERS.md)。

```powershell
.\start-gateway.ps1 -Memory local -Reminders
```

## 外放回声与打断

实机观察：距离约 40 厘米时，连续快读较难打断，降低喇叭音量后改善。此前 15 次成功触发的云端停止均已转发并收到设备回执。录音及打断日志均留在测试电脑。

交接固件配置启用了 ESP-SR 音频处理和设备端 AEC，但当前实物回报 `ref=-1`。板端缺少已确认的播放参考通道。原网关直接上传原始麦克风 PCM。本版为这类设备增加电脑端播放参考抵消：

- 网关保留近期实际发往板子的 24 kHz PCM，在 16 kHz 采音上搜索相关的播放片段，用短滤波器估计回声。独立样本也显示回声减弱时才从上行信号中减去预测部分。
- 搜不到匹配、参考过期或独立语音占主导时透传。保留帧长、采样率、下行音量和原有停止/播放回执协议。
- 默认 `auto` 仅在设备握手明确上报 `aec=false` 时启用；`off` 可直接回到原始上行。离线匹配不能覆盖所有房间混响、声学失真和延迟。实际收益以同板对照为准。

## 本机启动

### 资料、提醒与待确认记忆页面

只在当前电脑使用的页面位于 [http://127.0.0.1:8766/](http://127.0.0.1:8766/)；网关仅把此页面绑定到回环地址，不向局域网设备开放。离线预览资料与提醒：

```powershell
.\start-gateway.ps1 -Mock -Knowledge -Reminders
```

资料支持 TXT、Markdown、文本型 PDF、DOCX 的上传、原文查看、检索、替换和删除。PDF 引用显示真实页码，DOCX 显示段落；扫描 PDF、旧版 `.doc`、OCR 暂不支持。资料默认保存在 `%LOCALAPPDATA%\XiaoQi\knowledge`；可用 `-KnowledgeStore` 指定目录。知识索引默认使用本机 `D:\a-mem\models\all-MiniLM-L6-v2`；其他电脑可通过 `QI_KNOWLEDGE_MODEL` 指向可用的本地 Embedding 模型。

真实语音会话启用 `-Knowledge` 后，小七可通过 `search_personal_documents` 只读检索个人资料；仅所问问题命中的原文片段和来源会回传给 MOSS，不上传完整资料文件。资料语义改写可能检索不到，空结果不会补造引用。页面视觉与交互规则见 [DESIGN.md](gateway/pages/DESIGN.md)。

候选记忆及提取理由需使用新版治理模式：

```powershell
.\start-gateway.ps1 -Memory governed -Knowledge -Reminders
```

仅预览本机已有候选、不连接真实 MOSS 时可加 `-Mock`。模拟会话不会把测试语音识别成新候选。

治理模式默认调用本机 Ollama `qwen2.5:7b`；模型地址和名称可用 `QI_MEMORY_BASE_URL`、`QI_MEMORY_MODEL` 配置。它使用独立存档，不读取旧 `board.json`。页面中的候选可确认或拒绝；旧 `-Memory local/deepseek` 不会产生新版候选。真实 MOSS 的主动提醒播报及设备播放仍需实机验证。

Windows、Python 3.11+，在本目录运行：

```powershell
.\start-gateway.ps1 -Mock
```

脚本建立本地 Python 环境、安装依赖，首次运行生成设备令牌。确认固件支持 Qi PCM v1。若使用全新目录，请使用与板子相同的令牌，或按[设备配置脚本](configure-device.ps1)重新配对。局域网入口为 `ws://<电脑局域网IP>:8765/device`，明文链路仅供受信局域网。真实 MOSS 模式：

```powershell
.\start-gateway.ps1 -EchoControl auto
```

真实密钥在本机隐藏输入。板子连入时，`Gateway playback echo control: active` 表示软件处理已启用。结束会话时输出在有近期播放参考的采音帧中，有多少帧实际应用了抵消，无需记录声音或字幕。更换模式前用 Ctrl+C 结束旧服务。

## 40 厘米复测

1. 固定板子位置、喇叭音量、距离和口令，使用此前快读时难以打断的音量。
2. 分别以 `-EchoControl off` 和 `-EchoControl auto` 运行。每档做五次：让小七连续数数，到“三”时说一次“停一下”。记下成功次数、字幕、停止前又数了几个数字，以及无人插话时是否误停。
3. 再测安静时正常讲话、近距离插话和完整播完一轮。若开启后无改善，记录网关统计、是否出现云端停止以及设备回执。仅在确认实际电路和通道测量后设置物理 REF，交接说明中的通道峰值本身不足以确定槽位。

## 开发验证

运行过启动脚本、安装依赖后，在本目录执行：

```powershell
Push-Location gateway
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
Pop-Location
```

原有 21 项加 6 项回声回归用例，覆盖延迟回声、叠加独立近端声音、无关语音透传、过期/重置、实际 Bridge 收发路径。固定合成样本中，纯回声 RMS 下降约 34.7 dB；该数值只描述测试信号。修复后的真实 40 厘米打断率待板上复测。

连续外放的补充验证：对至少 40 ms 的采音帧，主回声抵消后再检查 24 ms 内的较晚反射，仅在独立样本上进一步降低残差时采用。会话结束日志中的 secondary path used 表示启用帧数。固定“9 ms 反射 + 插话”合成用例中，相对已知近端声音的 RMS 误差由 955 降到 161（PCM 计数）。房间实测与该合成用例分开验收。
