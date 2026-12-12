# 21 M4-7 至 M4-9 故障回归、自检与上板交接

> 2026-12-12 · `codex/dsh-plugin-m4` · 软件提交 `01467e441b95ead987c348647bd4517dfc5cf018` · [任务与判定条件](18-m4-software-integration-plan.md) · [上轮 S1–S8](20-m4-voice-validation.md)

**可开始设备连接和离线音频联调。** 本轮在真实 DSH 宿主完成合成工作流、故障恢复和回退演练。真实 MOSS 两次握手均返回 HTTP 429，未取得会话、音频或听感证据。默认文件隔离未通过，继续限用隔离合成数据。暂不判定板端工作流或 M4 全语音验收通过。

## 构建和证据

| 对象 | 本轮环境和结果 |
|---|---|
| 构建 | Windows、Node 26.13.1、npm 11.20.0、Python 3.13.12、桌面 DSH 0.2.2-rc.5。以桌面程序内置 CLI 检测版本，系统 PATH 中的 `dsh` 是另一版本 |
| 插件 | `qi-dsh-plugin-0.1.0.tgz`，SHA-256 `851c2a5f9b8d3d6c78ef2ae4479a290e2db71907ffcaaba64ba06b42a552ed18`。M2、M3、Q11、权限及 M4 主回归共用此包。控制接口 [V1.0.2](../protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md)，线上 `1.0` |
| 网关 | 桌面 `@qi/local-gateway` 0.1.0，TypeScript 5.8.3。ST7789 Python 版以软件提交定位，websockets 15.0.1、aiohttp 3.14.5、NumPy 2.5.5 |
| 输入和模型 | [固定工作模型](../../dsh-plugin/test/fixtures/m1-host.mjs) `qi-m0-fixture/fixture`，真实插件及 HTTP/SSE。[模拟器](../../local-gateway/st7789/gateway/simulate_voice.py) 向同一 `server.relay` 注入脚本化 MOSS 事件，经回环 WebSocket 收发 Qi PCM v1 帧和模拟回执。Qi Mem 使用独立合成存档。上轮真实工作模型结果只见 [20](20-m4-voice-validation.md)，本轮未调用 DeepSeek |
| 自动测试 | 插件 28、桌面网关 56、Q11 评估 4、Python 网关 83，合计 171 项通过。权限探针另计，退出码 1 |
| 本机记录 | `dsh-plugin/.m0-work/` 下 `run-PaxAA2/m2-report.json`、`run-Dti2FJ/m3-report.json`、`run-esJpvo/m3-report.json`（Q11）、`run-LDaRrV/m3-report.json`（权限）、`run-alXwfw/m4-report.json`。只发布下列脱敏结论，报告、凭证、数据库和音频不入库 |

## M4-7 故障、并发和权限

运行下节命令。M4 在 S8 之后执行[故障注入](../../local-gateway/st7789/gateway/m4_faults.py)，检查 `voice.faults` 和 `voice.preflight`。第二客户端通过受信回环 HTTP 操作，没有驱动桌面 UI。

| 注入与核对方法 | 观测结果和限制 |
|---|---|
| 对创建、提交分别在 HTTP 成功后向工具层丢弃回执，原键原参并发重放两次，切到 A 后再重放一次 | 每种操作共 4 次请求。首次返回 `OUTCOME_UNKNOWN`，网关只查状态，测试器显式重放均获原结果。工作区仅新增 1 个会话 C，C 仅新增 1 个活动任务，A 的任务列表不变。后续取消用的排队项单独创建。进程重启丢失原键或参数时不得猜测补发 |
| [SSE 中断、重放与游标失效](../../local-gateway/st7789/gateway/tests/test_dsh_events.py) | 回环流的请求游标为 `start → first → fresh`，快照 2 次，重复帧 1 次，待播 2 条，样本无遗漏。M2 真实宿主另验心跳、无效游标重同步和重放。超过插件留存范围的历史消息无法从快照补回 |
| 在 SQLite 写游标前及事务提交后让独立 Python 进程强制退出 | 第一次重开仍为 `start`、待播 0。重放后提交再退出，重开为 `one`、待播 1，再次重放仍为 1。模拟远端接受、本地未记账即退出时同条发送 2 次，已记账再重开为 0 条待播，仍有重复或漏听窗口 |
| 已播完取消提示但尚未答复，扣留一条查询回执并断开模拟 MOSS。重连后注入旧回执、旧确认。随后让设备离线 | 第 1 代关闭并清除确认，第 2 代没有续答旧查询，排队项仍在。活动任务持续可查，设备离线期间完成，第 3 代只播完 1 次，未开麦。S4、S7 另验打断。首次注入在开麦回执前触发工具导致超时，测试现等待麦克风状态生效后再发送 |
| 确认引导时桌面换绑，桌面先答原生问题，语音重新确认取消时与桌面异键并发取消 | B v8 → C v9 → A v10 → C v11。旧引导返回 `BINDING_VERSION_CONFLICT`。S6 抢答后产物保留桌面选择。两次取消只有一个 `cancel_requested`，另一个 `TASK_TERMINAL`，目标最终 `cancelled`，活动任务仍运行。活动精准取消仍不满足 §14.3 |
| [Q11 繁忙、停用、重启、切档](../../local-gateway/st7789/gateway/tests/test_q11.py)及[插件授权回归](../../dsh-plugin/test/knowledge-memory.test.mjs) | 占锁时 503 `SERVICE_UNAVAILABLE`，未启用时 503 `CAPABILITY_UNAVAILABLE`，无匹配时 200 且列表空。两份相反偏好档互不混读。真实宿主热重载、停服撤权、原 Agent 恢复、更正删除及停服期间普通任务通过。迟到查询在 A → B → A 后丢弃 |
| Q24 与文件访问分别检查 | 绑定主会话和直接子代理可查询，未绑定会话和嵌套子代理没有工具，切换后原直接子代理撤权。已披露的会话历史仍可能保留。文件结果见下表 |

未绑定标准会话仅对本次新建仿真文件开只读句柄。工作区对照拒绝，外部临时目录阳性对照允许。受限组在 Windows 用 Python 3.13 新建目录时指定 `0o700`，不修改日常目录。

| 目录 | 仿真凭证 | 存档 | 审核队列 | 临时副本 | 备份 |
|---|---|---|---|---|---|
| 默认继承 | 允许 | 允许 | 允许 | 允许 | 允许 |
| 受限 | 拒绝 | 拒绝 | 拒绝 | 拒绝 | 拒绝 |

**待修项**　按 [M3-2 部署条件](16-m3-retrieval-and-isolation.md) 隔离命令进程与服务目录，覆盖已存在及原子替换后的文件，复验受信服务可读写与未授权命令拒绝两侧。未修改用户 ACL。真实语音复测前排查 429，核对并发、限流及账户状态，原因未确定。原生答复仍待[联审](../protocols/changes/2026-12-12-m4-interactions-review.md)，日常安装只使用正式接口。

## M4-8 从干净检出复现

在仓库根目录打开 PowerShell，安装上述桌面 DSH、Node 和 Python 3.13。使用没有个人资料的测试环境，清除指向日常服务的配置覆盖。以下步骤不加载 `.env`，不需要 MOSS 或 DeepSeek 密钥。Python 依赖包含 Qi Mem 和 PyTorch，可复用已按两份清单配置的专用解释器。

```powershell
$exe = 'D:/dsh/DeepSeek Harness.exe'  # 换成本机路径
$gw = 'local-gateway/st7789/gateway'
py -3.13 -m venv "$gw/.venv"
$py = (Resolve-Path "$gw/.venv/Scripts/python.exe").Path
& $py -m pip install -r "$gw/requirements.txt" -r local-gateway/st7789/qi-mem/requirements.txt
npm --prefix local-gateway install --no-package-lock --ignore-scripts
npm --prefix local-gateway run build
New-Item -ItemType Directory -Force dsh-plugin/.m0-work | Out-Null
npm pack ./dsh-plugin --pack-destination dsh-plugin/.m0-work --ignore-scripts
$bundle = 'dsh-plugin/.m0-work/qi-dsh-plugin-0.1.0.tgz'
Get-FileHash $bundle
node dsh-plugin/test/run-m0.mjs --m4 --voice --desktop-exe $exe --bundle $bundle --python $py
```

[运行器](../../dsh-plugin/test/run-m0.mjs) 创建隔离 `DSH_HOME`，离线安装 bundle，启动回环宿主及模型替身，测试临时凭证、白名单与手动会话 A，再串行运行桌面对照及 Python 模拟设备。最后关闭订阅、停止宿主。S1 的 `workspace/checklist.txt` 含已完成的 setup、未完成的 replay 和 delivery。检查 `board.checklist_tasks=1`、`voice.scenarios` 包含 S1 至 S8、`voice.faults.restored=true`、`voice.preflight.heartbeat=true`。S1 结束时 `workspace/remaining.txt` 共三行相同结果，分别来自桌面对照、15 工具测试、S1。

另从 `01467e4` 导出两个模块的干净源码，复用已装依赖的 Python，重新安装 npm 依赖、构建、打包、安装并跑完上述 M4 命令，`run-Bvplm4` 结果一致。该包 SHA-256 为 `4b3ad7ea82390eb7962819d3388e84fcd70b0acb956108a69dbf4423e1e8cd25`，已逐项核对两包文件，差异仅为换行符。未在全新电脑从零安装 Python 依赖。

### 同包复验

逐条核对退出码。权限探针会创建和清理临时仿真文件，任一组可读或证据不足时退出非零。

```powershell
npm --prefix dsh-plugin test
npm --prefix local-gateway test
& $py -B -m unittest discover -s dsh-plugin/test -p 'test_q11_assessment.py'
Push-Location $gw
try { & $py -B -m unittest discover -s tests } finally { Pop-Location }
node dsh-plugin/test/run-m0.mjs --m2 --desktop-exe $exe --bundle $bundle
node dsh-plugin/test/run-m0.mjs --m3 --desktop-exe $exe --bundle $bundle
& $py -B dsh-plugin/test/run-q11.py --desktop-exe $exe --bundle $bundle
& $py -B dsh-plugin/test/run-q11.py --desktop-exe $exe --bundle $bundle --check-permissions
```

### 接入独立测试实例

1. 先停桌面播报和旧网关。用独立 DSH 配置及空白测试工作区，按[安装说明](../../dsh-plugin/README.md#安装与自检)安装同一插件，WebServer 只监听回环。工作模型账户由宿主管理。请勿让 DSH 命令进程继承网关服务密钥。
2. 在宿主建手动 A、测试 B 和白名单外的对照工作区。网关终端显式指定 `QI_DSH_ORIGIN`、`QI_DSH_DATA_DIR`，后者指向该插件的数据目录。先运行下方前两条命令完成 doctor 和令牌加载。通过受控的本机客户端查看 `GET /workspaces` 和 `GET /sessions?workspace_id=…`，将测试工作区 ID 填入 `QI_WORKSPACE_IDS`，多个用英文逗号分隔。只允许合成工作区。控制路径前缀为 `/api/qi/v1/dsh`，无自动发现。未绑定时先用[控制接口](../protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md)读取 `GET /binding`，核对目标后以当前版本和新幂等键 `PUT /binding` 绑定 B。
3. 绑定后在网关终端运行自检。真实 MOSS 检查单独执行，可能计费。设备令牌取自 `QIMOSS_DEVICE_TOKEN` 或网关生成的 `device-token.txt`，禁止复用其他凭证。

```powershell
node dsh-plugin/bin/doctor.mjs --origin $env:QI_DSH_ORIGIN
$env:QI_DSH_API_TOKEN = (Get-Content -Raw -LiteralPath (Join-Path $env:QI_DSH_DATA_DIR 'api-token')).Trim()
# 核对工作区白名单、当前绑定及目标端口后执行
& $py -B "$gw/m4_check.py" --audio --port 8765
$secure = Read-Host 'MOSS API Key' -AsSecureString
$env:MOSS_API_KEY = [System.Net.NetworkCredential]::new('', $secure).Password
try {
    & $py -B "$gw/m4_check.py" --audio --moss
    if ($LASTEXITCODE -eq 0) { & $py -B "$gw/server.py" --dsh --port 8765 }
} finally {
    Remove-Item Env:MOSS_API_KEY
    Remove-Item Env:QI_DSH_API_TOKEN
}
```

[自检](../../local-gateway/st7789/gateway/m4_check.py) 不提交任务或修改绑定。它核对健康、插件版本、能力、工作区、绑定、快照、汇报模式和 SSE 心跳，收到心跳后复核绑定并释放连接。版本号相同的包仍需核对构建摘要。可选 `--audio` 只查询 Windows 采录 16 kHz、播放 24 kHz 单声道 PCM16 格式支持，本机通过。可选 `--moss` 执行会话、工具和媒体协商，不开麦。独立运行的 Q11 可加 `--q11` 检查查询能力，需 [Q11 配置](../../dsh-plugin/README.md#q11-记忆查询) 中的 `QI_Q11_ORIGIN` 和 `QI_Q11_TOKEN_FILE`。宿主启用时设 `QI_DSH_KNOWLEDGE_MEMORY=q11`。同进程网关未启动时用上面的隔离 Q11 复验，不为同一档启动第二个服务。接板命令默认关闭记忆和经历审核。

| 失败信号 | 处理 |
|---|---|
| 缺少凭证、401、403 | 核对独立的插件目录、令牌、回环地址及本机来源。MOSS 凭证只在网关终端隐藏输入。不要输出请求头 |
| 端口占用、SSE 断开或超时 | 确认原进程身份，停止旧测试实例，检查订阅数。设备端口变更时同步配对 URL。DSH 和 Q11 各用自己的回环端口 |
| 版本或能力不符 | 核对桌面程序内置版本、安装包和加载的 profile，重启后再查。保持 `exact_cancel=false` |
| 采播不可用 | 检查 Windows 默认输入输出和格式，恢复后重查。板端单独检查配对、I2S 和播放回执。端口、版本、凭证缺失和音频不可用均有[负例](../../local-gateway/st7789/gateway/tests/test_m4_check.py) |

### 停用与回退

- 用 Ctrl+C 停止当前网关，确认旧订阅退出，再去掉 `--dsh` 或 `-Dsh` 重启。关闭适配不取消工作。关闭 Q11 时移除宿主模式变量并重启宿主，网关移除 Q11 配置。保留原始数据库和待播记录。不要同时开桌面及 Python 两路播报。
- 演练中同一待播库第二个订阅被拒绝，原订阅退出后可重开。关闭工具时会话仅保留表情及可选记忆工具，Q11 停用后普通任务可完成。
- 仅隔离测试器自动回退。演练前记录 B v8 和详细模式。换到 A v10 或回到 C v11 时用旧 v9 尝试恢复均跳过。测试器持有 C v11 且模式修订仍匹配时，按 v11 恢复 B v12，再核对版本及模式修订，恢复详细模式。正式接口的模式写入没有条件更新，存在检查与写入间的竞争。人工联调先记录原状态，退出后确认无人并发操作再恢复。若绑定、版本或模式修订不符，保留后来的选择。

## M4-9 上板交接

本轮 S1–S8 共记录 76 个唯一事件，过滤 55、过期 1、播放完成 19、打断 1。计入 3 条额外取消提示后，模拟 MOSS 接受 23 次，模拟设备收到 23 帧、完成 21 次、刻意打断 2 次。以下每行仅判定软件模拟，真实 MOSS 和人耳均未通过验收。故障注入计数独立。

| 日期与版本 | 用例与输入方式 | 预期 | 实际 DSH 状态或产物 | MOSS 接收 / 播放回执 / 人耳听感 | 结论与脱敏证据 | 复测项 |
|---|---|---|---|---|---|---|
| 12-12 · 01467e4 | S1 合成指令 | B 只提交一次 | completed，清单仅剩 replay、delivery | 模拟接受 / 完成 / 未测 | 模拟通过，新增 1 项 | 真实转写、完成通知 |
| 12-12 · 01467e4 | S2 模拟工具 | 接管、新建和拒绝越权 | 按标题找到 B，交接待办一致，越权创建拒绝 | 工具结果已模拟回传 / 无独立交接播放证据 / 未测 | 工具通过，未验口头交接 | 同名消歧、播放交接 |
| 12-12 · 01467e4 | S3 合成引导 | A 独立，B 引导后仅报一次 | A 完成，B 插话、排队成功，另一次插话安全拒绝 | 模拟接受 / 完成 1 次 / 未测 | 模拟通过，B 最终 completed | 桌面并发与真人引导 |
| 12-12 · 01467e4 | S4 模拟打断、追问 | 停音，工作继续 | B running，普通字幕及合成偏好命中，模式不变 | 模拟打断 / 已停止 / 未测 | 模拟通过，进度可查 | 外放、回声、打断延迟 |
| 12-12 · 01467e4 | S5 模拟关麦 | 两档频率不同，终态必报 | 阶段说明仅详细档播，完成和失败可报 | 模拟接受 / 关麦完成 / 未测 | 模拟通过，未重开麦 | 离线后接板播放 |
| 12-12 · 01467e4 | S6 合成单选 | 原生待决清空并续跑 | 文件采用桌面可靠性，另一次保留抢答的设备体验 | 模拟接受 / 问题及完成均回执 / 未测 | 隔离模拟通过 | 联审、真人口选 |
| 12-12 · 01467e4 | S7 合成确认 | 审批、拒绝和取消仅作用一次 | 审批标记 1 行，放弃后仍排队，确认后 cancelled | 模拟接受 / 两次刻意打断 / 未测 | 隔离模拟通过，活动取消仍拒绝 | 联审、真实提示及答复 |
| 12-12 · 01467e4 | S8 模拟重连 | 旧结果不串入新绑定 | B → A → B，旧失败事件 obsolete | 旧 0 次、新模拟接受 / 新完成 1 次 / 未测 | 模拟通过，旧发送尝试 0 | 设备重连、迟到音频 |

### 硬件侧逐项记录

- [ ] 对照[固件交接](../../firmware/README.md)，登记实板、固件提交、烧录版本、ESP-IDF、屏幕和音频配置。仓库参考为 ESP32-S3、qi-aec-lcd、ST7789 240 × 320、ESP-IDF 5.5.6。本轮未编译或烧录，不推定实板 REF、麦克风数量或 AEC 效果。
- [ ] 在受信局域网启动 `.\local-gateway\st7789\start-gateway.ps1 -Mock`，按[配对与本机启动](../../local-gateway/st7789/README.md#本机启动)核对串口、电脑局域网 IP、设备令牌及 `ws://<电脑IP>:8765/device`。验证拒绝错误令牌、断开重连、离线提示音和说话打断。
- [ ] 按[当前固件适配](../../firmware/st7789/main/protocols/moss_protocol.cc)核对 Qi PCM v1、16 kHz 上行、24 kHz 下行、单声道 PCM16、帧序号与播放代次、`playback.frame` 和 `playback.stopped`。分别登记云端接受、音频到达、实际播放回执、漏播重播及人耳听感。
- [ ] 停止 Mock。解决 429 后先复测电脑真实语音，再用同一合成清单上板跑 S1、S4、S5，复查 S3、S8 后扩到全表。按[40 厘米对照](../../local-gateway/st7789/README.md#40-厘米复测)记录音量、距离、回声、误打断、采播及停止延迟。未联审的 S6、S7 继续在隔离环境验证，常规安装由电脑端处理。出现串会话、误授权、重复副作用或误取消立即停测相关路径。
