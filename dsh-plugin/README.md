# 小七 DSH 插件

M2 bundle 在 DSH 宿主的 WebServer 提供工作区、会话创建与绑定、任务提交与状态、引导与排队取消、交接摘要及 L1 汇报。`/health` 检查宿主和存储，`/sync` 与 SSE 使用 `event_cursor` 对账。 [网关—DSH 插件接口 V1.0.2](../docs/protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md) · [M2 交付与验证](../docs/dsh-plugin/11-m2-host-validation.md)

M3 替身模式在 DSH 宿主进程启动前设置 `QI_DSH_KNOWLEDGE_MEMORY=stub`。启用后，当前绑定的会话及其直接子代理可调用 `qi_knowledge_search` 和 `qi_memory_search`。两者接收 `query`，只返回固定演示文本。默认不注册这两个工具。工具名和参数仅供本轮替身验证，真实服务接口由 Q11 确定。 [M3 验证](../docs/dsh-plugin/13-m3-stub-validation.md)

## 安装与自检

在 DSH 插件管理器中使用 `install_bundle`，目标为本目录的绝对路径。本 bundle 无运行时 npm 依赖。让 DSH WebServer 监听 `127.0.0.1` 或 `::1`，并在启动或重新加载后执行自检。

在仓库根目录运行以下命令，将示例端口换成 DSH 实际端口。

```powershell
node dsh-plugin/bin/doctor.mjs --origin http://127.0.0.1:3080
```

`doctor` 也接受 `QI_DSH_ORIGIN`。插件与自检使用同一数据目录，默认是 `$DSH_HOME/qi-dsh-plugin`，未设置 `DSH_HOME` 时使用 `~/.dsh/qi-dsh-plugin`。本机可用 `QI_DSH_DATA_DIR` 指定其他用户专用目录。

插件优先读数据目录下的 `api-token`，文件缺失时可从 `QI_DSH_API_TOKEN` 读取。两处都未配置时，插件首次启动会生成 Token 文件。网关通过受控本机配置读取同一个 Token。Unix 上目录与 Token 文件分别以 `0700` 和 `0600` 创建，Windows 上使用目录继承的 ACL，应把目录放在当前用户专用位置。更换 Token 后需重载插件和网关配置。

缺失或无效的 Token 返回 `401 AUTH_REQUIRED`。监听地址或来源不满足本机访问边界，以及带受检转发头的请求，返回 `403 LOCAL_ONLY`。`doctor` 输出检查结果和修复提示。

绑定版本、任务映射、幂等记录、汇报模式和 SSE 事件保存在插件数据目录下的 `state.sqlite`。每个数据目录只允许一个运行中的插件实例。独立 DSH profile 可通过各自的 `DSH_HOME` 或 `QI_DSH_DATA_DIR` 隔离数据。存储无法打开或已有数据库损坏时，自检会报告不可用。

网关联调填写 `QI_DSH_ORIGIN`、`QI_DSH_API_TOKEN` 和允许语音访问的 `QI_WORKSPACE_IDS`。游标字段固定为 `event_cursor`。首次有效汇报模式是 `brief`，设定后会随插件数据恢复。语音创建使用 DSH 登记的 `workspace_id`。仅受信的本机 HTTP 调用方需要直接按绝对目录创建时，在插件宿主设置 `QI_DSH_ALLOW_CWD=1`。

0.2.1-rc.3 的默认 Web profile 关闭全文索引。要验证内容检索，在隔离 profile 的 `cordis.patch.yml` 合入以下覆盖并重启宿主。索引关闭时 `/capabilities` 的 `sessions.search` 为 `false`，按列表接管仍可用。

```yaml
- id: session-query-sqlite
  config:
    path: ':memory:'
    openAt: first-search
```

## 回归验证

```powershell
npm --prefix dsh-plugin test
```

Windows 上可用已安装的 DSH 0.2.1-rc.3 桌面程序复跑原生契约测试。测试覆盖 M0、N8 的审批、阻塞式和定时提问，插话（`steer`）的去向和计时，N7 工作区读取和按工作区创建会话，以及 N10 工具按会话作用域注册。脚本创建新的 DSH home 和测试工作区，使用固定响应的本地模型替身，并把报告写入 Git 忽略的 `.m0-work/`。将示例中的可执行文件路径替换成本机实际安装路径。

```powershell
New-Item -ItemType Directory -Force dsh-plugin/.m0-work | Out-Null
npm pack ./dsh-plugin --pack-destination dsh-plugin/.m0-work --ignore-scripts
node dsh-plugin/test/run-m0.mjs --desktop-exe 'D:/dsh/DeepSeek Harness.exe' --bundle dsh-plugin/.m0-work/qi-dsh-plugin-0.1.0.tgz
```

M2 复测使用真实 DSH 宿主和仓库里的网关 HTTP/SSE 实现，同时覆盖 M1 回归。先安装、编译网关，再用同一个 bundle 运行 `--m2`。脚本使用隔离会话、替身模型和答复方，并验证 SQLite 状态和事件在宿主重启后的恢复。

```powershell
npm --prefix local-gateway install --no-package-lock
npm --prefix local-gateway run build
node dsh-plugin/test/run-m0.mjs --m2 --desktop-exe 'D:/dsh/DeepSeek Harness.exe' --bundle dsh-plugin/.m0-work/qi-dsh-plugin-0.1.0.tgz
```

M3 复测使用同一个 bundle。脚本自行配置固定替身，验证绑定、子代理隔离、Agent 释放重建、插件热重载、宿主重启以及在保留绑定的情况下关闭替身后的行为。无需网关构建、真实凭证或外部模型服务。

```powershell
node dsh-plugin/test/run-m0.mjs --m3 --desktop-exe 'D:/dsh/DeepSeek Harness.exe' --bundle dsh-plugin/.m0-work/qi-dsh-plugin-0.1.0.tgz
```

测试使用 `dsh plugin add` 安装本地打包文件。Windows 环境限制目录符号链接时，可用同样的归档安装方式替代目录链接。

[M0 核对结果](../docs/dsh-plugin/06-m0-host-validation.md) · [N8 待处理输入验证](../docs/dsh-plugin/07-n8-pending-input-validation.md) · [实施计划](../docs/dsh-plugin/05-implementation-and-validation.md)
