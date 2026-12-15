# 技术调研导航

> 2026-12-05｜当前有效产品边界以 [产品架构 V1.1](../PRODUCT_ARCHITECTURE_V1.1.md) 为准。接口与技术栈未经验证不冻结。

| 方向 | 文档 | 状态 |
|---|---|---|
| 产品介绍 | [项目介绍 V2.0](../PRODUCT_INTRODUCTION_V2.md) | 产品展示材料；V1.1 仍为技术架构基线 |
| 实时语音与工作控制 | [MOSS-Live 与 DSH 接入](01-moss-live-and-dsh-integration.md) | 协议历史快照、接入待验证 |
| 硬件 | [ESP32-S3 选型](02-esp32s3-audio-hardware.md) / [Korvo-2 参考设计](04-korvo2-v3.1-moss-live-hardware-evaluation.md) | 候选硬件研究 |
| 开源复用 | [小智与 dsh-moss-live 源码及功能差距](08-open-source-reuse-and-plugin-gaps.md) | 独立固件方案 B 已确认；版本演进、初步复用清单、接口候选；构建及联调待验证 |
| 风险 | [当前技术风险](03-technical-risks.md) | 待研究事项，不是排期 |
| 音频 | [音频验证方法](audio-test-reference.md) | 候选实验参考，不是验收承诺 |
| 知乎 | [CLI 与 API](05-zhihu-s3-open-platform-api-inventory.md) / [原始资料索引](zhihu-platform/README.md) | 历史接口快照，实际调用待验证 |
| 个人智能 | [知识库与长期记忆](06-knowledge-base-and-personal-memory-architecture.md) / [Meta Muse 与开源参考](07-meta-muse-and-open-source-agent-references.md) | [Q11](../protocols/DSH_KNOWLEDGE_MEMORY_Q11.md) 已复用网关内 Qi Mem，[本机记忆查询已验证](../dsh-plugin/14-q11-validation.md)。资料库按[项目知识空间方案 B](../dsh-plugin/35-knowledge-spaces-design.md)完成 K0 / K1 本机验证和 [K2 / K3 隔离预览](../dsh-plugin/39-knowledge-spaces-k2-k3.md)，跨模块接入待联审，暂不优化检索 |

本地语音网关与 DSH 插件的外部 API 契约已单独整理为 [接口规范 V1.0](../protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md)，当前为设计已确认、实现与联合验收待验证。插件内部设计草案见 [DSH 插件设计文档](../dsh-plugin/README.md)。

旧部署、旧排期及旧分工不在本目录中作为现行方案保留，完整旧研究可在 [历史归档](../archive/README.md) 中追溯。原始来源摘录保留其历史语境，不构成项目开发指令。
