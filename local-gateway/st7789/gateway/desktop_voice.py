"""Single-use desktop writes confirmed by fresh board input after actual playout."""
import asyncio
import re
import os
import subprocess
from pathlib import Path
import time

from dsh_client import DshError


DELEGATE = re.compile(
    r'(?:(?:你好)?小[七琪齐][，, ]*)?(?:请你|请|麻烦你)?(?:给|向|在)当前工作会话'
    r'[，, ]*提交(?:一个)?任务[，,:：。 ]*(.*)')


def submission(text):
    """Only a complete, explicit delegation to the current work session."""
    if not isinstance(text, str) or len(text) > 200:
        return None
    match = DELEGATE.fullmatch(text.strip())
    if not match:
        return None
    instruction = match[1].strip('，,:：。 ')
    if (not instruction or len(instruction) > 128 or instruction.endswith(('吗', '么', '?', '？'))
            or instruction.startswith(('如果', '假如', '取消', '算了', '不要提交', '别提交'))):
        return None
    return instruction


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
        self.direct_turn = None
        self.command = None
        self.fragments_until = 0
        self.timer = None

    def discard(self):
        if self.timer:
            self.timer.cancel()
        self.timer = self.command = None
        self.fragments_until = 0

    def collect(self, text):
        # VAD may end the turn right after the delegation prefix. Only that
        # exact prefix opens a bounded continuation, never ordinary dialogue.
        b = self.bridge
        if not isinstance(text, str):
            self.discard()
            return False
        match = DELEGATE.fullmatch(text.strip())
        if match:
            self.discard()
            if not match[1]:
                self.direct_turn = b.speech_turn
                self.fragments_until = time.monotonic() + 8
                self.count('direct_prefix')
                return True
            instruction = submission(text)
        elif (time.monotonic() < self.fragments_until and self.direct_turn is not None
              and self.direct_turn + 1 == b.speech_turn):
            part = text.strip('，,:：。 ')
            if not part or re.search(r'取消|算了|停一下|别提交|不要提交|确认执行|同意执行', part):
                self.discard()
                return False
            combined = (self.command + '，' if self.command else '') + part
            instruction = submission('给当前工作会话提交任务' + combined)
        else:
            self.discard()
            return False
        if not instruction:
            self.discard()
            return False
        self.direct_turn = b.speech_turn
        self.command = b.final_text = instruction
        self.dispatch()
        return True

    def owns_turn(self):
        return self.direct_turn is not None and (
            self.direct_turn == self.bridge.speech_turn or
            (self.request_turn == self.direct_turn and self.answer_turn == self.bridge.speech_turn))

    def dispatch(self):
        b = self.bridge
        if self.direct_turn != b.speech_turn or not self.command or b.user_speaking:
            return
        if self.fragments_until:
            if self.timer:
                self.timer.cancel()
            self.timer = asyncio.get_running_loop().call_later(1.2, self.finish_fragments)
            return
        instruction, self.command = self.command, None
        self.count('direct_submit')
        b.start_dsh(dict(name='qi_submit_task', call_id=f'local-{b.speech_turn}',
                         arguments={'instruction': instruction}), direct=True)

    def finish_fragments(self):
        if (not self.bridge.listening or self.bridge.user_speaking
                or self.direct_turn != self.bridge.speech_turn or time.monotonic() >= self.fragments_until):
            self.discard()
            return
        self.fragments_until = 0
        self.timer = None
        self.dispatch()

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
        if self.timer:
            self.timer.cancel()
            self.timer = None
        if (not self.owner or self.answer_turn is not None or time.monotonic() >= self.expires
                or self.bridge.user_speaking or self.bridge.inflight):
            return None
        self.early_answer = None
        self.claimed = self.owner
        self.source = turn_id(data)
        self.answer_turn = self.bridge.speech_turn + 1
        return self.owner

    def stopped(self):
        self.dispatch()
        if self.early_answer is not None and self.owner and not self.answer.done():
            self.answer.set_result(self.early_answer and time.monotonic() < self.expires)
            self.early_answer = None

    def transcript(self, action, data):
        if action == 'input.transcript.updated':
            if self.owner and self.answer_turn == self.bridge.speech_turn:
                partial = data.get('text')
                if isinstance(partial, str) and re.search(r'取消|不要|拒绝|算了|别执行|停止', partial):
                    # A later optimistic ASR revision cannot override a veto.
                    self.count('voice_veto')
                    self.early_answer = False
                    if self.answer.done():
                        self.cancel()
                    else:
                        self.answer.set_result(False)
                return True
            return False
        if action == 'input.transcript.revised':
            self.discard()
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
            b = self.bridge
            if fresh and b.speech_turn and not self.owner and not b.transcribed.is_set():
                return self.collect(data.get('text'))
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
            if getattr(b.dsh, 'local_prompt', False):
                pcm = await asyncio.to_thread(prompt_audio, prompt)
            # The approval deadline starts only after receipt of the final frame.
            async with asyncio.timeout(18 + (len(pcm) / 48000 if pcm else 0)):
                await b.output.speak(prompt, self.version, prompt={'desktop_write': True}, pcm=pcm)
            if not self.expires:
                self.state('interrupted')
                raise DshError('CALL_ABORTED')
            async with asyncio.timeout(max(0, self.expires - time.monotonic())):
                accepted = await self.answer
                if accepted:
                    # Let a second speech onset or transcript correction revoke
                    # a provisional yes before the binding and focus recheck.
                    await asyncio.sleep(.65)
                    accepted = b.listening and not b.user_speaking and b.speech_turn == self.answer_turn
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


def prompt_audio(text):
    # The command is constant. Send plain text on stdin only, never as
    # PowerShell code, command-line arguments or SSML. Do not cache user text.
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
    $inputText = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
    $v.Speak($inputText.ReadToEnd())
    $m.WriteTo([Console]::OpenStandardOutput())
} finally { $v.Dispose(); $m.Dispose() }
'''
    env = {k: v for k, v in os.environ.items() if k.upper() in
           {'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'PATH'}}
    exe = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
    try:
        pcm = subprocess.run([str(exe), '-NoProfile', '-NonInteractive', '-Command', script],
                             input=text.encode('utf-8'), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                             timeout=8, env=env, check=True, creationflags=subprocess.CREATE_NO_WINDOW).stdout
        if 24000 <= len(pcm) <= 48000 * 60 and len(pcm) % 2 == 0 and any(pcm):
            # Lift quiet syllables without clipping the already loud peaks.
            import numpy as np
            samples = np.frombuffer(pcm, dtype='<i2').astype('float32')
            return (30000 * np.tanh(samples / 12000)).astype('<i2').tobytes()
    except (OSError, subprocess.SubprocessError):
        pass
    return None
