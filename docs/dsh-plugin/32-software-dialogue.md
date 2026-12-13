# 纯软件语音对话与写码汇报

2026-12-13，沿用 [M4 隔离工作区](20-m4-voice-validation.md)和现有安全摘录直读，未启用 [V2.2 离线改写实验](31-natural-voice-retest.md)。未修改日常网关、提示词或插件的生产行为。

## 验证范围

Windows 合成一句中文请求，通过回环 WebSocket 以 Qi PCM v1 实时送入 [ST7789 网关](../../local-gateway/st7789/gateway/live_dialogue.py)。真实 MOSS 识别并自行选择工具，真实 DSH 执行。隔离测试器预先绑定本轮空白会话，只代确认一次与测试题匹配的提交。工作模型通过[受限工具](../../dsh-plugin/test/fixtures/m4-model.mjs)提交 JavaScript 函数源码，工具限制表达式和输出路径，运行七个固定用例，成功后保存源码及逐项结果。无通用命令执行或个人项目访问。网关从 SSE 接收事件，向同一 MOSS 会话请求直读。模拟设备保存收到的 PCM，按帧回执。未测真人语音、实板、听感或自由文件操作。

## 实测

- 首次编程请求 `run-LWYGj7` 已提交，65 秒窗口结束时仍在运行，没有产物。本机测试工具随后改用受限上下文验证函数并记录工具阶段。没有足够证据确定首次超时的原因。
- `run-WDMciz` 真实识别、绑定查询、单次提交、执行、事件和播报回执连通。请求查询任务时曾返回一次 `TASK_NOT_FOUND`，随后列表查询成功。以开始配置 MOSS 会话为零点，14.87 秒收到输入终稿，18.80 秒发起提交，21.12 秒观察到完成，44.85 秒发起主动播报，50.90 秒收到模拟回执。普通回复音频长 17.36 秒，结束后才发送完成播报。模拟播放调度会影响墙钟时间。
- 实现为 `export function isEven(n) { return (n & 1) === 0; }`，七项通过。直接导入产物另查 −1000 至 1000 全部 2001 个整数，均与取余判断一致。**结果汇报失败**。公开答复里代码与测试结论同句，重放 [finalExcerpt](../../dsh-plugin/lib/result-excerpt.mjs) 返回空，只传末尾测试分句则能得到“运行测试后 7 项全部通过。”。系统回退为“这轮工作已结束，暂时没有可确认的结果说明。”，MOSS 转写与回退稿一致。普通回复还询问是否重新提交，实际没有重复提交。原报告的 complete 仅校验交付与产物，现已将交付与结果关键词检查分开，仍需人工核对语义。
- 同题增加只用中文汇报功能与测试结果的要求，同时收紧测试工具对答复格式的提示。`run-8f7Fqd` 和 `run-Wj55ub` 握手均返回 HTTP 429，未发出任务。下一步优先验证含代码答复的安全摘录和普通回复与完成汇报的排队，避免因摘要缺失建议重复提交。

## 复跑

在仓库根目录沿用 [M4 环境与打包](21-m4-recovery-and-handoff.md)中的 `$exe`、`$bundle` 和 `$py`，另需 Windows 中文语音、DSH 已登录、网关环境或本地配置中可用的 MOSS 凭证。会消耗真实模型额度。

~~~powershell
node dsh-plugin/test/run-m0.mjs --m4 --voice --work-model --dialogue --desktop-exe $exe --bundle $bundle --python $py
~~~

本机证据在 Git 忽略的 `dsh-plugin/.m0-work/run-*/`，查看 `dialogue.json`、`request.wav`、`reply-*.wav`、`workspace/isEven.mjs` 和 `workspace/checks.json`。本次插件包 SHA-256 为 `f47363c2ad440ebec8c28c525a3bc12326ea031b53fc6a54211ca0bcbcbb58cf`。
