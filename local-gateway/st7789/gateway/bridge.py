"""Qi PCM v1 <-> MOSS-Live. No cloud credentials or codec library in this module.

The LAN protocol uses raw 16 kHz mono PCM upstream. Downstream messages are
QPCM | epoch:u32le | frame:u32le | <=480 samples of 24 kHz mono PCM S16LE.
Device DMA receipts, not network sends, advance MOSS playback acknowledgements.
"""
from __future__ import annotations

import asyncio
from collections import OrderedDict, deque
from dataclasses import dataclass, field
import json
from personal_memory import MEMORY_TOOL, INSTRUCTIONS, HELP, MemoryDialogue, OPT_OUT, observation_candidate, personal_statement
from reminders import REMINDER_TOOL, NotifierResult, local_now
import logging
import re
import secrets
import struct
from typing import Awaitable, Callable

Send = Callable[[str | bytes], Awaitable[None]]
RATE = 24000
FRAME_SAMPLES = 480
HEADER = struct.Struct('<4sII')
SCENE_ICONS = {'hard_problem': 'confused', 'playful': 'laughing'}
FACE_TOOL = {
    'type': 'function', 'name': 'show_expression',
    'description': '给小七的屏幕选择本轮表情。需要多步推理、排查或权衡时选 hard_problem；讲笑话、玩梗时选 playful。',
    'parameters': {'type': 'object', 'properties': {
        'scene': {'type': 'string', 'enum': list(SCENE_ICONS)}},
        'required': ['scene'], 'additionalProperties': False},
}
KNOWLEDGE_TOOL = {
    'type': 'function', 'name': 'search_personal_documents',
    'description': '仅当用户询问自己上传的资料时，检索本机个人知识库并返回可核查的原文片段及位置。',
    'parameters': {'type': 'object', 'properties': {
        'query': {'type': 'string', 'description': '用户要检索的具体问题'}},
        'required': ['query'], 'additionalProperties': False},
}


class ProtocolError(ValueError):
    pass


@dataclass
class Chunk:
    chunk_id: str
    total_samples: int
    played_samples: int = 0
    acknowledged: bool = False


@dataclass
class Reply:
    run_id: str
    turn_id: str
    epoch: int
    chunks: list[Chunk] = field(default_factory=list)
    done: bool = False
    stop_requested: bool = False
    stopped: bool = False
    completed: bool = False
    caption: str = ""
    shown: str = ""
    played: int = 0
    received: int = 0
    revealed: int = 0
    local: bool = False


def stop_phrase(text: str, *, final: bool) -> bool:
    """Require an explicit instruction, not VAD, a substring or a negation."""
    words = re.sub(r"\s+", "", text).strip("，。！？,.!?、")
    words = re.sub(r"^(?:你好)?(?:小七|小琪|小齐)[，,]?", "", words)
    words = re.sub(r"^(?:请你|麻烦你|请)?(?:先)?", "", words)
    # A lone partial 停 could still turn into 停车 or 停电.
    if words == "停":
        return final
    return bool(re.fullmatch(
        r"(?:停一下|停下|暂停一下|暂停|停一停|停停+|别说了|不要说了|别讲了|"
        r"停止播放|停止播报|停止说话|停止|等一下|等一等|等会儿|打住|换个话题)"
        r"(?:吧|了)?(?:[，。！、,.!].*)?", words))


@dataclass
class Frame:
    reply: Reply
    chunk: Chunk
    frame_id: int
    pcm: bytes

    @property
    def samples(self) -> int:
        return len(self.pcm) // 2


class Bridge:
    def __init__(self, send_device: Send, send_moss: Send, *, credits: int = 8,
                 max_pending_frames: int = 500, echo_control=None, memory=None, reminders=None,
                 knowledge=None, dsh=None, voice_id=None, timed_captions=False, zhihu=None):
        self.timed_captions = timed_captions
        self.caption_reply = None
        self.early_captions = OrderedDict()
        self.memory_notice = False
        self.dsh = dsh
        self.approval = None
        self.output = None
        self.voice_id = voice_id
        self.dsh_seen = set()
        self.submitted_turn = None
        self.submit_attempt = None
        self.dsh_calls = {}
        self.dialogue = MemoryDialogue()
        self.final_text = ""
        self.memory = memory
        self.reminders = reminders
        self.knowledge = knowledge
        self.zhihu = zhihu
        self.zhihu_seen = set()
        self.zhihu_turn = None
        self.zhihu_calls = {}
        self.memory_tasks = set()
        self.memory_order = asyncio.Lock()
        self.memory_writes = set()
        self.memory_turn = None
        self.memory_result = None
        self.transcribed = asyncio.Event()
        self.echo_control = echo_control
        self.reminder_callback = None
        self._reminder_waiting = None
        self._reminder_attempt = None
        self._reminder_run = None
        self._reminder_epochs = {}
        self._send_device = send_device
        self._send_moss = send_moss
        self._device_lock = asyncio.Lock()
        self._moss_lock = asyncio.Lock()
        self._changed = asyncio.Event()
        self.replies: OrderedDict[tuple[str, str], Reply] = OrderedDict()
        self._epochs: dict[int, Reply] = {}
        self.pending: deque[Frame] = deque()
        self.inflight: dict[int, Frame] = {}
        self._context: tuple[str, str, str] | None = None
        self._epoch = secrets.randbelow(1_000_000_000) + 1
        self._frame = 0
        self.credits = credits
        self.max_pending_frames = max_pending_frames
        self.listening = False
        self.user_speaking = False
        self.waiting_for_reply = False
        self.scene_icon = None
        self.speech_turn = 0
        self.face_calls = OrderedDict()
        self.pending_results = {}

    def set_reminder_callback(self, callback):
        self.reminder_callback = callback

    def clear_reminder_waiting(self, event_id=None):
        if event_id is None or self._reminder_waiting == event_id:
            self._reminder_waiting = None
            self._reminder_attempt = self._reminder_run = None
        for epoch, event in list(self._reminder_epochs.items()):
            if event_id is None or event == event_id:
                del self._reminder_epochs[epoch]

    async def speak_commentary(self, event_id, text):
        """Ask MOSS to speak a reminder without a user turn.

        Each attempt has its own cloud ID. Only matching, fully played audio
        can acknowledge the persistent reminder event.
        """
        if not self.listening:
            return NotifierResult(False, "offline")
        if self.user_speaking or self.waiting_for_reply or self.pending or self._reminder_epochs:
            return NotifierResult(False, "busy")
        if self.inflight or self._reminder_waiting or (self.output and not self.output.idle()):
            return NotifierResult(False, "busy")
        self._reminder_waiting = event_id
        self._reminder_attempt = 'qi.reminder.' + secrets.token_hex(16)
        try:
            await self.moss_json({"action": "response.create", "event_id": self._reminder_attempt,
                                  "response": {"speech": text[:2000], "interrupt": False}})
            return NotifierResult(True, "sent")
        except Exception:
            self.clear_reminder_waiting(event_id)
            return NotifierResult(False, "error")

    def start_reminder_call(self, data):
        call_id = data.get("call_id")
        if not self.listening or not isinstance(call_id, str) or not call_id:
            return
        task = asyncio.create_task(
            self.reminder_call(call_id, self.speech_turn, data.get("arguments")))
        self.memory_tasks.add(task)
        task.add_done_callback(self.finish_memory_task)

    def start_zhihu(self, data):
        call = data.get('call_id')
        if (not self.listening or not self.speech_turn or not isinstance(call, str)
                or not 0 < len(call) <= 256 or call in self.zhihu_seen or len(self.zhihu_seen) >= 4096):
            return
        self.zhihu_seen.add(call)
        turn, ready = self.speech_turn, self.transcribed
        duplicate = self.zhihu_turn == turn
        self.zhihu_turn = turn

        def current():
            return self.listening and turn == self.speech_turn and call in self.zhihu_calls

        async def run():
            try:
                await asyncio.wait_for(ready.wait(), 3)
                if not current():
                    return
                if duplicate:
                    result = {'error': '本轮已请求知乎搜索，请勿重复。'}
                elif self.user_speaking or (self.approval and self.approval.owner):
                    result = {'error': '请说完问题，或先处理正在确认的操作。'}
                else:
                    result = await self.zhihu.search(self.final_text)
            except TimeoutError:
                result = {'error': '未收到完整的知乎问题。'}
            if current():
                if not duplicate:
                    self.pending_results[call] = turn
                await self.moss_json({'action': 'conversation.item.create', 'item': {
                    'type': 'function_call_output', 'call_id': call,
                    'output': json.dumps(result, ensure_ascii=False)}}, current=current)

        def done(task):
            self.zhihu_calls.pop(call, None)
            self.finish_memory_task(task)

        task = asyncio.create_task(run())
        self.zhihu_calls[call] = task
        self.memory_tasks.add(task)
        task.add_done_callback(done)

    def start_knowledge_call(self, data):
        call_id = data.get('call_id')
        if not self.listening or not isinstance(call_id, str) or not call_id:
            return
        task = asyncio.create_task(self.knowledge_call(call_id, self.speech_turn, data.get('arguments')))
        self.memory_tasks.add(task)
        task.add_done_callback(self.finish_memory_task)

    async def knowledge_call(self, call_id, turn, arguments):
        try:
            args = json.loads(arguments or '{}')
            query = args.get('query') if isinstance(args, dict) else None
            if not isinstance(query, str) or not 0 < len(query.strip()) <= 200:
                result = {'error': '请提供不超过 200 字的资料检索问题'}
            else:
                rows = await asyncio.to_thread(self.knowledge.search, 'local-user', query.strip(), top_k=3)
                result = {'sources': [
                    {'document_id': row['document_id'], 'chunk_id': row['chunk_id'],
                     'title': row['title'], 'location': row['location'], 'content': row['content'][:800]}
                    for row in rows], 'has_evidence': bool(rows)}
        except (TypeError, ValueError, KeyError):
            result = {'error': '资料检索参数无效'}
        except Exception:
            logging.getLogger(__name__).warning('Personal document search failed')
            result = {'error': '本机资料检索暂不可用'}
        if self.listening and self.speech_turn == turn:
            if isinstance(getattr(self.dsh, 'stats', None), dict) and result.get('has_evidence'):
                self.dsh.stats['knowledge_hits'] = self.dsh.stats.get('knowledge_hits', 0) + 1
            self.pending_results[call_id] = turn
            await self.moss_json({'action': 'conversation.item.create', 'item': {
                'type': 'function_call_output', 'call_id': call_id,
                'output': json.dumps(result, ensure_ascii=False)}})

    async def reminder_call(self, call_id, turn, arguments):
        try:
            args = json.loads(arguments or "{}")
            if not isinstance(args, dict):
                args = {}
        except (TypeError, ValueError):
            args = {}
        result = self.reminders.handle(args, now=local_now())
        if self.listening and self.speech_turn == turn:
            self.pending_results[call_id] = turn
            await self.moss_json({"action": "conversation.item.create", "item": {
                "type": "function_call_output", "call_id": call_id,
                "output": json.dumps(result, ensure_ascii=False)}})

    async def apply_memory(self, request, turn):
        try:
            if request[0] == "clarify":
                result = {"status": "请再说一遍想让我记下的内容"}
            else:
                if self.memory_order.locked() and len(self.memory_writes) > 4:
                    result = {"status": "记忆处理繁忙，请稍后再试"}
                else:
                    async with self.memory_order:
                        result = await asyncio.to_thread(self.memory.execute, request)
        except Exception as exc:
            logging.getLogger(__name__).warning("Qi Mem %s failed (%s)", request[0], type(exc).__name__)
            result = {"status": "记忆操作失败，请检查本机网关"}
        matches = result.get("matches", [])
        receipt = result.get("status", f"找到 {len(matches)} 条")
        logging.getLogger(__name__).info("Qi Mem %s | %s", "save" if request[0] == "observe" else request[0], receipt)
        background = request[0] == "observe" and getattr(self.memory, "governed", False)
        if self.listening and self.speech_turn == turn and not background:
            self.memory_notice = True
            lines = [item["text"] for item in matches]
            await self.device_json({"type": "tts", "state": "sentence_start",
                                    "text": ("本地记忆：" + "；".join([receipt, *lines]))[:480]})
        return result

    def on_final_transcript(self, text):
        if self.transcribed.is_set():
            return
        self.final_text = text.strip()[:513]
        if self.zhihu:
            from zhihu_search import spoken_query
            if spoken_query(self.final_text):
                self.transcribed.set()
                return
        if not self.memory:
            self.transcribed.set()
            return
        request = self.dialogue.interpret(text, self.speech_turn)
        if not request and getattr(self.memory, "governed", False) and self.final_text and not OPT_OUT.search(text):
            request = ("observe", self.final_text)
        if not request and getattr(self.memory, "analysis", None) and observation_candidate(text):
            request = ("observe", self.final_text)
        if request:
            task = asyncio.create_task(self.apply_memory(request, self.speech_turn))
            self.memory_result = task
            self.memory_writes.add(task)
            task.add_done_callback(self.memory_writes.discard)
            self.memory_tasks.add(task)
            task.add_done_callback(self.finish_memory_task)
        else:
            logging.getLogger(__name__).debug("Qi Mem | 无本地操作")
        self.transcribed.set()

    async def memory_call(self, call_id, turn, ready, arguments):
        try:
            await asyncio.wait_for(ready.wait(), timeout=3)
            if self.speech_turn != turn or not self.listening:
                return
            result = await asyncio.shield(self.memory_result) if self.memory_result else {"status": HELP}
            # MOSS can recognize novel phrasings. Only the user transcript supplies text for a write.
            try:
                args = json.loads(arguments or "{}")
            except (TypeError, ValueError):
                args = {}
            if (isinstance(args, dict) and self.speech_turn == turn and self.listening
                    and 0 < len(self.final_text) <= 512 and not OPT_OUT.search(self.final_text)):
                keyword = args.get("keyword")
                if args.get("intent") == "recall" and isinstance(keyword, str) and 0 < len(keyword.strip()) <= 64:
                    if not self.memory_result or not result.get("matches"):
                        result = await self.apply_memory(("recall", keyword.strip()), turn)
                elif not self.memory_result and args.get("intent") == "remember" and personal_statement(self.final_text):
                    result = await self.apply_memory(("observe", self.final_text.strip("。， ")), turn)
        except asyncio.TimeoutError:
            result = {"status": "尚未收到完整指令，请再说一次"}
        except Exception as exc:
            logging.getLogger(__name__).warning("Memory operation failed (%s)", type(exc).__name__)
            result = {"status": "记忆操作失败，请检查本机网关"}
        if self.listening and self.speech_turn == turn:
            self.pending_results[call_id] = turn
            await self.moss_json({"action": "conversation.item.create", "item": {
                "type": "function_call_output", "call_id": call_id,
                "output": json.dumps(result, ensure_ascii=False)}})

    def start_memory_call(self, data):
        call_id = data.get("call_id")
        if not self.listening or not isinstance(call_id, str) or not call_id or self.memory_turn == self.speech_turn:
            return
        self.memory_turn = self.speech_turn
        task = asyncio.create_task(self.memory_call(call_id, self.speech_turn, self.transcribed, data.get("arguments")))
        self.memory_tasks.add(task)
        task.add_done_callback(self.finish_memory_task)

    def finish_memory_task(self, task):
        self.memory_tasks.discard(task)
        if not task.cancelled():
            task.exception()

    async def show_icon(self, icon: str) -> None:
        await self.device_json({'type': 'llm', 'emotion': icon})

    async def choose_face(self, data: dict) -> None:
        call_id = data.get('call_id')
        if (data.get('name') != FACE_TOOL['name'] or not isinstance(call_id, str)
                or not call_id or call_id in self.face_calls):
            return
        self.face_calls[call_id] = True
        if len(self.face_calls) > 256:
            oldest, _ = self.face_calls.popitem(last=False)
            self.pending_results.pop(oldest, None)
        try:
            args = json.loads(data.get('arguments'))
        except (TypeError, ValueError):
            args = None
        scene = args.get('scene') if isinstance(args, dict) and set(args) == {'scene'} else None
        icon = SCENE_ICONS.get(scene) if isinstance(scene, str) else None
        applied = bool(icon and self.listening and not self.user_speaking)
        if applied:
            self.scene_icon = icon
            await self.show_icon(icon)
        self.pending_results[call_id] = self.speech_turn
        await self.moss_json({'action': 'conversation.item.create', 'item': {
            'type': 'function_call_output', 'call_id': call_id,
            'output': json.dumps({'applied': applied})}})

    def invalidate_calls(self, preserve=None):
        self.pending_results.clear()
        for task in self.zhihu_calls.values():
            task.cancel()
        for task in self.dsh_calls.values():
            if task is not preserve:
                task.cancel()

    def start_dsh(self, data, *, direct=False):
        from dsh_client import DshError
        from dsh_tools import TOOLS
        call_id, name = data.get('call_id'), data.get('name')
        if (not self.listening or not self.voice_id or not isinstance(name, str) or name not in TOOLS
                or not isinstance(call_id, str) or not 0 < len(call_id) <= 256 or call_id in self.dsh_seen
                or len(self.dsh_seen) >= 4096):
            return
        self.dsh_seen.add(call_id)
        turn, ready = self.speech_turn, self.transcribed

        def current():
            return self.listening and (turn == self.speech_turn or (
                self.approval and self.approval.claimed is self.dsh_calls.get(call_id)
                and self.approval.answer_turn == self.speech_turn)) and call_id in self.dsh_calls

        async def run():
            continue_reply = True
            try:
                raw = data.get('arguments', {})
                args = json.loads(raw) if isinstance(raw, str) else raw
                if len(self.dsh_calls) > 8:
                    result = {'ok': False, 'code': 'TOOL_BUSY'}
                elif name == 'qi_submit_task' and self.submit_attempt == turn:
                    result = {'ok': False, 'code': 'DUPLICATE_SUBMISSION', 'retryable': False}
                    continue_reply = False
                elif self.submitted_turn == turn and name in ('qi_get_task', 'qi_list_tasks'):
                    result = {'skipped': True, 'reason': '任务已受理，等待主动汇报。'}
                    continue_reply = False
                else:
                    if not TOOLS[name]['read_only']:
                        if self.approval and (self.approval.answer_turn == turn or self.approval.owner):
                            raise DshError('DUPLICATE_SUBMISSION')
                        await asyncio.wait_for(ready.wait(), 3)
                        if self.zhihu:
                            from zhihu_search import spoken_query
                            if spoken_query(self.final_text):
                                raise DshError('CALL_ABORTED')
                        if self.approval and self.approval.owns_turn() and not direct:
                            raise DshError('DUPLICATE_SUBMISSION')
                        if not turn or not self.final_text or self.user_speaking or not current():
                            raise TimeoutError()
                    if name == 'qi_submit_task':
                        # Claim before yielding. Distinct call IDs may arrive in the same response.
                        if self.submit_attempt == turn:
                            raise DshError('DUPLICATE_SUBMISSION')
                        self.submit_attempt = turn
                        if direct:
                            args['expected_binding_version'] = (await self.dsh.binding())['binding_version']
                    control = self.output.control if self.output else None
                    if control and name == 'qi_cancel_task':
                        result = await control.cancel_prompt(args, call_id, current)
                    else:
                        result = await self.dsh.invoke(self.voice_id, call_id, name, args, current)
                        if isinstance(getattr(self.dsh, 'stats', None), dict):
                            stats = self.dsh.stats
                            status = name + ('_ok' if result.get('ok') else '_failed')
                            stats[status] = stats.get(status, 0) + 1
                        if (name == 'qi_submit_task' and current() and result.get('ok') is True
                                and result.get('data', {}).get('status') == 'accepted'):
                            self.submitted_turn = self.speech_turn
            except DshError as exc:
                result = {'ok': False, 'code': exc.code}
            except TimeoutError:
                result = {'ok': False, 'code': 'USER_INPUT_REQUIRED'}
            except (ValueError, RecursionError):
                result = {'ok': False, 'code': 'INVALID_ARGUMENT'}
            if current():
                if direct:
                    if result.get('ok'):
                        notice = '任务已受理，完成后汇报'
                    elif result.get('code') in ('CALL_ABORTED', 'CONFIRMATION_EXPIRED'):
                        notice = '确认取消或超时，未提交'
                    else:
                        notice = '请核对桌面任务，暂勿重复提交'
                    await self.device_json(dict(type='tts', state='sentence_start', text=notice))
                    if not result.get('ok') and getattr(self.dsh, 'local_prompt', False):
                        from desktop_voice import prompt_audio
                        pcm = await asyncio.to_thread(prompt_audio, notice)
                        if pcm and current() and self.output.idle():
                            await self.output.speak(notice, self.approval.version, pcm=pcm)
                    return
                if self.approval and result.get('code') in ('CALL_ABORTED', 'CONFIRMATION_EXPIRED'):
                    result.update(retryable=False, message='没有收到有效确认，操作未发送。不要重试，不是权限错误。')
                output = json.dumps(result, ensure_ascii=False)
                if len(output) > 32768:
                    output = json.dumps({'ok': False, 'code': 'RESULT_TOO_LARGE'})
                async with self._moss_lock:
                    if current():
                        if continue_reply:
                            self.pending_results[call_id] = self.speech_turn
                        await self._send_moss(json.dumps({'action': 'conversation.item.create', 'item': {
                            'type': 'function_call_output', 'call_id': call_id, 'output': output}}))

        def done(task):
            self.dsh_calls.pop(call_id, None)
            if not task.cancelled() and task.exception():
                logging.getLogger(__name__).warning('DSH tool delivery failed')

        task = asyncio.create_task(run())
        self.dsh_calls[call_id] = task
        task.add_done_callback(done)

    async def device_json(self, value: dict) -> None:
        async with self._device_lock:
            await self._send_device(json.dumps(value, ensure_ascii=False))

    async def moss_json(self, value: dict, *, current=None) -> None:
        async with self._moss_lock:
            if current is None or current():
                await self._send_moss(json.dumps(value, ensure_ascii=False))

    @staticmethod
    def _identity(data: dict) -> tuple[str, str]:
        values = (data.get('run_id'), data.get('turn_id'))
        if not all(isinstance(v, str) and v and len(v) <= 256 for v in values):
            raise ProtocolError('MOSS reply has missing or invalid run_id/turn_id')
        return values

    def _reply(self, data: dict) -> Reply | None:
        return self.replies.get(self._identity(data))

    async def _show_caption(self, reply):
        if (not reply.caption or not reply.played or reply is not self.caption_reply or
                reply.stop_requested or reply.completed or self.memory_notice):
            return
        # MOSS supplies snapshots, not word timestamps. Advance only on real
        # playout. Once duration is known, use the fraction actually heard.
        size = len(reply.caption)
        if reply.done:
            target = (size * reply.played + reply.received - 1) // reply.received
        else:
            target = 1 + reply.played * 6 // RATE
        reply.revealed = min(size, max(reply.revealed, target))
        line = reply.caption[:reply.revealed][-18:]
        if line != reply.shown:
            reply.shown = line
            if isinstance(getattr(self.dsh, 'stats', None), dict):
                self.dsh.stats['captions'] = self.dsh.stats.get('captions', 0) + 1
            await self.device_json(dict(type="tts", state="sentence_start",
                                        epoch=reply.epoch, text=line))

    async def _output_text(self, data):
        text = data.get("text")
        if not isinstance(text, str) or self.memory_notice:
            return
        reply = self.caption_reply
        if 'run_id' in data or 'turn_id' in data:
            key = data.get('run_id'), data.get('turn_id')
            if not all(isinstance(x, str) and 0 < len(x) <= 256 for x in key):
                return
            reply = self.replies.get(key)
            if not reply and self.timed_captions:
                self.early_captions[key] = text[-4096:]
                if len(self.early_captions) > 4:
                    self.early_captions.popitem(last=False)
                return
        if reply and (reply is not self.caption_reply or reply.stop_requested or reply.completed):
            return
        if not self.timed_captions:
            await self.device_json({'type': 'tts', 'state': 'sentence_start', 'text': text[-480:]})
        elif reply:
            reply.caption = text[-4096:]
            await self._show_caption(reply)

    async def _start(self, data: dict) -> Reply:
        key = self._identity(data)
        if key in self.replies:
            return self.replies[key]
        blocked = (self.output and key in self.output.blocked) or (
            self.output and self.output.active and self.output.active.key and
            self.output.active.run and self.output.active.run[1] == 'local' and self.output.active.run != key
        ) or (
            self.approval and (self.approval.owner or self.approval.owns_turn()) and not self._reminder_waiting and
            (not self.output.active or self.output.active.run != key))

        if not blocked:
            for previous in list(self.replies.values()):
                if not previous.completed and not previous.stop_requested:
                    await self._stop(previous)
        # Bound retained tombstones while retaining recent stopped identities so
        # late audio contexts cannot resurrect an interrupted reply.
        while len(self.replies) >= 256:
            old_key, old = next(iter(self.replies.items()))
            if not (old.stopped or old.completed):
                raise ProtocolError('Too many unfinished replies')
            self.replies.pop(old_key)
            self._epochs.pop(old.epoch, None)
        if self.echo_control and not blocked:
            self.echo_control.reset()
        self._epoch += 1
        reply = Reply(*key, self._epoch)
        self.replies[key] = reply
        self._epochs[reply.epoch] = reply
        if blocked:
            reply.stop_requested = reply.stopped = True
            return reply
        self.caption_reply = reply
        reply.caption = self.early_captions.pop(key, "")
        if self._reminder_waiting and key == self._reminder_run:
            self._reminder_epochs[reply.epoch] = self._reminder_waiting
            self._reminder_waiting = None
            self._reminder_attempt = self._reminder_run = None
        await self.device_json({'type': 'audio.start', 'epoch': reply.epoch})
        if self.listening and not self.user_speaking:
            self.waiting_for_reply = False
            await self.show_icon(self.scene_icon or 'happy')
        return reply

    async def play_local_prompt(self, run, text, pcm):
        reply = await self._start(dict(run_id=run[0], turn_id=run[1]))
        if reply.stop_requested:
            return
        reply.local = True
        reply.caption = text
        # Feed long instructions in bounded chunks. Never authorize a prefix.
        size = 2 * FRAME_SAMPLES * min(self.max_pending_frames, 50)
        for pos in range(0, len(pcm), size):
            while len(self.pending) + size // (2 * FRAME_SAMPLES) > self.max_pending_frames:
                if reply.stop_requested:
                    return
                await asyncio.sleep(.02)
            if reply.stop_requested:
                return
            self.enqueue_pcm(reply, str(pos), pcm[pos:pos + size])
        reply.done = True

    def enqueue_pcm(self, reply, chunk_id, message):
        count = max(1, (len(message) + FRAME_SAMPLES * 2 - 1) // (FRAME_SAMPLES * 2))
        if len(self.pending) + count > self.max_pending_frames:
            raise ProtocolError('Playback backlog exceeds 10 seconds; ending session instead of dropping speech')
        chunk = Chunk(chunk_id, len(message) // 2)
        reply.received += chunk.total_samples
        reply.chunks.append(chunk)
        for i in range(count):
            self._frame += 1
            pcm = message[i * FRAME_SAMPLES * 2:(i + 1) * FRAME_SAMPLES * 2]
            self.pending.append(Frame(reply, chunk, self._frame, pcm))
        self._changed.set()

    async def on_moss(self, message: str | bytes) -> None:
        if isinstance(message, bytes):
            if self._context is None:
                raise ProtocolError('PCM received without response.audio.context')
            run_id, turn_id, chunk_id = self._context
            self._context = None
            reply = self.replies.get((run_id, turn_id))
            if reply is None:
                raise ProtocolError('Audio received for an unknown reply')
            if reply.stop_requested or reply.completed:
                return
            if self.output and message:
                self.output.audio((run_id, turn_id))
            if len(message) % 2:
                raise ProtocolError('PCM16 must contain whole samples')
            if any(chunk.chunk_id == chunk_id for chunk in reply.chunks):
                raise ProtocolError('Duplicate audio chunk_id')
            self.enqueue_pcm(reply, chunk_id, message)
            return
        event = json.loads(message)
        if not isinstance(event, dict):
            raise ProtocolError('MOSS event must be an object')
        action = event.get('action')
        data = event.get('data') or {}
        if not isinstance(data, dict):
            raise ProtocolError('MOSS event data must be an object')
        if action == 'response.created':
            if self._reminder_attempt and data.get('client_event_id') == self._reminder_attempt:
                self._reminder_run = self._identity(data)
            if self.output:
                self.output.created(data)
        elif action == 'response.function_call_arguments.done':
            if self.reminders and data.get('name') == REMINDER_TOOL['name']:
                self.start_reminder_call(data)
            elif self.zhihu and data.get('name') == 'search_zhihu':
                self.start_zhihu(data)
            elif self.knowledge and data.get('name') == KNOWLEDGE_TOOL['name']:
                self.start_knowledge_call(data)
            elif self.memory and data.get('name') == MEMORY_TOOL['name']:
                self.start_memory_call(data)
            elif self.dsh and data.get('name') != FACE_TOOL['name']:
                self.start_dsh(data)
            else:
                await self.choose_face(data)
        elif (self.dsh or self.zhihu) and action == 'response.done':
            response = data.get('response')
            if isinstance(response, dict) and isinstance(response.get('output'), list):
                for item in response['output']:
                    if isinstance(item, dict) and item.get('type') == 'function_call':
                        if self.zhihu and item.get('name') == 'search_zhihu':
                            self.start_zhihu(item)
                        elif self.dsh:
                            self.start_dsh(item)
        elif (self.dsh or self.zhihu) and action == 'response.function_call.cancel_requested':
            call_id = data.get('call_id')
            if isinstance(call_id, str) and 0 < len(call_id) <= 256:
                if self.zhihu and len(self.zhihu_seen) < 4096:
                    self.zhihu_seen.add(call_id)
                if call_id in self.zhihu_calls:
                    self.zhihu_calls[call_id].cancel()
                if len(self.dsh_seen) < 4096:
                    self.dsh_seen.add(call_id)
                self.pending_results.pop(call_id, None)
                if self.output and self.output.control:
                    await self.output.cancel_call(call_id)
                if call_id in self.dsh_calls:
                    self.dsh_calls[call_id].cancel()
        elif action == 'conversation.item.created':
            item = data.get('item')
            if isinstance(item, dict) and item.get('type') == 'function_call_output':
                call_id = item.get('call_id')
                if isinstance(call_id, str) and self.pending_results.pop(call_id, None) == self.speech_turn:
                    if not self.user_speaking:
                        await self.moss_json({'action': 'response.create', 'response': {'call_ids': [call_id]}})
        elif action == 'input.speech.started' and self.listening:
            preserve = self.approval.next_speech(data) if self.approval else None
            if self.dsh_calls and not preserve:
                logging.getLogger(__name__).info('DSH invalidated by speech activity, playback=%s',
                                                 bool(self.inflight))
            if self.dsh_calls and not preserve and isinstance(getattr(self.dsh, 'stats', None), dict):
                stats = self.dsh.stats
                stats['speech_cancel'] = stats.get('speech_cancel', 0) + 1
            # Resolve the original tool call even when a new turn invalidates
            # the readback. Never claim a failed write after dispatch has begun.
            aborted = None
            if self.approval and self.approval.owner and not preserve:
                aborted = next((k for k, v in self.dsh_calls.items() if v is self.approval.owner), None)
            self.invalidate_calls(preserve)
            self.final_text = ''
            self.speech_turn += 1
            self.transcribed = asyncio.Event()
            self.memory_result = None
            self.memory_notice = False
            self.user_speaking = True
            if aborted and not aborted.startswith('local-'):
                await self.moss_json({'action': 'conversation.item.create', 'item': {
                    'type': 'function_call_output', 'call_id': aborted,
                    'output': json.dumps({'ok': False, 'code': 'CALL_ABORTED', 'retryable': False,
                                          'message': '确认被打断，操作未发送，请勿自动重试。'}, ensure_ascii=False)}})
            if aborted:
                await self.device_json({'type': 'tts', 'state': 'sentence_start', 'text': '确认被打断，未发送操作'})
            if self.output:
                await self.output.interrupt()
            if self.output and self.output.control:
                self.output.control.input(action, data)
            self.waiting_for_reply = False
            self.scene_icon = None
            await self.show_icon('microphone')
        elif action == 'input.speech.stopped' and self.listening and self.user_speaking:
            self.user_speaking = False
            if self.approval:
                self.approval.stopped()
            self.waiting_for_reply = True
            await self.show_icon('thinking')
        elif action == 'response.audio.started':
            await self._start(data)
        elif action == 'response.audio.context':
            if self._context is not None:
                raise ProtocolError('An audio context was not followed by its binary chunk')
            run_id, turn_id = self._identity(data)
            chunk_id = data.get('chunk_id')
            if not isinstance(chunk_id, str) or not chunk_id or len(chunk_id) > 256:
                raise ProtocolError('Invalid audio chunk_id')
            if (run_id, turn_id) not in self.replies:
                await self._start(data)
            self._context = (run_id, turn_id, chunk_id)
        elif action == 'response.audio.done':
            reply = self._reply(data)
            if reply:
                reply.done = True
                await self._show_caption(reply)
                await self._finish_if_played(reply)
        elif action in ('response.audio.stop', 'response.interrupted'):
            reply = self._reply(data)
            if reply:
                await self._stop(reply)
        elif action == 'response.ended':
            reply = self._reply(data)
            if reply and data.get('status') != 'completed':
                await self._stop(reply)
        elif action in ('input.transcript.updated', 'input.transcript.done', 'input.transcript.revised'):
            if self.approval and self.listening and self.approval.transcript(action, data):
                self.transcribed.set()
                return
            if self.output and self.output.control and self.listening:
                self.output.control.input(action, data)
            text = data.get('text')
            if isinstance(text, str):
                final = action != 'input.transcript.updated'
                stop = self.listening and stop_phrase(text, final=final)
                reply = self.caption_reply
                if stop and reply and not reply.completed and not reply.stop_requested:
                    self.count_playback('stop_phrase')
                    await self._stop(reply)
                    logging.getLogger(__name__).info("Explicit speech interruption")
                if stop and action == 'input.transcript.done' and not re.search(r'[，。！、,.!]\s*\w', text):
                    self.final_text = text.strip()[:513]
                    self.transcribed.set()
                elif (self.memory or self.dsh or self.zhihu) and action == 'input.transcript.done' and self.listening:
                    self.on_final_transcript(text)
                if not reply or reply.completed or reply.stop_requested:
                    await self.device_json({'type': 'stt', 'text': text[-480:]})
        elif action in ('output.transcript.updated', 'output.transcript.done'):
            await self._output_text(data)
        elif action in ('error', 'session.closing'):
            # Do not forward arbitrary upstream error bodies or credentials.
            raise ProtocolError('MOSS closed or rejected the session; check API access and account status')
        # Speech activity is an OLED signal, not an instruction to stop playback.

    def count_playback(self, key):
        stats = getattr(self.dsh, 'stats', None)
        if isinstance(stats, dict):
            stats[key] = stats.get(key, 0) + 1

    async def _stop(self, reply: Reply) -> None:
        if reply.stop_requested or reply.completed:
            return
        reply.stop_requested = True
        if self.output:
            self.output.finish(reply, False)
        if self.echo_control:
            self.echo_control.reset()
        self.pending = deque(f for f in self.pending if f.reply is not reply)
        await self.device_json({'type': 'audio.stop', 'epoch': reply.epoch})
        event = self._reminder_epochs.pop(reply.epoch, None)
        if event and self.reminder_callback:
            await self.reminder_callback(event, "failed")
        if self.listening:
            await self.show_icon((self.scene_icon or 'thinking') if self.waiting_for_reply else 'microphone')
        self._changed.set()

    async def _finish_if_played(self, reply: Reply) -> None:
        if (reply.done and not reply.stop_requested and not reply.completed and
                all(c.acknowledged for c in reply.chunks)):
            reply.completed = True
            if reply.played:
                self.count_playback('playback_completed')
            if self.output:
                self.output.finish(reply, True)
            if not reply.local:
                await self.moss_json({'action': 'playback.completed', 'run_id': reply.run_id, 'turn_id': reply.turn_id})
            await self.device_json({'type': 'audio.end', 'epoch': reply.epoch})
            if (self.approval and self.approval.stage == 'waiting_answer'
                    and self.approval.operation == 'qi_create_session'):
                await self.device_json({'type': 'tts', 'state': 'sentence_start',
                                        'text': '新建并绑定？请说“确认执行”或“取消”'})
            event = self._reminder_epochs.pop(reply.epoch, None)
            if event and self.reminder_callback:
                played = any(chunk.played_samples > 0 for chunk in reply.chunks)
                await self.reminder_callback(event, "delivered" if played else "failed")
            if self.listening:
                await self.show_icon((self.scene_icon or 'thinking') if self.waiting_for_reply else 'microphone')

    async def sender(self) -> None:
        while True:
            self._changed.clear()
            active = sum(not frame.reply.stop_requested for frame in self.inflight.values())
            if not self.pending or active >= self.credits:
                await self._changed.wait()
                continue
            frame = self.pending.popleft()
            if frame.reply.stop_requested:
                continue
            async with self._device_lock:
                # A stop may have arrived while this task waited for the lock.
                if frame.reply.stop_requested:
                    continue
                self.inflight[frame.frame_id] = frame
                await self._send_device(HEADER.pack(b'QPCM', frame.reply.epoch, frame.frame_id) + frame.pcm)
                if self.echo_control and not frame.reply.stop_requested:
                    self.echo_control.render(frame.pcm)

    async def on_device(self, message: str | bytes) -> None:
        if isinstance(message, bytes):
            if not self.listening:
                return
            if len(message) % 2 or not (0 < len(message) <= 3840):
                raise ProtocolError('Invalid microphone PCM frame')
            async with self._moss_lock:
                if self.approval and self.approval.mute_echo():
                    # A readback cannot authorize itself. Preserve the capture clock.
                    await self._send_moss(bytes(len(message)))
                elif self.approval and self.echo_control:
                    await self._send_moss(self.echo_control.duplex(message))
                else:
                    await self._send_moss(self.echo_control.capture(message) if self.echo_control else message)
            return
        event = json.loads(message)
        if not isinstance(event, dict):
            raise ProtocolError('Device message must be an object')
        kind = event.get('type')
        if kind == 'listen':
            enabled = event.get('enabled')
            if not isinstance(enabled, bool):
                raise ProtocolError('listen.enabled must be boolean')
            if enabled != self.listening:
                self.listening = enabled
                if (self.memory or self.dsh or self.zhihu) and not enabled:
                    self.invalidate_calls()
                    if self.approval:
                        self.approval.discard()
                    self.user_speaking = False
                    if self.output and self.output.control:
                        self.output.control.reset()
                        self.output.control.speaking = False
                        if self.output.active and self.output.active.prompt:
                            await self.output.interrupt()
                    self.dialogue.previous = None
                    self.speech_turn += 1
                    self.memory_result = None
                    self.transcribed = asyncio.Event()
                await self.moss_json({'action': 'mic_state', 'enabled': enabled})
                if enabled:
                    await self.show_icon('microphone')
            return
        if kind not in ('playback.frame', 'playback.stopped'):
            raise ProtocolError('Unsupported device message')
        epoch, frame_id, samples = (event.get(k, 0) for k in ('epoch', 'frame', 'samples'))
        if any(type(v) is not int or v < 0 for v in (epoch, frame_id, samples)):
            raise ProtocolError('Invalid playback receipt')
        reply = self._epochs.get(epoch)
        if not reply or reply.completed or reply.stopped:
            return  # Late receipt for a closed session/reply.
        frame = self.inflight.get(frame_id)
        if kind == 'playback.frame':
            if not frame:
                return  # Idempotent duplicate receipt.
            if frame.reply is not reply or samples != frame.samples:
                raise ProtocolError('Playback receipt does not match a sent frame')
            self.inflight.pop(frame_id)
            frame.chunk.played_samples += samples
            reply.played += samples
            await self._show_caption(reply)
            if frame.chunk.played_samples == frame.chunk.total_samples and not frame.chunk.acknowledged:
                frame.chunk.acknowledged = True
                if not reply.local:
                    await self.moss_json({'action': 'playback.chunk.completed', 'run_id': reply.run_id,
                                          'turn_id': reply.turn_id, 'chunk_id': frame.chunk.chunk_id})
            self._changed.set()
            await self._finish_if_played(reply)
        else:
            if not reply.stop_requested:
                raise ProtocolError('Unexpected playback.stopped receipt')
            head = next((c for c in reply.chunks if not c.acknowledged), None)
            played = head.played_samples if head else 0
            if frame_id:
                if not frame or frame.reply is not reply or frame.chunk is not head or samples > frame.samples:
                    raise ProtocolError('Invalid partial frame in stopped receipt')
                played += samples
            elif samples:
                raise ProtocolError('Partial samples require a frame identifier')
            reply.stopped = True
            self.count_playback('playback_stopped')
            if not reply.local:
                await self.moss_json({'action': 'playback.stopped', 'run_id': reply.run_id,
                                      'turn_id': reply.turn_id, 'played_audio_ms': played * 1000 / RATE})
            self.inflight = {key: f for key, f in self.inflight.items() if f.reply is not reply}
            self._changed.set()


async def configure_moss(ws, instructions: str, memory=False, reminders=False, knowledge=False, dsh=False, zhihu=False) -> str:
    """Wait for each configuration acknowledgement before the device can upload."""
    async def exchange(message: dict, expected: str) -> dict:
        await ws.send(json.dumps(message, ensure_ascii=False))
        async with asyncio.timeout(15):
            async for raw in ws:
                if not isinstance(raw, str):
                    raise ProtocolError('Unexpected audio during session setup')
                event = json.loads(raw)
                if event.get('action') in ('error', 'session.closing'):
                    raise ProtocolError('MOSS session setup failed')
                if event.get('action') == expected:
                    data = event.get('data') or {}
                    if data.get('error'):
                        raise ProtocolError('MOSS rejected session configuration')
                    return data
        raise ProtocolError('MOSS disconnected during session setup')

    attached = await exchange({'action': 'attach_session', 'session_id': None}, 'session_attached')
    tools = [FACE_TOOL, MEMORY_TOOL] if memory else [FACE_TOOL]
    if reminders:
        tools.append(REMINDER_TOOL)
    if knowledge:
        tools.append(KNOWLEDGE_TOOL)
    if zhihu:
        from zhihu_search import TOOL as search_tool, INSTRUCTIONS as search_instructions
        tools.append(search_tool)
        instructions += search_instructions
    if dsh:
        from dsh_tools import DEFINITIONS, INSTRUCTIONS as workflow
        if getattr(dsh, 'voice_approval', False):
            workflow = workflow.replace('写操作需在电脑确认', '写操作由网关复述并接收语音确认')
        instructions += workflow
        if getattr(dsh, 'voice_approval', False):
            instructions += ('\n桌面语音确认模式覆盖电脑确认说明。派单时先重新获取绑定版本，调用一次工具后静候结果。'
                             '听到给当前工作会话提交任务，由网关接管，不要自行计算、回答或重复派单。'
                             '网关会复述操作并等待用户说确认执行。不要自己要求确认或说出口令。'
                             '新建并绑定仅调用一次 qi_create_session。收到 created 和 bound 均为真才能说已创建并绑定。'
                             '工具等待期间不要播报正在建。CALL_ABORTED 表示未发送，请简短说明确认被打断。'
                             '确认或拒绝只是对刚才的答复，不发起新任务。失败或超时则简短说明未执行。')
        tools.extend(DEFINITIONS)
    await exchange({'action': 'session.update', 'session': {'persona': {'name': '小七',
                    'prompt': '你叫小七，是一个友善、简洁的中文语音助手。'},
                    'instructions': instructions
                    + (INSTRUCTIONS if memory else '')
                    + ('\n用户提出提醒时先调用 personal_reminder 的 create；把返回的日期、时间和时区复述给用户，'
                       '确认后再次调用 create 且 confirmed=true。不要猜测日期时间；提醒不要写入长期记忆。'
                       if reminders else '')
                    + ('\n用户询问个人上传资料时调用 search_personal_documents；只引用返回的原文片段及位置。'
                       '若 has_evidence 为 false，不要编造资料来源。' if knowledge else '')
                    + '\n遇到难题或日常逗乐，先调用一次 show_expression 再自然回答。'
                    + ('未明确要求工具的普通问答直接回答。' if zhihu else '与个人资料无关的普通问答直接回答。')
                    + '表情仅供屏幕显示，勿念出标签、解释选图或重复调用。',
                    'tools': tools}}, 'session.updated')
    media = await exchange({'action': 'media.configure', 'input_audio': {'format': 'pcm16'},
                            'output_audio': {'format': 'pcm16', 'sample_rate': RATE},
                            'playback': 'client'}, 'media.configured')
    # Some API versions include the negotiated format. Reject a conflicting one;
    # do not silently play 48 kHz bytes through a 24 kHz DAC.
    output = media.get('output_audio', {})
    if not isinstance(output, dict) or output.get('format') != 'pcm16' or output.get('sample_rate') != RATE or output.get('channels', 1) != 1:
        raise ProtocolError('MOSS returned an unsupported output audio format')
    if media.get('playback', 'client') != 'client':
        raise ProtocolError('MOSS must use client playback acknowledgements')
    session_id = attached.get('session_id')
    if not isinstance(session_id, str) or not session_id:
        raise ProtocolError('MOSS did not return a session identifier')
    return session_id
