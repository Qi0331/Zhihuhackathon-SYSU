# Qi Mem 记忆内核

这里随小七板端网关分发其使用的 Python 运行时代码。下载整个项目即可使用本目录。启动和 USB 配对见[板端指南](../README.md#新电脑准备)。

| 要找什么 | 入口 |
| --- | --- |
| 存档、关系和检索 | [ROAMMemorySystem](agentic_memory/roam_memory_system.py) |
| 长期事实提取和覆盖复核 | [原子提取](agentic_memory/atomic_ingestion.py) · [摄取服务](agentic_memory/ingestion_service.py) |
| 模型请求与关系分析 | [模型控制器](roam_controller.py) |
| 小七何时保存、如何使用查询结果 | [网关适配器](../gateway/personal_memory.py) · [语音事实筛选](../gateway/voice_fact_analysis.py) |
| 新版候选治理与资料检索 | [QiProductRuntime](qi_product.py) · [KnowledgeBase](knowledge_base/service.py) · [网关治理适配器](../gateway/governed_memory.py) |

## 来源与更新

运行时快照来自 [Qi Mem System 固定版本](https://github.com/Qi0331/qi-mem-system/tree/98fe334a2084dc8507d8ba42951f77ac531f380e)。上游记录其基础来自 [SZ-Mem](https://github.com/Lychee-jpg/SZ-mem/tree/4dbef94)。本次同步了治理模块、`knowledge_base/`、`qi_product.py`、`qi_context.py`、`qi_source_atoms.py` 及 PDF/DOCX 可选依赖；提醒核心由网关目录中的 `reminders.py` 运行。命令行、研究记录及 benchmark 见上游。

更新时从选定的上游提交同步上述路径，核对差异并更新本页的固定版本。在已安装记忆依赖的网关环境中，从 `gateway/` 执行 `.\.venv\Scripts\python.exe -m unittest discover -s tests`。测试在临时目录生成存档。

旧 `-Memory local/deepseek` 运行时仍从 `%LOCALAPPDATA%\XiaoQi\memory\board.json` 读取个人记忆。新 `-Memory governed` 使用 `%LOCALAPPDATA%\XiaoQi\governed-memory\` 独立存档；资料库和提醒也各自独立。不自动迁移、覆盖旧存档。
