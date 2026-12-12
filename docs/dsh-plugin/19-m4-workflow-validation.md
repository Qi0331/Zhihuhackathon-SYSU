# 19 M4-1 至 M4-3 复用、宿主与板端工具验证

2026-12-12，分支 `codex/dsh-plugin-m4`，基线 `86bf635`。[计划与验收条件](18-m4-software-integration-plan.md) · [V1.0.2](../protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md) · [复跑与回退](../../local-gateway/st7789/README.md#dsh-工作流工具)

**本机结果**　真实 DSH 桌面宿主 0.2.2-rc.5 加载同一插件包，桌面工具和模拟设备各执行一次合成清单任务，交接摘要和文件都含两项未完成工作。板端路径覆盖全部 15 个工具。设备、MOSS 和工作模型用替身，未连接个人存档。板端 SSE、实际播报、原生语音答复、真实口头确认和实机均待验证。跨组签核待完成。

## M4-1 复用与撤回

对照 [固定提交 802544385da51ab6c1c50fecba95b0312bf9a603](https://github.com/Qi0331/Zhihuhackathon-SYSU/tree/802544385da51ab6c1c50fecba95b0312bf9a603)。下表源路径均相对该提交，`P` 指 `dsh-plugin`，`G` 指 `local-gateway`。可用 `git show 8025443:<路径>` 复核。参考提交的 P/package.json 声明 MIT，未找到该插件独立许可正文或 G 的独立许可声明。本轮只参考设计与测试场景，没有移植该提交源码或引入运行依赖。若后续直接引入，先补核版权、许可正文和依赖。已有社区复用保留 [MIT 及版权](../../dsh-plugin/LICENSE.dsh-moss-live) 和源码注记，遵循[复用说明](../research/08-open-source-reuse-and-plugin-gaps.md)。

| 参考源与对应测试 | 依赖、差异及决定 | 本地落点与核验 |
|---|---|---|
| P/src/host/interactions.js、index.js、routes.js，P/test/interactions.test.mjs、interaction-routes.test.mjs | 依赖 connection、typertGateway owner 事件流、绑定代次和原生结果 RPC。采纳待决身份、原子占用和仅回报提交的设计问题。原生答复授权与路由暂缓 | [联审材料](../protocols/changes/2026-12-12-m4-interactions-review.md)。现行退回电脑处理，M2 的 L2 与重载后 unknown 已复测。原生答复竞争留 M4-5 |
| G/src/dsh/client.ts、tools.ts，G/host/voice-tools.mjs、voice-confirmation.mjs、voice-confirmation-playback.mjs，G/test/dsh-interactions.test.mjs、voice-confirmation*.test.mjs、voice-tool-evidence.test.mjs | 需待决路由、输入证据、提示播放完毕和新口头确认。采纳换绑、旧输入、取消和断线失效用例，暂缓短码语音方案 | [Bridge](../../local-gateway/st7789/gateway/bridge.py) 与 [工具测试](../../local-gateway/st7789/gateway/tests/test_dsh_tools.py) 核对失效和拒绝。当前写操作由本机终端确认，未注册模型批准工具 |
| P/scripts/discover.mjs、start-gateway.mjs、verify-live.mjs | 依赖 runtime.json、PID、token 和健康探测。本地优先 api-token 且支持自定义数据目录。暂缓自动发现和改写环境文件，避免多实例误连 | [doctor](../../dsh-plugin/bin/doctor.mjs) 和 [宿主脚本](../../dsh-plugin/test/run-m0.mjs) 使用显式回环地址、独立 Token 和健康检查。拒绝重定向及错位回执见 TransportTests |
| P/src/host/task-tracker.js、handover.js、config.js、store.js，P/test/task-recovery.test.mjs、task-and-sse.test.mjs | 参考实现依赖 state/events、latest_event_id 和会话级 cancel。采纳读取对照与换轮测试，保留本地跟随、工作区、引导、终态归并、L1、交接及 Q11 | [原生探针](../../dsh-plugin/test/fixtures/native-contract.mjs)、[HTTP/SSE 回归](../../dsh-plugin/test/fixtures/m1-check.mjs)、[M3 授权](../../dsh-plugin/test/fixtures/m3-host.mjs)。不升级存储 |
| P/src/client/index.js、src/host/focus.js、commands.js，P/test/commands.test.mjs | 焦点事件、客户端扩展和 /qi 作为可选增强。点击即换绑会破坏固定 B 的 N+1 场景，均未启用 | [模拟用例](../../local-gateway/st7789/gateway/simulate_dsh.py) 在绑定 B 后让 A 执行独立原生 prompt，再查绑定和版本。没有操纵桌面 UI |

移除启动开关即可停用新增适配，不启动第二个 MOSS 客户端。M2、M3、Q11 复跑均未启用此开关。未引入新的插件数据表或新的跨进程业务协议。

## M4-2 宿主矩阵与界面提示

| 能力 | 0.2.1-rc.3 对照 | 0.2.2-rc.5 本轮 | 降级或提示 |
|---|---|---|---|
| follow / page / projections | [M0](06-m0-host-validation.md) 有，page 无 cursor | N1、N5 实调，有 page.cursor，补三页连续，实时从快照游标后开始 | 沿用 snapshot.cursor。缺任一方法即关闭绑定、创建、提交、引导、交接和分级，提示能力不可用，仍可解绑 |
| state / events | M0 缺失 | N1 读到 running 与 turn/end。observeState、wait、observeEvent 仅验方法存在 | 不依赖这些可选方法恢复，不猜测无证据的任务状态 |
| 工作区、引导、SSE | [M2](11-m2-host-validation.md) 已测当时版本 | --m2 通过。health、capabilities、sync 的版本为 1.0，使用 event_cursor，拒绝混入 latest_event_id。工作区过滤、归档、全文检索、创建重放、绑定冲突、引导 ID 及版本、task_status、所有引导后仅一次终态均通过 | 搜索依赖启用索引。拒绝插话后重新询问。阻塞问题重载后证据不足保留 unknown，提示到电脑核实 |
| 精准取消 | M0 仅会话级，M2 仅移除已映射排队项 | N1 在废弃测试会话结束原轮后启动另一轮，传入旧 requestId、turn 和 expectedTurn，仍中止了新轮。安装包 @deepseek-ai/dsh-api-session-controller/lib/index.js 的 cancel 按 sessionId 取 Agent。--m2 和 --m4 验证插件安全拒绝及排队移除 | exact_cancel=false，活动任务返回 CANCEL_UNSAFE，请在电脑处理。cancel_requested 只表示受理。§14.3 活动精准取消未通过 |
| 待决与 Q11 | [N8](07-n8-pending-input-validation.md)、[M3 替身](13-m3-stub-validation.md) 旧证据 | 审批、普通和定时提问的状态读取、M3 替身及 Q11 合成数据回归通过。新答复通道未测 | 普通工作流可独立运行，待决输入仍去电脑处理 |

旧版没有用本轮 bundle 重测。能力按运行时方法检查；缺方法的负例见 [host-contract.test.mjs](../../dsh-plugin/test/host-contract.test.mjs)。线上协议未扩展。[待决交互评审记录](../protocols/changes/2026-12-12-m4-interactions-review.md) 包括授权、错误、幂等、兼容与停用，尚待双方评审。

## M4-3 集成方式与调用归属

同一份合成清单、同一宿主和插件包，桌面 A 和板端模拟 B 分别调用“列出未完成项”。两边都校验任务受理、完成、交接里的剩余项和实际文件。比较的是两个可执行的工具路径，未搭建新的跨进程桥。

| 路径 | 改动与重复逻辑 | 断线和部署 |
|---|---|---|
| Python 采播与 Q11，TypeScript 持有 MOSS | 已有工具、运行时、SSE 和待播可复用。若接板需另接 PCM、回执、表情、记忆和打断，跨进程边界需评审。对照只调用桌面注册表 | 可复用桌面重连和持久化，仍需处理双进程断开、代次和排空。部署 Python 与 Node，未实现此组合 |
| **本轮选用 Python 持有 MOSS，直接调 V1.0.2** | 保留设备 relay、表情、记忆和播放回执。新增 [HTTP 客户端](../../local-gateway/st7789/gateway/dsh_client.py)、[工具适配](../../local-gateway/st7789/gateway/dsh_tools.py) 和调用分发。重复实现参数校验、回执筛选、幂等和绑定保护。[定义快照](../../local-gateway/st7789/gateway/dsh_tools.json) 与 TS 注册表由[一致性测试](../../local-gateway/test/board-tools.test.mjs)约束 | 网关运行无需新增进程或依赖。断开后撤销本地等待，已受理工作继续。无跨重启调用缓存，不自动恢复旧语音或重放写请求。板端 SSE 留 M4-4 |

- 每个设备连接只有一个 Python Bridge。语音 session_id 与 call_id 派生幂等键，每次 HTTP 有新追踪 ID。连接内保留已见调用，参数完成与 response.done 重投只执行一次，收到输出确认后仅续答一次。新语音、断开或关麦使旧结果和确认失效。新的 call_id 需要重新授权，不能据相似文本自动判为同一任务。
- 只向 MOSS 暴露白名单内可核实归属的会话，按目录创建但没有 workspace_id 的会话也不开放。任务用 task_id 和绑定的 DSH session_id 核实。写前需当前用户最终转写和本机确认，再查目标与绑定版本。汇报模式按现行协议只传 mode，插件侧没有版本条件，网关复核与写入间仍有竞态。
- 结果不明时按操作读取绑定、任务或模式，不以列表数量推断成功。V1.0.2 没有按幂等键查询的入口，无法归属时返回 OUTCOME_UNKNOWN，不向新绑定补发。断开可能发生在 HTTP 已送出后，恢复先查任务。交接只取有依据的字段。
- 现有桌面对照独自持有其 SSE 游标与待播队列。板端此轮按需查询，不消费 SSE。未来由 Python 网关单独负责板端订阅、游标及待播；同一实例不得同时运行两条播报链路。当前没有板端主动回报或播放证据。

### 15 个工具的实测覆盖

| 工具 | --m4 检查 |
|---|---|
| qi_list_workspaces、qi_list_sessions、qi_get_session | 只列允许的工作区，拒绝隐藏 ID，排除归档，核实新会话归属 |
| qi_get_binding、qi_create_session、qi_unbind_session、qi_bind_session、qi_handover_summary | 新建 B，解绑再接管，自动交接，手动 A 不改 B，旧版本拒绝，任务后读取剩余项 |
| qi_submit_task、qi_list_tasks、qi_get_task | 双事件投递，清单只新增一个任务，completed 和 result_summary 可读。插件结果摘要只提示完成，另用交接和产物核对内容 |
| qi_guide_task、qi_cancel_task | queue 返回 guidance_id 和 running，活动取消拒绝，独立排队项从 cancel_requested 到 cancelled。steer 另由 --m2 实测 |
| qi_set_reporting_mode、qi_get_reporting_mode | 写入 detailed 并读回。L1 重要性筛选由 --m2 单独验证 |

### 脱敏证据

Windows，Node 26.13.1，Python 3.13.12，websockets 15.0.1。插件包 qi-dsh-plugin-0.1.0.tgz，SHA-256 `e8d07f96350ed98305dbd613af489de07aa94668c40d90d3249dd1993ee50433`。报告在 Git 忽略的 `dsh-plugin/.m0-work/`，仅供本机核验。重新打包后哈希可能变化。

| 运行 | 本机报告或断言 |
|---|---|
| 原生、M2 | run-jk5ZtO/native-contract.json，run-EC4sYQ/m2-report.json。含心跳、过期游标重同步、重放、切换隔离与宿主重启恢复 |
| M3、Q11 | run-w555Ph/m3-report.json，run-QnlYAJ/m3-report.json。替身隔离、撤权、重启、关闭适配后工作流均通过 |
| --m4 | run-FrPzUJ/m4-report.json。模拟设备经回环 WebSocket 进入 server.relay，脚本 MOSS 和测试确认回调，Q11 关闭。两条路径各追加一行，均为 replay、delivery。B 收到重复调用只新增一个清单任务 |
| 离线 | 插件 26、桌面网关 56、Q11 判分 4、板端网关 62，全部通过。包含 DSH 回环连接中断后仍可传递普通回答、表情及可选记忆工具共存、授权拒绝、失效、迟到结果和不明回执 |

使用 [M4 计划中的离线回归命令](18-m4-software-integration-plan.md) 和 [ST7789 复跑命令](../../local-gateway/st7789/README.md#dsh-工作流工具)。不提交原始报告、令牌、测试存档、用户转写或音频。此次未实际操作交互终端、真实 MOSS、耳机或 ESP32，不能由模拟结果推断 S1–S8 已通过。
