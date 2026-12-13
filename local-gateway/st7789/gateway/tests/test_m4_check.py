import asyncio
from contextlib import asynccontextmanager, redirect_stdout
from io import StringIO
import os
import socket
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from m4_check import CheckFailed, check_audio, check_moss, check_port, main, workflow


class PreflightTests(unittest.IsolatedAsyncioTestCase):
    async def test_no_implicit_cloud_or_secrets(self):
        for options in ([], ['--moss']):
            output = StringIO()
            with (patch.dict(os.environ, {'QI_DSH_API_TOKEN': 'test-only-secret'}, clear=True),
                  patch('sys.argv', ['m4_check', *options]), patch('moss_connection.connect') as connect,
                  redirect_stdout(output)):
                self.assertEqual(await main(), 1)
                connect.assert_not_called()
                self.assertNotIn('test-only-secret', output.getvalue())
                self.assertIn('MOSS_API_KEY' if options else 'SKIP MOSS', output.getvalue())

    async def test_shared_token_never_sent_to_moss(self):
        with (patch.dict(os.environ, {'MOSS_API_KEY': 'same', 'QI_DSH_API_TOKEN': 'same'}),
              patch('moss_connection.connect') as connect):
            with self.assertRaisesRegex(CheckFailed, '独立配置'):
                await check_moss(False)
            connect.assert_not_called()

    def test_port_conflict_and_recovery(self):
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            listener.listen()
            port = listener.getsockname()[1]
            with self.assertRaises(OSError):
                check_port(port)
        check_port(port)

    def test_audio_unavailable_and_recovery(self):
        with patch('sys.platform', 'win32'), patch('ctypes.WinDLL', create=True) as library:
            library.return_value.waveInOpen.return_value = 0
            library.return_value.waveOutOpen.side_effect = [1, 0]
            with self.assertRaisesRegex(CheckFailed, '播放'):
                check_audio()
            check_audio()

    async def test_wrong_bundle_or_missing_capabilities(self):
        for version, reason in [('other', '版本'), ('0.1.0', '能力')]:
            health = dict(api_version='1.0', plugin_version=version, status='ok')
            tools = SimpleNamespace(http=AsyncMock(side_effect=[health, {}]))
            with self.assertRaisesRegex(CheckFailed, reason):
                await workflow(tools)

    async def test_heartbeat_and_binding_recheck(self):
        caps = dict(api_version='1.0', reporting_mode=True,
                    sessions=dict(list=True, workspaces=True, create=True, bind=True, handover_summary=True),
                    tasks=dict(submit=True, status=True, guidance=True, exact_cancel=False),
                    events=dict(sse=True, replay=True, levels=True))
        binding = dict(bound=True, session_id='B', binding_version=2)
        snapshot = dict(binding=binding, binding_version=2, capabilities=caps, tasks=[],
                        reporting_mode=dict(mode='brief', revision=0), event_cursor='after')
        health = dict(api_version='1.0', plugin_version='0.1.0', status='ok')
        tools = SimpleNamespace(client=None, allowed={'test'}, session=AsyncMock(),
                                read=AsyncMock(return_value=dict(items=[dict(workspace_id='test')])))

        @asynccontextmanager
        async def stream(client, after):
            self.assertEqual(after, 'after')
            reader = asyncio.StreamReader()
            reader.feed_data(b': heartbeat\n\n')
            reader.feed_eof()
            yield reader

        with patch('m4_check.event_stream', stream):
            for changed in (True, False):
                tools.http = AsyncMock(side_effect=[health, caps, snapshot])
                tools.binding = AsyncMock(side_effect=[binding, dict(binding, binding_version=4 if changed else 2)])
                if changed:
                    with self.assertRaisesRegex(CheckFailed, '绑定'):
                        await workflow(tools)
                else:
                    self.assertTrue((await workflow(tools))['heartbeat'])
