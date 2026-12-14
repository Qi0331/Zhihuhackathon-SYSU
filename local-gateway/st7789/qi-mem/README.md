# Qi Mem 记忆内核

这里随小七板端网关分发其使用的 Python 运行时代码。下载整个项目即可使用本目录。启动和 USB 配对见[板端指南](../README.md#新电脑准备)。

| 要找什么 | 入口 |
| --- | --- |
| 存档、关系和检索 | [ROAMMemorySystem](agentic_memory/roam_memory_system.py) |
| 长期事实提取和覆盖复核 | [原子提取](agentic_memory/atomic_ingestion.py) · [摄取服务](agentic_memory/ingestion_service.py) |
| 模型请求与关系分析 | [模型控制器](roam_controller.py) |
| 小七何时保存、如何使用查询结果 | [网关适配器](../gateway/personal_memory.py) · [语音事实筛选](../gateway/voice_fact_analysis.py) |

## 来源与更新

本仓库另行适配了 DeepSeek 的 JSON 输出提示和候选记忆错误处理。同步上游时请复核这两处差异，运行 [治理记忆回归](../gateway/tests/test_governed_memory.py)。[治理模式启动与数据范围](../README.md#待确认记忆与-deepseek)

运行时快照来自团队的 [Qi Mem System 固定版本](https://github.com/Qi0331/qi-mem-system/tree/6dc9da670058f1c61a24ecd7c6b939d16632cbf5)。上游记录其基础来自 [SZ-Mem](https://github.com/Lychee-jpg/SZ-mem/tree/4dbef94)。本次按原路径保留了整个 `agentic_memory/`、`roam_controller.py` 和 `requirements.txt`。命令行、研究记录及 benchmark 见上游。

更新时从选定的上游提交同步上述路径，核对差异并更新本页的固定版本。在已安装记忆依赖的网关环境中，从 `gateway/` 执行 `.\.venv\Scripts\python.exe -m unittest discover -s tests`。测试在临时目录生成存档。

运行时从 `%LOCALAPPDATA%\XiaoQi\memory\board.json` 读取当前 Windows 用户的个人记忆。源码目录用于分发代码。
