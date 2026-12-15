"""Isolated local confirmation window for desktop DSH writes."""
import asyncio
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import time


async def ask(name, args, binding, workspace):
    # Keep modal interactions off the audio loop. Do not pass service keys or use files.
    env = {k: v for k, v in os.environ.items() if k.upper() in
           {'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA'}}
    proc = await asyncio.create_subprocess_exec(
        sys.executable, '-I', '-B', str(Path(__file__).resolve()),
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env,
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    try:
        payload = json.dumps([name, args, binding, workspace]).encode()
        async with asyncio.timeout(32):
            out, _ = await proc.communicate(payload)
        if proc.returncode == 2:
            raise TimeoutError()
        return proc.returncode == 0 and out == b'approved'
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()


def show(name, args, binding, workspace):
    import tkinter as tk
    from tkinter.scrolledtext import ScrolledText
    root = tk.Tk()
    root.title('小七 · 确认桌面操作')
    root.attributes('-topmost', True)
    root.option_add('*Font', ('Microsoft YaHei UI', 11))
    root.geometry('+%d+%d' % (max(0, root.winfo_screenwidth() // 2 - 340),
                              max(0, root.winfo_screenheight() // 2 - 245)))
    tk.Label(root, text='核对工作区、会话和操作内容。确认前请暂停说话。').pack(pady=10)
    details = ScrolledText(root, width=65, height=11, wrap='char')
    detail = json.dumps({'操作': name, '参数': args, '当前绑定': binding, '工作区': workspace},
                        indent=2, ensure_ascii=False)
    details.insert('1.0', ''.join(c if c.isprintable() or c == '\n' else ascii(c) for c in detail))
    details.configure(state='disabled')
    details.pack(padx=16, fill='both', expand=True)
    if name == 'qi_cancel_task':
        tk.Label(root, text='仅移除已核实的排队项。已产生的操作无法回滚。').pack()
    code = f'{secrets.randbelow(1000000):06d}'
    tk.Label(root, text=f'仅本次有效，请输入 {code} 并回车。关闭或 Esc 拒绝。').pack(pady=6)
    field = tk.Entry(root, justify='center', width=12)
    field.pack()
    timer = tk.Label(root)
    timer.pack()
    result = 1
    deadline = time.monotonic() + 30

    def finish(value):
        nonlocal result
        result = 2 if time.monotonic() >= deadline else value
        root.quit()

    def tick():
        left = deadline - time.monotonic()
        if left <= 0:
            finish(2)
        else:
            timer.configure(text=f'剩余 {int(left) + 1} 秒')
            root.after(150, tick)

    def submit(event=None):
        finish(0 if field.get() == code else 1)

    tk.Button(root, text='拒绝', command=lambda: finish(1)).pack(side='left', padx=25, pady=10)
    tk.Button(root, text='确认本次操作', command=submit).pack(side='right', padx=25, pady=10)
    root.protocol('WM_DELETE_WINDOW', lambda: finish(1))
    root.bind('<Escape>', lambda _: finish(1))
    field.bind('<Return>', submit)
    # Windows subprocess startup can hide the first mapped window (SW_HIDE).
    root.update_idletasks()
    root.withdraw()
    root.update()
    root.deiconify()
    root.lift()
    # A notification sound can re-enter the board microphone and invalidate the request.
    root.attributes('-topmost', True)
    field.focus_set()
    root.after(400, root.lift)
    root.after(450, field.focus_set)
    if name == 'window_check':
        root.title('小七 · 窗口显示自检（无需操作）')
        root.after(3500, lambda: finish(1))
    tick()
    root.mainloop()
    root.destroy()
    return result


if __name__ == '__main__':
    status = show(*json.load(sys.stdin.buffer))
    if status == 0:
        sys.stdout.buffer.write(b'approved')
    sys.exit(status)
