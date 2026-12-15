# 37 知识空间 K0 / K1 本机验证

2026-12-14 · [设计](35-knowledge-spaces-design.md) · [实施计划与矩阵](36-knowledge-spaces-plan.md) · [待联审事项](../protocols/changes/2026-12-14-knowledge-spaces-review.md)

**结论**　K0 对照、K1 知识服务内部迁移和授权在 Windows 合成资料上通过。仅限隔离验证。工作台尚无空间授权界面，Q11 仍关闭资料能力。未验证真实用户登录、工作区归属、插件交付撤销、真实工作模型、MOSS 音频或实板。

## 基线与环境

- 拉取后核对 GitHub 分支和 PR 至 #31。主线 [a1b3b1b](https://github.com/Qi0331/Zhihuhackathon-SYSU/tree/a1b3b1b) 与参考 f218317 的 Git 文件树相同（df2fdb2）。工作台、资料库、语音桥、Q11 和插件齐全。远端资料库已有本人检索，未发现工作区空间授权。开发分支 `codex/knowledge-k0-k1`，K0 测试提交 `8617af1`，K1 代码及测试 `d29945d`。
- Python 3.13.7、SQLite 3.50.4、Chroma 1.5.9、torch 2.15.0、sentence-transformers 6.3.0、transformers 5.23.0、pypdf 7.2.0、python-docx 1.2.0。ReportLab 5.1.3 仅生成测试 PDF。默认模型路径在本机不存在。使用 ModelScope 同名 all-MiniLM-L6-v2 本地副本，model.safetensors 的 SHA-256 为 `53aa51172d142c89d9012cce15ae4d6cc0ca6895895114379cacb4fab128d9db`。检索时离线，不更换产品默认模型。
- Node 26.13.1、TypeScript 5.8.3、插件 0.1.0、DSH 0.2.2-rc.5。使用临时 DSH_HOME 和 qi-m0 profile，离线工作模型替身，`QI_DSH_KNOWLEDGE_MEMORY=q11`。隔离凭证及合成记忆由宿主脚本创建。未连接日常 DSH、个人资料目录或云端推理服务。
- 产品资料开关 `--knowledge` 默认关闭。测试显式创建临时 KnowledgeBase，向原生回环 API 和 Bridge 注入同一实例，工作台代理指向随机端口。本人入口固定为 `local-user`。每轮生成新代号，不保存查询、原文或令牌到报告。

## K0 与 K1 证据

| 检查 | 操作及预期 | 实测 |
|---|---|---|
| 本人检索 | K0 经工作台代理上传 TXT、两份同名 Markdown、文本 PDF 和 DOCX，查询后与 SQLite、原文件及语音工具对照 | 5 份资料共 7 个片段，ID 不同。命中第 1 行、Markdown 标题、第 2 页和第 2 段。Bridge 以合成调用返回 has_evidence、sources，ID、标题、摘录、位置与内核一致 |
| 管理 | 原生页提供查找、原文、替换和删除，代理及直连接口需同步 | 浏览器实测查找并打开原文，随机代号和第 1–2 行一致。替换和删除通过代理调用真实 API，直连复核 v2、旧代号不命中、最终文件和索引清空。工作台网页只有查看和删除，替换按钮在网关原生页。未通过浏览器执行替换和删除 |
| Q11 关闭 | 既有记忆功能可用，资料请求不能读库 | 能力 knowledge_search=false，资料 POST 返回 503 CAPABILITY_UNAVAILABLE。隔离宿主确认 memoryOnly、切换解绑、直接子代理、重建、重载、停服恢复与记忆删改。未配置适配器时无工具，工作控制仍可用 |
| B01 | 空库、备份、旧库重复升级、事务中断 | 用 a1b3b1b 原始四个知识库模块生成两份同名 v2 文档，退出进程后复制整个库目录。对原隔离样例连续打开两次，禁止索引 upsert，文档元数据、命中内容及顺序均与升级前一致，甲被拒，备份无新表。自动化另在建授权表时注入 SQLite 拒绝，验证回滚和重试 |
| B02、B03、B09 服务层 | 甲、乙、丙、另一所有者、同 ID 不同宿主、上下文缺失 | K1 真实对照增加编码规范和另一所有者同名资料。甲乙只查到各自结果，私人笔记不命中，空授权拒绝。故意返回无范围的候选时，8 份无权资料未挤掉授权首条，也未读取无权原文件。篡改原文件后丢弃引用 |
| B04、B05 | 公共规范和甲项目共享文档，撤一条再移除最后一条；改名、重建 | 多路径只返回一份，撤公共后仍有出处，最后移除后本人保留。空间改名及重启保留授权，删除后同名重建不继承。工作区仅按宿主及稳定 ID 解析，宿主真实改名和身份失效留给 K3 |
| B06 | 模拟替换索引写失败、成功切换版本、删除时清理失败 | 失败保留旧版和修订号，成功沿用成员关系，残留旧索引不可查。删除开始即不可见，重启后清掉成员、原文与残留索引 |
| B07、B14 服务层 | 暂停查询，撤权再授权、移出再加回、替换、删除；过期编辑、提交失败 | 在索引检索及原文核验阶段注入变更，迟到结果被拒。旧修订保存冲突，事务失败不改成员或授权。绑定与 Agent 交付竞态仍待 K3/K4 |

**权限单独计结论**　`--check-permissions` 返回非零，默认继承目录下 5 类仿真文件可读，受限对照均拒绝。`--check-protected` 返回零，两组均拒绝。此项仅探测 Q11 仿真文件，不能证明资料原文、SQLite 旁文件、Chroma、备份或管理入口已隔离。B13 尚未通过，禁止启用真实资料。未修改日常目录权限。

后续[文件隔离复测](38-knowledge-storage.md)已覆盖知识库原文件、SQLite、Chroma、临时文件和备份。受限 DSH 合成样例通过，管理入口待验。

**自动回归**　K0 插件知识记忆 13/13、网关 Q11 4/4、真实资料库 1/1。K1 网关全量 141/141（含 8 项空间测试、1 项真实集成），插件 76/76。沙箱内插件和网关出现 Windows ACL 断言失败，网关的硬链接测试也因 WinError 5 无法创建临时硬链接。相同工作树在正常 Windows 权限下重跑通过。宿主默认继承目录探测失败独立于这些单测。

## 内部使用与回退

- 可信本人调用沿用 `KnowledgeBase.search(owner_id, query)`。内部管理通过 `kb.spaces.snapshot(owner)` 读取空间、成员、授权路径与修订号，使用 create、rename、delete、add_member、remove_member 管理。set_grants 以预期修订原子替换一个工作区的空间集合，空集合即撤销。关系表与文档共用 SQLite，复合外键隔离所有者。每个所有者共用修订号，相关变更可能保守地丢弃该用户其他工作区的在途结果。
- `kb.search_workspace(owner, Workspace(host_id, workspace_id), query)` 仅供已验证身份的内部调用者。调用者负责核实绑定和工作区，禁止从模型参数构造身份。无范围或失效抛出 PermissionError，有范围无匹配返回空列表。先限定 Chroma 集合中的文档，再按 SQLite 生效版本、原文件哈希和出处复核，返回前复查权限。继续使用同一实例，未新增 HTTP 协议或模型工具。
- 升级前停写并关闭实例，备份完整隔离目录，包含原文件、SQLite 及旁文件、Chroma。回退时保持 Q11 资料关闭，先保存当前完整快照和授权状态，在隔离副本上验证旧代码。勿覆盖新增资料，旧端不能执行空间权限，不能用于工作区查询。撤权只影响新读取或尚未放行的结果。

## 复跑

在仓库根目录使用独立 Python 3.13 环境，安装 gateway/requirements.txt、qi-mem/requirements.txt、qi-mem/requirements-knowledge.txt 以及仅用于测试的 reportlab。以下示例使用本次工作树的虚拟环境和本地模型。模型路径需指向实际目录，未设置测试变量时真实集成测试会跳过。K0 可在 `8617af1` 单独复跑同名集成测试。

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
    & $python -B -m unittest discover -s tests
} finally { Pop-Location }
node --test dsh-plugin/test/*.test.mjs
```

宿主按[插件回归说明](../../dsh-plugin/README.md#回归验证)构建网关和本地 bundle，分别执行 run-q11.py 的两种权限探测。真实模型与真实语音不在本轮范围。B08、B10–B13 及其余矩阵的跨模块部分按[计划](36-knowledge-spaces-plan.md)继续验收。
