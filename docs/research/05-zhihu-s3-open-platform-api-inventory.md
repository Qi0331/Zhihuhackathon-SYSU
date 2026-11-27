# 05. 知乎黑客松 S3 开放能力与 API 接入调研

> **2026-11-27 接入决策替代：** 当前以 [V1.0](../PRODUCT_ARCHITECTURE_V1.0.md) 为准，知乎 CLI / Skill 作为 DSH 本地工作工具，不再限定为研发调试用途；ESP32 不运行 CLI。正文自研云端 Tool Router、HTTP 优先、云主机/AI Works 部署及云端凭证位置是历史建议，不作为当前要求；凭证由受控本地服务安全管理，不进固件、前端、Git 或日志。原 API、OAuth、MCP、额度和 Skill 版本资料保留为历史快照，实际调用尚待验证。

> 整理日期：2026-11-21  
> 依据：用户提供的《知乎黑客松 S3 技术指南》及 `zhihu-cli-skill.zip`（manifest 标注 Skill 0.7.5、CLI 最低版本 0.6.1）  
> 状态：已阅读资料并形成接入建议；**尚未安装 CLI、配置凭证或实际调用接口**

## 一、结论摘要

知乎提供的能力不只是“搜索 API”，还覆盖知识库检索、知乎直答、站内/全网搜索、热榜、问题发现、OAuth 用户身份、用户创作/关注/收藏、额度查询和部分内容工具。

对小七而言，最有价值的不是把所有接口都接上，而是把它们放到清晰的产品职责中：

1. **MOSS-Live 继续作为实时语音主引擎**，负责自然对话、语音理解、回答生成和原生打断。
2. **小七自己的云端知识服务**负责个人文档、团队资料、长期记忆、权限、来源和版本。
3. **知乎知识库 API**作为可选的托管知识源/共享资料源，先验证其访问权限、检索质量和来源元数据，再决定使用范围。
4. **知乎搜索、全网搜索、热榜、问题发现**作为实时外部知识工具，由云端按需调用。
5. **知乎直答**作为可选的独立检索回答/深度研究能力，不默认嵌套在每轮 MOSS 对话中，避免重复推理和额外延迟。
6. **OAuth**用于用户自愿绑定知乎账号；Access Secret、OAuth App Key 和用户 OAuth Token 必须留在云端。
7. **PDF 解析/PPT 生成**在资料中被提及，但当前 Skill/API 资料未给出完整调用契约，暂不纳入 MVP。

这是一套能真正利用赛事 API，同时不把小七的核心数据和隐私控制权完全交给外部平台的方案。

## 二、两份资料分别提供了什么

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

CLI 适合研发、调试和人工研究工作流；小七正式运行时不应在 ESP32 上运行 CLI。云端产品应通过后端适配器直接调用 HTTP API 或现有 MCP 服务。

## 三、开放能力清单与小七用途

| 能力 | 资料中提供的功能 | 小七中的建议用途 | 优先级 |
|---|---|---|---|
| 知乎站内搜索 | 搜索知乎问题、回答和文章，返回摘要、作者、链接 | 用户要求“查知乎/看看大家怎么说”时检索 | P1 |
| 全网搜索 | 搜索外部网页，可按站点、发布时间筛选 | 查询最新技术资料、官网公告和外部证据 | P1 |
| 知乎热榜 | 当前热榜标题、链接、缩略图、摘要 | 用户问热点、每日话题或主动发现内容 | P2 |
| 知乎直答 | 快速、深度思考、智能检索回答；HTTP API 支持 SSE | 单独的“知乎深度研究/第二意见”模式 | P2 |
| 问题发现 | 按当前调用账号画像或主题推荐问题；读取回答摘要 | 兴趣探索、话题发现；不作为核心知识库 | P2 |
| 知识库 | 列表、内容列表、单文件上传、RAG 检索 | 接入赛事/团队共享资料或用户授权的外部知识源 | P0（先做能力验证） |
| OAuth 用户身份 | 用户登录、获取基础资料 | 设备绑定、个性化账户体系 | P1 |
| 用户数据 | 创作列表、关注、收藏夹、近期收藏 | 用户主动授权后做兴趣导入/个性化 | P2 |
| 创作分析 | 本人全文、评论、账号/单篇统计 | 创作者分析类扩展功能 | P3 |
| 内容工具 | PDF 解析、知乎内容生成 PPT | 后续文档处理与内容生成 | P3，接口待补 |
| 额度查询 | 查询各 API 额度、已用和剩余 | 研发阶段观察额度；产品侧按需监控 | P1 |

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
| Access Secret | 开放平台调用方鉴权 | 小七云端 Secret Store |
| OAuth App Key | 代表小七应用交换用户 Token | 仅小七后端 |
| OAuth access_token | 代表完成授权的知乎用户 | 仅小七后端，按用户隔离 |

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

对小七云端来说，直接 HTTP API 更容易精确控制 JSON 字段、超时、缓存、错误码和审计；若以后要连接通用 MCP Agent，再使用官方 MCP 服务。**不需要为使用知乎 API 而额外自建一个 MCP Server。**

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
- 设备只持有小七设备身份凭证，连接小七自己的 WSS Voice Gateway。
- Voice Gateway 使用服务端 Secret Store 保存开放平台凭证。
- 每个 OAuth 用户的 Token 与小七内部 user_id 绑定，不能跨用户混用。
- 不因用户 OAuth 失败而静默退回到 Access Secret 所属账号的数据。
- 用户资料、关注、收藏、创作内容只按明确授权和实际产品功能最小读取；不默认批量同步。
- 对知乎内容遵守平台 API 规则和赛事规范，不通过未授权爬虫补齐接口缺失内容。
- 上传到外部知识库前明确告诉用户资料将存储在哪里、谁能访问、如何删除。

## 五、赛事资源与部署对小七的影响

### 5.1 看山工作台 Token

S3 指南称参赛用户可领取价值 800 美元的看山工作台 Token。它是工作台权益，不等于知乎开放平台 API 的每日额度，也不能据此认定可抵扣 MOSS-Live 费用。具体可用模型、产品范围、领取时限和有效期应在工作台/赛事页面核实。

### 5.2 AI Works

指南明确指出 AI Works 当前不提供独立数据库托管，并建议数据库项目将数据文件化为 JSON。这个建议适用于简单、低并发、可重建的数据展示 Demo，不适合作为小七正式知识库和实时语音系统的长期存储方案：
- 多用户写入、并发访问、权限隔离和更新冲突需要数据库。
- 文档向量索引和检索需要持久化索引。
- Voice Gateway 需要持续运行的 WebSocket 长连接。
- JSON 文件不能替代带事务、索引、并发控制和备份能力的数据库。

AI Works 可以作为作品介绍页、静态展示或轻量前端 Demo。核心 Voice Gateway 和知识服务应使用支持持续进程、WSS、数据库、对象存储和 Secret 管理的云主机/容器平台；CloudBase 可列为候选，但需单独验证其长连接、数据库和部署约束。

### 5.3 赛事时间点（按随附赛事资料）

- 报名截止：2026-12-04 23:59。
- 作品提交窗口：2026-12-05 10:00 至 2026-12-07 10:00。
- 初审：2026-12-07 至 2026-12-11。
- 决赛：2026-12-19。
- 硬件作品提交需写明完整操作流程和运行环境，建议准备演示视频。
- 作品说明计划书需写明目标用户、痛点、核心体验、技术方案、使用的知乎开放能力及其实际作用。

## 六、对小七 MVP 的产品化建议：要让知乎 API 成为真实体验

比赛作品不能只是“后台接了 API”，用户应该能明显感受到知乎开放能力带来的价值。建议 MVP 至少展示两条可体验的链路：

1. **个人资料问答**：用户上传一份非敏感资料，走知识库上传/检索；答案同时显示资料来源。知乎 Knowledge API 的检索来源字段必须先实测；如果不足以提供页码和引用，则用小七自有 RAG 提供可靠引用，知乎知识库作为可选检索源。
2. **知乎观点查询**：用户语音说“查一下知乎上大家怎么看某个问题”，小七调用知乎站内搜索，回答时保留来源链接/作者信息。需要最新官方事实时再并行或补充全网搜索。

可选展示：用户问“今天有什么值得聊的热点”，调用知乎热榜；用户明确要求深度研究时切换到知乎直答。OAuth 账号绑定可以作为后续增强，不要为了展示登录而牺牲核心语音体验。

这样既能证明产品确实使用知乎 API，也能把 MOSS-Live 的自然语音和打断作为核心交互特色。

## 七、小七接入优先级

### P0：知识库能力验证
- 查看赛事账号当前可访问的知识库。
- 确认团队是否已有可共享的知识库。
- 上传少量测试资料，验证解析状态、检索质量、延迟、权限和结果来源字段。
- 查询当前 `knowledge` 额度，不假设额度数值。

### P1：产品核心 API
- 接入知乎搜索和全网搜索。
- 接入知乎知识库检索适配器。
- 设计 OAuth 账号绑定，但先完成 state/回调安全问题确认。
- 将所有调用统一放在云端工具路由器后面。

### P2：可见的产品增强
- 热榜和主题问题发现。
- 知乎直答作为显式“深度研究/第二意见”工具。
- 经用户授权后读取知乎收藏/关注/创作摘要，用于兴趣初始化。

### P3：扩展能力
- PDF 解析、PPT 生成，等待完整官方接口文档。
- 创作者数据分析等非核心功能。

## 八、官方/原始资料入口

- [知乎数据开放平台](https://developer.zhihu.com/)
- [开放平台个人中心与额度](https://developer.zhihu.com/profile)
- [开放平台文档中心](https://developer.zhihu.com/docs?key=zhihu_cli)
- [S3 黑客松活动页](https://www.zhihu.com/hackathon?activity_code=zhihu_hackathon_2026_p3)
- [S3 开发者手册](https://pcnsiq9mmnww.feishu.cn/wiki/W1DVwHiJSigXq1k6ys7cHTuOnBe)
- [知乎 OAuth 授权入口](https://openapi.zhihu.com/authorize)
- [知乎项目广场](https://www.zhihu.com/project-square)

## 九、当前未完成事项

- 未安装 Skill/CLI，未执行其 setup 脚本。
- 未取得或配置 Access Secret、App ID、App Key。
- 未调用 quota，故不知道本账号当前实际额度。
- 未查看任何真实知识库，也未验证共享权限。
- 未上传测试文件或运行检索。
- 未完成 OAuth 实际回调安全验证。
- 未获得 PDF/PPT 工具完整接口契约。

这些都应作为后续验证任务，而不是写成已经完成的功能。
