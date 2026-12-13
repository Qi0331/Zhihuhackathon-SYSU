import asyncio
from email.utils import formatdate
import json
import unittest
from unittest.mock import AsyncMock, patch

from websockets.asyncio.server import serve
from websockets.datastructures import Headers
from websockets.exceptions import InvalidStatus
from websockets.http11 import Response

from moss_connection import MossConnector, MossRejected, diagnostic, retry_seconds


def rejected(status=429, wait=None, code='rate_limit_exceeded'):
    headers = Headers({'X-Request-Id': 'req-deadbeef'})
    if wait is not None:
        headers['Retry-After'] = str(wait)
    body = json.dumps({'error': {'code': code, 'message': 'private message'}}).encode()
    return InvalidStatus(Response(status, 'error', headers, body))


class HandshakeTests(unittest.IsolatedAsyncioTestCase):
    def test_headers_and_body_are_untrusted(self):
        response = rejected(code='private message').response
        response.headers['X-Request-Id'] = 'private message'
        self.assertEqual(diagnostic(response), {'error': 'http_429', 'request_id': 'req-deadbeef'})
        response.body = b'not json'
        self.assertNotIn('error_code', diagnostic(response))
        with patch('moss_connection.time.time', return_value=1000):
            self.assertEqual(retry_seconds(formatdate(1020, usegmt=True)), 20)
            self.assertEqual(retry_seconds(formatdate(900, usegmt=True)), 0)
        self.assertIsNone(retry_seconds('invalid'))

    async def test_retry_then_success_no_replay_after_connection(self):
        connector = MossConnector()
        ws = AsyncMock()
        with (patch('moss_connection.connect', AsyncMock(side_effect=[rejected(wait=3), ws])) as connect,
              patch('moss_connection.asyncio.sleep', new_callable=AsyncMock) as sleep,
              self.assertLogs('xiaoqi-moss', 'WARNING') as log):
            with self.assertRaises(InvalidStatus):
                async with connector.session('private key') as active:
                    self.assertIs(active, ws)
                    raise rejected()
            self.assertNotIn('private', str(log.output))
            self.assertIn('rate_limit_exceeded', str(log.output))
            self.assertEqual(connect.await_count, 2)
            sleep.assert_awaited_once_with(3)
            ws.close.assert_awaited_once()
            self.assertEqual(connector.failures, 0)

    async def test_exhaustion_and_cooldown_across_reconnect(self):
        connector = MossConnector()
        with (patch('moss_connection.connect', AsyncMock(side_effect=rejected())) as connect,
              patch('moss_connection.asyncio.sleep', new_callable=AsyncMock) as sleep,
              patch('moss_connection.random.uniform', return_value=.125),
              self.assertLogs('xiaoqi-moss', 'WARNING')):
            for _ in range(2):
                with self.assertRaises(MossRejected) as error:
                    await connector.open('test')
                self.assertEqual(error.exception.info['attempts'], 3)
            self.assertEqual(connect.await_count, 3)
            self.assertEqual([c.args[0] for c in sleep.await_args_list], [1.125, 2.125])

    async def test_board_does_not_wait_past_budget(self):
        error = rejected(wait=30, code='concurrency_limit_exceeded')
        connector = MossConnector()
        device = AsyncMock()
        with (patch('moss_connection.connect', AsyncMock(side_effect=error)) as connect,
              self.assertLogs('xiaoqi-moss', 'WARNING')):
            for _ in range(2):
                with self.assertRaisesRegex(MossRejected, '并发') as caught:
                    await connector.open('test', device=device)
                self.assertEqual(caught.exception.info['retry_after_seconds'], 30)
            connect.assert_awaited_once()
            device.wait_closed.assert_not_called()

    async def test_disconnect_during_backoff_stops_retries(self):
        with (patch('moss_connection.connect', AsyncMock(side_effect=rejected())) as connect,
              self.assertLogs('xiaoqi-moss', 'WARNING')):
            with self.assertRaises(ConnectionAbortedError):
                await MossConnector().open('test', device=AsyncMock())
            connect.assert_awaited_once()

    async def test_actual_websocket_recovers_after_429(self):
        requests = []

        async def reject_first(peer, request):
            requests.append(request.path)
            if len(requests) == 1:
                return peer.respond(429, '{"error":{"code":"rate_limit_error"}}')

        async def handler(peer):
            await peer.send('connected')

        async with serve(handler, '127.0.0.1', 0, process_request=reject_first) as listener:
            port = listener.sockets[0].getsockname()[1]
            connector = MossConnector()
            with (patch('moss_connection.ENDPOINT', f'ws://127.0.0.1:{port}/test'),
                  self.assertLogs('xiaoqi-moss', 'WARNING')):
                async with connector.session('fixture', proxy=None) as ws:
                    self.assertEqual(await ws.recv(), 'connected')
            self.assertEqual(requests, ['/test', '/test'])
            self.assertEqual(connector.rejections[0]['error_code'], 'rate_limit_error')

    async def test_auth_and_billing_never_retry(self):
        for status in [401, 402, 403]:
            with patch('moss_connection.connect', AsyncMock(side_effect=rejected(status))) as connect:
                with self.assertRaises(MossRejected) as result:
                    await MossConnector().open('test')
                self.assertEqual(result.exception.status, status)
                connect.assert_awaited_once()
