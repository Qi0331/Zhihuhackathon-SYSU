# 本地语音网关｜开发交接与待办

## 当前交接（2026-12-13）

[第二阶段调度对照](VOICE_REPORT_PHASE2.md)已覆盖两端的待决复核、闲聊、播放中的 L1 与跨任务排序。试听首选 B（`phase2-wait`）已完成[一次真实服务对话](VOICE_REPORT_PHASE2.md#b-组真实服务对话)。入队至结果首个 PCM 为 7,591 ms，其中请求发出后仍等了 3,864 ms。后续分开检查播放器回执和服务运行结束时间。默认关闭，未验真实服务抢占或实板。

[`run-8fqXTN` 复测](VOICE_REPORT_PHASE1.md#最终版本真实服务复测)验证终态在通道释放前到达时可跳过额外确认。终态入队到首个 PCM 为 4,905 ms。优先校准模拟播放时钟，再测通道释放后的 500 ms 窗口和实板出声。

[语音调度设计](VOICE_REPORT_SCHEDULING.md)的[第一阶段实现与验证](VOICE_REPORT_PHASE1.md)承接[提交回复复测](../docs/dsh-plugin/33-flash-integration.md)。已添加计时、延后提交确认、关联运行抢占和播放记账。三轮真实 MOSS 未观测到可独立确认的运行。下一步复测本地等待窗口和实板，保持实验开关默认关闭。

[阶段 4 真实语音对照与听辨](../docs/dsh-plugin/27-voice-comparison.md)确认旧桌面转述曾带入前一任务的失败。桌面宿主对 DSH 主动汇报改用指定文本直读，保留客户端原模式供对照。桌面和板端软件各 12 条直读转写一致，听者复述仍有缺口。握手间歇返回 429，实体设备及完整工作流待验。

[M4-7 至 M4-9 交接报告](../docs/dsh-plugin/21-m4-recovery-and-handoff.md) 记录 171 项自动测试及独立宿主回归。默认文件隔离失败，真实 MOSS 握手返回 HTTP 429，先进行设备连接和离线音频联调。

[M4 软件集成计划](../docs/dsh-plugin/18-m4-software-integration-plan.md) 的 [M4-1 至 M4-3](../docs/dsh-plugin/19-m4-workflow-validation.md) 已完成本机回归。ST7789 网关使用可选的 Python 直连适配。[模拟设备入口](st7789/README.md#dsh-工作流工具) 已验证 15 个工具。[M4-4 至 M4-6 回归](../docs/dsh-plugin/20-m4-voice-validation.md) 覆盖 SSE、待播、隔离问答与确认、模拟 S1–S8 和真实工作模型的合成清单。该轮未测真实 MOSS 与听感。新增待决接口仍待联审。

| 测试对象 | 代码位置 | 已有记录 | 下一步 |
| --- | --- | --- | --- |
| 桌面网关与 DSH | 任务 005–008 与桌面宿主已合入 main，M2 与 V1.0.2 适配位于本检出 | 55 项网关离线回归通过，并通过真实 DSH 宿主联合回归 | 009 的真实语音与设备另行验收。 [桌面联调指南](EVENING_TEST.md) · [M2 验证](../docs/dsh-plugin/11-m2-host-validation.md) |
| ST7789 语音与打断 | [PR #11](https://github.com/Qi0331/Zhihuhackathon-SYSU/pull/11) | 板载麦克风对话、外放和打断已有实机反馈 | 继续对照音量、距离和连续播报条件 |
| 板端个人记忆 | [PR #12](https://github.com/Qi0331/Zhihuhackathon-SYSU/pull/12)，基于 #11 | 实机出现本地保存回执；基础版 36 项本地测试通过 | 2026-12-06 用户反馈本轮板端记忆复测通过 |

板端使用单用户本地存档，支持自动保存用户自述的偏好、同句免记、自然查询、更正和删除。安装、凭证和验证步骤见[板端个人记忆指南](st7789/README.md#个人记忆)。2026-12-12 补充：绑定 DSH 会话经 Q11 复用此实例，本机合成转写已验证。[Q11 记录](../docs/dsh-plugin/14-q11-validation.md)

2026-12-12 · [M3-4 / M3-6 本机验证](../docs/dsh-plugin/17-m3-experience-and-delivery.md)已覆盖候选去重、审核和确认后回查。仅在本地记忆、显式指定存档并打开交互审核时接受候选。默认关闭。继续限用隔离合成数据。

板端所需的 [Qi Mem 运行时源码](st7789/qi-mem/README.md)已随仓库分发。首次启动可自动安装依赖，固定上游版本和升级方式见该目录说明。

可选 DeepSeek 模式已接入 Qi Mem 原子提取、覆盖复核、长期事实筛选和查询证据选择。2026-12-06 测试者反馈 DeepSeek 模式实机可用，本地回归 40 项通过；抽取准确率、耗时和用量待量化，详见[记忆模式和实测示例](st7789/README.md#选择记忆模式)。

## 历史记录 · 任务 006 接手顺序

以下第 1–7 节保留开发时的分支基线、审查项目与交付约定。当前状态见上表。

1. 检查本地工作区是否干净，获取 GitHub 最新 main 与分支、PR 状态；不要覆盖其他开发者工作。
2. 阅读根目录 AGENTS.md、README.md、docs/PRODUCT_ARCHITECTURE_V1.1.md、docs/PROJECT_STATUS_AND_DECISIONS.md、docs/development/TEAM_COLLABORATION_AND_DEVELOPMENT.md、docs/research/08-open-source-reuse-and-plugin-gaps.md、本目录 README.md。
3. 读取 PR #5 分支的实际源码、package.json、tsconfig.json 和已有测试文件；重点关注 src/moss/client.ts、tools.ts、lifecycle.ts。006 分支另有 src/dsh/client.ts、responses.ts 及 test/dsh-client.test.mjs，不要重新初始化整个网关。
4. 完整阅读 [PR #4 的 V1.0 接口规范（固定提交）](https://github.com/Qi0331/Zhihuhackathon-SYSU/blob/f9cace5466c2718900a882fbe5139c68355004c3/docs/protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md)。若 main 尚未包含该文档，可用 `git show f9cace5466c2718900a882fbe5139c68355004c3:docs/protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md`（先获取该分支）。比较当前 PR #4 HEAD；如其已更新或合并，以经确认的最新契约为准，遇语义冲突先报告协调，不自行改协议。

## 2. 006 开发基线（历史快照）

| 项目 | 基线 / 状态 |
| --- | --- |
| main | d6cec1abe78475a3b38aa6ca969ac87a78564170 |
| local/moss-gateway-foundation | 99d1d0188f4a51b96150fe089ae7c479bb82a55a；001–004 原有代码 |
| feat/moss-tool-runtime | 任务005及本交接文档；[PR #5](https://github.com/Qi0331/Zhihuhackathon-SYSU/pull/5) Draft、未合并；交接前代码基线 fcf2bab2b18a75a530ebedca56f1060692cdfe64 |
| docs/local-gateway-dsh-plugin-api-v1 | f9cace5466c2718900a882fbe5139c68355004c3；[PR #4](https://github.com/Qi0331/Zhihuhackathon-SYSU/pull/4) Open、未合并 |
| PR #2、#3 | Open、未合并，不属于本次开发范围 |

任务006从 `feat/moss-tool-runtime` 的**最新 HEAD** 创建独立分支（建议 `feat/dsh-http-client`），不要从缺少网关代码的 main 起步。若已有该分支，检查内容再继续，禁止覆盖。建议先用 Draft PR 指向 `feat/moss-tool-runtime`，仅审查006增量；前置 PR 合并后再协调调整目标。不得自行合并。若前置状态变化，重新检查而非机械执行旧 SHA。

## 3. 任务进度与依赖

| 任务 | 内容 | 当前状态 |
| --- | --- | --- |
| 001–004 | MOSS 协议、握手、连接、播放协调、语音生命周期 | 基础代码已有；目标环境及真实服务待验收 |
| 005 | MOSS 工具注册、分发、结果确认与续答 | PR #5 已提交初版，未完成验收，仍有审查待办 |
| 006 | DSH HTTP 客户端 | 代码已交付，仅静态核对，待集中测试 |
| 007 | MOSS 工具与 DSH 业务适配 | 14 个工具已适配；授权回调、跨重连复用和断线对账待集成验证 |
| 008 | SSE 订阅、重放、状态同步与主动汇报 | 基于 PR #8 远端 33ce7ac 开发，静态核对，待验证 |
| 009 | 全链路联合验收 | 依赖007/008与实际插件；未执行 |

任务005历史记录为临时副本新增13项测试通过及严格编译通过（Node.js 22.16.0 / TS 5.8.3）；本次交接未重跑或独立复核这些结果，不能视为当前 Git HEAD 完整验证。原34项正式测试未全量回归；目标 Node.js >=22.19.0、全新依赖安装、真实 MOSS、DSH 插件、设备均待验收。

006 基线为 PR #5 的 d2ae5b14，PR #4 HEAD 与锁定契约一致。方法索引、显式重试约定和未冻结字段见[网关 README](README.md#dsh-http-客户端任务-006)。007 接手时先核对依赖 PR 状态和第 6 节的工具安全待办。

## 4. 任务006详细范围

在现有 TypeScript 工程中增加独立 DSH 客户端模块（建议 src/dsh/，具体文件划分由实现者结合现有工程决定）。复用 Node.js 原生 fetch 等可用能力，非必要不新增依赖。保留可注入传输/配置以便集中测试。

- 本机连接：从受控本地配置获取宿主地址、端口与独立 QI_DSH_API_TOKEN；不固定宿主端口，不混用 MOSS_API_KEY。只允许明确的 loopback HTTP(S) 地址，拒绝非本机地址、URL 凭证、查询串/片段或重定向绕过；路径固定在 /api/qi/v1/dsh，动态 ID 按不透明路径段编码。不得泄露凭证、异常堆栈或私人文件路径。插件侧仍须自行验证来源和 Token；网关无法替代插件安全实现。
- 请求与响应：统一 Authorization、Content-Type、X-Request-ID；有副作用操作提供 Idempotency-Key。区分请求追踪和逻辑操作幂等，保留同键同请求重试能力，设置有限请求超时、取消信号及必要响应校验；解析 HTTP 状态、request_id、data 或 error(code/message/retryable)，区分网络/协议错误与插件业务错误，不把异常当成功。
- 重试与绑定：不盲目自动重试副作用请求，不把超时/断线解释为插件未受理；需要重试时沿用同一幂等键和相同请求内容。保留 expected_binding_version；版本冲突应返回给上层，禁止自动换用新版本向新绑定会话提交原任务。业务层如何获取当前绑定由007处理，006不隐藏此语义。
- 类型和语义：以契约给定字段为准，未完整冻结的响应形状只做保守类型定义、记录待协调项，不自行发明字段。保留 created/bound 部分成功、accepted/cancel_requested 非终态、unknown 状态、CAPABILITY_UNAVAILABLE、CANCEL_UNSAFE、STEER_UNSAFE 等；不能将取消受理报告为已取消。
- HTTP 接口映射（完整请求/返回以契约第3–6、8–10、12节为准）：

| 类别 | 方法与路径（相对于 /api/qi/v1/dsh） |
| --- | --- |
| 会话 | GET /sessions；POST /sessions；GET /sessions/{session_id} |
| 绑定 | GET /binding；PUT /binding；POST /binding/unbind |
| 任务 | POST /tasks；GET /tasks；GET /tasks/{task_id}；POST /tasks/{task_id}/guidance；POST /tasks/{task_id}/cancel |
| 交接 | POST /sessions/{session_id}/handover-summary |
| 汇报模式 | GET /reporting-mode；PUT /reporting-mode |
| 健康与同步 | GET /health；GET /capabilities；GET /sync |

GET /events 属于008，不在006实现持续 SSE 订阅。创建/绑定/提交/引导/取消/模式修改等副作用操作使用幂等键；交接摘要 POST 按契约判断并保守处理，不凭方法名发明服务端行为。创建会话优先 workspace_id；006不得向语音模型暴露任意 cwd；工作区授权与工具参数由007/插件负责。

## 5. 禁止越界

- 不重新设计产品架构、MOSS 连接、固件、个人知识库、插件内部会话执行与任务映射。
- 不直接操作 DSH Session Controller，尤其禁止 Session 级 cancel 作为 task_id 精准取消的回退。STEER_UNSAFE 不自动改 queue。
- 不实现真实 qi_* 工具注册、MOSS 主动汇报、SSE 重放或额外服务器。不要改变接口字段、状态、汇报模式定义。
- 保持任务001–005现有代码；发现缺陷先记录，若阻塞006则明确报告并说明最小修复范围。禁止把005的未验收状态写成完成。

## 6. 集中验收待办（本阶段不执行）

用户于2026-12-05决定暂缓测试：006/007/008继续开发，集中测试时再统一运行；本轮仅允许源码阅读、静态差异/接口核对，保留已有测试代码、登记待测用例，不运行测试套件、真实外部调用或硬件联调。验收要求不取消。

- 001–005：Node.js >=22.19.0 下审查依赖锁文件，编译并运行仓库原始34项与任务005的13项测试；真实 MOSS 无副作用工具注册、调用、结果确认及续答。
- 005静态审查待办（本次未修代码）：tools.ts 的 prune 删除终态 call_id 后旧调用可能再次执行；跨重连去重也不持久。新增 pruning 测试未给 quick 工具注册 value 参数 schema，仅核对结果 ID，无法证明成功执行路径。client.ts 当前在握手未 ready 时也分发工具事件；还需核对官方参数 revision/cancel 语义及结果续答字段；不能仅凭 AbortSignal 断言非合作处理器已停止。007接入副作用工具前须解决或安全隔离这些风险，不能依赖内存去重替代 HTTP 幂等与目标任务校验。
- 006：loopback 与重定向、独立 Token、所有接口映射、参数编码、错误封装、超时/断线不确定状态、同键同请求重试、版本冲突、部分成功、权限拒绝、精准取消/引导拒绝、真实宿主连接。
- 007：业务工具与真实契约映射、幂等关联及断线对账、旧绑定保护、操作权限与取消区分。
- 008：验证 15 秒心跳、拆帧、网络中断、Last-Event-ID 重放、去重、游标过期后 /sync、旧绑定及旧语音连接隔离、L0/L1/L2 和必报事件。核对快照游标字段、宿主按事件 ID 持久化与 checkpoint 的顺序，以及 MOSS 确认丢失后的重放和实际播放回执。
- 009：真实 MOSS—网关—DSH 工作流及设备联调，按契约第14节与 V1.1 验收。

测试推迟是开发顺序调整，不是测试通过或降低验收标准。任何实际执行情况均如实记录。

## 7. Codex 本次交付

提交006独立分支与 Draft PR（关联 Issue #6），更新本目录 README、交接/状态记录及必要索引；报告修改文件、逐项接口映射、静态核查、待验证事项、实际 commit/PR 链接和下一任务。提交后重读差异。不要直接写 main，不改其他人的 PR，不改 docs/archive/，不提交真实凭证、个人数据、dist 或 node_modules。没有测试证据就明确写未测试。006完成代码交付后，下一任务为007，不自动跨任务开发。
