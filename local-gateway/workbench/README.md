# 小七工作台

在 Windows 双击 [启动工作台.cmd](启动工作台.cmd)，打开本机 http://127.0.0.1:8787/。服务需要 Python 3.10 或更高版本。关闭运行窗口即可停止。网页、图谱组件和刘看山动画均随仓库分发。

工作台现在还包含“个人空间”入口，统一展示资料库、主动提醒和待确认记忆。它通过工作台服务代理到板端网关的回环 API `127.0.0.1:8766`，浏览器不直接读取个人存档。先按 [板端网关说明](../st7789/README.md#本机启动) 启动对应的 `-Knowledge`、`-Reminders` 或 `-Memory governed` 功能，再打开工作台。未启用的模块会显示服务状态。

管理资料前请按 [K2 / K3 隔离配置](../../docs/dsh-plugin/39-knowledge-spaces-k2-k3.md) 为工作台和网关指定同一份独立私有凭证文件。进入「个人空间 → 资料库」解锁，在「知识空间」整理成员，在「工作区授权」核对资料增减后保存。上传默认仅本人可见，撤销不会收回已交付的摘录。未配置管理凭证时拒绝资料读写，不影响提醒和候选。工作区资料检索预览默认开启，仍需配对和授权。文档中的路径可进入模型与会话历史，继续限用隔离合成资料。

在工作台目录运行 `py -3 server.py --open`，用 `--gateway-port` 和 `--port` 指定网关及工作台端口。工作台通过回环地址的 `/health` 获取记忆模式和会话状态。治理模式下，概览、列表和主题图谱共用个人空间 `GET /api/memories` 返回的可见正式记忆。待确认内容仅在个人空间中展示，确认或拒绝后自动刷新。服务忙或不可用时不回退到旧存档。

传统 local 和 deepseek 模式默认读取 `board.json`，可用 `--memory-store` 指向自定义旧存档。离线查看旧存档时也需显式指定此参数。

工作会话读取本机插件的 binding、sessions、tasks。通过启动进程的环境变量 `QI_DSH_ORIGIN` 和 `QI_DSH_API_TOKEN` 配置，只允许 loopback 地址。`QI_WORKSPACE_IDS` 用逗号分隔工作会话列表允许展示的工作区 ID。未配置时不展示会话，列表范围不授予资料读取权限。不要将令牌写入网页。列表显示插件返回的最近一页；筛选在本页内进行。真实 DSH 语音控制仍待任务 009 验收。工作台可用 `--space-port` 覆盖个人空间端口，默认是 `8766`。

视觉参考 [Awesome Design MD 的 Apple 分析](https://github.com/VoltAgent/awesome-design-md/blob/main/design-md/apple/DESIGN.md)。交互图谱采用 [force-graph 1.52.1](https://github.com/vasturiano/force-graph)，许可随 web/force-graph-LICENSE 分发。
