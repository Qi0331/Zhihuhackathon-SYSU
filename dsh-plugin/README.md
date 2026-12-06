# 小七 DSH 插件（`qi-dsh-plugin`）

面向 DeepSeek Harness（DSH）的本地插件组合包，按 [本地语音网关—DSH 插件接口规范 V1.0](../docs/protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md) 提供会话、任务与事件接口，以及「桌面端点击会话即主会话」的无头焦点追踪与 `/qi` 聊天控制命令。2026-12-06 已在 DSH **0.2.2-rc.5** 完成本页记录的真实业务联调；2026-12-07 的 MOSS—电脑麦克风—DSH—耳机单任务语音闭环通过，用户确认听到完成答复。全双工/AEC、断线恢复、长期运行和设备端完整联合验收仍待完成。[详细证据与边界](../docs/development/DSH_DESKTOP_INTEGRATION_2026-12-07.md)

**当前进展（2026-12-07）：**插件 73/73、网关 130/130 自动化测试通过。真实 N+1 场景已跑通“读出问题 → 用户口头选择 → 副任务继续 → 主动完成播报”。语音审批/取消确认已编码并通过自动化，尚待真实验收。

本文按完整源码仓库安装，需同时保留同级 `dsh-plugin/` 与 `local-gateway/`。插件运行在 DSH 内，负责业务接口；独立本地网关负责 MOSS、麦克风和耳机。仅启用插件不会自动开启语音。

## 安装与首次启动（macOS）

前置条件：Node.js ≥22.19.0、Python 3、已安装并可正常执行任务的 DSH Desktop、可用的 MOSS API Key。当前实测 DSH 为 0.2.2-rc.5、Node.js 为 v26.0.0；其他版本未逐一验证。以下命令在仓库根目录执行，路径换成自己的检出位置。

### 1. 安装依赖与构建

```sh
cd "/你的路径/Zhihuhackathon-SYSU"
npm --prefix dsh-plugin run build:client
npm --prefix local-gateway install
npm --prefix local-gateway run build
python3 -m venv "$HOME/.qi-audio-venv"
"$HOME/.qi-audio-venv/bin/python" -m pip install sounddevice
```

插件本身无独立 npm 依赖安装步骤；`build:client` 生成 DSH 使用的桌面探针。网关依赖需要单独安装。已有可导入 `sounddevice` 的 Python 时可复用，通过 `QI_AUDIO_PYTHON` 指定解释器绝对路径。

### 2. 配置本机凭证

以下按默认 `~/.dsh` 安装；若已设置自定义 `DSH_HOME`，须将脚本中的目录同步改为该目录下的 `qi-dsh-plugin`。生成独立 DSH Token，直接写入权限为 `600` 的本机文件；已有文件时保留原值，不打印 Token：

```sh
node --input-type=module <<'JS'
import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
const dir = join(homedir(), '.dsh', 'qi-dsh-plugin');
mkdirSync(dir, { recursive: true, mode: 0o700 });
const file = join(dir, 'token');
if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
JS

if [ ! -f local-gateway/.env ]; then
  cp local-gateway/.env.example local-gateway/.env
fi
```

在本机编辑 `local-gateway/.env`，填写 `MOSS_API_KEY`，`MOSS_MODEL` 保留示例默认值。其他配置按下表处理，不提交真实凭证。

| 配置 | 使用方式 |
| --- | --- |
| `QI_DSH_ORIGIN`、`QI_DSH_API_TOKEN`、`QI_SYNC_CURSOR_FIELD` | 使用下面的自动启动命令时可留空：脚本读取本机插件信息、Token 文件和 `latest_event_id` 游标字段，再传入网关 |
| `QI_AUDIO_PYTHON` | 可填已安装 sounddevice 的解释器路径；启动器也会探测 `~/.qi-audio-venv/bin/python` 等位置 |
| `QI_WORKSPACE_IDS` | 允许语音创建会话的 **DSH 工作区 ID**，多个用逗号分隔，不是目录路径；留空时不能语音新建会话，但可以接管已有会话 |
| `QI_GATEWAY_PROFILE` | 默认 `local`，用于隔离网关本地状态；同一 origin/profile 只启动一个网关 |

首次使用可以先在 DSH 创建副任务会话，再按下文绑定，无需配置新建会话白名单。当前语音工具不提供工作区 ID 枚举；需要语音新建会话时，先取得实际 DSH 工作区 ID 再配置。

### 3. 安装并启用插件

仍在仓库根目录执行；安装路径必须指向 `dsh-plugin`，不是仓库根目录：

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add "$PWD/dsh-plugin"
open -a "DeepSeek Harness"
npm --prefix dsh-plugin run discover -- --wait
```

在 DSH 的“插件 → qi-dsh-plugin”确认组件为“运行中”。也可在 DSH 聊天框执行 `/qi status` 查看令牌是否配置、当前绑定、开关与 SSE 在线网关数。

### 4. 启动语音网关

```sh
npm --prefix dsh-plugin run start:gateway
```

启动器默认等待 DSH 发现最多 15 秒，自动找到随机端口，并在 `local-gateway` 目录加载 `.env`。看到“DSH 快照已同步”后，在该终端输入 `talk`；看到“语音已开启”后再讲话。首次采音时需授予运行终端/Python 所需的麦克风权限。

当前音频适配器使用 sounddevice/PortAudio 默认设备：输入 16 kHz 单声道，输出 48 kHz 单声道。先在系统中选择合适的麦克风和耳机；程序不会自动指定内置麦克风或 AirPods。本轮实测的设备选择使用了临时 Python 配置，不属于仓库默认设置。

## 日常使用：主任务工作，小七处理副任务

先在 DSH 打开要交给小七的副任务会话，依次执行以下命令，固定绑定，避免你切回主任务时把小七也切过去：

```text
/qi set click-bind off
/qi set sync-view off
/qi bind
/qi mode brief
/qi status
```

确认绑定正确后即可切回主任务。上述是首次配置/接管步骤；语音会话开启后，普通副任务的提交、问题回答和结果查询可直接对话，例如：

- “小七，在当前会话只读检查项目，整理下一轮验收清单；需要我决定优先级时先问我。”
- “当前副任务有什么需要我决定的？”听完问题后直接口头选择，不用去 DSH 点选。
- “副任务现在进行到哪了？”或“把汇报模式切到详细。”
- “接管名为……的会话。”小七按真实状态汇报交接信息；摘要缺失时应明说。

本轮已验证普通单选题口头答复后 DSH 继续执行，并在完成时主动播报。审批或取消会先复述操作和权限范围，读出四位确认码；听完后说“确认＋刚才的四位码”，不同意说“拒绝”。此确认路径已通过自动化，真实语音验收尚未完成；不再使用终端 `confirm` 命令。

| 网关终端命令 | 效果 |
| --- | --- |
| `talk` | 开启麦克风和语音交互；需要持续口头回答时保持开启 |
| `end` | 关闭当前语音和麦克风，继续监听 DSH；后续事件可触发被动播报，但不会自动开麦，需要再次 `talk` 才能回答 |
| `quit` | 退出网关并关闭音频，DSH 中的工作仍继续 |

启动、开麦和收尾目前仍是本地终端操作，尚无产品级免手动唤醒入口。关闭语音不等于取消副任务。默认 `click-bind` 与 `sync-view` 均为 `on`；上面的 N+1 设置会持久保存，需要恢复默认行为时分别执行 `/qi set click-bind reset`、`/qi set sync-view reset`。`brief`/`detailed` 按重要性筛选改变汇报频率，不改变每次回复的长短。

## 修改代码后如何重新加载

更新网关 TypeScript 后先重新构建，再退出旧网关并启动新进程；启动器仅在 `dist/dsh/client.js` 不存在时自动构建，**不会检查已有 dist 是否过期**：

```sh
npm --prefix dsh-plugin run build:client
npm --prefix local-gateway run build
```

插件宿主代码变化后，在 DSH 插件详情的“包含的组件”中将小七组件停用后重新启用，确认恢复“运行中”，再执行 `npm --prefix dsh-plugin run discover`。本轮在 0.2.2-rc.5 用此方式加载过新版，宿主未重启、待决任务保留；重载期间小七接口会短暂不可用。其他宿主版本需另行核对，勿直接重启正在执行重要任务的 DSH。

## 常见问题

| 现象 | 检查项 |
| --- | --- |
| 找不到插件/端口 | DSH 是否已启动、小七组件是否运行；默认发现文件是 `~/.dsh/qi-dsh-plugin/runtime.json`，随机端口无需手填 |
| `401` 或 Token 不匹配 | 启动脚本优先读取环境变量，其次网关 `.env`，最后 Token 文件；旧 `.env` 值可能覆盖新文件。令牌须与插件一致，且与 MOSS Key 分开 |
| `talk` 后音频失败 | 用 `"$HOME/.qi-audio-venv/bin/python" -c "import sounddevice"` 检查依赖，核对麦克风权限、默认设备和采样率；设备列表可用该 Python 的 `-m sounddevice` 查看 |
| 能聊天但不能语音创建会话 | 检查 `QI_WORKSPACE_IDS` 是否包含真实 DSH 工作区 ID，或先接管已有会话 |
| 切回主任务后汇报对象变了 | 在副任务会话执行 N+1 配置，关闭 `click-bind` 和 `sync-view`，重新 `/qi bind` |
| 更新后仍是旧行为 | 重新构建网关 dist、重启网关进程，并重载 DSH 内的小七组件；只修改源码不会更新已加载模块 |

`DSH_HOME` 可改变默认发现目录；当前脚本不会自动读取任意插件 `dataDir` 或 Cordis `apiToken` 配置。若使用这些自定义设置，需确保发现位置和脚本可读取的 Token 一致。便利脚本依赖完整源码仓库；插件包的发布清单不包含这些脚本或同级网关，不能把单独安装插件包视为整套语音部署完成。

## 核心能力

2026-12-07 工作区新增[原生交互语音适配草案](../docs/protocols/DSH_VOICE_INTERACTIONS_DRAFT.md)：通过宿主 owner 事件通道读取当前绑定会话的问题和审批；HTTP 答复具备绑定校验、幂等和并发占用保护。只返回 `submitted`，不将原生 RPC 成功视为答案已采纳。新增接口尚未冻结，全语音真实验收状态以[联调记录](../docs/development/DSH_DESKTOP_INTEGRATION_2026-12-07.md)为准。

- **复用 DSH 宿主 WebServer**：注册最长前缀路由 `/api/qi/v1/dsh`，不新开独立业务端口；强制本机 socket loopback 校验与独立 `Authorization: Bearer <QI_DSH_API_TOKEN>` 鉴权。
- **V1.0 接口覆盖**：17 个 HTTP+JSON 端点 + `GET /events` SSE（15 秒心跳、`Last-Event-ID` 持久重放、超界推送 `stream.resync_required`、`GET /sync` 顶层游标字段 `latest_event_id`）。接口存在不等于真实宿主验收通过。
- **副作用请求去重**：必须提供有效 `Idempotency-Key`。当前宿主进程内，同键同内容的并发请求共享一次执行，各自回显 `X-Request-ID`；同键不同内容返回 `409 IDEMPOTENCY_CONFLICT`，已落库的响应可用于后续重试。
- **同步范围**：`GET /sync` 返回当前绑定会话全部非终态任务和最近 50 个终态任务，先对账再读取任务、汇报模式与游标。同步期间绑定持续变化时返回可重试的 `409 BINDING_VERSION_CONFLICT`。
- **以桌面端点击为准（零可见 UI）**：内置无头 Client 探针（`lib/client.js`），订阅 DSH 主视口引用 `retainedBy.mainView > 0`，实际切换绑定目标时原子递增 `binding_version` 并通知网关；语音侧调用 `PUT /binding` 或 `POST /sessions` 时亦可反向切屏。
- **精准任务追踪与安全取消**：持久化 `task_id ↔ requestId ↔ itemId ↔ turnNumber` 映射，支持排队项 `updateQueue(remove)`、已证明归属的活动轮次 `steer` / `cancel`，无法证明归属时严格返回 `409 STEER_UNSAFE` / `409 CANCEL_UNSAFE`。
- **任务恢复**：重载后以固定游标分页读取原生历史，并结合请求 ID、轮次及当前状态恢复任务；历史缺失或归属不明确时标为 `unknown`，后续查询可再次对账。原生提问返回后恢复运行状态，同时保留其他未决输入和取消意图；异步查询不得覆盖更新的实时状态，执行控制前再次核对绑定版本。
- **可调运行模式（无需前端 UI）**：支持 Cordis `.volatile()` 配置热更新和 DSH 聊天框 `/qi` 斜杠命令即时调整：
  - `/qi status`：查看接口基址、绑定会话、游标与开关状态
  - `/qi bind` / `/qi unbind`：手动绑定/解绑当前会话
  - `/qi mode brief|detailed`：切换 L1 关键进展筛选频率
  - `/qi set click-bind on|off|reset`：桌面点击即主会话
  - `/qi set sync-view on|off|reset`：语音切会话时同步切桌面画面
  - `/qi set manual-turns on|off|reset`：主会话中手动打字跑的任务是否主动播报

## 本地测试

```sh
cd dsh-plugin
npm test
```

测试使用真实插件代码、临时 SQLite 和网关客户端，但 DSH 控制器与桌面 UI 为模拟环境，HTTP/SSE 通过进程内桥接传输。本地回归不替代实际宿主安装、运行中任务取消或语音闭环验收。知识库与 Qi Mem 目前仅预留会话授权回调，尚未接入实际工具。

2026-12-06 验证记录：Node.js v26.0.0，`npm test` 完成客户端构建，插件 **47/47** 项测试通过；`local-gateway` 的 `npm test` 完成 TypeScript 编译，**55/55** 项通过。新增回归覆盖并发幂等、非终态同步、重载后的任务恢复、提问结束、绑定切换及迟到状态竞争；最新增加了自动发现 CLI 在中文路径下运行的回归。网关的一项回环端口测试首次受沙箱 `EPERM` 限制，获准重跑后通过。2026-12-07 再次执行插件 `npm test`，**47/47** 通过。真实 DSH 业务与单任务语音闭环分别记录如下，自动化测试结果不代替实机验收。

## 真实 DSH 业务联调

2026-12-06，在运行中的 DSH **0.2.2-rc.5** 上执行 `verify:workflow -- --run --controls`，**10/10 阶段通过**：宿主发现与编译后的网关模块加载、预检、并发创建去重、网关工具绑定、真实短任务及完成事件、有效 SSE 游标回放、网关工具提交与查询、排队取消及运行中引导、活动任务取消、原绑定恢复。该脚本直接使用真实网关 `client/tools/events` 编译产物访问宿主 HTTP/SSE，没有使用模拟 DSH。

从仓库根目录复现（先安装插件、配置本机 Token，并确认 DSH 已加载最新插件代码）：

```sh
# 构建本次联调使用的真实网关模块
npm --prefix local-gateway run build

# 默认即预检；读取状态，并发送必须被拒绝的无幂等键提交探针
npm --prefix dsh-plugin run verify:workflow -- --preflight

# 新建隔离会话：并发幂等、短任务、网关工具、SSE 完成及有效游标回放
npm --prefix dsh-plugin run verify:workflow -- --run

# 增加 sleep 20 测试任务，验证排队取消、运行中引导和活动取消
npm --prefix dsh-plugin run verify:workflow -- --run --controls
```

预检不创建会话或实际执行任务；探针使用无 `Idempotency-Key` 且不匹配的绑定版本，区分运行时是否加载幂等校验修复。`--run` 在 `/tmp/qi-dsh-workflow-*` 创建专用工作目录并新建会话，短任务只回复测试标识；控制阶段只要求执行有限时长的 `sleep`，不要求读取用户文件或主动联网。DSH 推理仍会使用宿主配置的模型服务与额度。

每阶段最长 55 秒，HTTP 请求最长 8 秒。清理只取消本轮已记录的任务；仅当绑定仍是本轮会话及预期版本时恢复原绑定，用户中途切换则保留用户选择。本脚本不改变汇报模式，结束时读取核对；不删除原有会话或测试会话。脱敏阶段摘要写入本轮 `/tmp/qi-dsh-workflow-*/summary.json`，输出文件路径；不输出 Token、用户摘要或历史正文。测试期间应避免手动切换桌面会话，以免触发绑定保护而中断验收。

上述脚本验证 DSH—网关业务，不包含 MOSS 或音频操作。2026-12-07 另行运行真实 `local-gateway/host/main.mjs`，使用电脑内置麦克风输入、AirPods 输出，完成一条语音任务：MOSS 握手与工具调用、DSH 任务完成、完成事件获 MOSS 确认、耳机播放及 `playback.completed` 回执均有记录，用户明确确认听到完成答复。回复存在同音转写，本次不主张精确文字匹配。

音频设备仅通过临时 Python 进程配置选择，未更改系统默认；结束后已关闭麦克风、退出网关并恢复原绑定。[详细诊断计数、验收过程与限制](../docs/development/DSH_DESKTOP_INTEGRATION_2026-12-07.md)。本轮单任务通过不覆盖全双工/AEC、语音或网络断线恢复、长期连续运行、其他 DSH 版本或硬件端完整联合验收；知识库与 Qi Mem 的 DSH 实际工具接入仍待完成。

补充诊断命令（仓库根目录）：`npm --prefix dsh-plugin run sync:env` 可把发现结果同步到 `.env`；`npm --prefix dsh-plugin run verify:live` 检查鉴权、查询、绑定与 SSE，会暂时切换并尝试恢复汇报模式，不创建或执行工作任务。业务提交与取消用上面的 `verify:workflow` 单独验证。
