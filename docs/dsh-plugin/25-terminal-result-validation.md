# 25 终态安全摘录与任务查询验收

> 2026-12-12 · [设计 22](22-native-progress-voice-design.md) · [计划 23 阶段 2](23-native-progress-voice-plan.md#2-分阶段实施) · [阶段 1 观察](24-native-progress-observation.md)

**阶段 2 本机软件验证通过。** 正常结束的任务可以在通知和查询中保留业务结论。以 C 为例，任务状态为 `completed`，两处摘要均为“签名通过，回放失败，交付因依赖不可用未执行。”没有把轮次结束解释成全部验收通过。本次未改变 L1 合并、双模式、待决授权、活动取消或接口版本。

## 处理边界

1. [任务跟随器](../../dsh-plugin/lib/followers.mjs)沿用任务映射，要求会话、独占轮次、步骤和用户输入顺序匹配。仅考虑未中断的持久化 `assistant/message`。后续输入、工具调用或返回、审批、新步骤和替代回复使原候选失效。混入人工输入或来源不明时不摘录。
2. [本地摘录](../../dsh-plugin/lib/result-excerpt.mjs)只用公开文本块，不使用内部推理、工具参数或工具输出。按完整中文句子选取结论与限制，识别部分 Markdown 结果列，保留修改前后、数字和否定。处理代码围栏，排除可疑凭证、个人标识、路径及指令。关键限制无法安全保留、无有效结论或超出 2,000 字符时回退。候选只在跟随器内存中，原文不写入插件检查点。若进程在取得回复后、结束前重启且无法重获候选，使用状态提示。
3. 仍由原生 `turn/end` 和引导状态决定是否结束。复核提交、候选和当前绑定版本。排队引导未处理时不提前结束，不把旧答复带入下一轮。只在正常结束时使用可归属的摘录。出错、被拒、触及输出上限或取消仅陈述已知状态，不从计划推断成果或回滚。
4. 同一份摘要写入任务记录和事件。完成及取消使用 `result_summary`，失败使用 `error_summary`。仍按 [V1.0.2](../protocols/LOCAL_GATEWAY_DSH_PLUGIN_API_V1.md) 查询。原有经历候选仅使用状态证据，未将本次正文接入 Qi Mem。

## 验收对照

下表前四项为真实桌面宿主、固定工作模型、桌面网关 HTTP/SSE 的结果。[检查器](../../dsh-plugin/test/fixtures/progress-check.mjs)在内存中逐字核对已知合成答复与查询，未向报告开放任意正文。阶段 1 四条旧摘要均为“DSH 已完成任务，请在电脑查看结果。”

| 场景 | 事件及任务状态 | 新事件摘要与查询对照 | 证据 |
|---|---|---|---|
| A 修改后分别检查 | task.completed | 已修正配置项，普通登录和刷新令牌测试分别通过。 | 一致 |
| B 只读选型 | task.completed | 建议甲，断网可用，冲突策略待验证。乙必须联网。 | 一致 |
| C 部分通过 | task.completed | 签名通过，回放失败，交付因依赖不可用未执行。 | 一致 |
| D 同轮引导 | task.completed | 登录字段大小写不一致，未修改。 | 一致，未带入搜索计划 |
| M2 同轮插话再排队引导 | task.completed | 已按引导复查登录，刷新测试未执行。 | 第二轮结束前无完成事件，结束后只有一条，查询一致 |
| M2 已换绑会话执行出错 | task.failed | DSH 执行任务时出错，请在电脑查看详情。 | 与错误摘要一致，网关未向新会话播报 |
| M2 移除排队项 | task.cancelled | 已从 DSH 队列移除该任务。 | 与结果摘要一致，受理时仍为 cancel_requested |
| 离线回放，计划后执行出错、被拒、超出上限 | task.failed | 分别给出出错、拒绝和输出上限提示 | 事件、单项查询、列表一致，无“已修复” |
| 离线回放，原生 aborted | task.cancelled | DSH 已停止该任务。 | 一致，不声明回滚。未调用会话级取消 |
| 离线回放，纯工具、空答复、残句、计划、人工混入、引导后无新答复、换回原会话 | task.completed | 这轮工作已结束，暂时没有可确认的结果说明。 | 一致，仍保留终态必报 |
| 离线回放，长回复末尾才说明验证范围 | task.completed | 47 项单测通过，集成测试未运行，未部署。 | 一致，排除内部块和仿真凭证 |

[双模式及终态回放](../../dsh-plugin/test/progress-observation.test.mjs)核对真实跟随器、SQLite、事件及查询。[摘录测试](../../dsh-plugin/test/result-excerpt.test.mjs)另覆盖表格、条件、不确定性、混合代码、敏感串、嵌入指令和长度边界。[真实宿主检查](../../dsh-plugin/test/fixtures/m1-check.mjs)核对引导、失败与排队取消。

### 同一批真实工作模型样本

在本机对阶段 1 的四份合成任务最终公开回复单独复跑摘录函数。未重新调用工作模型，未把整段原文写入测试文件。这里仅验证文字处理，不重复计为宿主端到端样本。

| 样本 | 摘录字符数 | 人工复核 |
|---|---:|---|
| A | 54 | 区分修复前失败与修复后普通登录、刷新通过。配置项具体名称省略 |
| B | 375 | 保留甲乙选择、断网约束与冲突策略，内容仍长 |
| C | 228 | 区分签名通过、回放失败、交付未执行，保留整体未通过的结论，存在重复 |
| D | 79 | 保留只查登录、没有改动及字段大小写差异 |

**限制**　本地规则偏向中文，对任意敏感内容、诱导文字和复杂跨句关系没有完备保证，未知术语、复杂表格和长答复可能被省略或回退。上述长度属于本次样本，不作为播报标准。继续仅用隔离合成数据。阶段 3 仍需解决待发 L1 跨引导或换绑的问题。阶段 4 再验证口语改写、真实 MOSS、设备播放与人耳复述。

## 版本与复跑

Windows，Node 26.13.1，npm 11.20.0，桌面内置 DSH 0.2.2-rc.5。基于 `e4923b6` 的当前工作区，插件 0.1.0，包 SHA-256 为 `63bf25c4f7d2da988dea7c0fef82b8789e41982b96795144fc999cbb76081ac7`。插件 44/44 通过。三组宿主命令共用此包，临时记录分别为 `run-W4MoqZ`、`run-nCC20K`、`run-VYbywK`。仅在本机查看，不提交宿主存档和原始输出。

按 [M4-8](21-m4-recovery-and-handoff.md#m4-8-从干净检出复现) 配好桌面网关依赖和 Python 测试环境。在仓库根目录执行。本轮复用了已有的专用 Python 3.13 环境。复验第一阶段旧包时需同时使用对应的旧测试断言。

~~~powershell
npm --prefix dsh-plugin test
npm --prefix local-gateway run build
$exe = 'D:/dsh/DeepSeek Harness.exe'
$py = (Resolve-Path 'local-gateway/st7789/gateway/.venv/Scripts/python.exe').Path
$dir = 'dsh-plugin/.m0-work/terminal'
New-Item -ItemType Directory -Force $dir | Out-Null
npm pack ./dsh-plugin --pack-destination $dir --ignore-scripts
$bundle = "$dir/qi-dsh-plugin-0.1.0.tgz"
Get-FileHash $bundle
node dsh-plugin/test/run-m0.mjs --progress --desktop-exe $exe --bundle $bundle
node dsh-plugin/test/run-m0.mjs --m2 --desktop-exe $exe --bundle $bundle
node dsh-plugin/test/run-m0.mjs --m4 --voice --desktop-exe $exe --bundle $bundle --python $py
~~~

[模拟语音](../../local-gateway/st7789/gateway/simulate_voice.py)与[故障恢复](../../local-gateway/st7789/gateway/m4_faults.py)改为对照当前任务查询的完整结果，不再以旧模板片段判定。M4 的 15 个工具及 S1–S8 通过，模拟接受 23 次、模拟完成 21 次、打断 2 次。断线期间结束的任务恢复后模拟播放 1 次，活动取消仍返回 `CANCEL_UNSAFE`。未使用真实语音、麦克风或实体板。

如需回退，停用测试宿主并恢复[阶段 1 记录的插件包](24-native-progress-observation.md)及配套测试。没有数据库迁移。历史事件和任务记录仍保留当时的摘要，回退不会改写已有待播项。
