# 前期技术调研与有效性说明

> 更新日期：2026-11-27。当前架构以 [产品架构 V1.0](../PRODUCT_ARCHITECTURE_V1.0.md) 为准；部署、实现优先级与旧计划的冲突见 [决策记录](../PROJECT_STATUS_AND_DECISIONS.md)。

| 文档 | 当前有效性 |
|---|---|
| [01 MOSS-Live 与云端实时语音架构](01-moss-live-and-cloud-architecture.md) | 历史官方协议快照、语音事件及播放回执参考；自研云端部署、后台委派后置已过期 |
| [02 ESP32-S3 音频与硬件选型](02-esp32s3-audio-hardware.md) | 硬件对比与自研板方向仍适用，具体规格待验证 |
| [03 MVP、风险与分阶段验收计划](03-mvp-validation-and-risks.md) | 旧阶段计划，不作当前执行顺序；音频实验与候选指标可参考 |
| [03 技术风险与待研究问题](03-technical-risks.md) | 旧风险备忘，保留有效风险；新增 DSH 等问题见 V1.0 |
| [04 Korvo-2 参考设计与 MOSS-Live](04-korvo2-v3.1-moss-live-hardware-evaluation.md) | 硬件参考；云端网关描述以本地方案替代 |
| [05 知乎 S3 开放能力与 API](05-zhihu-s3-open-platform-api-inventory.md) | 历史 API、Skill、CLI 及权限资料；正式接入改为 DSH 本地工具 |
| [06 知识与长期记忆架构建议](06-knowledge-base-and-personal-memory-architecture.md) | 早期技术栈、云端数据库及部署建议未冻结，当前部署与权限以 V1.0 为准 |
| [07 Meta Muse 与开源 Agent 参考](07-meta-muse-and-open-source-agent-references.md) | 产品机制参考，不代表复用源码 |
| [知乎开放平台资料索引](zhihu-platform/README.md) | 历史原始资料入口，不改写来源内容 |
| [知识与主动记忆需求](../requirements/01-personal-knowledge-and-proactive-memory.md) | 需求仍适用，新增访问边界与工作经历摘要规则 |
| [自研音频板方案](../hardware/01-esp32-s3-custom-audio-board.md) | 当前硬件候选基线；网关部署改为本地电脑 |

## 证据与使用规则

官方协议、数据手册、源代码按记录日期和版本使用；实际接口与当前版本须重新核对。阶段建议不等于已确认规格，硬件和端到端能力未经实测不宣称通过。旧的云服务器、设备独立运行、云端凭证与旧 MVP 优先级均不是当前开发依据。涉及当前任务分工、里程碑或技术方案时先查 V1.0 与最新决策记录。

历史资料不删除，不以新的判断覆盖原始官方资料。新增结论需注明证据、日期、验证状态和受影响的决策。
