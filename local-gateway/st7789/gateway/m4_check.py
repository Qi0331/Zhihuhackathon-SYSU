"""Read-only M4 preflight. No session changes, recording or cloud traffic by default."""
import argparse
import asyncio
import json
import os
from pathlib import Path
import socket
import struct
import sys

import aiohttp
from websockets.asyncio.client import connect
from websockets.exceptions import InvalidStatus

from bridge import configure_moss
from dsh_client import DshError
from dsh_events import cursor, event_stream
from dsh_tools import configured_tools, mode
from q11 import BASE, configuration
from server import ENDPOINT


class CheckFailed(Exception):
    """Only fixed, non-sensitive diagnostics may be printed."""


def require(ok, reason):
    if not ok:
        raise CheckFailed(reason)


async def workflow(tools):
    health = await tools.http('GET', '/health')
    manifest = Path(__file__).resolve().parents[3] / 'dsh-plugin' / 'package.json'
    version = json.loads(manifest.read_text(encoding='utf-8'))['version']
    require(health.get('plugin_version') == version and health.get('api_version') == '1.0',
            '插件版本不符，请重新安装本检出的 bundle 并重启宿主')
    require(health.get('status') == 'ok', '宿主或插件存储未就绪')
    caps = await tools.http('GET', '/capabilities')
    require(caps.get('api_version') == '1.0' and caps.get('reporting_mode') is True and all(
        isinstance(caps.get(group), dict) and all(caps[group].get(key) is True for key in keys)
        for group, keys in [('sessions', ('list', 'workspaces', 'create', 'bind', 'handover_summary')),
                            ('tasks', ('submit', 'status', 'guidance')), ('events', ('sse', 'replay', 'levels'))]),
        '工作流能力不全，请核对 DSH 宿主和插件版本')
    visible = await tools.read('qi_list_workspaces', {})
    require({row['workspace_id'] for row in visible['items']} == tools.allowed, '白名单含未知工作区')
    snapshot = await tools.http('GET', '/sync')
    binding = await tools.binding()
    require(binding['bound'], '未绑定，请在隔离实例先绑定测试会话')
    await tools.session(binding['session_id'])
    require(snapshot.get('binding') == binding and snapshot.get('binding_version') == binding['binding_version']
            and snapshot.get('capabilities') == caps and isinstance(snapshot.get('tasks'), list),
            '快照与当前状态不一致，请复核绑定后重试')
    reporting = mode(snapshot['reporting_mode'])
    after = cursor(snapshot.get('event_cursor'))
    try:
        async with asyncio.timeout(22):
            async with event_stream(tools.client, after) as stream:
                async for raw in stream:
                    if raw.strip() == b': heartbeat':
                        break
                else:
                    raise CheckFailed('SSE 提前关闭，请检查游标和订阅数')
    except TimeoutError:
        raise CheckFailed('未收到 SSE 心跳，请检查宿主及端口') from None
    require(await tools.binding() == binding, '心跳期间绑定已变化，请重新核对')
    return dict(plugin=version, api='1.0', binding_version=binding['binding_version'],
                mode=reporting['mode'], heartbeat=True, exact_cancel=caps['tasks'].get('exact_cancel') is True)


def check_port(port):
    require(1 <= port <= 65535, '端口超出范围')
    with socket.socket() as sock:
        if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        sock.bind(('0.0.0.0', port))


def check_audio():
    require(sys.platform == 'win32', '此项仅支持 Windows，请手动检查采播设备')
    import ctypes
    # WAVE_FORMAT_QUERY with WAVE_MAPPER only asks about the format, never starts capture.
    winmm = ctypes.WinDLL('winmm')
    for probe, rate, label in ((winmm.waveInOpen, 16000, '录音'), (winmm.waveOutOpen, 24000, '播放')):
        fmt = struct.pack('<HHIIHHH', 1, 1, rate, rate * 2, 2, 16, 0)
        require(probe(None, -1, fmt, 0, 0, 1) == 0, f'{label}设备不支持 {rate} Hz PCM16 或不可用')


async def check_q11(env=os.environ):
    origin = env.get('QI_Q11_ORIGIN', '')
    _, token = configuration(origin, env.get('QI_Q11_TOKEN_FILE', ''),
                             [env.get(k, '').strip() for k in
                              ('QI_DSH_API_TOKEN', 'QIMOSS_DEVICE_TOKEN', 'MOSS_API_KEY', 'DEEPSEEK_API_KEY')])
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=5), trust_env=False) as session:
        async with session.get(origin.rstrip('/') + BASE + '/capabilities', allow_redirects=False,
                               headers={'Authorization': 'Bearer ' + token}) as response:
            require(response.status == 200, '检查 Q11 服务和独立令牌')
            caps = await response.json()
            require(caps.get('version') == '1.0' and caps.get('memory_search') is True, 'Q11 查询未启用')


async def check_moss(memory):
    key = os.environ.get('MOSS_API_KEY', '').strip()
    require(key, '缺少 MOSS_API_KEY')
    require(all(key != os.environ.get(name, '').strip() for name in
                ('QI_DSH_API_TOKEN', 'QIMOSS_DEVICE_TOKEN', 'DEEPSEEK_API_KEY')), 'MOSS_API_KEY 必须独立配置')
    try:
        async with connect(ENDPOINT, additional_headers={'Authorization': 'Bearer ' + key},
                           compression=None, open_timeout=15, proxy=None) as ws:
            await configure_moss(ws, '小七工作流自检', memory=memory, dsh=True)
    except InvalidStatus as error:
        status = error.response.status_code
        hint = '检查并发会话、限流和账户额度，稍后复测' if status == 429 else '检查凭证、账户及服务状态'
        raise CheckFailed(f'MOSS HTTP {status}，{hint}') from None


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=8765, help='启动前检查设备监听端口')
    parser.add_argument('--audio', action='store_true', help='查询 Windows 采播格式，不录音')
    parser.add_argument('--q11', action='store_true', help='检查已启动的 Q11 服务')
    parser.add_argument('--moss', action='store_true', help='建立真实 MOSS 会话，可能计费，不开麦')
    args = parser.parse_args()
    errors = []

    async def check(name, operation, hint):
        try:
            result = operation()
            if asyncio.iscoroutine(result):
                result = await result
            print('OK', name, result or '')
        except Exception as error:
            errors.append(name)
            if isinstance(error, CheckFailed):
                hint = str(error)
            elif isinstance(error, DshError):
                hint = error.code + ' ' + hint
            print('FAIL', name, hint)

    await check('port', lambda: check_port(args.port), '设备端口被占用或不可用，请停止旧网关或更换端口')
    await check('DSH', lambda: workflow(configured_tools(os.getenv('QIMOSS_DEVICE_TOKEN', '').strip())),
                '检查 QI_DSH_ORIGIN、独立 QI_DSH_API_TOKEN、QI_WORKSPACE_IDS 和宿主状态')
    if args.q11:
        await check('Q11', check_q11, '检查 QI_Q11_ORIGIN、QI_Q11_TOKEN_FILE 和服务状态')
    if args.audio:
        await check('audio', check_audio, '检查系统采播设备')
    else:
        print('SKIP audio 未查询电脑音频设备')
    if args.moss:
        await check('MOSS', lambda: check_moss(args.q11), '检查 MOSS_API_KEY、网络、账户及媒体配置')
    else:
        print('SKIP MOSS 未连接云端')
    return int(bool(errors))


if __name__ == '__main__':
    sys.exit(asyncio.run(main()))
