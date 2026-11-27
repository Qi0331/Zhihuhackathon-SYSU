# 05. 知乎开放能力与 DSH 工具接入

> 2026-11-27 整理；接口资料基于 2026-11-21 的 S3 技术指南与 zhihu-cli-skill.zip，Skill 0.7.5、CLI 最低兼容 0.6.1 为历史快照。未记录安装、凭证配置或真实 API 调用验证。

## 1. 当前接入范围

以 [产品架构 V1.0](../PRODUCT_ARCHITECTURE_V1.0.md) 为准：知乎 CLI / Skill 在用户本地电脑作为 DSH 工作智能体的工具之一，不在 ESP32 运行。MOSS-Live 可向绑定工作会话委派需要知乎工具的任务；DSH 调用工具、处理结果，并经插件回传进度或结论。个人知识与长期记忆独立管理，不把公开检索结果自动变为个人事实。

先验证 CLI 安装、Skill 与 DSH 兼容性、凭证和实际调用；知乎搜索、全网搜索、知乎直答、知识库检索等按场景选择。OAuth、内容工具及其他能力并非全部承诺实现。

## 2. 原始资料

### 资料内容

### 2.1《知乎黑客松 S3 技术指南》

指南介绍了赛事开发流程、开放能力、OAuth、看山工作台和 AI Works 部署：

- 推荐安装赛事版 Zhihu CLI Skill，并在知乎数据开放平台创建 Access Secret。
- 通过知乎搜索、全网搜索等能力进行选题研究和资料核对。
- 提供知乎热榜、知乎直答、问题发现、创作分析、个人积累、知识库、内容工具、OAuth 和额度查询等能力。
- 看山工作台提供价值 800 美元的赛事 Token 权益（具体领取、可用产品范围和有效期仍以赛事规则/工作台显示为准）。
- AI Works 支持源码包部署；指南明确指出当前不支持独立数据库托管，适合不依赖数据库的项目或前端展示型 Demo。
- 指南建议复杂架构使用云主机，常规项目可评估 CloudBase 等一站式部署平台。

指南称提供“11 个品类”，但正文表格可直接数出的类别为 10 项；CLI Skill 的额度接口又列出 9 个额度组。**能力类别、接口数量和额度分组不是同一统计口径，不能直接互相换算。**

### 2.2《zhihu-cli-skill.zip》

压缩包 manifest 标注：

- Skill：`zhihu`
- Skill 版本：`0.7.5`
- CLI 最低兼容版本：`0.6.1`
- 支持平台：macOS ARM64/AMD64、Windows AMD64、Linux AMD64/ARM64。

该 ZIP 是 Agent Skill 与安装/运行脚本包，**不是已经编译好的 CLI 二进制**。安装脚本会从知乎官方 CDN 获取对应平台 CLI。当前没有执行其中的安装脚本，也没有配置 Access Secret；这样做需要用户明确授权并提供凭证。

CLI / Skill 在本地 DSH 工具环境使用，安装及适配待验证。HTTP/MCP 作为接口参考。

## 3. 接口资料快照

以下保留原资料的参数、鉴权和能力限制，调用前重新核对版本及权限。

### 3.1 知乎搜索

HTTP：
- `GET https://developer.zhihu.com/api/v1/content/zhihu_search`
- 参数：`Query` 必填，`Count` 默认 10、最大 10。
- 返回标题、类型、内容摘要、URL、作者、赞同数、评论数、权威等级、排序分数等。
- 当前资料说明 `HasMore` 固定为 false；不要假设可翻页或获得全文。

### 3.2 全网搜索

HTTP：
- `GET https://developer.zhihu.com/api/v1/content/global_search`
- 参数：`Query` 必填，`Count` 最大 20。
- `SearchDB`：`all`、`realtime`、`static`。
- `Filter` 支持 `host` 与秒级 `publish_time`，可用大写 `AND`、`OR` 和括号组合。
- 返回摘要与来源链接；`HasMore` 存在，但资料没有给出可供稳定分页的游标字段，不应自行计算分页。

### 3.3 热榜

HTTP：
- `GET https://developer.zhihu.com/api/v1/content/hot_list`
- `Limit` 默认 30，最大 30。
- 仅列出问题和文章两类热榜内容；缩略图或摘要可能为空。
- 热榜只反映当前热度，不等于事实核查结果。

### 3.4 知乎直答

HTTP：
- `POST https://developer.zhihu.com/v1/chat/completions`
- 请求字段当前明确支持：`model`、`messages`、`stream`。
- 模型：`zhida-fast-1p5`、`zhida-thinking-1p5`、`zhida-agent`。
- `stream=true` 返回 SSE；非流式返回完整 JSON。
- 文档明确提醒其他请求字段不保证生效；不要擅自假设支持工具调用、函数调用或额外参数。

建议小七默认仍由 MOSS-Live 回答。知乎直答可以在用户明确要求“用知乎直答/深度研究”或需要独立第二意见时调用，不要每轮语音问答都先调用一次直答再让 MOSS 重写。

### 3.5 问题发现与回答摘要

- `GET /api/v1/user/question_recommendations`：不传 Query 时按 Access Secret 所属账号画像推荐；传 Query 时按主题推荐；Count 为 1–20。
- `GET /api/v1/content/question_answers`：根据完整问题 URL 返回回答摘要，Limit 为 1–50，支持服务端 NextOffset 分页。
- 返回的 Summary 是平台提供的摘要/截取内容，不是完整回答全文。
- 两项共用 `question_discovery` 额度。

### 3.6 知乎知识库 API（重点）

四个 HTTP 接口：

| 操作 | 接口 | 关键参数/返回 |
|---|---|---|
| 列出知识库 | `GET /api/v1/knowledge/bases?Scope=all` | Scope：all/created/subscribed；返回 KnowledgeBaseID、Name、Relation、Visibility、ContentCount 等；不分页 |
| 列出知识库内容 | `GET /api/v1/knowledge/bases/{KnowledgeBaseID}/items` | Limit 1–20；使用服务端不透明 Cursor/NextCursor 分页 |
| 上传文件 | `POST /api/v1/knowledge/files` | multipart 单文件，最大 100 MiB；可指定 KnowledgeBaseID，省略时使用当前用户默认知识库 |
| RAG 检索 | `POST /api/v1/knowledge/search` | Query、KnowledgeBaseIDs 和/或 RecallScopes、Limit 1–10 |

RAG 检索请求示例（仅展示字段形状，不含真实凭证）：

```json
{
  "Query": "用户提出的问题",
  "KnowledgeBaseIDs": ["十进制字符串形式的知识库 ID"],
  "RecallScopes": ["personal"],
  "Limit": 5
}
```

RecallScopes 支持：
- `personal`
- `subscription`
- `public`

关键限制：
1. 上传接口是有副作用的 POST，不自动重试。超时后先查询 items 核对是否已上传，不能直接重复上传。
2. 文件上传、知识库列表、内容列表和检索共用 `knowledge` 额度。
3. 文件处理状态可能返回 40005（处理中）或 40006（解析失败）。
4. 当前文档将检索结果描述为有序 `Content: array[string]`，没有明确承诺每条结果都带文件 ID、页码、段落 ID 或稳定引用锚点。
5. 文档列出了“列出、列内容、上传、检索”，没有给出完整的知识库创建、删除、改名、成员授权/撤销 API。
6. 知识库 API 的鉴权是开放平台 Access Secret；资料没有说明可直接用普通用户 OAuth Token 访问知识库 API。

**因此：不能据现有资料认定一个团队 Access Secret 就能安全地为所有小七用户管理各自的私人知识库。** 需要先通过实际账号和权限测试确认知识库可见性、成员共享、Scope 语义和结果溯源能力。

### 3.7 OAuth 与用户数据

黑客松 OAuth 基本流程：
1. 浏览器跳转到 `https://openapi.zhihu.com/authorize`，携带登记的 redirect_uri、app_id 和 response_type=code。
2. 用户完成知乎授权后回调；随附协议资料记录的历史实测参数名为 `authorization_code`。
3. 后端将回调码作为 `code` 表单字段，POST 到 `https://openapi.zhihu.com/access_token`，换取 OAuth access_token。
4. 使用 `GET https://openapi.zhihu.com/user` 获取授权用户基础信息。

随附通用 OAuth 文档的示例响应包含 `expires_in: 3600`，但没有给出 refresh token、revoke 或完整过期处理协议。正式上线前必须向平台确认。

必须区分三种凭证：

| 凭证 | 作用 | 放置位置 |
|---|---|---|
| Access Secret | 开放平台调用方鉴权 | 本地受控凭证存储 |
| OAuth App Key | 代表小七应用交换用户 Token | 仅小七本地受控服务 |
| OAuth access_token | 代表完成授权的知乎用户 | 仅小七本地受控服务，按用户隔离 |

黑客松资料说明：
- App ID / App Key 从赛事页面获取；资料没有保证开发阶段可以提前领取。
- 授权入口：`https://openapi.zhihu.com/authorize`。
- Token 交换：`POST https://openapi.zhihu.com/access_token`。
- 基础资料：`GET https://openapi.zhihu.com/user`，使用 OAuth Bearer Token。
- 基础资料中的 uid 为 int64，可能超过 JavaScript 安全整数范围，必须无损解析后按字符串保存。
- 创作列表、关注、收藏等用户数据接口需要 Access Secret + `X-OAuth-Token` + 秒级 `X-Request-Timestamp`。
- 用户数据只在公开范围和授权范围内返回，不能假设可读私密内容。
- 本人全文、评论和创作统计的身份限制不同，不可随意通过 OAuth 切换目标用户。

安全待确认：
- 现有 OAuth 资料记录历史回调没有返回 `state`；PKCE、scope、拒绝授权回调、refresh token、revoke 等协议细节也不完整。
- 在这些问题得到平台确认前，不应把当前 OAuth 方案当作已经满足生产安全要求。
- 用户登录不是知识库访问授权；OAuth 登录成功不代表小七获得了该用户的所有知乎数据或知识库权限。

### 3.8 MCP 服务

资料列出 4 个现成 MCP 服务：
- 全网搜索：MCP over SSE，工具 `global_search`，SSE 地址 `https://developer.zhihu.com/api/mcp/global_search/v1/sse`。
- 知乎热榜：MCP over SSE，工具 `hot_list`，SSE 地址 `https://developer.zhihu.com/api/mcp/hot_list/v1/sse`。
- 知乎搜索：MCP over SSE，工具 `zhihu_search`，SSE 地址 `https://developer.zhihu.com/api/mcp/zhihu_search/v1/sse`。
- 知乎直答：MCP Streamable HTTP，工具 `zhida`，地址 `https://developer.zhihu.com/api/mcp/zhida/v1/stream`。

这些服务均使用 Access Secret 鉴权。搜索/热榜的工具结果以 XML 文本封装；直答 MCP 工具默认等待完整结果。当前 MCP 服务仅提供工具能力，不提供 resources/prompts。

HTTP 与 MCP 是可参考的官方接口形式；当前产品优先验证 DSH 的本地知乎 CLI / Skill，是否额外采用 HTTP 或 MCP 待定。**不需要为使用知乎 API 而额外自建一个 MCP Server。**

### 3.9 内容工具与额度

资料提到 PDF 解析、知乎回答/文章生成 PPT，并在额度体系中单列 `tools`。CLI Skill 资料说明 PDF 解析和 PPT 生成共用 `tools` 统一额度。但压缩包内的 HTTP API、MCP 和 CLI 命令文档没有提供足够完整的工具端点、请求参数、响应结构、文件限制和错误处理。

因此目前只能把它们记为赛事权益/候选能力，不能凭名称自行编造接口。

额度 API：
- `GET https://developer.zhihu.com/api/v1/quota`
- 可查询 `global_search`、`zhihu_search`、`hot_list`、`question_discovery`、`zhida_openai`、`tools`、`knowledge`、`user_data`、`creator`。
- 返回 TotalQuota、TotalUsed、RemainingQuota。
- 额度按账号自然日统计，实际值必须实时查询；额度查询本身不消耗业务额度。

## 四、鉴权和安全边界

- MOSS API Key、知乎 Access Secret、OAuth App Key 和用户 OAuth Token 均不得写入 ESP32 固件、Git 仓库、前端代码或日志。
- 设备只持有小七设备身份凭证，连接小七本地电脑网关（协议待定）。
- 本地 CLI 或受控服务通过安全配置保存开放平台凭证。
- 每个 OAuth 用户的 Token 与小七内部 user_id 绑定，不能跨用户混用。
- 不因用户 OAuth 失败而静默退回到 Access Secret 所属账号的数据。
- 用户资料、关注、收藏、创作内容只按明确授权和实际产品功能最小读取；不默认批量同步。
- 对知乎内容遵守平台 API 规则和赛事规范，不通过未授权爬虫补齐接口缺失内容。
- 上传到外部知识库前明确告诉用户资料将存储在哪里、谁能访问、如何删除。

## 五、验证重点

- 确认 CLI/Skill 版本、安装与 DSH 工具发现，配置安全凭证并查询真实额度。
- 通过绑定会话调用搜索/直答等工具，保留结果来源、错误与状态；测试主动汇报和用户干预。
- 若接入知乎知识库，验证 Scope、共享权限、来源元数据、上传状态和检索质量。
- 若接入 OAuth，验证授权范围、回调防护、过期与撤销；未明确授权不读取私人资料。
- 赛事部署资源和旧计划见 [历史归档](../archive/pre-v1.0/docs/research/05-zhihu-s3-open-platform-api-inventory.md)，不作为当前部署要求。

## 六、官方/原始资料入口

- [知乎数据开放平台](https://developer.zhihu.com/)
- [开放平台个人中心与额度](https://developer.zhihu.com/profile)
- [开放平台文档中心](https://developer.zhihu.com/docs?key=zhihu_cli)
- [S3 黑客松活动页](https://www.zhihu.com/hackathon?activity_code=zhihu_hackathon_2026_p3)
- [S3 开发者手册](https://pcnsiq9mmnww.feishu.cn/wiki/W1DVwHiJSigXq1k6ys7cHTuOnBe)
- [知乎 OAuth 授权入口](https://openapi.zhihu.com/authorize)
- [知乎项目广场](https://www.zhihu.com/project-square)

## 七、当前未完成事项

- 未安装 Skill/CLI，未执行其 setup 脚本。
- 未取得或配置 Access Secret、App ID、App Key。
- 未调用 quota，故不知道本账号当前实际额度。
- 未查看任何真实知识库，也未验证共享权限。
- 未上传测试文件或运行检索。
- 未完成 OAuth 实际回调安全验证。
- 未获得 PDF/PPT 工具完整接口契约。

这些都应作为后续验证任务，而不是写成已经完成的功能。
