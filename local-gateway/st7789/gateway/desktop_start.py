"""Windows acceptance launcher. Secrets are provided by the local masked dialog."""
import argparse
import asyncio
import contextlib
import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import webbrowser

from dsh_tools import configured_tools
from m4_check import workflow, check_moss
from server import read_token

HERE = Path(__file__).resolve().parent
WEB = HERE.parents[1] / 'workbench'
URL = 'http://127.0.0.1:8787/'


def local(port, path):
    with contextlib.closing(http.client.HTTPConnection('127.0.0.1', port, timeout=5)) as conn:
        conn.request('GET', path, headers={'X-Qi-Workbench': '1'})
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError()
        return json.loads(response.read(2000000))


def free(port):
    with socket.socket() as sock:
        sock.settimeout(.5)
        return sock.connect_ex(('127.0.0.1', port)) != 0


def check_memory():
    from governed_memory import GovernedVoiceMemory
    from personal_memory import memory_root
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / 'test'
        with contextlib.closing(GovernedVoiceMemory(memory_root(), path)) as mem:
            result = mem.execute(('save', '我喜欢的测试颜色是星河蓝。'))
            if result.get('detection_error') or not mem.execute(('recent', ''))['matches']:
                raise ValueError()
        with contextlib.closing(GovernedVoiceMemory(memory_root(), path)) as mem:
            if not any('星河蓝' in x['text'] for x in mem.execute(('recall', '测试颜色'))['matches']):
                raise ValueError()


async def verify(token_path, cloud=False):
    if not token_path.is_file():
        raise ValueError('Missing existing device token')
    tools = configured_tools(read_token(token_path))
    state = await workflow(tools)
    snapshot = await tools.http('GET', '/sync')
    if not snapshot.get('desktop_focused') or snapshot['binding_version'] != state['binding_version']:
        raise ValueError('Desktop focus changed')
    print('桌面白名单、绑定、焦点、事件心跳已核实。', flush=True)
    if cloud:
        try:
            import tkinter
            window = tkinter.Tk()
            window.withdraw()
            window.destroy()
        except Exception:
            raise LaunchError('无法创建本机确认窗口，检查 Python 的 Tk 组件和桌面权限。') from None
        try:
            from zhihu_search import configured
            await check_moss(True, zhihu=configured() is not None)
        except Exception:
            raise LaunchError('MOSS 握手或工具配置失败，请检查网络、密钥和服务额度。') from None
        print('MOSS 配置通过。', flush=True)
        try:
            await asyncio.to_thread(check_memory)
        except Exception:
            raise LaunchError('DeepSeek 合成记忆保存或召回失败，未切换网关。') from None
        print('DeepSeek 合成记忆重开召回成功。', flush=True)
    return snapshot['binding']['session_id']


def web_environment():
    return {k: v for k, v in os.environ.items() if not k.upper().startswith(
        ('ZHIHU_', 'QI_ZHIHU_', 'MOSS_', 'DEEPSEEK_', 'QIMOSS_', 'QI_Q11_', 'QI_DSH_API_', 'QI_DSH_ORIGIN'))}


def start(token_path, session):
    if not free(8765) or not free(8766):
        raise LaunchError('旧网关仍在运行，未接管。')
    from private_storage import private_directory
    lab = private_directory(Path(os.environ['LOCALAPPDATA']) / 'XiaoQi' / 'desktop-acceptance')
    web = gateway = None
    if not free(8787):
        state = local(8787, '/api/sessions')
        if state.get('status') != 'ok' or state.get('bound') != session:
            raise LaunchError('8787 绑定不一致，请检查旧工作台。')
    else:
        web = subprocess.Popen([sys.executable, '-B', str(WEB / 'server.py')], env=web_environment(),
                               creationflags=subprocess.CREATE_NO_WINDOW)
    args = [sys.executable, '-B', str(HERE / 'server.py'), '--token-file', str(token_path),
            '--memory', 'governed', '--governed-memory-store', str(lab / 'memory'),
            '--knowledge', '--knowledge-store', str(lab / 'knowledge'),
            '--reminders', '--reminder-store', str(lab / 'reminders.db'), '--dsh']
    try:
        if web:
            for _ in range(50):
                if web.poll() is not None:
                    raise LaunchError('工作台启动失败。')
                if not free(8787):
                    break
                time.sleep(.1)
        if local(8787, '/api/sessions').get('bound') != session:
            raise LaunchError('桌面绑定变化，请重新自检。')
        gateway = subprocess.Popen(args, cwd=HERE, creationflags=subprocess.CREATE_NEW_CONSOLE)
        for _ in range(90):
            if gateway.poll() is not None:
                raise LaunchError('网关启动失败，检查控制台和目录权限。')
            if not free(8765) and not free(8766):
                state = local(8787, '/api/gateway')
                if state.get('desktop') and state.get('reports'):
                    webbrowser.open(URL + '#sessions')
                    print('工作台和桌面订阅已连接，保留确认窗口。', flush=True)
                    if web:
                        gateway.wait()
                    return
            time.sleep(1)
        raise LaunchError('未确认桌面订阅，请查看网关窗口，勿重复启动。')
    finally:
        if web and web.poll() is None and (gateway is None or gateway.poll() is not None):
            web.terminate()
            web.wait()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('device', type=Path)
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    os.environ['QI_DSH_DESKTOP'] = '1'
    for name in ('QI_Q11_ORIGIN', 'QI_Q11_TOKEN_FILE', 'QI_DSH_ORIGIN', 'QI_DSH_API_TOKEN', 'QIMOSS_DEVICE_TOKEN'):
        os.environ.pop(name, None)
    try:
        while True:
            session = asyncio.run(verify(args.device, not args.check))
            if args.check:
                break
            start(args.device, session)
            if not sys.stdin.isatty() or not free(8765) or not free(8766):
                break
            choice = input('网关已退出。按 R 重新自检并复用本次密钥，直接回车结束本次测试。')
            if choice.strip().lower() != 'r':
                break
    except LaunchError as exc:
        print(str(exc))
        return 1
    except Exception:
        print('自检未完成。请检查插件、桌面选中会话、设备令牌、密钥及网络。')
        return 1
    return 0


class LaunchError(RuntimeError):
    pass


if __name__ == '__main__':
    sys.exit(main())
