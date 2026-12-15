# 小七 ST7789 语音网关

用小七板载麦克风和喇叭测试 MOSS 对话、字幕、表情与播放打断。从团队的《小七-ST7789-网关交接包(1)》导入 Python 网关、配置脚本及原有 21 项测试。设备通过局域网 Qi PCM v1 连接本进程，本进程建立 MOSS 会话。可选的 DSH 工具、事件订阅与主动汇报已通过模拟设备验证。

固件由硬件组交付，电脑端网关通过局域网连接板子。[固件源码与板型配置](../../firmware/README.md)

## 热点播放与回执

新版板端在 Qi PCM v1 的 hello 中可选填整数 `playback_window`（8 至 24）。数值是允许同时等待播放回执的帧数，每帧最多 20 毫秒。网关有音频就发，收到真实回执后补发。插话会清空当前回复的待发帧。回声参考保留时间随窗口增加。

缺少该字段或字段无效时默认 8 帧。测试时对照板端串口的 `audio_ms`、`gaps` 和 `gap_ms` 判断播放过程中是否断流，另测首音和打断。计数基于 5 毫秒 DMA 块，仅统计播放开始后、下一批音频到达前的空档，首包等待和结尾静音不计入。

## 私有目录与连接限流

首次使用个人记忆建议在 Windows 上使用 Python 3.13 和新的专用目录。旧目录 ACL 检查失败时应先核对权限，不会自动迁移存档。收到 MOSS 429 时网关会有限重试，等待超过预算会提示稍后再试。见[权限检查、重试和验证记录](../../docs/dsh-plugin/34-storage-and-moss-handshake.md)。

开启资料库前请阅读[存储权限与复测](../../docs/dsh-plugin/38-knowledge-storage.md)。在 Windows 使用 Python 3.13+，通过 `-KnowledgeStore` 指定尚不存在的专用目录，由网关创建。旧目录权限不安全时仅停用资料库，不会改动原权限。原生页和代理均需独立的 `QI_KNOWLEDGE_ADMIN_FILE`，配置与回退见 [K2 / K3 工作台与受控资料查询](../../docs/dsh-plugin/39-knowledge-spaces-k2-k3.md)。仅限隔离合成样例，工作区查询预览默认开启，工作区仍需授权。

## DSH 工作流工具

[M4-7 至 M4-9 完整复跑、自检与上板清单](../../docs/dsh-plugin/21-m4-recovery-and-handoff.md) 包含首次安装两份 Python 依赖的命令。启动前运行 `python -B local-gateway/st7789/gateway/m4_check.py --audio`（仓库根目录，先配置测试实例并绑定）。默认只检查本机，`--moss` 另建真实会话，可能计费。握手间歇返回 429，默认文件隔离未通过。[阶段 4](../../docs/dsh-plugin/27-voice-comparison.md)在软件网关取得了真实 MOSS 音频，模拟设备回执与听者复述单独记录，实体设备仍待验。

默认关闭。[M4-1 至 M4-3 验证记录](../../docs/dsh-plugin/19-m4-workflow-validation.md) 包含宿主矩阵、复用取舍、15 个工具和未验收项。仅使用隔离工作区与合成数据。

### 不接板复跑

在仓库根目录、装有桌面 DSH 0.2.2-rc.5 的 Windows 电脑运行。使用 Node 22.19+、已安装 [Python 网关依赖](gateway/requirements.txt) 的 Python 3.13。下例的桌面程序路径按本机安装位置调整。无需模型密钥、MOSS 账户、个人存档或日常 DSH 服务。测试自建隔离 profile、回环端口、凭证和合成工作区。

```powershell
$exe = 'D:/dsh/DeepSeek Harness.exe'
$python = (Get-Command python).Source
$bundle = 'dsh-plugin/.m0-work/qi-dsh-plugin-0.1.0.tgz'
New-Item -ItemType Directory -Force dsh-plugin/.m0-work | Out-Null
npm --prefix local-gateway install --no-package-lock
npm --prefix local-gateway run build
npm pack ./dsh-plugin --pack-destination dsh-plugin/.m0-work --ignore-scripts
node dsh-plugin/test/run-m0.mjs --m4 --voice --desktop-exe $exe --bundle $bundle --python $python
```

检查输出中的 `desktop.tasks=1`、`board.tools=15`、`board.checklist_tasks=1` 和两边的 `artifact=true`。运行目录的 `m4-report.json` 保存计数和断言结果。模拟器由脚本启动，测试确认回调仅供此隔离环境使用。不要将模拟器接到日常实例。复核原生、M2、M3 和 Q11 时沿用同一个包，见[插件回归验证](../../dsh-plugin/README.md#回归验证)。

`--voice` 追加模拟 S1–S8、故障恢复、回退和心跳自检，需要仓库内 Qi Mem 及其依赖。检查 `voice.scenarios`、`voice.reports`、`voice.simulated_speech`、`voice.faults` 和 `voice.preflight`。合成转写、PCM 及播放回执仅验证软件行为。去掉 `--voice` 可只跑桌面、工具与原生交互回归。

若要同时验证真实工作模型，单独运行下列命令。**需要本机 DSH 已登录，会消耗 DeepSeek 额度**。DSH 通过本机账户组件读取现有登录状态。模型收到隔离环境的上下文和合成验收清单。模拟用户选“设备体验”，脚本检查 `workspace/result.json`，写出 `m4-model-report.json`。本轮只验证工作模型的目标任务，语音侧仍为模拟。见 [M4-4 至 M4-6 记录](../../docs/dsh-plugin/20-m4-voice-validation.md)。

```powershell
node dsh-plugin/test/run-m0.mjs --m4 --voice --work-model --desktop-exe $exe --bundle $bundle --python $python
```

### 接板入口与停用

实际 MOSS 和板端尚待验收，会使用账户额度。先按[插件安装说明](../../dsh-plugin/README.md#安装与自检)启动隔离宿主并运行 doctor。仅通过受控的网关启动环境提供下列配置，避免 DSH 的命令工具继承服务密钥。

| 变量 | 用途 |
|---|---|
| `QI_DSH_ORIGIN` | 指定受信实例的 HTTP(S) 回环 IP 和实际端口，例如 `http://127.0.0.1:3080` |
| `QI_DSH_API_TOKEN` | 与该插件的 api-token 对应，独立于设备、MOSS、DeepSeek 和 Q11 凭证 |
| `QI_WORKSPACE_IDS` | 允许的工作区 ID，多个用英文逗号分隔。无明确工作区归属的会话不开放 |

在仓库根目录运行 `.\local-gateway\st7789\start-gateway.ps1 -Dsh`。已有合成存档的测试环境可直接用 `python -B local-gateway/st7789/gateway/server.py --dsh --memory local --memory-store <隔离存档路径>`。不要与经历审核共用终端。离线音频 `-Mock` 不执行工作流，使用上面的 `--m4` 复跑。

先询问当前绑定。创建、切换、解绑、提交、引导、取消和模式修改均需在交互终端核对目标、参数及绑定版本，30 秒内输入本次显示的随机码。非交互环境拒绝写入。结果未知先查询并核实电脑端状态，避免重复提交。活动任务取消需要到电脑处理。DSH 不可用时可继续普通对话。原生待决项在电脑处理，单选与语音确认仅用于隔离实验。

提交成功后由 MOSS 简短回应，网关不追加固定语音。进展和结果仍主动汇报，用户另起一轮追问时仍可查任务。见[Flash 接入、回退与纯软件复测](../../docs/dsh-plugin/33-flash-integration.md)。

启用 DSH 后，网关在设备离线时继续订阅 SSE。游标与待播队列默认存放在 `%LOCALAPPDATA%\XiaoQi\reports`，按地址、控制凭证和白名单隔离。请保护存储目录，勿提交数据库。连接恢复后逐条核对当前绑定再播，关闭麦克风时仍可接收输出。服务接受后本机尚未记账即崩溃可能重播。存储不可用或被占用时会提示主动汇报停用。

停用时先结束网关，去掉 `-Dsh` 或 `--dsh` 再按原命令启动。无需修改 Q11 或插件数据库。停用不会取消 DSH 任务、恢复旧绑定或重置汇报模式。请勿同时为同一实例开启两条语音播报路径。

## 个人记忆

如需让绑定的 DSH 会话查询同一份记忆，请按 [Q11 记忆查询](../../dsh-plugin/README.md#q11-记忆查询) 配置独立回环地址和专用凭证文件。未配置时不监听。Q11 的检索只在本地执行，设备 WebSocket 不提供该接口。可单独启用[工作经历候选审核](../../dsh-plugin/README.md#工作经历候选审核)，仅本机控制台可确认。[软件验收](../../docs/dsh-plugin/17-m3-experience-and-delivery.md)只用隔离合成存档，默认继承目录仍不可用于个人资料，受限目录已通过仿真复验。下文的 DeepSeek 查询增强仅适用于语音侧。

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

### 待确认记忆与 DeepSeek

`-Memory governed` 使用独立的治理存档。默认模型服务为本机 Ollama。要使用 DeepSeek，在同一个 PowerShell 窗口中运行以下命令，并按隐藏提示输入凭证。

```powershell
$env:QI_MEMORY_PROVIDER = "deepseek"
.\start-gateway.ps1 -Memory governed -Reminders
```

此模式默认使用 `deepseek-flash`，可通过 `QI_MEMORY_MODEL` 调整。进入分析的转写、原子事实和用于去重的已有确认记忆可能发送给 DeepSeek。测试请使用合成数据。普通自述需要确认后才能查到，明确要求保存的用户事实可直接入库。候选分析失败时，原始证据可能已在本机保存，不能据此认定已新增长期记忆。验收时应重新打开存档并查询测试偏好。

### 新电脑准备

1. 在 Windows 安装 Python 3.13（64 位）。下载[正式仓库 main ZIP](https://github.com/Qi0331/Zhihuhackathon-SYSU/archive/refs/heads/main.zip)，完整解压，在 `local-gateway/st7789` 文件夹打开 PowerShell。Qi Mem 源码已包含在 [qi-mem/](qi-mem/README.md)。
2. 运行下面的命令。首次启动会在 `gateway/.venv` 创建环境并从 Python 包源安装网关和记忆依赖，包括 PyTorch，需要联网及足够的磁盘空间。按提示输入 MOSS 和 DeepSeek Key。要使用本地记忆模式，将 `deepseek` 改成 `local`，只需 MOSS Key。

```powershell
.\start-gateway.ps1 -Memory deepseek
```

3. 换电脑时，用 USB 接上小七，让两者连到同一可互访的局域网。在同一文件夹打开第二个 PowerShell，运行 `.\configure-device.ps1 -Port COM7 -GatewayIP 192.168.1.23`。请把示例串口和 IP 替换为这台电脑的实际值。网关窗口出现 `Device connected` 后即可用小七说话，已有配套固件可继续使用。

后续在同一目录运行启动命令即可。原电脑的记忆继续使用原存档，新电脑首次启动使用独立存档。已有开发环境可通过 `QI_MEM_ROOT` 和 `QI_MEM_PYTHON` 分别覆盖内核位置和预装依赖的解释器。普通部署可直接使用脚本默认值。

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
