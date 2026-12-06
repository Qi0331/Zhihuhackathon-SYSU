# 小七 DSH 插件 M0

M0 bundle 在 DSH 宿主的 WebServer 提供 `GET /api/qi/v1/dsh/health`。认证通过后，插件检查存储和必要的 Session Controller 方法，并调用宿主的 `list` 验证可用性。响应遵循 [网关—DSH 插件接口 V1.0](../docs/protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md)。

## 安装与自检

在 DSH 插件管理器中使用 `install_bundle`，目标为本目录的绝对路径。本 bundle 无运行时 npm 依赖。让 DSH WebServer 监听 `127.0.0.1` 或 `::1`，并在启动或重新加载后执行自检。

在仓库根目录运行以下命令，将示例端口换成 DSH 实际端口。

```powershell
node dsh-plugin/bin/doctor.mjs --origin http://127.0.0.1:3080
```

`doctor` 也接受 `QI_DSH_ORIGIN`。插件与自检使用同一数据目录，默认是 `$DSH_HOME/qi-dsh-plugin`，未设置 `DSH_HOME` 时使用 `~/.dsh/qi-dsh-plugin`。本机可用 `QI_DSH_DATA_DIR` 指定其他用户专用目录。

插件优先读数据目录下的 `api-token`，文件缺失时可从 `QI_DSH_API_TOKEN` 读取。两处都未配置时，插件首次启动会生成 Token 文件。网关通过受控本机配置读取同一个 Token。Unix 上目录与 Token 文件分别以 `0700` 和 `0600` 创建，Windows 上使用目录继承的 ACL，应把目录放在当前用户专用位置。更换 Token 后需重载插件和网关配置。

缺失或无效的 Token 返回 `401 AUTH_REQUIRED`。监听地址或来源不满足本机访问边界，以及带受检转发头的请求，返回 `403 LOCAL_ONLY`。`doctor` 输出检查结果和修复提示。

## 回归验证

```powershell
npm --prefix dsh-plugin test
```

Windows 上可用已安装的 DSH 0.2.1-rc.3 桌面程序复跑原生契约测试。测试覆盖 M0 及 N8 的审批、阻塞式和定时提问。脚本创建新的 DSH home 和测试工作区，使用固定响应的本地模型替身，并把报告写入 Git 忽略的 `.m0-work/`。将示例中的可执行文件路径替换成本机实际安装路径。

```powershell
New-Item -ItemType Directory -Force dsh-plugin/.m0-work | Out-Null
npm pack ./dsh-plugin --pack-destination dsh-plugin/.m0-work --ignore-scripts
node dsh-plugin/test/run-m0.mjs --desktop-exe 'D:/dsh/DeepSeek Harness.exe' --bundle dsh-plugin/.m0-work/qi-dsh-plugin-0.1.0.tgz
```

测试使用 `dsh plugin add` 安装本地打包文件。Windows 环境限制目录符号链接时，可用同样的归档安装方式替代目录链接。

[M0 核对结果](../docs/dsh-plugin/06-m0-host-validation.md) · [N8 待处理输入验证](../docs/dsh-plugin/07-n8-pending-input-validation.md) · [实施计划](../docs/dsh-plugin/05-implementation-and-validation.md)
