"""Run: python server.py [--mock]. Cloud key is read only on this computer."""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import hmac
import json
import logging
import os
from pathlib import Path
import secrets
import socket
import sys
import threading
import wave

from moss_connection import MossConnector, MossRejected
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

from bridge import Bridge, ProtocolError, configure_moss
from mock_moss import MockMoss
from q11 import serve_q11

LOG = logging.getLogger('xiaoqi-moss')
HERE = Path(__file__).resolve().parent


def read_token(path: Path) -> str:
    token = os.environ.get('QIMOSS_DEVICE_TOKEN', '').strip()
    if not token:
        if not path.exists():
            path.write_text(secrets.token_urlsafe(32), encoding='ascii')
        token = path.read_text(encoding='ascii').strip()
    if not (16 <= len(token) <= 160) or any(ch.isspace() for ch in token):
        raise ValueError('Device token must contain 16..160 non-whitespace characters')
    return token


def local_addresses() -> list[str]:
    values = {'127.0.0.1'}
    with contextlib.suppress(OSError):
        values.update(addr[4][0] for addr in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET))
    return sorted(values)


def playback_window(hello):
    """Only opt-in devices with a larger receive queue may accept extra frames."""
    requested = hello.get('playback_window')
    return requested if type(requested) is int and 8 <= requested <= 24 else 8


async def relay(device, moss, instructions: str, *, playback_timeout: float = 15, record_mic=None,
                echo_mode='auto', memory=None, reminders=None, scheduler=None, knowledge=None,
                dsh=None, reports=None, lab=False, voice_ready=None, zhihu=None) -> None:
    hello = json.loads(await asyncio.wait_for(device.recv(), timeout=10))
    if (not isinstance(hello, dict) or hello.get('type') != 'hello' or hello.get('version') != 1 or
            hello.get('input_rate') != 16000 or hello.get('output_rate') != 24000):
        raise ProtocolError('Firmware must use Qi PCM protocol v1, input 16 kHz, output 24 kHz')
    session_id = await configure_moss(moss, instructions, memory=memory is not None,
                                      reminders=reminders is not None, knowledge=knowledge is not None,
                                      dsh=dsh if dsh is not None else False, zhihu=zhihu is not None)
    credits = playback_window(hello)
    echo = None
    if echo_mode == 'auto' and hello.get('aec') is False:
        from echo_control import PlaybackEchoControl
        echo = PlaybackEchoControl(credits=credits)
    LOG.info('Gateway playback echo control: %s', 'active' if echo else 'bypass')
    bridge = Bridge(device.send, moss.send, credits=credits, echo_control=echo, memory=memory, reminders=reminders,
                    timed_captions=hello.get("timed_captions") is True,
                    knowledge=knowledge, dsh=dsh, voice_id=session_id, zhihu=zhihu)
    if scheduler:
        scheduler.attach_bridge(bridge)
    await bridge.device_json({'type': 'hello', 'version': 1, 'session_id': session_id})
    LOG.info('Device connected; AEC reference configured: %s; playback window: %d', bool(hello.get('aec')), credits)
    if voice_ready is not None:
        voice_ready.set()
    stats = getattr(dsh, 'stats', None)
    if stats is not None:
        stats['connections'] += 1
        stats.update(aec=bool(hello.get('aec')), echo_control=bool(echo),
                     echo_frames=0, filtered_frames=0, speech_during_playback=0)
        stats['listening'] = False
    first = receipt = None
    activity = {'last_receipt': asyncio.get_running_loop().time()}

    async def from_device():
        nonlocal receipt
        recorded = 0
        async for message in device:
            if isinstance(message, str):
                event = json.loads(message)
                if isinstance(event, dict) and event.get('type', '').startswith('playback.'):
                    activity['last_receipt'] = asyncio.get_running_loop().time()
            elif record_mic is not None and bridge.listening and recorded < 16000 * 2 * 60:
                part = message[:16000 * 2 * 60 - recorded]
                record_mic.writeframesraw(part)
                recorded += len(part)
            frame = None
            if stats is not None and isinstance(message, str) and isinstance(event, dict) and event.get('type') == 'playback.frame':
                frame = bridge.inflight.get(event.get('frame'))
            await bridge.on_device(message)
            if stats is not None and echo:
                stats.update(echo_frames=echo.active_frames, filtered_frames=echo.filtered_frames,
                             echo_suppressed=echo.suppressed)
            if stats is not None and isinstance(message, str):
                stats['listening'] = bridge.listening
                if frame and frame.frame_id not in bridge.inflight:
                    stats['frames'] += 1
                    if receipt is not None and first is None and not frame.reply.local:
                        stats['first_receipt_ms'] = round((asyncio.get_running_loop().time() - receipt) * 1000)
                        receipt = None

    async def from_moss():
        nonlocal first, receipt
        async for message in moss:
            if isinstance(message, str):
                event = json.loads(message)
                if event.get('action') == 'response.audio.started':
                    activity['last_receipt'] = asyncio.get_running_loop().time()
            if stats is not None:
                if isinstance(message, str):
                    action = event.get('action')
                    if action == 'input.speech.started':
                        first = receipt = None
                        stats['speech'] += 1
                        stats['speech_during_playback'] += int(bool(bridge.inflight))
                    elif action == 'input.speech.stopped':
                        first = receipt = asyncio.get_running_loop().time()
                        stats.pop('first_receipt_ms', None)
                        stats.pop('first_audio_ms', None)
                    elif action == 'response.interrupted':
                        stats['interrupted'] += 1
                elif first is not None:
                    stats['first_audio_ms'] = round((asyncio.get_running_loop().time() - first) * 1000)
                    first = None
            await bridge.on_moss(message)

    async def watchdog():
        while True:
            await asyncio.sleep(1)
            if not bridge.inflight:
                # Local synthesized prompts have no response.audio.started event.
                activity['last_receipt'] = asyncio.get_running_loop().time()
            if bridge.inflight and asyncio.get_running_loop().time() - activity['last_receipt'] > playback_timeout:
                raise ProtocolError('Device playback receipts timed out; check speaker/I2S firmware')

    tasks = [asyncio.create_task(coro) for coro in (from_device(), from_moss(), bridge.sender(), watchdog())]
    if reports:
        from dsh_voice import SpeechOutput
        bridge.output = SpeechOutput(bridge, reports.outbox, lab)
        if not lab and dsh and getattr(dsh, 'voice_approval', False):
            from copy import copy
            from desktop_voice import DesktopVoiceApproval
            bridge.dsh = copy(dsh)
            bridge.approval = DesktopVoiceApproval(bridge)
            bridge.dsh.confirm = bridge.approval.confirm
        tasks.append(asyncio.create_task(reports.dispatch(bridge.output)))
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    finally:
        if voice_ready is not None:
            voice_ready.clear()
        if scheduler:
            scheduler.detach_bridge(bridge)
        bridge.listening = False
        if bridge.output:
            bridge.output.close()
        tasks.extend(bridge.dsh_calls.values())
        tasks.extend(bridge.memory_tasks - bridge.memory_writes)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        # Finish authorized commands even if the device disconnects immediately after speaking.
        await asyncio.gather(*bridge.memory_writes, return_exceptions=True)
        if echo:
            LOG.info('Echo control: filtered %d of %d capture frames with recent playback; secondary path used on %d',
                     echo.filtered_frames, echo.active_frames, echo.reflected_frames)


async def run(args) -> None:
    review = getattr(args, "review_experiences", False)
    if getattr(args, "q11_only", False):
        from experience_console import run_review
        from personal_memory import PersonalMemory, memory_root
        memory = PersonalMemory(memory_root(), args.memory_store)
        with memory.owner:
            await run_review(memory, os.environ.get("QIMOSS_DEVICE_TOKEN", "").strip())
        return
    token = read_token(args.token_file)
    dsh = None
    if getattr(args, 'dsh', False):
        from dsh_tools import configured_tools
        try:
            dsh = configured_tools(token)
            if os.getenv('QI_DSH_DESKTOP') == '1':
                dsh.stats = dict(connections=0, speech=0, interrupted=0, frames=0, listening=False)
        except (ValueError, KeyError, TypeError, OSError):
            if os.getenv('QI_DSH_DESKTOP') == '1':
                raise SystemExit('桌面插件未就绪，请检查 DSH、验收工作区及本机端口。') from None
            LOG.warning('DSH disabled: check loopback origin, independent token and workspace allowlist')
    key = os.environ.get('MOSS_API_KEY', '').strip()
    if not args.mock and not key:
        raise SystemExit('未设置 MOSS_API_KEY。请运行 start-gateway.ps1，或先使用 --mock 测试本地音频。')
    memory = None
    if getattr(args, "memory", None):
        from personal_memory import PersonalMemory, memory_root
        if args.memory == "governed":
            from governed_memory import GovernedVoiceMemory
            memory = GovernedVoiceMemory(memory_root(), args.governed_memory_store)
        else:
            memory = PersonalMemory(memory_root(), args.memory_store, args.memory == "deepseek")
        LOG.info("Qi Mem ready (%s)", args.memory)
    reminder_store = None
    reminder_service = None
    reminder_scheduler = None
    reminder_task = None
    if getattr(args, "reminders", False):
        from reminders import ReminderStore, ReminderService, ReminderScheduler, PersonalMemoryLookup
        reminder_store = ReminderStore(getattr(args, "reminder_store",
            Path(os.getenv("LOCALAPPDATA", Path.home())) / "XiaoQi" / "reminders" / "reminders.db"))
        reminder_service = ReminderService(reminder_store)
        reminder_scheduler = ReminderScheduler(
            reminder_store, reminder_service,
            memory=PersonalMemoryLookup(memory) if memory else None)
        reminder_task = asyncio.create_task(reminder_scheduler.run())
        LOG.info("Reminders ready: %s", reminder_store.path)
    from zhihu_search import configured
    zhihu = None if args.mock else configured()
    knowledge = None
    if getattr(args, "knowledge", False):
        root = Path(os.environ.get("QI_MEM_ROOT") or HERE.parent / "qi-mem")
        sys.path.insert(0, str(root.resolve()))
        from knowledge_base import KnowledgeBase
        knowledge = KnowledgeBase(args.knowledge_store,
                                  model_name=os.environ.get("QI_KNOWLEDGE_MODEL", r"D:\a-mem\models\all-MiniLM-L6-v2"))
        LOG.info("Personal knowledge ready: %s", args.knowledge_store)
    local_api = None
    if knowledge is not None or reminder_service is not None or getattr(memory, "governed", False):
        from local_api import create_local_api
        local_api = create_local_api(knowledge, reminder_service,
                                     candidates=memory if getattr(memory, "governed", False) else None,
                                     port=getattr(args, "local_api_port", 8766))
        threading.Thread(target=local_api.serve_forever, daemon=True, name="qi-local-page").start()
        LOG.info("Local page: http://127.0.0.1:%d/", local_api.server_port)
    semaphore = asyncio.Semaphore(1)
    voice_ready = asyncio.Event()
    connector = MossConnector()

    async def handler(device):
        auth = device.request.headers.get('Authorization', '')
        if not hmac.compare_digest(auth, 'Bearer ' + token):
            await device.close(1008, 'Invalid device token')
            return
        if semaphore.locked():
            await device.close(1013, 'One device at a time')
            return
        async with semaphore:
            try:
                if args.mock:
                    mock = MockMoss(auto_tone=not getattr(args, "reminders", False))
                    try:
                        with contextlib.ExitStack() as stack:
                            path = getattr(args, 'record_mic', None)
                            recorder = stack.enter_context(wave.open(str(path), 'wb')) if path else None
                            if recorder:
                                recorder.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
                            await relay(device, mock, args.instructions, record_mic=recorder, echo_mode=getattr(args, "echo_control", "auto"),
                                        memory=memory if getattr(memory, "governed", False) else None,
                                        reminders=reminder_service, scheduler=reminder_scheduler, knowledge=knowledge)
                    finally:
                        await mock.close()
                else:
                    async with connector.session(key, device=device, max_size=2 * 1024 * 1024,
                                                 max_queue=16, ping_interval=20, ping_timeout=20) as moss:
                        await relay(device, moss, args.instructions, memory=memory, dsh=dsh, reports=reports,
                                    voice_ready=voice_ready, zhihu=zhihu,
                                    reminders=reminder_service, scheduler=reminder_scheduler,
                                    knowledge=knowledge, echo_mode=getattr(args, "echo_control", "auto"))
            except MossRejected as exc:
                LOG.warning('MOSS unavailable %s', exc.info)
                with contextlib.suppress(ConnectionClosed):
                    await device.send(json.dumps({'type': 'error', 'message': exc.hint}, ensure_ascii=False))
            except ConnectionClosed:
                LOG.info('Conversation closed')
            except Exception as exc:
                # Avoid dumping authenticated request objects, headers or key-bearing tracebacks.
                LOG.error('Session failed (%s): %s', type(exc).__name__,
                          str(exc) if isinstance(exc, ProtocolError) else 'Check API access and network')
                message = str(exc) if isinstance(exc, ProtocolError) else 'MOSS 连接失败，请检查 API Key、账户权限和网络。'
                with contextlib.suppress(ConnectionClosed):
                    await device.send(json.dumps({'type': 'error', 'message': message}, ensure_ascii=False))
            finally:
                await device.close()

    async def process_request(connection, request):
        if request.path == '/health':
            health = {'ok': True, 'mode': 'mock' if args.mock else 'moss', 'protocol': 1}
            if connection.remote_address[0] in ('127.0.0.1', '::1'):
                health.update(memory=getattr(args, 'memory', None) or 'off',
                              device=semaphore.locked(), voice=voice_ready.is_set(),
                              desktop=bool(dsh and os.getenv('QI_DSH_DESKTOP') == '1'),
                              reports=bool(reports and reports.ready.is_set()))
                if zhihu:
                    health['zhihu'] = dict(zhihu.stats)
                if getattr(dsh, 'stats', None) is not None:
                    health['metrics'] = dict(dsh.stats, listening=voice_ready.is_set() and dsh.stats['listening'])
                    health['delivery'] = reports.outbox.counts() if reports else {}
            return connection.respond(200, json.dumps(health))
        if request.path not in ('/', '/device'):
            return connection.respond(404, 'Not found\n')
        return None

    try:
        if dsh:
            from dsh_events import reporting
        with memory.owner if memory else contextlib.nullcontext():
            async with (reporting(dsh) if dsh else contextlib.nullcontext() as reports,
                        serve(handler, args.host, args.port, max_size=4096, max_queue=16,
                             compression=None, ping_interval=20, ping_timeout=20, process_request=process_request),
                        contextlib.nullcontext() if review else serve_q11(memory, token)):
                LOG.info('Mode: %s', 'OFFLINE TONE TEST (no AI)' if args.mock else 'MOSS-Live')
                for addr in local_addresses():
                    LOG.info('Gateway address: ws://%s:%d/device', addr, args.port)
                LOG.info('Device token file: %s (contents are not printed)', args.token_file)
                LOG.info('Keep this window open during conversations. Ctrl+C exits.')
                if review:
                    from experience_console import run_review
                    await run_review(memory, token)
                else:
                    await asyncio.Future()
    finally:
        if local_api:
            local_api.shutdown()
            local_api.server_close()
        if knowledge:
            knowledge.close()
        if reminder_task:
            reminder_task.cancel()
            await asyncio.gather(reminder_task, return_exceptions=True)
        if reminder_store:
            reminder_store.close()
        if memory is not None and hasattr(memory, "close"):
            memory.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--host', default='0.0.0.0')
    parser.add_argument('--port', type=int, default=8765)
    parser.add_argument('--echo-control', choices=['auto', 'off'], default='auto')
    parser.add_argument('--mock', action='store_true', help='Offline tone test, no API key, no AI/ASR')
    parser.add_argument('--token-file', type=Path, default=HERE / 'device-token.txt')
    parser.add_argument('--instructions', default='用简短自然的中文回答。用户修正问题时，按最新要求继续对话。')
    parser.add_argument('--record-mic', type=Path, help='With --mock, explicitly record up to 60 seconds of microphone PCM to WAV')
    parser.add_argument('--memory', choices=['local', 'deepseek', 'governed'])
    parser.add_argument('--memory-store', type=Path)
    parser.add_argument('--governed-memory-store', type=Path,
                        default=Path(os.getenv("LOCALAPPDATA", Path.home())) / "XiaoQi" / "governed-memory")
    parser.add_argument('--reminders', action='store_true',
                        help='Enable the independent local reminder scheduler')
    parser.add_argument('--reminder-store', type=Path,
                        default=Path(os.getenv("LOCALAPPDATA", Path.home())) / "XiaoQi" / "reminders" / "reminders.db")
    parser.add_argument('--knowledge', action='store_true', help='Enable the local personal document library')
    parser.add_argument('--knowledge-store', type=Path,
                        default=Path(os.getenv("LOCALAPPDATA", Path.home())) / "XiaoQi" / "knowledge")
    parser.add_argument('--local-api-port', type=int, default=8766)
    parser.add_argument('--dsh', action='store_true', help='Enable local DSH workflow tools with terminal confirmation')
    parser.add_argument('--review-experiences', action='store_true', help='Review DSH proposals in this terminal')
    parser.add_argument('--q11-only', action='store_true', help='Review without device or MOSS connectivity')
    args = parser.parse_args()
    if args.dsh and (args.mock or args.review_experiences):
        parser.error('--dsh requires voice mode and exclusive use of the confirmation terminal')
    if args.q11_only and not args.review_experiences:
        parser.error('--q11-only requires --review-experiences')
    if args.review_experiences and (args.memory != 'local' or args.memory_store is None):
        parser.error('review requires --memory local and an explicit --memory-store')
    if args.memory_store is None:
        args.memory_store = Path(os.getenv("LOCALAPPDATA", Path.home())) / "XiaoQi" / "memory" / "board.json"
    if args.mock and args.memory and args.memory != 'governed':
        parser.error('legacy memory modes require a voice session')
    if args.record_mic and not args.mock:
        parser.error('--record-mic is only available with --mock')
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
    try:
        asyncio.run(run(args))
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
