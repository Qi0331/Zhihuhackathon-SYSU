# 小七 ST7789 语音网关

用小七板载麦克风和喇叭测试 MOSS 对话、字幕、表情与播放打断。从团队的《小七-ST7789-网关交接包(1)》导入 Python 网关、配置脚本及原有 21 项测试。设备通过局域网 Qi PCM v1 连接本进程，本进程建立 MOSS 会话。本入口覆盖板端语音链路；DSH 工具与事件订阅见[业务网关](../README.md)，两条链路的统一会话接入仍待开发。

固件由硬件组交付，电脑端网关通过局域网连接板子。[固件源码与板型配置](https://github.com/Qi0331/Zhihuhackathon-SYSU/blob/firmware/st7789-handoff/firmware/README.md)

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

日常对话也可以使用记忆。说“我平时喜欢喝乌龙茶”，网关收到完整转写后直接保存，不打断对话询问。若这句话不想保存，可以在同一句里说“这件事别记”。说“以后都叫我小林”可以直接保存这个称呼。重启后问“我喜欢喝什么茶？”，网关会按主题查找。说法更灵活时，MOSS 可以根据语义选择查询关键词，也可以识别值得长期保存的自述。写入内容取自本轮用户原话。屏幕显示本机结果，语音复述依赖 MOSS 发起工具调用。此模式沿用现有 MOSS 会话，无需 DeepSeek Key。

网关收到当前最终转写后直接执行明确命令，即使 MOSS 没有调用工具也能写入。工具调用复用同一份结果，更正和删除需要原文匹配。查找使用关键词，最多把三条匹配项及来源、时间返回当前 MOSS 语音会话。存档位于 `%LOCALAPPDATA%\XiaoQi\memory\board.json`，仅适合单用户绑定设备。在同一 Windows 用户下使用该设备的人能操作这份存档。已经送进当前语音会话的文字会保留在该会话上下文中。

默认 `local` 使用 Qi Mem 的 ROAM 内核及本地关键词索引，每条明确记忆独立保存。选择 `-Memory deepseek` 时，脚本在本机隐藏提示输入 DeepSeek Key，ROAM 可将新事实和相关的已有事实发送给 DeepSeek 作关系判断或融合。模型名沿用上游默认 `deepseek-flash`，可在本机通过 `ROAM_LLM_MODEL` 设置账户可用的模型 ID。板端音频仍走 MOSS。个人文件检索、跨会话候选管理和 DSH 会话授权尚待单独接入。

### 新电脑准备

已有 Git、Python 3.13 的 Windows 电脑，在 ST7789 网关目录执行一次。以下命令建立独立环境，克隆上游到当前用户目录，运行时无需额外下载向量模型。

```powershell
$env:QI_MEM_ROOT = Join-Path $env:USERPROFILE 'qi-memory-core'
git clone https://github.com/Qi0331/qi-mem-system.git $env:QI_MEM_ROOT
git -C $env:QI_MEM_ROOT checkout 6dc9da670058f1c61a24ecd7c6b939d16632cbf5
py -3.13 -m venv "$env:USERPROFILE\.qi-memory-runtime"
$env:QI_MEM_PYTHON = "$env:USERPROFILE\.qi-memory-runtime\Scripts\python.exe"
& $env:QI_MEM_PYTHON -m pip install -r "$env:QI_MEM_ROOT\requirements.txt" -r .\gateway\requirements.txt
.\start-gateway.ps1 -Memory local
```

新开 PowerShell 时重新设置上面的两个环境变量。如果测试包旁已有 `qi-memory-core` 和 `.qi-memory-runtime` 两个目录，脚本会自动使用。2026-12-06 用户反馈本轮板端记忆复测通过。可选 DeepSeek 云端关系分析仍待单独验证。

## 外放回声与打断

实机观察：距离约 40 厘米时，连续快读较难打断，降低喇叭音量后改善。此前 15 次成功触发的云端停止均已转发并收到设备回执。录音及打断日志均留在测试电脑。

交接固件配置启用了 ESP-SR 音频处理和设备端 AEC，但当前实物回报 `ref=-1`。板端缺少已确认的播放参考通道。原网关直接上传原始麦克风 PCM。本版为这类设备增加电脑端播放参考抵消：

- 网关保留近期实际发往板子的 24 kHz PCM，在 16 kHz 采音上搜索相关的播放片段，用短滤波器估计回声。独立样本也显示回声减弱时才从上行信号中减去预测部分。
- 搜不到匹配、参考过期或独立语音占主导时透传。保留帧长、采样率、下行音量和原有停止/播放回执协议。
- 默认 `auto` 仅在设备握手明确上报 `aec=false` 时启用；`off` 可直接回到原始上行。离线匹配不能覆盖所有房间混响、声学失真和延迟。实际收益以同板对照为准。

## 本机启动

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
