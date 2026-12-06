"""Real loopback WebSocket tests; cloud model and physical DAC are simulated."""
import asyncio
import json
import unittest
from websockets.asyncio.server import serve
from websockets.asyncio.client import connect
from bridge import HEADER
from mock_moss import MockMoss
from server import relay


class ScriptedMoss(MockMoss):
    def __init__(self):
        super().__init__(auto_tone=False)
        self.inputs = 0

    async def send(self, message):
        if isinstance(message, str):
            await super().send(message)
            return
        self.inputs += 1
        if self.inputs == 1:
            await self.emit('response.audio.started', {'run_id': 'old', 'turn_id': '1'})
            await self.emit('response.audio.context', {'run_id': 'old', 'turn_id': '1', 'chunk_id': 'one'})
            await self.queue.put(b'\0\0' * 4800)
        elif self.inputs == 2:
            ids = {'run_id': 'old', 'turn_id': '1'}
            await self.emit('response.audio.stop', ids)
            await self.emit('response.interrupted', ids)
            await self.emit('response.audio.started', {'run_id': 'new', 'turn_id': '2'})
            await self.emit('response.audio.context', {'run_id': 'new', 'turn_id': '2', 'chunk_id': 'two'})
            await self.queue.put(b'\0\0' * 480)
            await self.emit('response.audio.done', {'run_id': 'new', 'turn_id': '2'})


class TransportTests(unittest.IsolatedAsyncioTestCase):
    async def test_duplex_stop_and_next_reply_over_websocket(self):
        mock = ScriptedMoss()
        async def handler(device):
            try:
                await relay(device, mock, '测试')
            finally:
                await device.close()
        async with serve(handler, '127.0.0.1', 0, compression=None) as server:
            port = server.sockets[0].getsockname()[1]
            async with connect(f'ws://127.0.0.1:{port}', compression=None) as device:
                await device.send(json.dumps({'type': 'hello', 'version': 1, 'input_rate': 16000,
                                              'output_rate': 24000, 'aec': False}))
                hello = json.loads(await asyncio.wait_for(device.recv(), 3))
                self.assertEqual(hello['session_id'], 'offline-test')
                await device.send(json.dumps({'type': 'listen', 'enabled': True}))
                await device.send(b'\0\0' * 960)
                start = json.loads(await asyncio.wait_for(device.recv(), 3))
                self.assertEqual(start, {'type': 'llm', 'emotion': 'microphone'})
                start = json.loads(await asyncio.wait_for(device.recv(), 3))
                old_epoch = start['epoch']
                self.assertEqual(json.loads(await device.recv()), {'type': 'llm', 'emotion': 'happy'})
                first = await device.recv()
                _, epoch, frame = HEADER.unpack_from(first)
                await device.send(json.dumps({'type': 'playback.frame', 'epoch': epoch, 'frame': frame, 'samples': 480}))
                # Input continues while output is still queued, causing the simulated interruption.
                await device.send(b'\0\0' * 960)
                seen_stop, next_epoch, partial_frame = False, None, 0
                async with asyncio.timeout(5):
                    while True:
                        item = await device.recv()
                        if isinstance(item, bytes):
                            _, epoch, frame = HEADER.unpack_from(item)
                            if epoch == old_epoch:
                                self.assertFalse(seen_stop, 'Old reply played after stop')
                                if not partial_frame:
                                    partial_frame = frame
                            else:
                                self.assertEqual(epoch, next_epoch)
                                await device.send(json.dumps({'type': 'playback.frame', 'epoch': epoch,
                                                              'frame': frame, 'samples': (len(item) - 12) // 2}))
                        else:
                            event = json.loads(item)
                            if event['type'] == 'audio.stop':
                                seen_stop = True
                                await device.send(json.dumps({'type': 'playback.stopped', 'epoch': old_epoch,
                                                              'frame': partial_frame, 'samples': 120 if partial_frame else 0}))
                            elif event['type'] == 'audio.start':
                                next_epoch = event['epoch']
                            elif event['type'] == 'audio.end':
                                break
                self.assertTrue(seen_stop)
                self.assertIsNotNone(next_epoch)
        stops = [e for e in mock.receipts if e['action'] == 'playback.stopped']
        self.assertEqual(len(stops), 1)
        self.assertEqual(stops[0]['played_audio_ms'], 25)
        self.assertEqual(mock.receipts[-1]['action'], 'playback.completed')
        self.assertEqual(mock.receipts[-1]['run_id'], 'new')


if __name__ == '__main__': unittest.main()
