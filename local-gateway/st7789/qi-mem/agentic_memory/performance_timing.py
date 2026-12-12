"""基础设施：按需记录 Atom 写入与索引耗时，不参与 ROAM 决策。"""

from __future__ import annotations

import json
import os
from pathlib import Path
import threading
from typing import Any, Dict


_WRITE_LOCK = threading.Lock()


def timing_enabled() -> bool:
    """创新点 4：仅在显式设置输出路径时启用性能旁路。"""

    return bool(os.environ.get("ROAM_PERF_TIMING_JSONL", "").strip())


def write_timing(event: Dict[str, Any]) -> None:
    """创新点 4：诊断写入失败不改变记忆事务或实验结果。"""

    path = os.environ.get("ROAM_PERF_TIMING_JSONL", "").strip()
    if not path:
        return
    try:
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        with _WRITE_LOCK, target.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(event, ensure_ascii=False, default=str) + "\n")
    except Exception:
        pass
