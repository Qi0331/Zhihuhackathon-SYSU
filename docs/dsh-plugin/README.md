# 小七 DSH 插件设计文档

> 状态：**M2 与 M3 替身阶段已在本机 DSH 0.2.1-rc.3 验证，009 的实际语音与设备验收待执行**（2026-12-06）
> 产品基线：[产品架构 V1.1](../PRODUCT_ARCHITECTURE_V1.1.md)｜外部接口：[本地语音网关—DSH 插件接口规范 V1.0.2](../protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md)
> 本目录记录小七 DSH 插件的内部设计和 M0 验证结果。安装和复跑命令见 [插件工程](../../dsh-plugin/README.md)。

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

## 本目录不做的事

- 跨模块的字段、状态和错误码以 [接口规范 V1.0.2](../protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md) 为准。后续变更按 [团队协作规范第 3 节](../development/TEAM_COLLABORATION_AND_DEVELOPMENT.md#3-接口变更) 处理。
- M2 采用已确认的 L1 结构规则及 A 版交接摘要。文中其他标为“候选”的设计仍待确认。
- 不涉及 ESP32 固件、设备协议、MOSS-Live 协议和网关内部实现。网关侧的改进建议只作为参考列出，由网关负责人决定是否采纳。

## 证据版本

| 对象 | 版本 | 用途 |
|---|---|---|
| [dsh-moss-live](https://github.com/HudsonHuang/dsh-moss-live/tree/7b105402db0c62920022169b9f3c57216507015d) | 0.1.5，commit 7b105402（2026-12-03），MIT | 复用来源 |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/tree/841f76d3c51966375ebed9b25512ebce4ac02079) | commit 841f76d3 | 原生接口依据，与接口规范第 15 节相同 |
| 本机 DSH 桌面版 | 0.2.1-rc.3、Node 24.21.0 | M0 真实宿主；接口差异见 06 |

上游两项为静态阅读依据，本机验证使用已安装的桌面宿主和隔离 profile。
