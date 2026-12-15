# 接口规范导航

> 接口文档是跨模块开发契约。状态必须区分设计确认、实现中和联合验收通过；设计文档不代表功能已实现。

| 接口 | 文档 | 状态 |
|---|---|---|
| 本地语音网关 ↔ 小七 DSH 插件 | [接口规范 V1.0.2](LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md) | 设计已确认，M2 的本机 HTTP/SSE 回归已通过。线上 `api_version` 仍为 `1.0`，009 的实际语音与设备验收待执行 |
| ESP32-S3 ↔ 本地语音网关 | 待制定 | 未冻结 |
| 本地语音网关 ↔ 个人知识库 / Qi Mem | 网关内部接入 | Python 网关已集成 Qi Mem 内核。Q11 复用同一实例，资料库已完成[本机服务层 K0 / K1 验证](../dsh-plugin/37-knowledge-spaces-k0-k1.md)，[K2 / K3](../dsh-plugin/39-knowledge-spaces-k2-k3.md) 已在隔离预览验证管理授权与 Q11 受控检索，[K4 前两轮](../dsh-plugin/40-knowledge-spaces-k4.md)已执行，未通过全部隔离检查，待联审 |
| 小七 DSH 插件 ↔ 知识与记忆服务 | [Q11 V1.0](DSH_KNOWLEDGE_MEMORY_Q11.md) | 设计已确认。Python 网关提供本机 HTTP + JSON，独立 Bearer Token，先接记忆查询。[本机记忆查询与真实模型调用记录](../dsh-plugin/14-q11-validation.md)，使用隔离合成存档。[检索与隔离复验](../dsh-plugin/16-m3-retrieval-and-isolation.md)发现默认继承权限下仿真文件可读，[受限目录复验](../dsh-plugin/34-storage-and-moss-handshake.md)通过，个人数据暂不启用。[经历候选](../dsh-plugin/17-m3-experience-and-delivery.md)已完成本机软件回归，需显式开启本机审核。实际语音、资料库和跨组联审待验收 |
| 本地语音网关 ↔ MOSS-Live | 以官方接口与专项适配为依据 | 版本与实现需验证 |

V1.0.1 与 V1.0.2 已于 2026-12-06 确认并合订到规范正文。Q20 会话活动详情对外开放仍是候选。 [M2 验证](../dsh-plugin/11-m2-host-validation.md)

已纳入规范的变更说明：

- [V1.0.1：`/sync` 事件游标字段、`NO_BOUND_SESSION` 状态码、汇报模式默认值](changes/2026-12-06-gateway-dsh-api-v1.0.1.md)
- [V1.0.2：引导返回结构、引导与任务结束、交接摘要 `goal`、过期 L1 播报、任务列表与设置模式返回结构、列出工作区、`WORKSPACE_NOT_FOUND`、按工作区查找会话](changes/2026-12-06-gateway-dsh-api-v1.0.2.md)

## 待评审

[知识空间与工作区授权联审稿](changes/2026-12-14-knowledge-spaces-review.md)涉及可信范围、管理身份、撤权与兼容。现行 Q11 V1.0 不变，工作区资料查询仅在隔离预览验证。预览默认开启，仍需配对和显式授权。[资料路径处理变更](../dsh-plugin/40-knowledge-spaces-k4.md#资料路径处理变更)待联审。

[M4 原生待决答复与语音确认](changes/2026-12-12-m4-interactions-review.md) 为差异与联审材料，尚未确认或注册。继续使用 V1.0.2，见 [M4 宿主与工具验证](../dsh-plugin/19-m4-workflow-validation.md)。 新增路径只在[隔离实验](../dsh-plugin/20-m4-voice-validation.md)中验证。

## 维护要求

- 新接口先审查双方职责、字段、状态语义、错误处理和安全边界，再进入实现。
- 接口变更同步更新本目录索引、项目 README、项目状态记录及受影响的研究/开发文档。
- 不修改 docs/archive/ 中的历史快照。
- 未经联合测试，不得将接口设计标记为实现完成。
