"""Offline tone source for wiring/transport tests. It is not an AI model or ASR."""
import asyncio
import array
import json
import math
import sys


class MockMoss:
    def __init__(self, *, auto_tone=True):
        self.queue = asyncio.Queue()
        self.listening = False
        self.talking = False
        self.speech_samples = 0
        self.silence_samples = 0
        self.run = 0
        self.generator = None
        self.receipts = []
        self.commentary_receipts = []
        self.auto_tone = auto_tone

    async def send(self, message):
        if isinstance(message, str):
            event = json.loads(message)
            action = event.get('action')
            if action == 'attach_session':
                await self.emit('session_attached', {'session_id': 'offline-test'})
            elif action == 'session.update':
                await self.emit('session.updated', {'error': ''})
            elif action == 'media.configure':
                await self.emit('media.configured', {'error': '', 'output_audio': {'format': 'pcm16', 'sample_rate': 24000}})
            elif action == 'mic_state':
                self.listening = event['enabled']
                if self.listening and self.auto_tone and self.run == 0 and self.generator is None:
                    self.generator = asyncio.create_task(self.answer())
            elif action.startswith('playback.'):
                self.receipts.append(event)
                if action in ('playback.completed', 'playback.stopped'):
                    self.talking = False
            elif action == 'session.commentary.append':
                # Simulate MOSS accepting a proactive commentary and rendering it
                # as a short audio reply (no user speech required).
                self.commentary_receipts.append(event)
                await self.emit('session.commentary.appended', {'client_event_id': event.get('event_id')})
                if self.generator is None:
                    self.generator = asyncio.create_task(self.answer(chunks=1))
            return
        if not self.listening:
            return
        samples = array.array('h', message)
        if sys.byteorder != 'little':
            samples.byteswap()
        rms = math.sqrt(sum(int(x) * int(x) for x in samples) / max(len(samples), 1))
        if rms > 1800:
            self.speech_samples += len(samples)
            self.silence_samples = 0
            if self.talking and self.speech_samples >= 3200:
                if self.generator:
                    self.generator.cancel()
                    await asyncio.gather(self.generator, return_exceptions=True)
                ids = {'run_id': str(self.run), 'turn_id': str(self.run)}
                await self.emit('response.audio.stop', ids)
                await self.emit('response.interrupted', ids)
                self.talking = False
        else:
            self.silence_samples += len(samples)
            if self.silence_samples >= 8000 and self.speech_samples >= 3200:
                self.speech_samples = 0
                self.silence_samples = 0
                self.generator = asyncio.create_task(self.answer())

    async def emit(self, action, data):
        await self.queue.put(json.dumps({'action': action, 'data': data}, ensure_ascii=False))

    async def answer(self, chunks=30):
        self.run += 1
        self.talking = True
        ids = {'run_id': str(self.run), 'turn_id': str(self.run)}
        try:
            await self.emit('response.audio.started', ids)
            await self.emit('output.transcript.updated', {**ids, 'text': '本地测试音；现在说话可测试打断。此模式没有语音识别。'})
            for chunk in range(chunks):
                tone = array.array('h', (int(3500 * math.sin(2 * math.pi * 660 * n / 24000)) for n in range(4800)))
                if sys.byteorder != 'little':
                    tone.byteswap()
                await self.emit('response.audio.context', {**ids, 'chunk_id': str(chunk)})
                await self.queue.put(tone.tobytes())
                await asyncio.sleep(0.05 if chunks == 1 else 0.2)
            await self.emit('response.audio.done', ids)
        finally:
            self.talking = False
            self.generator = None

    def __aiter__(self):
        return self

    async def __anext__(self):
        return await self.queue.get()

    async def close(self):
        if self.generator:
            self.generator.cancel()
            await asyncio.gather(self.generator, return_exceptions=True)
