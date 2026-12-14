# 小七工作台

在 Windows 双击 [启动工作台.cmd](启动工作台.cmd)，打开本机 http://127.0.0.1:8787/。服务需要 Python 3.10 或更高版本。关闭运行窗口即可停止。网页、图谱组件和刘看山动画均随仓库分发。

工作台现在还包含“个人空间”入口，统一展示资料库、主动提醒和待确认记忆。它通过工作台服务代理到板端网关的回环 API `127.0.0.1:8766`，浏览器不直接读取个人存档。先按 [板端网关说明](../st7789/README.md#本机启动) 启动对应的 `-Knowledge`、`-Reminders` 或 `-Memory governed` 功能，再打开工作台。未启用的模块会显示服务状态。

管理资料前请按 [K2 / K3 隔离配置](../../docs/dsh-plugin/39-knowledge-spaces-k2-k3.md) 为工作台和网关指定同一份独立私有凭证文件。进入「个人空间 → 资料库」解锁，在「知识空间」整理成员，在「工作区授权」核对资料增减后保存。上传默认仅本人可见，撤销不会收回已交付的摘录。未配置管理凭证时拒绝资料读写，不影响提醒和候选。仅限合成资料，工作区检索默认关闭。

工作台以只读方式轮询板端网关的 /health、Qi Mem 当前保存的 JSON 文件和已配置的 DSH 插件。在工作台目录可运行 `py -3 server.py --open`，使用 `--gateway-port`、`--port`、`--memory-store` 对齐自定义端口和存档。默认存档与 Windows 板端网关相同。语音连接与存档可独立使用。旧网关尚未上报的设备与会话状态在页面上标为未知。

工作会话读取本机插件的 binding、sessions、tasks。通过启动进程的环境变量 QI_DSH_ORIGIN 和 QI_DSH_API_TOKEN 配置，只允许 loopback 地址。不要将令牌写入网页。列表显示插件返回的最近一页；筛选在本页内进行。真实 DSH 语音控制仍待任务 009 验收。工作台可用 `--space-port` 覆盖个人空间端口，默认是 `8766`。

视觉参考 [Awesome Design MD 的 Apple 分析](https://github.com/VoltAgent/awesome-design-md/blob/main/design-md/apple/DESIGN.md)。交互图谱采用 [force-graph 1.52.1](https://github.com/vasturiano/force-graph)，许可随 web/force-graph-LICENSE 分发。
