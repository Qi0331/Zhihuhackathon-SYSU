# 小七 DSH 插件设计文档

> 状态：**设计草案，待团队评审；已规划但尚未实现**（2026-12-06）
> 产品基线：[产品架构 V1.1](../PRODUCT_ARCHITECTURE_V1.1.md)｜外部接口：[本地语音网关—DSH 插件接口规范 V1.0](../protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md)
> 本目录描述架构图中“小七 DSH 插件”的内部设计。它不修改接口规范，不代表插件已经编写、安装或联调。

## 为什么单独建目录

截至 2026-12-06，本地语音网关已经实现 V1.0 契约的调用方（HTTP 客户端、14 个 `qi_*` 工具、SSE 消费者、桌面宿主），但仓库中没有契约的服务端。任务 009 真实联调所需的“正在运行的 V1.0 本机 HTTP/SSE 路由”还不存在。本目录为该插件提供设计依据，并记录从 dsh-moss-live 复用什么、新增什么。

## 阅读顺序

| 文档 | 内容 | 状态 |
|---|---|---|
| [01 总体设计](01-design-overview.md) | 定位、职责边界、运行形态、内部模块、数据与持久化、工程组织 | 设计草案 |
| [02 dsh-moss-live 复用分析](02-upstream-reuse.md) | 上游 0.1.5 的结构、逐项复用/改造/不复用清单、给网关的经验 | 静态源码审查 |
| [03 DSH 原生接口要点](03-dsh-native-api.md) | Session Controller 与 WebServer 的方法、类型、语义及对设计的约束 | 基于 DSH 源码 841f76d 静态审查；本机版本未核对 |
| [04 模块详细设计](04-module-design.md) | 鉴权、幂等、会话、绑定、任务状态机、引导、取消、事件、汇报模式、交接摘要、授权、同步 | 设计草案 |
| [05 实施计划与验证](05-implementation-and-validation.md) | 分阶段交付、测试与验收映射、风险、待决问题 | 设计草案 |

## 本目录不做的事

- 不改变接口规范 V1.0 的字段、状态与错误码。设计中发现的契约缺口列在 [05 待决问题](05-implementation-and-validation.md#5-待决问题)，须按 [团队协作规范第 3 节](../development/TEAM_COLLABORATION_AND_DEVELOPMENT.md#3-接口变更) 走接口变更流程。
- 不冻结 L0/L1/L2 判断算法、重要性阈值、摘要生成方式、模型、存储引擎、知识库/Qi Mem 接口或团队分工。文中标为“候选”“建议”的内容均待确认。
- 不涉及 ESP32 固件、设备协议、MOSS-Live 协议和网关内部实现。网关侧的改进建议只作为参考列出，由网关负责人决定是否采纳。

## 证据版本

| 对象 | 版本 | 用途 |
|---|---|---|
| [dsh-moss-live](https://github.com/HudsonHuang/dsh-moss-live/tree/7b105402db0c62920022169b9f3c57216507015d) | 0.1.5，commit 7b105402（2026-12-03），MIT | 复用来源 |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/tree/841f76d3c51966375ebed9b25512ebce4ac02079) | commit 841f76d3 | 原生接口依据，与接口规范第 15 节相同 |
| 本机 DSH 桌面版 | 0.2.1-rc.3（`~/.dsh/dsh-runtimes` 记录） | 尚未核对其接口与上述源码是否一致 |

以上均为静态阅读证据，未安装或运行。
