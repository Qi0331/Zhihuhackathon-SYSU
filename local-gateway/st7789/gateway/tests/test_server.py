import argparse
import asyncio
import contextlib
import json
from pathlib import Path
import socket
import tempfile
import unittest
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed
from server import run


class ServerTests(unittest.IsolatedAsyncioTestCase):
    async def test_health_auth_and_session_shutdown(self):
        with tempfile.TemporaryDirectory() as directory:
            with socket.socket() as sock:
                sock.bind(('127.0.0.1', 0))
                port = sock.getsockname()[1]
            args = argparse.Namespace(token_file=Path(directory) / 'device-token.txt', mock=True,
                                      instructions='测试', host='127.0.0.1', port=port)
            task = asyncio.create_task(run(args))
            try:
                async with asyncio.timeout(4):
                    while True:
                        try:
                            reader, writer = await asyncio.open_connection('127.0.0.1', port)
                            break
                        except OSError: await asyncio.sleep(0.03)
                writer.write(b'GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
                await writer.drain()
                response = await reader.read()
                writer.close()
                await writer.wait_closed()
                self.assertIn(b'200 OK', response)
                self.assertIn(b'"mode": "mock"', response)
                async with connect(f'ws://127.0.0.1:{port}/device') as device:
                    with self.assertRaises(ConnectionClosed) as closed:
                        await device.recv()
                    self.assertEqual(closed.exception.rcvd.code, 1008)
                token = args.token_file.read_text(encoding='ascii')
                async with connect(f'ws://127.0.0.1:{port}/device', additional_headers={'Authorization': 'Bearer ' + token}) as device:
                    await device.send(json.dumps({'type': 'hello', 'version': 1, 'input_rate': 16000, 'output_rate': 24000}))
                    hello = json.loads(await asyncio.wait_for(device.recv(), 2))
                    self.assertEqual(hello['type'], 'hello')
                self.assertFalse(task.done())  # Closing a conversation does not kill the gateway.
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)


if __name__ == '__main__': unittest.main()
