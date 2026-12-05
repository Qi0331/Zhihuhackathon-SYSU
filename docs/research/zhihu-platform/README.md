# 知乎黑客松开放平台资料索引

> 整理日期：2026-11-21；项目接入边界更新：2026-11-27  
> 资料来源：用户上传的两个 ZIP 压缩包  
> 用途：小七项目的赛事能力盘点、API 接入与知识库架构研究

## 一、输入资料

### 1.《知乎黑客松 S3-技术指南.zip》

包含：
- `知乎黑客松S3- 技术指南.md`
- 多张截图、图片和一段视频。

其中 Markdown 正文已整理为 [S3 技术指南文本摘录](source/s3-technical-guide.md)。为避免仓库被大量非必要媒体文件占用，本仓库没有复制原 ZIP 中的图片和视频附件；原压缩包仍由项目成员本地保存。

### 2.《zhihu-cli-skill.zip》

压缩包内 `manifest.json` 标注：
- Skill 版本：0.7.5
- 最低 CLI 版本：0.6.1
- 支持 macOS、Windows、Linux 的指定架构。

这是 Agent Skill 包，内含 Skill 文档和安装/运行脚本，不是 CLI 二进制本身。当前没有执行安装脚本，没有配置 Access Secret，也没有调用实际业务 API。

## 二、调研整理文档

- [知乎 S3 开放能力与 API 接入调研](../05-zhihu-s3-open-platform-api-inventory.md)
- [小七知识库与长期记忆架构建议](../06-knowledge-base-and-personal-memory-architecture.md)

## 三、从原始资料整理出的关键结论

1. 知乎提供独立 Knowledge Base API：列出知识库、列出内容、上传单文件、RAG 检索。
2. 知乎搜索、全网搜索、热榜和直答都有 HTTP/MCP 接入方式。
3. OAuth 的 App Key、用户 OAuth Token 与开放平台 Access Secret 是不同凭证。
4. 知乎知识库 API 当前资料没有给出完整的创建/删除/成员权限接口，也没有明确保证检索片段带文件/页码/Chunk 引用。
5. PDF 解析和 PPT 生成在赛事资料中被提及，但当前上传的 API/CLI 资料没有给出完整调用契约。
6. AI Works 资料注明暂不支持独立数据库托管，本次小七不部署自研云端后端，AI Works 不作为当前业务部署依赖。

## 四、凭证和操作状态

- Access Secret：未配置。
- OAuth App ID / App Key：未配置；赛事资料说明需从活动页面获取。
- 当前 API 额度：未查询。
- 可访问知乎知识库列表：未查询。
- 知识库上传与检索：未执行。
- OAuth 回调：未联调。

当前小七的真实密钥由本地受控服务或安全凭证存储管理，不得提交到 GitHub、固件、前端或日志。原始赛事指南的历史云端说明仅作为来源摘录，不是当前部署要求。

## 五、原始资料入口

- [知乎开放平台](https://developer.zhihu.com/)
- [开放平台文档中心](https://developer.zhihu.com/docs?key=zhihu_cli)
- [开放平台个人中心](https://developer.zhihu.com/profile)
- [S3 活动页](https://www.zhihu.com/hackathon?activity_code=zhihu_hackathon_2026_p3)
- [S3 开发者手册](https://pcnsiq9mmnww.feishu.cn/wiki/W1DVwHiJSigXq1k6ys7cHTuOnBe)
