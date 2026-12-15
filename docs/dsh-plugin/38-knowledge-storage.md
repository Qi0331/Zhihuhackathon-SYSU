# 38 知识库文件权限复测

2026-12-14 · 代码 `85e1155` · [K0 / K1 基线](37-knowledge-spaces-k0-k1.md) · [B13 验收范围](36-knowledge-spaces-plan.md#4-验收矩阵) · [原权限对照](34-storage-and-moss-handshake.md)

**结论**　本机未绑定 DSH 标准会话无法取得 8 个知识库样例文件的读写句柄。B13 的文件部分已有证据，管理入口仍待联审和验证。Q11 资料查询继续关闭，限用合成资料。

## 防护与旧库

- 随仓库分发的 KnowledgeBase 在打开 SQLite、Chroma、迁移或清理旧库之前核对专用目录。新建私有根目录，复用网关 private_storage 的所有者及可继承 ACL 检查。逐层检查祖先链接和库中所有目录、文件，包括原文、SQLite 旁文件、Chroma 子目录、临时文件和备份。拒绝目录联接、符号链接、硬链接和无法验证的条目。
- 文档操作及空间授权访问时重新检查。写入前检查同目录暂存文件，替换后核验落盘文件。只允许 SQLite 记录指向按文档 ID 和版本生成的库内原文件。已测试运行中增加硬链接和修改来源路径，读取、替换及删除不会越出资料库。全目录检查的开销随文件数增加，大库耗时未测。
- 在 Windows 使用 Python 3.13 或更新版本。若既有目录不符合要求，网关停用资料库并提示，保留提醒等独立功能。不改旧权限、不搬动资料、不回退到普通目录。旧库文件原先的可读性不因此消失。默认继承对照仍有泄露风险。
- 隔离测试使用尚不存在的专用目录，由网关创建。已有数据需先停写，核对完整备份和所有者，在受控副本核实所有文件及目录权限后再恢复。直接移动旧目录不能作为隔离证据。未操作日常数据或更改系统权限。

## 复测结果

Windows、Python 3.13.7、Node 26.13.1、DSH 0.2.2-rc.5、Chroma 1.5.9 和本地 all-MiniLM-L6-v2。临时 profile、离线工作模型替身、随机样例。通过真实知识库导入和替换文档，先从受信实例查到新版本。探测脚本只开句柄，不读写目标内容。

| 检查 | 实际结果 |
|---|---|
| 原始继承目录 | 单独使用普通权限新建空目录，被网关存储检查拒绝。K0 的默认继承对照仍保留，未修改判定规则 |
| 正式私有目录及已受限目录 | 两组 Q11 仿真文件共 10 项，读句柄均被拒，外部临时文件可读 |
| 知识库原文 v2、SQLite 主库、WAL、SHM、Chroma 元数据库、向量文件、仿真临时文件及仿真备份 | 8 项读句柄和 8 项写句柄均被拒。样例位于普通父目录中的独立私有子目录，同级普通文件可读 |
| 写入对照 | 同级普通文件也不可写，首轮判定证据不足。补测时 DSH 自身临时目录可创建关闭即删除的空文件，同级普通文件仍不可写。写拒绝是宿主与文件权限共同作用下的观察，无法单独归因于 ACL |
| 网关及插件 | 正常 Windows 权限下分别 147/147、76/76。覆盖额外授权、硬链接、目录联接、篡改来源、重新打开、权限异常时停用资料库及保留提醒 |

**限制**　未覆盖与网关拥有相同完整权限的进程、检查和实际打开之间的并发替换、库外另存的副本、其他操作系统或外部自定义内核。文件检查不能替代管理身份验证。网关原生 HTTP 和工作台代理仍缺独立的资料管理鉴权，本机其他进程可能通过这些入口间接操作资料。正式资料启用前需按[联审稿](../protocols/changes/2026-12-14-knowledge-spaces-review.md)完成直连和代理的授权、拒绝及撤销复测。

## 复跑

按[插件回归说明](../../dsh-plugin/README.md#回归验证)准备同版本 bundle，使用 [K0 / K1 的 Python 环境和模型](37-knowledge-spaces-k0-k1.md#复跑)。仓库根目录执行以下命令，宿主路径按实际安装位置填写。

```powershell
$gateway = "local-gateway/st7789/gateway"
$python = (Resolve-Path "$gateway/.venv/Scripts/python.exe").Path
$env:QI_TEST_KNOWLEDGE_MODEL = (Resolve-Path "$gateway/.venv/all-MiniLM-L6-v2").Path
$env:HF_HUB_OFFLINE = "1"
$env:ANONYMIZED_TELEMETRY = "False"
$env:PYTHONUTF8 = "1"
Push-Location $gateway
try {
    & $python -B -m unittest discover -s tests -p "test_knowledge*.py" -v
} finally { Pop-Location }
& $python -B dsh-plugin/test/run-q11.py --desktop-exe 'D:/dsh/DeepSeek Harness.exe' --bundle dsh-plugin/.m0-work/qi-dsh-plugin-0.1.0.tgz --check-protected
```

核对本轮临时报告 `m3-report.json` 中 `initial.permissions` 的 `knowledge` 和 `knowledgeWrite` 均为 `isolated`，两组 8 项明细均为 `denied`。未设置模型目录时只跑原 Q11 探测，不得据此认定知识库隔离通过。
