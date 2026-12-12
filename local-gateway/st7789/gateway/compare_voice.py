"""Isolated stage 4 probe. No microphone, memory, DSH tools or hardware."""
import asyncio
import json
import os
from pathlib import Path
import sys
from time import perf_counter
import wave

from websockets.asyncio.client import connect
from websockets.exceptions import InvalidStatus

from bridge import Bridge, HEADER, RATE, configure_moss
from dsh_voice import SpeechOutput
from mock_moss import MockMoss
from server import ENDPOINT


class Offline(MockMoss):
    def __init__(self, sample, pcm):
        super().__init__(auto_tone=False)
        self.sample = sample
        self.pcm = pcm

    async def send(self, message):
        await super().send(message)
        event = json.loads(message)
        if event['action'] != 'response.create':
            return
        assert event['response'] == {'speech': self.sample['text'], 'interrupt': False}
        ids = dict(run_id='run', turn_id='turn')
        await self.emit('response.created', dict(**ids, client_event_id=event['event_id']))
        await self.emit('response.audio.started', ids)
        await self.emit('output.transcript.done', dict(**ids, text=self.sample['text']))
        # Stream the recording in small chunks so the simulated device can
        # drain long clips without changing the real bridge's backlog limit.
        size = RATE // 25
        for start in range(0, len(self.pcm), size):
            await self.emit('response.audio.context', dict(**ids, chunk_id=str(start)))
            await self.queue.put(self.pcm[start:start + size])
        await self.emit('response.audio.done', ids)


async def probe(ws, sample, row, live, seen):
    frames = asyncio.Queue()
    audio = bytearray()
    run = None

    async def send(data):
        event = json.loads(data)
        await ws.send(data)
        if event['action'] == 'response.create':
            row['sent'] = event['response']['speech']

    bridge = Bridge(frames.put, send)
    output = bridge.output = SpeechOutput(bridge, None)

    async def consume():
        nonlocal run
        async for message in ws:
            if isinstance(message, str):
                event = json.loads(message)
                data = event.get('data') or {}
                action = event.get('action')
                if action == 'response.created' and (
                        not output.active or data.get('client_event_id') != output.active.event
                        or not data.get('run_id') or not data.get('turn_id')
                        or bridge._identity(data) in seen):
                    raise ValueError('unrelated_response')
                if action == 'output.transcript.done' and run and (
                        data.get('run_id'), data.get('turn_id')) == run and isinstance(data.get('text'), str):
                    row['transcript'] = data['text']
                if action.startswith('response.audio.') and (not run or bridge._identity(data) != run):
                    raise ValueError('unrelated_audio')
            elif not run:
                raise ValueError('unrelated_audio')
            elif row['firstAudioMs'] is None:
                row['firstAudioMs'] = (perf_counter() - start) * 1000
            await bridge.on_moss(message)
            if not live and isinstance(message, bytes):
                await asyncio.sleep(0)
            if output.active and output.active.run:
                run = output.active.run
                row['accepted'] = True
                row['stage'] = 'audio'
        raise ConnectionError()

    async def simulated_sink():
        while True:
            frame = await frames.get()
            if isinstance(frame, bytes):
                _, epoch, number = HEADER.unpack_from(frame)
                pcm = frame[HEADER.size:]
                audio.extend(pcm)
                await bridge.on_device(json.dumps(dict(type='playback.frame', epoch=epoch,
                                                       frame=number, samples=len(pcm) // 2)))

    row['stage'] = 'report'
    start = perf_counter()
    workers = [asyncio.create_task(job) for job in (consume(), bridge.sender(), simulated_sink())]
    speech = asyncio.create_task(output.speak(sample['text'], 1))
    try:
        async with asyncio.timeout(20):
            finished, _ = await asyncio.wait([speech, *workers], return_when=asyncio.FIRST_COMPLETED)
            for task in finished:
                task.result()
            if live:
                await asyncio.sleep(.5)
                for task in workers:
                    if task.done():
                        task.result()
            reply = bridge.replies.get(run)
            if not audio or not reply or not reply.completed:
                raise ValueError('no_complete_audio')
            row.update(stage='complete', simulatedReceipt=True, audioMs=len(audio) * 500 / RATE)
            seen.add(run)
            return audio
    finally:
        output.close()
        for task in [speech, *workers]:
            task.cancel()
        await asyncio.gather(speech, *workers, return_exceptions=True)


async def main():
    samples = json.loads(sys.stdin.buffer.read())
    root = Path(sys.argv[1])
    live = '--live' in sys.argv
    allowed = ({f'V{i:02d}' for i in range(1, 31)} if '--flash' in sys.argv else
               {f'{letter}-{kind}' for letter in 'ABCDEF' for kind in ('old', 'safe')})
    seen = set()
    rows = []
    ws = None
    for sample in samples:
        name = sample['id']
        if name not in allowed:
            raise ValueError('bad sample')
        allowed.remove(name)
        row = dict(id=name, stage='handshake', accepted=False, transcript=None, sent=None,
                   audioMs=None, firstAudioMs=None, simulatedReceipt=False)
        rows.append(row)
        try:
            if live:
                if ws is None:
                    key = os.environ['MOSS_API_KEY'].strip()
                    ws = await connect(ENDPOINT, additional_headers={'Authorization': 'Bearer ' + key},
                                       compression=None, open_timeout=15, proxy=None)
                    row['stage'] = 'session'
                    await configure_moss(ws, '用简短自然的中文回答。')
                audio = await probe(ws, sample, row, True, seen)
            else:
                with wave.open(str(root / (name + '.wav')), 'rb') as source:
                    assert (source.getframerate(), source.getsampwidth(), source.getnchannels()) == (RATE, 2, 1)
                    original = source.readframes(source.getnframes())
                mock = Offline(sample, original)
                await configure_moss(mock, '用简短自然的中文回答。')
                audio = await probe(mock, sample, row, False, set())
                assert audio == original
            if live:
                with wave.open(str(root / ('board-' + name + '.wav')), 'wb') as out:
                    out.setparams((1, 2, RATE, 0, 'NONE', 'not compressed'))
                    out.writeframes(audio)
        except InvalidStatus as error:
            row['error'] = 'http_' + str(error.response.status_code)
        except Exception as error:
            if not live:
                raise
            row['error'] = type(error).__name__
        if 'error' in row:
            break
    if ws:
        await ws.close()
    print(json.dumps(rows))


if __name__ == '__main__':
    asyncio.run(main())
