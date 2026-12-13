# 01 小七 DSH 插件总体设计

> 状态：业务设计草案，待评审。宿主依据见 [M0 核对结果](06-m0-host-validation.md) 和 [N8 待处理输入验证](07-n8-pending-input-validation.md)（2026-12-06）
> 依据：[产品架构 V1.1](../PRODUCT_ARCHITECTURE_V1.1.md)、[接口规范 V1.0](../protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md)、[DSH 原生接口要点](03-dsh-native-api.md)

## 1. 定位

小七 DSH 插件运行在 DSH 宿主内，是本地语音网关和 DSH 工作会话之间的确定性适配层：

- 把网关转来的用户意图变成 DSH 原生会话操作（列出、创建、绑定、提交、引导、取消）；
- 把 DSH 的真实会话状态和事件整理成有据可查、已分级的工作事件，持续推送给网关；
- 维护“同一时刻只绑定一个工作会话”的状态，以及会话级知识与记忆权限在 DSH 一侧的边界。

它**不是**语音入口，也不是额外的调度 Agent，更不替代 DSH 执行任务。实际工作由当前绑定会话的主 Agent 完成，该 Agent 可按 DSH 自身策略使用子智能体。

在架构图中的连线：

| 方向 | 对象 | 内容 |
|---|---|---|
| 上游调用方 | 本地语音网关 | HTTP+JSON 命令与查询、SSE 事件（接口规范 V1.0） |
| 下游控制对象 | DSH 当前绑定会话（以及切走后仍在运行的旧会话） | 指令控制、事件与进展 |
| 旁路 | Python 网关内的知识与记忆接口 | 绑定会话受控查询、插件提交经历候选（[Q11 V1.0](../protocols/DSH_KNOWLEDGE_MEMORY_Q11.md)，记忆查询与可选的本机经历审核） |
| 不直接连接 | MOSS-Live、ESP32、管理前端 | 由网关负责 |

## 2. 职责边界

| 插件负责 | 插件不负责 |
|---|---|
| 会话列表、检索、单会话查询、创建 | MOSS 连接、工具注册、音频、播放回执 |
| 唯一绑定、切换、解除，绑定版本持久化 | 语音打断（停止播报不等于取消任务） |
| 任务提交、`task_id` 与 DSH `requestId` 的持久映射、任务状态推进 | 知识库与 Qi Mem 的存储和检索实现 |
| 运行中引导、精准取消，以及无法证明目标时的拒绝 | 多会话并行语音调度、其他 Agent 适配 |
| 监听 DSH 事件、L0/L1/L2 分级、按汇报模式计算 `notify` | 复杂监督规则引擎、任意自然语言事件触发（不在全国赛范围内） |
| 会话活动检测：模型输出中、工具调用中（哪类工具）、等待用户处理 | 介入工具执行或答复用户提问（不挂 DSH 的链式工具钩子，不放行、拒绝或修改工具调用）。唯一例外：为发现默认阻塞式提问，在 `user-questions/request` 上做只观察、不改变结果的透传观测（[04 §8.3](04-module-design.md#83-待处理输入与队列更新)） |
| 事件日志持久化、SSE 推送与重放、`/sync` 快照 | 判断事件最终是否播报（网关播报前复核绑定） |
| 交接摘要 | 设备、固件、管理前端界面 |
| DSH 一侧的会话级知识/记忆工具授权边界 | 知识/记忆服务自身的权限与数据生命周期 |

## 3. 运行形态

- **宿主内插件。** 以 DSH bundle 形式安装，入口 `apply(ctx)`，按需注入 `webServer`、`sessionController`、`sessions`、`workspaceController`（详见 [03](03-dsh-native-api.md#2-插件可注入的宿主服务)）。源码语言在 JS/TS 之间待定；运行时受 DSH 宿主 Node 版本约束。
- **复用 DSH WebServer。** 在 `/api/qi/v1/dsh` 注册一个 `prefix` 路由，不另开端口，不另起业务服务器（契约 2.2）。
- **路由认证分两层。** 网关是独立进程，没有 DSH Peer 身份。建议将路由的 DSH 认证策略设为 `anonymous`，再由插件自行执行 loopback 来源检查和独立 Bearer Token 校验（契约 2.3），详见 [04 §1](04-module-design.md#1-http-层鉴权与公共协议)。是否改用 DSH Peer 身份见[待决问题 Q3](05-implementation-and-validation.md#5-待决问题)。
- **只在本机提供服务。** 插件启动时检查 `webServer.getOrigin()` 是否为 loopback 地址；不是 loopback 时，所有业务路由返回 `403 LOCAL_ONLY`，`/health` 报 `unavailable`。即使有 Token 也不放开网络访问（契约 2.3 第 6 条）。
- **不启动任何语音组件。** 不启动 dsh-moss-live 的 MOSS 中继、浏览器通话页或电话按钮。小七本地语音网关是唯一的 MOSS 客户端。

## 4. 内部模块

模块是逻辑划分，不要求拆成独立文件或进程。

```mermaid
flowchart LR
    GW[本地语音网关]
    subgraph PLUGIN[小七 DSH 插件]
        HTTP[HTTP 层<br/>路由 / 鉴权 / 信封 / 幂等]
        SES[会话服务]
        BIND[绑定服务]
        TASK[任务服务<br/>映射与状态机]
        CTRL[控制服务<br/>引导 / 精准取消]
        FOL[会话跟随器<br/>每个被跟踪会话一个]
        CLS[分级与筛选<br/>L0/L1/L2 + 汇报模式]
        LOG[事件日志]
        SSE[SSE 推送]
        MODE[汇报模式]
        HO[交接摘要]
        AUTH[授权协调<br/>知识/记忆]
        STORE[(插件持久化存储)]
    end
    DSH[DSH Session Controller]
    KM[Python 网关内的知识与记忆接口<br/>Q11 V1.0 记忆查询]

    GW <-->|HTTP+JSON| HTTP
    SSE -->|SSE| GW
    HTTP --> SES & BIND & TASK & CTRL & MODE & HO
    SES --> DSH
    TASK -->|prompt| DSH
    CTRL -->|prompt steer / updateQueue / cancel| DSH
    DSH -->|follow / state| FOL
    FOL --> TASK
    FOL --> CLS
    MODE --> CLS
    CLS --> LOG --> SSE
    BIND --> AUTH --> KM
    BIND --> FOL
    HO -->|events / state| DSH
    BIND & TASK & LOG & MODE --- STORE
```

| 模块 | 职责 | 主要依赖 |
|---|---|---|
| HTTP 层 | 路由分发、loopback 与 Token 校验、请求大小限制、`X-Request-ID`、统一成功/错误信封、副作用请求的幂等键 | 存储 |
| 会话服务 | `list`、`search`、单会话查询、创建；字段裁剪（不暴露 `cwd`） | `sessionController.list/search/state/create` |
| 绑定服务 | 唯一绑定、`expected_binding_version` 比较、版本单调递增并持久化、通知跟随器和授权协调 | 存储 |
| 任务服务 | 生成 `task_id` 和 DSH `requestId`，先写记录再提交，按证据推进状态 | `sessionController.prompt`，跟随器 |
| 控制服务 | 引导（steer/queue）与精准取消；归属证明不成立时拒绝 | `prompt`、`updateQueue`、`cancel`、`state` |
| 会话跟随器 | 对每个被跟踪的会话持续读取持久化事件和状态，产出标准化事实；维护会话活动状态，包括是否正在调用工具、调用的是哪类工具 | `follow`、`state` |
| 分级与筛选 | 把事实归属到任务，生成契约事件类型、级别和 `notify` | 汇报模式 |
| 事件日志 / SSE | 事件持久化、`Last-Event-ID` 重放、15 秒心跳、`stream.resync_required` | 存储 |
| 汇报模式 | `brief`/`detailed` 与 `revision` | 存储 |
| 交接摘要 | 基于会话记录、状态和插件任务表生成结构化摘要 | `events`/`follow`、`state` |
| 授权协调 | 绑定切换时撤销旧会话、授予新会话额外的知识/记忆工具权限 | 知识/记忆接口（未制定） |

## 5. 关键数据流

### 5.1 提交任务与事件推送

```mermaid
sequenceDiagram
    participant G as 本地语音网关
    participant P as 小七 DSH 插件
    participant D as DSH Session Controller
    G->>P: POST /tasks（Idempotency-Key, expected_binding_version）
    P->>P: 幂等检查、绑定版本检查
    P->>P: 写入任务记录 status=submitting, request_id
    P->>D: prompt({requestId, sessionId, mode:'queue', content})
    D-->>P: { accepted: true }
    P->>P: status=accepted，追加 task.accepted
    P-->>G: 200 { task_id, status:'accepted' }
    loop 跟随绑定会话
        D-->>P: follow 事件 / state
        P->>P: 归属到 task_id、推进状态、分级、计算 notify
        P->>P: 先写事件日志
        P-->>G: SSE qi.dsh.event
    end
```

任务状态只来自 DSH 的事件或状态证据：被 DSH 接受只记为 `accepted`，队列中找到对应项才是 `queued`，确认轮次开始才是 `running`，以此类推。证据规则见 [04 §5](04-module-design.md#5-任务服务映射与状态机)。

### 5.2 切换绑定

1. 在绑定锁内比较 `expected_binding_version`，不一致返回 `409 BINDING_VERSION_CONFLICT`。
2. 持久化新的绑定和版本，然后才返回响应。
3. 通知授权协调：撤销旧会话新增的知识/记忆权限，授予新会话。
4. 跟随器开始跟随新会话；旧会话只要还有未结束的插件任务就继续跟随，它的事件始终带原 `session_id`，`is_current_binding_at_event=false`。
5. 追加 `session.bound` 事件；网关据此调用交接摘要。

切换和解除绑定都不取消任何任务。

## 6. 持久化

| 数据 | 要求 |
|---|---|
| 绑定 | `session_id`、`binding_version`、更新时间；版本只增不减，重启后不回退、不复用（契约 4.5 第 7 条） |
| 任务表 | `task_id`、`request_id`、`session_id`、提交时的绑定版本、状态、时间戳、队列项 ID、归属轮次的事件位置、结果摘要、错误摘要 |
| 幂等记录 | 幂等键、请求指纹、响应快照、创建时间；保留期候选为不少于 24 小时 |
| 事件日志 | 至少覆盖最近 24 小时，初始容量不少于 10,000 条；记录最早可恢复的 `event_id`（契约 7.1） |
| 汇报模式 | `mode`、`revision` |
| 跟随进度 | 每个被跟踪会话已处理到的 DSH 事件序号 |

- **建议位置**（候选）：`${DSH_HOME:-~/.dsh}/qi-dsh-plugin/`，不要写在插件包目录里。dsh-moss-live 0.1.4 曾因写包目录导致 Token 每次重启都变，见 [02 §2](02-upstream-reuse.md#2-直接复用宿主侧)。
- **写入顺序**：状态变化先落盘再对外确认；事件先写日志再推送 SSE。
- **存储引擎待定**：可以是 JSON 状态文件加 JSONL 追加日志（原子替换写入），也可以用 Node 内置的 SQLite。本机 DSH 运行时记录的是 Node 24.21.0，可用能力需按锁定版本确认。
- **禁止保存**：完整工具日志、内部思维链、MOSS Key、API Token、个人长期记忆原文（契约 13）。

## 7. 配置项（候选）

| 配置 | 说明 |
|---|---|
| API Token | 优先读插件数据目录中权限为 600 的 Token 文件，其次读环境变量 `QI_DSH_API_TOKEN`；与 MOSS Key 分开；不写日志、不放 URL |
| 工作区白名单 | 可选；`POST /sessions` 只接受白名单内或 DSH 已登记的 `workspace_id` |
| `cwd` 创建 | 默认拒绝；契约允许该字段，但语音链路不应构造任意本地路径（契约 4.2） |
| 事件日志保留 | 下限为 24 小时和 10,000 条，可向上配置 |
| 默认汇报模式 | 产品默认值未定；保留配置项，联调前由双方确认（契约 8.2 第 6 条） |
| L1 评估器 | 可替换实现；先采用结构信号（方案 A），与额外模型（方案 C）的结合待定。分档方向已确认：简要模式只报转入修改、验证结果、卡住；阈值与工具分类待确认（见 [04 §9](04-module-design.md#9-事件分级与汇报筛选)） |
| 待处理输入观测 | DSH 0.2.1-rc.3 使用宿主事件、单会话投影和提问生命周期，按事件触发读取。 [适配设计](04-module-design.md#83-待处理输入与队列更新) |

## 8. 工程组织（候选，待确认）

- **代码目录**：M0 骨架位于仓库根目录下的 `dsh-plugin/`，与 [开源复用调研第 5 节](../research/08-open-source-reuse-and-plugin-gaps.md#5-候选连接及工程组织网关dsh-api-已确认其余未冻结) 的候选位置一致。
- **引入方式（建议）**：新建插件工程，把 dsh-moss-live 宿主侧需要的函数逐个移植过来，保留 MIT 版权声明并在文件头注明上游 commit；不整仓 fork。原因是上游约一半代码（MOSS 中继、浏览器页面、电话面板）在小七中要整体删除，fork 后反而难以跟踪差异。详见 [02 §5](02-upstream-reuse.md#5-许可证与引入方式)。
- **安装方式**：沿用上游的 DSH bundle 方式（`package.json` 的 `dsh.bundle.patch` + `cordis.patch.yml`）。`install_bundle` 只做链接、不安装依赖，因此要尽量少用运行时依赖。

候选目录结构（不是最终文件清单）：

```text
dsh-plugin/
  package.json            DSH bundle 声明
  cordis.patch.yml
  index.js                apply(ctx)：装配模块、注册路由、清理
  lib/http/               路由、鉴权、信封、幂等
  lib/sessions/           会话服务、绑定服务
  lib/tasks/              任务表、状态机、引导、取消
  lib/events/             跟随器、事实标准化、分级、事件日志、SSE
  lib/handover/           交接摘要
  lib/authz/              知识/记忆授权协调（接口确定后）
  lib/store/              持久化
  bin/doctor.mjs          环境与原生接口自检
  test/                   单元、HTTP、SSE、宿主契约测试
```

## 9. 与其他模块的接口约束

| 对象 | 约束 |
|---|---|
| 本地语音网关 | 以契约 V1.0 为准。网关已实现的解析逻辑（`local-gateway/src/dsh/events.ts`）还要求：SSE 帧 `id` 与 `data.event_id` 相同、只含可打印 ASCII 且无空格；事件名为 `qi.dsh.event`；需要播报的事件 `summary` 非空且不超过 2,000 字符；`/sync` 顶层带一个事件游标字段，字段名在网关侧通过 `QI_SYNC_CURSOR_FIELD` 配置 |
| DSH | 只使用原生接口，不另造一套平行的会话执行引擎（契约 11） |
| 知识与记忆服务 | Python 网关持有 Qi Mem 实例，插件通过 [Q11 V1.0](../protocols/DSH_KNOWLEDGE_MEMORY_Q11.md) 访问。[本机记忆查询已验证](14-q11-validation.md)，[经历候选已完成本机回归](17-m3-experience-and-delivery.md)，资料检索未开放 |
| 管理前端 | 契约只允许本机网关访问插件接口。前端如何读取绑定状态（经网关转发，还是另设只读路由）未定 |

## 10. 待决事项

见 [05 实施计划与验证 §5](05-implementation-and-validation.md#5-待决问题)。
