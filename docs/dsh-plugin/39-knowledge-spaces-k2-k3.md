# 39 知识空间 K2 / K3 实现与本机验证

2026-12-14 · 分支 `codex/knowledge-k2-k3` · 基线 `f27d4cb` · 代码及测试 `780f732`

[设计](35-knowledge-spaces-design.md) · [计划和矩阵](36-knowledge-spaces-plan.md) · [K0 / K1](37-knowledge-spaces-k0-k1.md) · [文件隔离](38-knowledge-storage.md) · [接口联审稿](../protocols/changes/2026-12-14-knowledge-spaces-review.md)

**结论**　K2 工作台与 K3 受控检索完成本机合成资料验证，待跨组联审。真实 DSH 只在隔离 profile 运行，工作模型为本地固定替身。本阶段未验证真实模型和实板，后续真实工作模型与 MOSS 语音结果见 [K4 前两轮](40-knowledge-spaces-k4.md)。继续仅用合成资料。未改变检索算法、分块、向量模型、排序和原文核验。

## 从工作台操作

1. 按下节配置后，进入工作台的「个人空间 → 资料库」，或访问网关原生本地页。输入独立的资料管理凭证。两个入口共用[资料界面](../../local-gateway/st7789/gateway/pages/library.js)，解锁状态只保留在当前页面内存。
2. 上传资料，检查版本和文档标识。新资料默认只有本人能查。「知识空间」中可新建、改名、添加或移出文件、删除空间。成员变更、原文替换及删除前可核对受影响工作区。移出空间和删除空间均保留原文件。删除原文件将影响全部空间。
3. 在「工作区授权」选择宿主提供的目标，按标识区分同名工作区。勾选空间后，核对新增、失去访问和仍可通过其他空间访问的资料。保存也会授权未来加入空间的文件和替换后的新版本。清空勾选后保存即可全部撤销。
4. 保存前仍按原授权判断。冲突时刷新重审，不自动重试。断线时结果可能未知，恢复后先刷新。离线或原工作区已移除时，可减少旧授权，不能新增。服务端修订提交后，新请求和未通过最终复查的旧请求不能使用旧授权。工具显示按能力轮询刷新，已最终放行的响应可能稍后到达。撤权不会抹除会话历史。
5. 语音工具始终使用 `local-user` 的本人范围，工作区工具只用授权集合。资料摘录可能进入 MOSS 或 DSH 的模型和历史。语音披露资料后，本次连接里的 DSH 指令、查询和取消原因须来自当前用户转写，模型自行添加或改写的内容会被拒绝。请在工作台授权后让 DSH 自行检索。

## 隔离配置

只在独立测试环境使用。准备 Python 3.13、[网关与资料库依赖](../../local-gateway/st7789/README.md)、本地模型、[Q11 的专用回环地址和私有凭证文件](../../dsh-plugin/README.md#q11-记忆查询)。不要改动日常 profile。Windows 私有目录要求见 [38](38-knowledge-storage.md)。

| 进程 | 预览配置 |
|---|---|
| 网关和工作台 | `QI_KNOWLEDGE_ADMIN_FILE` 指向同一份独立的本机私有文件。启动时读取，支持 32–128 位随机字母、数字、下划线和短横线。未配置或无法验证时拒绝资料管理。仅在本机资料解锁框输入文件内容，锁定或刷新清除。轮换文件后重启两端 |
| 网关 | `--knowledge --knowledge-store <独立目录>`，按需设置 `QI_KNOWLEDGE_MODEL`。`QI_DSH_ORIGIN` 和 `QI_DSH_API_TOKEN` 指向专用宿主。每个 profile 必须使用不同的控制凭证，轮换后旧授权不自动迁移。工作区选择不要求打开语音工作控制 |
| 网关和 DSH 插件 | 工作区资料预览默认开启。双方配置相同的 `QI_Q11_ORIGIN`、`QI_Q11_TOKEN_FILE`。插件使用 `QI_DSH_KNOWLEDGE_MEMORY=q11`。Q11 令牌与宿主控制、模型、设备、管理凭证各自独立 |
| 审核 | 普通启动、`--review-experiences`、`--q11-only --review-experiences` 共用已打开的知识库。审核仍需本地记忆及显式存档。仅审核模式不启动设备、工作台管理服务或 MOSS，可读取已授权的隔离库 |

**升级注意**　两端未设置 `QI_KNOWLEDGE_SPACES` 时按 `1` 处理。若先前通过删除变量停用预览，升级前请显式改为 `0`，否则已有授权会重新生效。空字符串和其他无效值按关闭处理。预览不会自动启动资料库、启用 Q11、生成凭证或新增工作区授权。

可用以下命令为新建的测试环境生成凭证文件。使用专用的私有目录，文件已存在时停止。命令不打印令牌。分别为工作台和网关设置同一个绝对路径，管理凭证不交给 DSH。

```powershell
$env:QI_KNOWLEDGE_ADMIN_FILE = Join-Path $env:LOCALAPPDATA "QiKnowledgeLab\management\admin"
py -3.13 -c "import os,pathlib,secrets; f=pathlib.Path(os.environ['QI_KNOWLEDGE_ADMIN_FILE']); f.parent.mkdir(mode=0o700,parents=True,exist_ok=False); f.open('x',encoding='ascii').write(secrets.token_urlsafe(32))"
```

管理身份是本机专用凭证的持有者。[K4 复测](40-knowledge-spaces-k4.md)发现同一 Windows 身份的普通进程可打开资料原文。未验证多用户登录、恶意浏览器扩展或端口被替换的场景。工作台原有记忆、提醒和候选入口保留原行为，不属于资料管理凭证的保护范围。请勿将管理页开放到局域网。

## 验证记录

Windows，Python 3.13.7，SQLite 3.50.4，Chroma 1.5.9，sentence-transformers 6.3.0，离线 all-MiniLM-L6-v2，Node 26.13.1，TypeScript 5.8.3，DSH 0.2.2-rc.5。使用临时目录、随机代号、独立令牌和运行时配置。未接触个人原文或日常存档。

| 证据 | 预期和本机结果 |
|---|---|
| K2 页面 | 无头 Chrome 打开 390 px 原生页和 1200 px 工作台。两端均完成解锁、新建空间、加入、预览新增、授权、预览撤销、撤销、移出、删除空间及锁定。无页面脚本错误或横向溢出。此组使用真实 SQLite 和原文件、替身工作区和索引 |
| B04、B05、B13、B14 管理面 | [HTTP 测试](../../local-gateway/st7789/gateway/tests/test_knowledge_access.py)覆盖直连和代理，错误凭证的读写、伪造来源、未知宿主或工作区均拒绝。改名保留身份，过期编辑拒绝，保存异常不改原授权，离线可撤。关闭资料后提醒和候选仍可访问。多路径去重和版本沿用 K1 回归 |
| B02、B03、B06 跨模块抽测 | [宿主脚本](../../dsh-plugin/test/run-knowledge.py)从工作台代理向真实知识库上传两份同名 Markdown，在真实宿主创建甲乙工作区，分别授权、绑定和查询。两轮只命中本工作区随机代号，标题和第 1–2 行可核验。撤销乙后工具消失，后续调用无摘录。两轮独立实测均通过。版本替换、删除、文本 PDF 和 DOCX 定位由网关真实库集成用例另测 |
| B07、B08、B09、B10 | [插件测试](../../dsh-plugin/test/knowledge-memory.test.mjs)在等待摘录时切回原绑定、解绑、重建、卸载、换工作区、修改授权修订，均丢弃旧结果。主会话、直接和嵌套子代理按范围区分。重复归属、归档、旧端、缺少上下文、重放、原地撤权再授权均拒绝。无结果、停用、拒绝及故障分开处理，工作区拒绝不撤销记忆 |
| 启停 | 资料和记忆的四种组合、普通启动、审核和仅审核模式通过。检查一次打开、一次关闭，停止 Q11 时等待在途读取。工作台和语音复用同一实例 |
| B11、B12 部分 | 当时遇到斜杠标题、磁盘路径或部分路由会拒绝整组摘录。该过滤已于 2026-12-15 [移除并复测](40-knowledge-spaces-k4.md#资料路径处理变更)。没有位置时省略。[模拟语音](../../local-gateway/st7789/gateway/tests/test_bridge.py)本人查询通过。打断、工具取消、换轮、断开时不交付旧结果，拒绝模型生成的跨会话笔记摘要。未验证真实模型对恶意引文的行为或完整日志审计 |
| B13 受限 DSH 文件 | `run-q11.py --check-protected` 验证受限宿主对 8 类合成知识库文件的读和写均被拒。独立验证记忆工具、重建、热重载、候选审核、断开恢复、更正删除及关闭适配后的工作流。HTTP 拒绝用例和文件用例分别执行，不能据此声称所有本机进程均已隔离 |

**自动回归**　Python 157/157，含真实向量库、浏览器和 Windows 权限测试。插件和桌面网关 Node 138/138，含编译后的桌面语音回归。沙箱曾限制硬链接、目录联接和 ACL 断言，使用正常 Windows 权限复跑。全量回归发现语音资料调用误占 DSH 去重记录，已分开并复跑通过。

## 复跑及回退

在仓库根目录执行。使用隔离 Python 环境，按 [K0/K1](37-knowledge-spaces-k0-k1.md) 安装依赖和 ReportLab，设置 `QI_TEST_KNOWLEDGE_MODEL` 为本地模型目录。浏览器测试需本机 Chrome 和指向 `playwright-core` 包目录的 `QI_TEST_PLAYWRIGHT`，未提供这两个测试变量时相应用例会跳过。桌面网关需已安装开发依赖。

```powershell
$env:HF_HUB_OFFLINE = "1"
$env:ANONYMIZED_TELEMETRY = "False"
$env:PYTHONUTF8 = "1"
npm --prefix local-gateway run build
node --test dsh-plugin/test/*.test.mjs local-gateway/test/*.test.mjs
Push-Location local-gateway/st7789/gateway
try { python -B -m unittest discover -s tests } finally { Pop-Location }
New-Item -ItemType Directory -Force dsh-plugin/.m0-work | Out-Null
npm pack ./dsh-plugin --pack-destination dsh-plugin/.m0-work --ignore-scripts
$bundle = "dsh-plugin/.m0-work/qi-dsh-plugin-0.1.0.tgz"
$dsh = "D:/dsh/DeepSeek Harness.exe"
python -B dsh-plugin/test/run-knowledge.py --desktop-exe $dsh --bundle $bundle
python -B dsh-plugin/test/run-q11.py --desktop-exe $dsh --bundle $bundle --check-protected
```

回退先在双方设置 `QI_KNOWLEDGE_SPACES=0`，重载插件、重启网关，确认资料工具已撤销。必要时停止两个管理入口，移除 `QI_KNOWLEDGE_ADMIN_FILE` 后重启。保留资料和授权的一致快照，本轮未新增 K1 以外的库表。禁止用旧版无管理鉴权的入口接管真实资料。管理与范围协议、最终放行语义仍需工作台、知识服务、网关和插件共同评审。
