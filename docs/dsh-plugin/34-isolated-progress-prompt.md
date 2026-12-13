# 隔离 DSH 会话的进度提示词 V0.1

2026-12-13 · 隔离软件实验。日常插件、[Flash V2.2](33-flash-integration.md)、双模式筛选和网关接口均未调整。

## 改动范围

[提示词全文](../../dsh-plugin/test/fixtures/progress-prompt.mjs)要求多步工作开始时说明切入点，过程中主动分享发现、依据、变化和阻碍，保留必要的技术细节。长任务尽量每分钟左右自然更新，允许自由表达。简单请求可以直接作答，进度说明后继续工作，最后正常交付。

[进展观察宿主](../../dsh-plugin/test/fixtures/progress-host.mjs)和 [M4 工作模型宿主](../../dsh-plugin/test/fixtures/m4-model.mjs)仅为当前实验工作会话追加一个系统提示段。任务、插话、其他会话及独立摘要请求不追加文案。未开启项目指令读取，未增加轮询或定时模型请求。公开说明仍经过原有归属、时机和重要性筛选。提示词中的一分钟无法控制单次工具等待时长，也不决定语音通知间隔。

## 首轮结果

桌面 DSH 0.2.2-rc.5，工作模型 `deepseek-account/deepseek-flash`。复用[阶段 1](24-native-progress-observation.md)的四个合成任务、工具限制和详细模式。两组均启用 Flash 摘要，每题每组仅尝试一次。中途说明按未中断的公开非空正文计，排除末答候选，包含开场计划。最长间隔从轮次开始至结束计算，包含末答。通知只统计进入网关可播分支的 `task.progress`，包含结构化等待提醒。

| 任务 | 关闭时中途说明 | 开启时中途说明 | 开启后最长无正文 | 开启后进度通知 |
|---|---:|---:|---:|---:|
| A 修复登录 | 0 | 1 | 3.9 秒 | 0 |
| B 离线选型 | 1 | 2 | 6.6 秒 | 0 |
| C 验收清单 | 0 | 4 | 70.4 秒 | 2 |
| D 中途改为只查登录 | 未完成 | 2 | 1.5 秒 | 0 |

- 开启组 `run-6dCqvA` 的四项工作均正常结束。A 只说了操作顺序，修改前仍未解释原因。B 提到已看出差异，具体取舍留到末答。D 在收到引导后确认只看登录、不修改，后续只查了登录。
- C 在约 63 秒的交付工具等待前说“回放失败，输出不匹配。继续看交付检查。”插件先发出“回放失败，输出不匹配。”，随后发出工具等待提醒。等待后模型一度说“三项检查都跑完了”，实际交付因依赖不可用未执行。原生末答区分了通过、失败与未执行，但网关完成事件仅有状态回退。该组记录到的三次 Flash 调用均超时，未验证成功改写中途说明。
- 关闭组 `run-BhCmda` 的 D 在第一次工具调用前遇到账号额度不足，未执行插话。仅比较 A–C，三题中途说明合计从 1 条增至 7 条。样本量小，任务路径也会变化，不能据此推断长期频率或质量。
- 模拟语音 `run-ltCPey` 使用真实工作模型、真实 Flash 和模拟 MOSS。同一会话先写函数，再整理仓库交接。七项函数测试通过，两次完成稿均采用 Flash，耗时 1,063 和 1,558 毫秒。原任务只说北仓盘点完成，DSH 末答增加了“数据已录入”，Flash 沿用为“数也录好了”。未验证真人听感、真实 MOSS 播放或实板。
- 插件 76 项自动测试通过。固定替身在真实宿主上开启（`run-qAVuBP`）和关闭（`run-N1vwJ6`）各跑四题，逐步核对系统提示段分别出现一次和零次。替身回复预设，只验证注入、事件和结果路径。

## 复跑

按[隔离环境说明](21-m4-recovery-and-handoff.md)准备桌面宿主、插件包、网关构建及 Python 环境。在仓库根目录执行。前两条使用固定替身，每步检查系统消息中完整提示词的份数。后续命令会使用已登录的 DSH 账号和额度，仅用合成材料。

~~~powershell
$runner = 'dsh-plugin/test/run-m0.mjs'
node $runner --progress --desktop-exe $exe --bundle $bundle
node $runner --progress --no-progress-prompt --desktop-exe $exe --bundle $bundle

$env:QI_DSH_FLASH_SUMMARY = '1'
node $runner --progress --work-model --desktop-exe $exe --bundle $bundle
node $runner --progress --work-model --no-progress-prompt --desktop-exe $exe --bundle $bundle
node $runner --m4 --voice --work-model --dialogue --scripted-moss --desktop-exe $exe --bundle $bundle --python $py
~~~

在专用 PowerShell 窗口运行，关闭窗口即可清除本次环境变量。未设置时，`--progress --work-model` 只做本地摘录，`--dialogue` 仍默认启用 Flash。两条路径都可加 `--no-progress-prompt` 关闭进度提示词。查看运行目录的 `progress-report.json` 或 `dialogue.json`，不提交宿主历史、凭证和本机报告。
