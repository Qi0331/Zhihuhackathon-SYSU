"""Local interactive review. No confirmation endpoint is exposed to DSH."""
import asyncio
import sys
import threading

from experiences import ExperienceQueue
from q11 import serve_q11


async def read_line(prompt):
    # Do not keep the gateway alive on shutdown waiting for a console keystroke.
    loop = asyncio.get_running_loop()
    result = loop.create_future()

    def deliver(value):
        if not result.done():
            if isinstance(value, Exception):
                result.set_exception(value)
            else:
                result.set_result(value)

    def read():
        try:
            value = input(prompt)
        except (EOFError, OSError):
            value = None
        except Exception as error:
            value = error
        try:
            loop.call_soon_threadsafe(deliver, value)
        except RuntimeError:
            pass

    threading.Thread(target=read, daemon=True).start()
    return await result


async def review_loop(queue, ask=read_line, display=None):
    if display is None:
        display = print
    states = {"1": "pending", "2": "deferred", "3": "rejected"}
    while True:
        choice = await ask("工作经历审核  1 待确认  2 已暂缓  3 拒绝冷却  q 退出网关 > ")
        if choice is None or choice == "q":
            return
        if choice not in states:
            continue
        rows = await asyncio.to_thread(queue.items, states[choice])
        if not rows:
            display("当前没有记录。")
            continue
        for number, (identifier, draft, created) in enumerate(rows, 1):
            display(f"{number}  {created} UTC  {draft or identifier}")
        selected = await ask("输入序号，回车返回 > ")
        if selected is None:
            return
        if not selected.isascii() or not selected.isdigit() or len(selected) > 9 or not 1 <= int(selected) <= len(rows):
            continue
        identifier, draft, _ = rows[int(selected) - 1]
        revision = None
        if choice == "3":
            if await ask("输入 解除 允许将来再次提议同一目标 > ") != "解除":
                continue
            action = "unmute"
        else:
            display("来自绑定 DSH 任务的工作经历候选，请核对任务状态与双方贡献。")
            display(draft)
            command = await ask("确认 / 修改 / 暂缓 / 拒绝（同目标一并冷却），回车返回 > ")
            if command == "修改":
                revision = await ask("输入完整替代内容 > ")
                if not revision or not revision.strip():
                    continue
                display(revision)
                command = await ask("输入 确认 保存修改后的内容，回车放弃修改 > ")
                if command != "确认":
                    continue
            action = {"确认": "confirm", "拒绝": "reject", "暂缓": "defer"}.get(command)
            if not action:
                continue
        try:
            await asyncio.to_thread(queue.decide, identifier, action, revision)
        except Exception:
            display("未能核实处理结果，请检查存档和候选状态。")
        else:
            display({"confirm": "已保存确认版本。", "reject": "已拒绝同一目标的候选。",
                     "defer": "已暂缓。", "unmute": "已解除冷却。"}[action])


async def run_review(memory, device_token, knowledge=None):
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        raise SystemExit("请在本机交互终端审核经历。")
    queue = ExperienceQueue(memory)
    async with serve_q11(memory, device_token, review=queue, knowledge=knowledge):
        await review_loop(queue)
