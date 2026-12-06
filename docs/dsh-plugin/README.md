# 小七 DSH 插件设计文档

> 状态：**M0、N8 与 M1 已在本机 DSH 0.2.1-rc.3 验证，009 的实际语音与设备验收待执行**（2026-12-06）
> 产品基线：[产品架构 V1.1](../PRODUCT_ARCHITECTURE_V1.1.md)｜外部接口：[本地语音网关—DSH 插件接口规范 V1.0](../protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md)
> 本目录记录小七 DSH 插件的内部设计和 M0 验证结果。安装和复跑命令见 [插件工程](../../dsh-plugin/README.md)。

## 为什么单独建目录

截至 2026-12-06，本地语音网关已经实现 V1.0 契约的调用方（HTTP 客户端、14 个 `qi_*` 工具、SSE 消费者、桌面宿主）。M1 插件提供本机联调所需的观察和控制路由，已与网关的 HTTP/SSE 实现互通。 [M1 宿主验证](08-m1-host-validation.md)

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
| [09 插话行为与误投窗口验证](09-steer-validation.md) | `steer` 在运行中、准备结束、空闲和轮次切换时的去向，提交耗时与跟随延迟 | 本机桌面版 0.2.1-rc.3 已验证；按条件开放已确认，M2 待实现 |
| [10 N7 工作区校验验证](10-n7-workspace-validation.md) | 工作区列表的读取方式、按工作区创建会话与重试、错误码，Q14 建议方案 | 本机桌面版 0.2.1-rc.3 已验证；Q14 已确认，接口待网关确认 |

## 本目录不做的事

- 不改变接口规范 V1.0 的字段、状态与错误码。设计中发现的契约缺口列在 [05 待决问题](05-implementation-and-validation.md#5-待决问题)，须按 [团队协作规范第 3 节](../development/TEAM_COLLABORATION_AND_DEVELOPMENT.md#3-接口变更) 走接口变更流程。
- 不冻结 L0/L1/L2 判断算法、重要性阈值、摘要生成方式、模型、存储引擎、知识库/Qi Mem 接口或团队分工。文中标为“候选”“建议”的内容均待确认。
- 不涉及 ESP32 固件、设备协议、MOSS-Live 协议和网关内部实现。网关侧的改进建议只作为参考列出，由网关负责人决定是否采纳。

## 证据版本

| 对象 | 版本 | 用途 |
|---|---|---|
| [dsh-moss-live](https://github.com/HudsonHuang/dsh-moss-live/tree/7b105402db0c62920022169b9f3c57216507015d) | 0.1.5，commit 7b105402（2026-12-03），MIT | 复用来源 |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/tree/841f76d3c51966375ebed9b25512ebce4ac02079) | commit 841f76d3 | 原生接口依据，与接口规范第 15 节相同 |
| 本机 DSH 桌面版 | 0.2.1-rc.3、Node 24.21.0 | M0 真实宿主；接口差异见 06 |

上游两项为静态阅读依据，本机验证使用已安装的桌面宿主和隔离 profile。
