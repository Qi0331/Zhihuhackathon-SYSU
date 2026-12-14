# 小七 DSH 插件设计文档

> 2026-12-14 · M2、M3 替身及 Q11 真实模型记忆查询已有本机验证。[经历候选及软件交付](17-m3-experience-and-delivery.md)已完成本机回归。M3-3 暂缓，M3-5 已完成 [K0 / K1 验证](37-knowledge-spaces-k0-k1.md)，见 [M3 剩余任务与验收计划](15-m3-completion-plan.md)。
> 产品基线：[产品架构 V1.1](../PRODUCT_ARCHITECTURE_V1.1.md)｜外部接口：[本地语音网关—DSH 插件接口规范 V1.0.2](../protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md)
> 本目录记录小七 DSH 插件的内部设计、M0 至 M4 的验证范围及[原生说明语音汇报计划](23-native-progress-voice-plan.md)。安装和复跑命令见 [插件工程](../../dsh-plugin/README.md)。

[Q11 V1.0](../protocols/DSH_KNOWLEDGE_MEMORY_Q11.md) 于 2026-12-12 确认由 Python 网关提供知识与记忆接口。DSH 0.2.2-rc.5 已验证真实模型自主查询合成存档。[模型调用与对照结果](14-q11-validation.md#真实模型自主检索)

## 为什么单独建目录

截至 2026-12-06，本地语音网关提供 HTTP 客户端、15 个 `qi_*` 工具、SSE 消费者和桌面宿主。M2 插件工作区、任务控制、交接摘要和 L1 汇报已通过本机 HTTP/SSE 回归。 [M2 宿主验证](11-m2-host-validation.md)

## 阅读顺序

| 文档 | 内容 | 状态 |
|---|---|---|
| [01 总体设计](01-design-overview.md) | 定位、职责边界、运行形态、内部模块、数据与持久化、工程组织 | 设计草案 |
| [02 dsh-moss-live 复用分析](02-upstream-reuse.md) | 上游 0.1.5 的结构、逐项复用/改造/不复用清单、给网关的经验 | 静态源码审查 |
| [03 DSH 原生接口要点](03-dsh-native-api.md) | Session Controller 与 WebServer 的方法、类型、语义及对设计的约束 | 841f76d 静态审查及本机验证索引 |
| [04 模块详细设计](04-module-design.md) | 宿主适配、鉴权、幂等、会话、绑定、任务状态机、引导、取消、事件、汇报模式、交接摘要、授权、同步 | 设计草案，宿主适配依据真实宿主验证 |
| [05 实施计划与验证](05-implementation-and-validation.md) | 分阶段交付、测试与验收映射、风险、待决问题 | 设计草案 |
| [06 M0 宿主核对结果](06-m0-host-validation.md) | N1–N5、N9、N11 及对 M1 的约束 | 本机桌面版 0.2.1-rc.3 已验证 |
| [07 N8 待处理输入验证](07-n8-pending-input-validation.md) | 审批、阻塞式及定时提问、重连恢复与读取开销 | 本机桌面版 0.2.1-rc.3 已验证 |
| [08 M1 交付与宿主验证](08-m1-host-validation.md) | M1 业务路由、网关互通、持久化与恢复 | 本机真实宿主已联合验证 HTTP/SSE |
| [09 插话行为与误投窗口验证](09-steer-validation.md) | `steer` 在运行中、准备结束、空闲和轮次切换时的去向，提交耗时与跟随延迟 | 本机桌面版 0.2.1-rc.3 已验证，M2 已按条件开放 |
| [10 N7 工作区校验验证](10-n7-workspace-validation.md) | 工作区列表的读取方式、按工作区创建会话与重试、错误码，Q14 建议方案 | 本机桌面版 0.2.1-rc.3 已验证，V1.0.2 已采纳 |
| [11 M2 交付与宿主验证](11-m2-host-validation.md) | 工作区、控制、交接摘要与 L1，含 M1 回归 | 本机真实宿主已联合验证 HTTP/SSE |
| [12 N10 知识与记忆工具的作用域验证](12-n10-tool-scope-validation.md) | 工具按会话作用域注册、撤销、切换、子代理及全局注册对比 | 本机桌面版 0.2.1-rc.3 已验证，真实服务接口依赖 Q11 |
| [13 M3 知识与记忆工具替身验证](13-m3-stub-validation.md) | 绑定授权、重建、卸载、子代理及会话历史 | 本机真实宿主已验证，查询使用固定替身 |
| [14 Q11 记忆查询验证](14-q11-validation.md) | 真实模型自主检索、共享存档、更正删除、服务恢复和权限隔离 | DSH 0.2.2-rc.5 与 Qi Mem 本机验证，实际语音待测 |
| [15 M3 剩余任务与验收计划](15-m3-completion-plan.md) | 真实模型效果复核、软件对照、板端验收、经历候选及资料检索 | 实施计划，按项补充验收证据 |
| [16 M3 检索与隔离复验](16-m3-retrieval-and-isolation.md) | 真实模型对照、故障判分、撤权与未绑定命令工具访问 | 受限目录仿真复验通过，默认继承权限未通过，个人数据暂不启用 |
| [17 工作经历候选与软件交付](17-m3-experience-and-delivery.md) | 提交、审核、确认回查、停用和 M3-6 联审清单 | 本机软件回归通过，跨组签核、合并和发布待完成 |
| [18 M4 软件集成与全语音联调计划](18-m4-software-integration-plan.md) | 插件与双网关整合、L2、真实语音、故障回归和上板交接 | 已交付至 M4-9 的软件记录，真实语音、部署权限及联审待验 |
| [19 M4-1 至 M4-3 复用、宿主与板端工具验证](19-m4-workflow-validation.md) | 固定提交差异、宿主矩阵、工具适配与模拟设备回归 | DSH 0.2.2-rc.5 本机通过，联审和实际语音待完成 |
| [20 M4-4 至 M4-6 事件、交互与语音验证](20-m4-voice-validation.md) | SSE 恢复、播放回执、单选、审批、排队取消和 S1–S8 | 模拟通过，真实工作模型完成合成清单，真实 MOSS 与听感待验 |
| [21 M4-7 至 M4-9 故障回归、自检与上板交接](21-m4-recovery-and-handoff.md) | 干净构建、并发与恢复、权限、自检、回退和上板记录 | 模拟通过，默认文件隔离失败，真实 MOSS 握手返回 429 |
| [22 用 DSH 的阶段性说明和最终回复做语音汇报](22-native-progress-voice-design.md) | 业务内容来源、事件与正文关联、口语改写、回退与隔离 | 复用原生说明的方向已确认，具体方法待验证 |
| [23 原生说明语音汇报实施与验收计划](23-native-progress-voice-plan.md) | 真实长任务观察、终态与进展回放、双网关语音对照和听感验收 | 阶段 1–3 已完成软件验证，阶段 4 已有对照和复述，4B 已收集听感反馈，复述待验，阶段 5 待执行 |
| [24 原生说明观察与双模式回放](24-native-progress-observation.md) | A–D 的正文覆盖、原句与当前通知、合并及归属风险、复跑命令 | 固定替身与真实工作模型已验证，未测口播 |
| [25 终态安全摘录与任务查询验收](25-terminal-result-validation.md) | 正常结束、失败、取消、引导续轮的通知与查询对照 | 真实 DSH、固定替身及模拟 S1–S8 通过，真实工作模型样本离线复核 |
| [26 运行中进展与双模式验收](26-running-progress-validation.md) | 同步编辑、重复说明、失败与过期处理，双模式对照原模板 | 固定回放、真实 DSH 替身、M2、模拟 S1–S8 通过，真实听感另见阶段 4 |
| [27 两条网关的语音对照与听辨](27-voice-comparison.md) | 旧模板、安全稿、真实 MOSS 转写、首段延迟、真人复述和串题修复 | 双网关直读转写一致，听感部分未达标，实体设备待验 |
| [28　4B DeepSeek Flash 语音摘要设计](28-flash-voice-summary-design.md) | V2 专用提示词、七个示例、完整公开正文和口播边界 | 首轮只试 V2，未接入日常播报 |
| [29　4B 实施与验收计划](29-flash-voice-summary-plan.md) | 隔离调用、文字核对、真人听辨、回退与任务背景启用条件 | 已执行首轮，事实复述待验 |
| [30　4B 首轮实测与逐条核对](30-flash-voice-summary-validation.md) | 30 条原文的事实评分、双网关直读、时延与回退 | 27 条双路直读已有听感反馈，摘要延迟超出建议目标，复述待测 |
| [31　自然口语六题复测](31-natural-voice-retest.md) | 改写示例、关键限定、措辞与声音分开评价 | 一人六题，语气均合适，措辞一条顺口、五条一般 |
| [32　纯软件语音对话与写码汇报](32-software-dialogue.md) | 合成语音输入、真实 MOSS 工具调用、真实 DSH 写码测试、主动播报 | 产物与回执通过，含代码答复的汇报丢失结论，复测遇 429 |
| [33　Flash 摘要与 MOSS 提交回复](33-flash-integration.md) | 按需启用 V2.2，已移除关键词筛选、生成后的事实比对和固定提交语音 | 真实 MOSS 复测中提交确认、完成汇报各一次，未上板 |
| [34　文件隔离与 MOSS 握手复验](34-storage-and-moss-handshake.md) | 私有目录、旧数据检查和握手重试 | DSH 合成数据与本地 429 回归通过，日常 ACL、真实云端和实板待验 |
| [35 个人知识库与项目知识空间设计](35-knowledge-spaces-design.md) | 空间归类、工作区授权与本人查询 | 方案 B 已选定，跨模块待联审 |
| [36 知识空间实施计划](36-knowledge-spaces-plan.md) | M3-5 分阶段接入、隔离与回退 | K4 前两轮已执行，实板待验 |
| [37 K0 / K1 本机验证](37-knowledge-spaces-k0-k1.md) | 真实资料库对照、迁移、权限与版本 | 仅合成资料，Q11 资料查询仍关闭 |
| [38 知识库文件权限复测](38-knowledge-storage.md) | 私有目录、旧库拒绝、未绑定宿主读写检查 | 本机合成样例通过，管理鉴权待联审 |
| [39 K2 / K3 工作台与 Q11 验证](39-knowledge-spaces-k2-k3.md) | 双入口鉴权、空间管理、工作区查询与撤权 | 真实 DSH 与离线工作模型替身通过，预览默认开启，待联审 |
| [40 K4 前两轮联合验收](40-knowledge-spaces-k4.md) | B01–B14、真实 DeepSeek、模拟设备与真实 MOSS-Live | B11 严格检查有失败，B13 同身份进程可打开原文，继续限合成资料 |

## 本目录不做的事

- 工作流控制以 [接口规范 V1.0.2](../protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md) 为准，知识与记忆访问以 [Q11 V1.0](../protocols/DSH_KNOWLEDGE_MEMORY_Q11.md) 为准。后续变更按 [团队协作规范第 3 节](../development/TEAM_COLLABORATION_AND_DEVELOPMENT.md#3-接口变更) 处理。
- M2 采用已确认的 L1 结构规则及 A 版交接摘要。文中其他标为“候选”的设计仍待确认。
- 不涉及 ESP32 固件、设备协议、MOSS-Live 协议和网关内部实现。网关侧的改进建议只作为参考列出，由网关负责人决定是否采纳。

## 证据版本

| 对象 | 版本 | 用途 |
|---|---|---|
| [dsh-moss-live](https://github.com/HudsonHuang/dsh-moss-live/tree/7b105402db0c62920022169b9f3c57216507015d) | 0.1.5，commit 7b105402（2026-12-03），MIT | 复用来源 |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/tree/841f76d3c51966375ebed9b25512ebce4ac02079) | commit 841f76d3 | 原生接口依据，与接口规范第 15 节相同 |
| 本机 DSH 桌面版 | 0.2.1-rc.3、Node 24.21.0 | M0 真实宿主；接口差异见 06 |

上游两项为静态阅读依据，本机验证使用已安装的桌面宿主和隔离 profile。
