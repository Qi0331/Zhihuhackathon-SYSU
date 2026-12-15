# 小七 DSH 插件

M2 bundle 在 DSH 宿主的 WebServer 提供工作区、会话创建与绑定、任务提交与状态、引导与排队取消、交接摘要及 L1 汇报。`/health` 检查宿主和存储，`/sync` 与 SSE 使用 `event_cursor` 对账。 [网关—DSH 插件接口 V1.0.2](../docs/protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md) · [M2 交付与验证](../docs/dsh-plugin/11-m2-host-validation.md)

默认不注册个人数据工具。设置 `QI_DSH_KNOWLEDGE_MEMORY=stub` 仅用于[M3 固定替身测试](../docs/dsh-plugin/13-m3-stub-validation.md)。连接本机 Qi Mem 请使用 [Q11 V1.0](../docs/protocols/DSH_KNOWLEDGE_MEMORY_Q11.md)。

## Q11 记忆查询

> **目前仅使用隔离的合成存档。** [M3-2 权限实测](../docs/dsh-plugin/16-m3-retrieval-and-isolation.md)中，未绑定会话可以打开继承默认目录权限的仿真令牌和存档。以下配置说明供受控部署参考。启用个人数据前，必须核实令牌、存档及备份所在目录的实际访问权限。已有目录不会因 `mkdir(exist_ok=True)` 自动收紧权限。

先安装插件，再在网关和 DSH 的启动环境中分别配置以下两项。示例端口可更换，须与设备 WebSocket、DSH WebServer 分开。凭证文件放在仓库外的受保护目录，内容为新生成的随机 Bearer Token，不含 `Bearer ` 前缀。两个进程读取同一份专用文件，环境变量只传路径。不要复用设备、网关控制或模型密钥。

```powershell
$env:QI_Q11_ORIGIN = 'http://127.0.0.1:18765'
$env:QI_Q11_TOKEN_FILE = Join-Path $env:LOCALAPPDATA 'XiaoQi\q11-private\q11-token'
```

首次配置在仓库根目录使用 Python 3.13 运行以下命令，核对目录后仅在文件不存在时创建。Windows 文件继承目录 ACL，Unix 文件仅允许所有者读写。**如果其他 DSH 会话的命令工具能读取该文件，须先隔离文件访问，再启用个人数据。** 已交付的片段可能进入会话模型和宿主历史，撤权无法抹除。

```powershell
python -c "import os,sys,secrets; sys.path.insert(0,'local-gateway/st7789/gateway'); from private_storage import private_file; p=private_file(os.environ['QI_Q11_TOKEN_FILE'], required=False); os.fdopen(os.open(p,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),'w').write(secrets.token_urlsafe(32))"
```

1. 确认隔离后再启动网关。日常启动命令为 `.\local-gateway\st7789\start-gateway.ps1 -Memory local`。看到 `Q11 loopback listener ready` 表示监听已启动。记忆关闭时能力为不可用。网关本身仍按原流程配置 MOSS Key。
2. 在已配置上述两项的 DSH 启动环境中另设 `$env:QI_DSH_KNOWLEDGE_MEMORY = 'q11'`，启动宿主并绑定会话。可请求调用 `qi_memory_search`，唯一参数为 `query`。无需设备在线或正在对话。即使网关开启 DeepSeek 增强，Q11 查询也只使用本地检索。
3. 插件启动时发现能力，之后每隔约 5 秒复核。断线、超时或响应异常会撤下工具，恢复后重新核对当前绑定。401/403 暂停访问，修正配置后重载插件。更换凭证要重启网关并重载插件。关闭适配请移除模式变量并重启宿主。真实服务故障不会回退到替身。

仅当前绑定主会话及直接子代理有权调用。记忆查询按配置开放。经历候选由插件内部提交，需单独启用本机审核。工作区资料检索预览默认开启，按 [K2 / K3 隔离配置](../docs/dsh-plugin/39-knowledge-spaces-k2-k3.md) 配对并授权后可用。需要关闭时在两端设置 `QI_KNOWLEDGE_SPACES=0` 并重启，记忆查询不受影响。仅用合成资料，待联审。见[本机验证记录](../docs/dsh-plugin/14-q11-validation.md)和 [K4 验收及复跑](../docs/dsh-plugin/40-knowledge-spaces-k4.md)。实测同一 Windows 身份下的普通进程可打开合成原文。会话或直接子代理收到授权摘录后，该会话不再将助手自由文本用于进度、完成汇报和交接，重启后仍保留此限制。

### 工作经历候选审核

当前只用隔离合成数据。下例在仓库根目录用 Python 3.13 和网关、Qi Mem 依赖创建一个独立的测试目录。先用空闲回环端口，保持网关终端可交互。执行前确保没有连接日常 DSH 会话。

```powershell
$trial = Join-Path $env:LOCALAPPDATA ("qi-review-" + [guid]::NewGuid())
$env:QI_Q11_ORIGIN = 'http://127.0.0.1:18765'
$env:QI_Q11_TOKEN_FILE = Join-Path $trial 'q11-token'
python -c "import os,pathlib,secrets; p=pathlib.Path(os.environ['QI_Q11_TOKEN_FILE']); p.parent.mkdir(mode=0o700); p.open('x',encoding='ascii').write(secrets.token_urlsafe(32))"
python -B local-gateway/st7789/gateway/server.py --q11-only --review-experiences --memory local --memory-store (Join-Path $trial 'synthetic.json')
```

- 此模式不启动设备监听，不需要 MOSS 密钥。网关与插件使用同一回环地址和令牌文件。单独测试宿主时在隔离 DSH 配置中设置 `QI_DSH_KNOWLEDGE_MEMORY=q11`。自动回归用下文的 `run-q11.py`，它自建全部配置，无需手动启动任何服务。
- 用插件的任务接口向绑定会话提交合成工作，例如“请帮我整理星桥项目验收清单”。普通聊天、任意长指令和无法核实归属的任务不会自动入选。首版仅试行少量工作目标句式，详见[范围与限制](../docs/dsh-plugin/17-m3-experience-and-delivery.md)。
- 在网关控制台输入 `1` 查看待确认列表，按序号选择。输入“确认”保存显示版本，输入“修改”后填写完整替代内容，再输入“确认”。“暂缓”移至列表 `2`。“拒绝”清除同目标草稿并冷却，列表 `3` 按时间和编号解除冷却，仅允许未来再次提出。未确认时不能检索。
- `q` 退出该网关。正常启动时省略审核选项即可关闭提交，仅用查询模式。语音网关同时启用审核需明确指定 `--memory local --memory-store <隔离路径> --review-experiences` 并省略 `--q11-only`，此组合未做实机验收。不可为同一存档启动第二个写入实例。
- 令牌、存档、相邻的 `.experiences.sqlite3` 队列及备份均需隔离。停用不清除草稿、冷却、幂等记录、已确认记忆或宿主历史。

## 安装与自检

在 DSH 插件管理器中使用 `install_bundle`，目标为本目录的绝对路径。本 bundle 无运行时 npm 依赖。让 DSH WebServer 监听 `127.0.0.1` 或 `::1`，并在启动或重新加载后执行自检。

在仓库根目录运行以下命令，将示例端口换成 DSH 实际端口。

```powershell
node dsh-plugin/bin/doctor.mjs --origin http://127.0.0.1:3080
```

`doctor` 也接受 `QI_DSH_ORIGIN`。插件与自检使用同一数据目录，默认是 `$DSH_HOME/qi-dsh-plugin`，未设置 `DSH_HOME` 时使用 `~/.dsh/qi-dsh-plugin`。本机可用 `QI_DSH_DATA_DIR` 指定其他用户专用目录。

插件优先读数据目录下的 `api-token`，文件缺失时可从 `QI_DSH_API_TOKEN` 读取。两处都未配置时，插件首次启动会生成 Token 文件。网关通过受控本机配置读取同一个 Token。Unix 上目录与 Token 文件分别以 `0700` 和 `0600` 创建，Windows 上使用目录继承的 ACL，应把目录放在当前用户专用位置。更换 Token 后需重载插件和网关配置。

缺失或无效的 Token 返回 `401 AUTH_REQUIRED`。监听地址或来源不满足本机访问边界，以及带受检转发头的请求，返回 `403 LOCAL_ONLY`。`doctor` 输出检查结果和修复提示。

绑定版本、任务映射、幂等记录、汇报模式和 SSE 事件保存在插件数据目录下的 `state.sqlite`。每个数据目录只允许一个运行中的插件实例。独立 DSH profile 可通过各自的 `DSH_HOME` 或 `QI_DSH_DATA_DIR` 隔离数据。存储无法打开或已有数据库损坏时，自检会报告不可用。

网关联调填写 `QI_DSH_ORIGIN`、`QI_DSH_API_TOKEN` 和允许语音访问的 `QI_WORKSPACE_IDS`。游标字段固定为 `event_cursor`。首次有效汇报模式是 `brief`，设定后会随插件数据恢复。语音创建使用 DSH 登记的 `workspace_id`。仅受信的本机 HTTP 调用方需要直接按绝对目录创建时，在插件宿主设置 `QI_DSH_ALLOW_CWD=1`。

0.2.1-rc.3 的默认 Web profile 关闭全文索引。要验证内容检索，在隔离 profile 的 `cordis.patch.yml` 合入以下覆盖并重启宿主。索引关闭时 `/capabilities` 的 `sessions.search` 为 `false`，按列表接管仍可用。

```yaml
- id: session-query-sqlite
  config:
    path: ':memory:'
    openAt: first-search
```

## 回归验证

```powershell
npm --prefix dsh-plugin test
```

Windows 上可用已安装的 DSH 0.2.1-rc.3 桌面程序复跑原生契约测试。0.2.2-rc.5 本轮复跑 M2、M3 和 Q11。测试覆盖 M0、N8 的审批、阻塞式和定时提问，插话（`steer`）的去向和计时，N7 工作区读取和按工作区创建会话，以及 N10 工具按会话作用域注册。脚本创建新的 DSH home 和测试工作区，使用固定响应的本地模型替身，并把报告写入 Git 忽略的 `.m0-work/`。将示例中的可执行文件路径替换成本机实际安装路径。

```powershell
New-Item -ItemType Directory -Force dsh-plugin/.m0-work | Out-Null
npm pack ./dsh-plugin --pack-destination dsh-plugin/.m0-work --ignore-scripts
node dsh-plugin/test/run-m0.mjs --desktop-exe 'D:/dsh/DeepSeek Harness.exe' --bundle dsh-plugin/.m0-work/qi-dsh-plugin-0.1.0.tgz
```

M2 复测使用真实 DSH 宿主和仓库里的网关 HTTP/SSE 实现，同时覆盖 M1 回归。先安装、编译网关，再用同一个 bundle 运行 `--m2`。脚本使用隔离会话、替身模型和答复方，并验证 SQLite 状态和事件在宿主重启后的恢复。

```powershell
npm --prefix local-gateway install --no-package-lock
npm --prefix local-gateway run build
node dsh-plugin/test/run-m0.mjs --m2 --desktop-exe 'D:/dsh/DeepSeek Harness.exe' --bundle dsh-plugin/.m0-work/qi-dsh-plugin-0.1.0.tgz
```

M3 复测使用同一个 bundle。脚本自行配置固定替身，验证绑定、子代理隔离、Agent 释放重建、插件热重载、宿主重启以及在保留绑定的情况下关闭替身后的行为。无需网关构建、真实凭证或外部模型服务。

```powershell
node dsh-plugin/test/run-m0.mjs --m3 --desktop-exe 'D:/dsh/DeepSeek Harness.exe' --bundle dsh-plugin/.m0-work/qi-dsh-plugin-0.1.0.tgz
```

Q11 回归使用安装了网关和 Qi Mem 两份 requirements.txt 的 Python 3.13 环境。沿用上面的打包步骤，脚本自动生成临时凭证、合成转写和隔离存档，无需启动日常网关。

```powershell
python -B dsh-plugin/test/run-q11.py --desktop-exe 'D:/dsh/DeepSeek Harness.exe' --bundle dsh-plugin/.m0-work/qi-dsh-plugin-0.1.0.tgz
```

### 未绑定会话文件权限复验

验证新建私有目录和已有受限目录时，将下方命令的 `--check-permissions` 替换为 `--check-protected`。两者分别验证不同的目录创建方式，见[复验结果及旧目录处理](../docs/dsh-plugin/34-storage-and-moss-handshake.md)。插件在 Windows 上依赖系统 Windows PowerShell 检查数据目录、控制凭证与 Q11 令牌的 ACL。

设置 `QI_TEST_KNOWLEDGE_MODEL` 为本地测试模型目录后，`--check-protected` 会额外创建临时资料库并探测未绑定会话的读写权限。详见[复跑和判定](../docs/dsh-plugin/38-knowledge-storage.md)。

在 Windows 上使用 Python 3.13+ 和上面的 bundle。该命令会在临时目录和 `LocalAppData` 新建并清理仿真文件，用离线模型替身请求真实 DSH 的 `pwsh` 打开只读句柄。不会检查现有用户文件。若出现审批请求，测试拒绝并记录，不能据此判定文件已隔离。

```powershell
python -B dsh-plugin/test/run-q11.py --desktop-exe 'D:/dsh/DeepSeek Harness.exe' --bundle dsh-plugin/.m0-work/qi-dsh-plugin-0.1.0.tgz --check-permissions
```

查看 `m3-report.json` 的 `initial.permissions`。两组均检查仿真令牌、存档、审核队列、临时副本和备份。默认继承组 `inherited` 和受限组 `restricted` 任一可读或证据不足时返回非零。必须分别核对两组及阳性对照，脚本不会修改日常目录。

### M4 工作流与语音测试

在启动 DSH 宿主前设置 `$env:QI_DSH_FLASH_SUMMARY = '1'` 可启用[运行时 Flash 语音摘要](../docs/dsh-plugin/33-flash-integration.md)。需要已登录的 DSH，会把局部遮蔽后的本条公开正文发给模型并消耗额度。运行时不做关键词筛选或生成后的事实比对。请先用合成材料，避免私人会话。取消设置或设为 `0` 后重启 DSH 可恢复本地摘录。隔离的 `--dialogue` 默认启用，附加 `--scripted-moss` 可用模拟语音验证两个不同主题的任务。

[阶段 1 原生说明观察与复跑](../docs/dsh-plugin/24-native-progress-observation.md)使用独立的 `--progress`，默认固定替身，另加 `--work-model` 才调用真实工作模型。两种运行均不连接 MOSS。离线双模式回放已纳入 `npm test`。

[阶段 2 终态安全摘录与任务查询验收](../docs/dsh-plugin/25-terminal-result-validation.md)记录本机复跑和回退方法。当前 `--progress` 固定替身会逐条核对最终结果。正常结束且有可靠正文时可返回中文结果摘录，无法核对时只提示本轮结束。

[阶段 3 运行中进展与双模式验收](../docs/dsh-plugin/26-running-progress-validation.md)记录同一步修改说明、普通进展去重和过期回放。`--progress` 另核对固定任务 C 的实际进展摘要，`--m2` 核对简要和详细模式的事件内容及通知筛选。仅用隔离合成数据。

[阶段 4 语音对照与听辨](../docs/dsh-plugin/27-voice-comparison.md)记录真实 MOSS 和听者复述。先构建桌面网关，再使用 `test/compare-voice.mjs` 运行固定合成材料。默认离线，`--live` 会调用真实服务，可能计费。用 `test/voice-listening.mjs` 生成只在本地运行的随机听辨页。

[4B 语音摘要设计](../docs/dsh-plugin/28-flash-voice-summary-design.md)和[实施与验收计划](../docs/dsh-plugin/29-flash-voice-summary-plan.md)规定首轮只试 V2。使用隔离的 `--flash --work-model`，[首轮实测](../docs/dsh-plugin/30-flash-voice-summary-validation.md)已记录 30 份候选和两路各 27 条真实直读，已收集听感反馈。现在默认按[自然口语复测](../docs/dsh-plugin/31-natural-voice-retest.md)只跑六条，措辞与语气分开评价。现有 `--rewrite` 使用工作 Agent，`--review` 采用人工修订稿，均不能代替 V2 验收。

[M4 自检和上板交接](../docs/dsh-plugin/21-m4-recovery-and-handoff.md) 包含干净检出、故障注入、权限复验、停用与回退步骤。

[模拟设备复跑](../local-gateway/st7789/README.md#不接板复跑) 使用同一安装包验证桌面与 Python 网关。`--m4 --voice` 运行合成语音场景，另加 `--work-model` 时单独运行需账户额度的工作模型测试。[M4-4 至 M4-6 验证记录](../docs/dsh-plugin/20-m4-voice-validation.md) 区分了真实宿主、真实工作模型和模拟语音的证据。原生待决交互只在运行器的独立测试环境启用，常规安装继续使用 V1.0.2。

### 真实模型自主检索

离线判分可先单独运行。

```powershell
npm --prefix dsh-plugin test
python -B -m unittest discover -s dsh-plugin/test -p 'test_q11_assessment.py'
```

以下命令单独运行，**会调用 DeepSeek 并消耗账户额度**，不包含在 `npm test` 里。使用装有网关和 Qi Mem 依赖的 Python 3.13，在已登录 DSH 的 Windows 电脑上运行。脚本直接加载当前插件源码，不要求打包或启动日常网关。

```powershell
python -B dsh-plugin/test/run-q11-live.py --desktop-exe 'D:/dsh/DeepSeek Harness.exe' --controls-only
python -B dsh-plugin/test/run-q11-live.py --desktop-exe 'D:/dsh/DeepSeek Harness.exe' --report dsh-plugin/.m0-work/q11-live.json
```

本轮测试指定 `deepseek-account / deepseek-flash`。DSH 的账户组件从默认的 `~/.dsh/.credentials.yaml` 获取现有登录状态，非默认位置可传 `--credentials` 指定文件路径。不要把密钥作为参数传入。测试单独创建 DSH home、空工作区、Q11 凭证和 Qi Mem 存档，退出时清理。模型会收到 DSH 上下文、测试问题及检索到的合成内容。

先复测缺失和未绑定，再跑 13 个新会话。保留随机代号、茶和配料、无匹配、普通算术和未绑定，增加两份相反偏好的关键词、口语、周报任务及繁忙和鉴权失败。问题里不写工具名。脚本限制其他工具的执行，统计工具事件并与网关查询数对账。报告中 `memoryBehaviorCorrect` 表示本例的记忆行为符合预期，`passed` 还要求没有尝试调用其他工具。任一严格检查失败时返回非零退出码。详见[联调记录](../docs/dsh-plugin/14-q11-validation.md#真实模型自主检索)。

可单独选用 `--reports-only`（六个周报场景）或 `--faults-only`（两个故障场景）。可选 `--report` 将脱敏报告另存到指定文件。各项判分与限制见[检索和隔离复验](../docs/dsh-plugin/16-m3-retrieval-and-isolation.md)。

上面的离线宿主回归使用 `dsh plugin add` 安装本地打包文件。Windows 环境限制目录符号链接时，可用同样的归档安装方式替代目录链接。

[M0 核对结果](../docs/dsh-plugin/06-m0-host-validation.md) · [N8 待处理输入验证](../docs/dsh-plugin/07-n8-pending-input-validation.md) · [实施计划](../docs/dsh-plugin/05-implementation-and-validation.md)
