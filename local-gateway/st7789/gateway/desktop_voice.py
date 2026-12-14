"""Single-use desktop writes confirmed by fresh board input after actual playout."""
import asyncio
import re
import os
import subprocess
from functools import lru_cache
from pathlib import Path
import time

from dsh_client import DshError


def describe(name, args):
    instruction = args.get('instruction', '')
    if len(instruction) > 128 or not instruction.isprintable() or re.search(
            r'密钥|验证码|密码|令牌|api.?key|bearer|确认执行|同意执行|https?://|[A-Za-z0-9_-]{24}', instruction, re.I):
        raise DshError('INVALID_ARGUMENT')
    tid = args.get('task_id', '')[-6:]
    labels = {
        'qi_submit_task': '在当前会话提交任务，' + instruction,
        'qi_guide_task': ('排队引导' if args.get('delivery') == 'queue' else '引导') + '任务尾号' + tid + '，' + instruction,
        'qi_cancel_task': '取消排队任务尾号' + tid + '，已经发生的操作不会回滚',
        'qi_bind_session': '切换到工作会话尾号' + args.get('session_id', '')[-6:],
        'qi_unbind_session': '解除当前会话绑定',
        'qi_create_session': '在授权工作区新建并绑定会话',
        'qi_set_reporting_mode': '设置工作汇报为' + ('简短' if args.get('mode') == 'brief' else '详细'),
    }
    if name not in labels:
        raise DshError('INVALID_ARGUMENT')
    return '准备' + labels[name] + '。是否执行？'


def turn_id(data):
    for field in ('turn', 'turn_id', 'item_id'):
        value = data.get(field)
        if isinstance(value, str) and 0 < len(value) <= 256:
            return value
    return None


class DesktopVoiceApproval:
    def __init__(self, bridge):
        self.bridge = bridge
        self.owner = self.answer = self.version = None
        self.expires = 0
        self.answer_turn = self.request_turn = None
        self.source = None
        self.seen = set()
        self.claimed = None
        self.stage = 'idle'
        self.operation = None
        self.tail_until = 0
        self.early_answer = None

    def state(self, stage):
        self.stage = stage
        stats = getattr(self.bridge.dsh, 'stats', None)
        if stats is not None:
            stats['approval'] = stage
            stats['approval_create'] = self.operation == 'qi_create_session'

    def mute_echo(self):
        # Include any queued chat audio that precedes the actual readback.
        if time.monotonic() < self.tail_until:
            return True
        return bool(self.owner and not self.expires and
                    (self.bridge.inflight or (self.bridge.output.active and
                     self.bridge.output.active.prompt and self.bridge.output.active.prompt.get('desktop_write'))))

    def count(self, name):
        stats = getattr(self.bridge.dsh, 'stats', None)
        if stats is not None:
            stats[name] = stats.get(name, 0) + 1

    def cancel(self):
        if self.owner and not self.owner.done():
            self.owner.cancel()

    def arm(self):
        if self.owner and self.bridge.listening and not self.bridge.user_speaking:
            self.tail_until = time.monotonic() + .35
            self.expires = time.monotonic() + 30
            self.state('waiting_answer')
            self.count('voice_prompt_played')

    def next_speech(self, data):
        if (not self.owner or self.answer_turn is not None or time.monotonic() >= self.expires
                or self.bridge.user_speaking or self.bridge.inflight):
            return None
        self.early_answer = None
        self.claimed = self.owner
        self.source = turn_id(data)
        self.answer_turn = self.bridge.speech_turn + 1
        return self.owner

    def stopped(self):
        if self.early_answer is not None and self.owner and not self.answer.done():
            self.answer.set_result(self.early_answer and time.monotonic() < self.expires)
            self.early_answer = None

    def transcript(self, action, data):
        if action == 'input.transcript.updated':
            return False
        if action == 'input.transcript.revised':
            self.cancel()
            return False
        turn = turn_id(data)
        fresh = isinstance(turn, str) and 0 < len(turn) <= 256 and turn not in self.seen and len(self.seen) < 4096
        if fresh:
            self.seen.add(turn)
            self.count('identified_transcripts')
        elif not turn:
            self.count('anonymous_transcripts')
        if self.answer_turn != self.bridge.speech_turn:
            return False
        if self.owner and not self.answer.done():
            text = data.get('text')
            phrase = re.sub(r'[\s，,。！!、.]', '', text) if isinstance(text, str) else ''
            if not fresh or self.source not in (None, turn):
                self.count('voice_bad_turn')
                self.answer.set_result(False)
            elif phrase in ('', '嗯', '啊', '哦', '是否执行', '是否执行？', '是否执行?'):
                # Empty VAD fragments and the tail of our own prompt are not
                # decisions. Wait for another fresh turn under the SAME deadline.
                self.count('voice_noise')
                self.answer_turn = None
                self.early_answer = None
            else:
                approved = (phrase in ('确认执行', '同意执行') and self.bridge.listening
                            and time.monotonic() < self.expires)
                if not approved:
                    if re.search(r'不|拒绝|取消|停|算了|别|作废|放弃|不要|否决|换|改成|再来|重新|新建|提交|再建|绑定|去做', phrase):
                        self.count('voice_negative')
                    else:
                        # An unclear fragment is neither consent nor refusal. No
                        # write and no renewal of the original deadline.
                        self.count('voice_unrecognized')
                        self.answer_turn = None
                        self.early_answer = None
                        return True
                if self.bridge.user_speaking:
                    self.early_answer = approved
                else:
                    self.answer.set_result(approved)
        return True

    async def confirm(self, name, args, binding):
        b = self.bridge
        if self.owner or self.request_turn == b.speech_turn or self.answer_turn == b.speech_turn:
            raise DshError('TOOL_BUSY')
        prompt = describe(name, args)
        self.early_answer = None
        self.operation = name
        self.request_turn = b.speech_turn
        self.answer_turn = None
        self.version = binding['binding_version']
        self.owner = asyncio.current_task()
        self.answer = asyncio.get_running_loop().create_future()
        self.expires = 0
        self.count('voice_requested')
        self.count(name + '_requested')
        self.state('waiting_idle')
        try:
            # Do not wait behind speculative narration of this very call.
            if not b.output.active and not b._reminder_waiting:
                for reply in list(b.replies.values()):
                    if not (reply.completed or reply.stopped or reply.stop_requested
                            or reply.epoch in b._reminder_epochs):
                        await b._stop(reply)
            async with asyncio.timeout(12):
                while not b.output.idle():
                    await asyncio.sleep(.05)
            self.state('reading_back')
            self.count('voice_readback')
            pcm = None
            if name == 'qi_create_session' and getattr(b.dsh, 'local_create_prompt', False):
                pcm = await asyncio.to_thread(creation_audio)
            async with asyncio.timeout(18):
                await b.output.speak(prompt, self.version, prompt={'desktop_write': True}, pcm=pcm)
            if not self.expires:
                self.state('interrupted')
                raise DshError('CALL_ABORTED')
            async with asyncio.timeout(max(0, self.expires - time.monotonic())):
                accepted = await self.answer
            self.state('approved' if accepted else 'denied')
            self.count('voice_approved' if accepted else 'voice_denied')
            if not accepted:
                raise DshError('CALL_ABORTED')
            return True
        except TimeoutError:
            self.count('expired_' + self.stage)
            self.state('expired')
            self.count('voice_expired')
            raise
        except asyncio.CancelledError:
            self.count('cancelled_' + self.stage)
            self.state('interrupted')
            self.count('voice_cancelled')
            raise
        finally:
            self.owner = self.answer = None
            self.expires = 0


@lru_cache(maxsize=1)
def creation_audio():
    # Only a fixed public phrase. No command, session content or credential
    # enters PowerShell. Keep the PCM in RAM and play it on the board.
    if os.name != 'nt':
        return None
    script = '''
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Speech
$v=[System.Speech.Synthesis.SpeechSynthesizer]::new()
$m=[IO.MemoryStream]::new()
try {
    $v.SelectVoiceByHints([System.Speech.Synthesis.VoiceGender]::Female,
        [System.Speech.Synthesis.VoiceAge]::Adult,0,[cultureinfo]'zh-CN')
    $format=[System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(24000,
        [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,
        [System.Speech.AudioFormat.AudioChannel]::Mono)
    $v.SetOutputToAudioStream($m,$format)
    $v.Speak('在验收工作区新建并绑定一个会话，是否执行？')
    $m.WriteTo([Console]::OpenStandardOutput())
} finally { $v.Dispose(); $m.Dispose() }
'''
    env = {k: v for k, v in os.environ.items() if k.upper() in
           {'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'PATH'}}
    exe = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
    try:
        pcm = subprocess.run([str(exe), '-NoProfile', '-NonInteractive', '-Command', script],
                             stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                             timeout=8, env=env, check=True, creationflags=subprocess.CREATE_NO_WINDOW).stdout
        if 48000 <= len(pcm) <= 384000 and len(pcm) % 2 == 0 and any(pcm):
            # Lift quiet syllables without clipping the already loud peaks.
            import numpy as np
            samples = np.frombuffer(pcm, dtype='<i2').astype('float32')
            return (30000 * np.tanh(samples / 12000)).astype('<i2').tobytes()
    except (OSError, subprocess.SubprocessError):
        pass
    return None
