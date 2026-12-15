import asyncio
import unittest
from unittest.mock import AsyncMock, Mock, patch

from desktop_confirm import ask
from dsh_tools import DshTools


class ConfirmTests(unittest.IsolatedAsyncioTestCase):
    async def test_exact_exit_and_payload_required(self):
        for status, reply, expected in [(0, b'approved', True), (1, b'approved', False),
                                        (0, b'', False), (1, b'', False)]:
            proc = Mock(returncode=status, communicate=AsyncMock(return_value=(reply, None)))
            with patch('asyncio.create_subprocess_exec', return_value=proc) as launch:
                self.assertIs(await ask('op', {}, {}, 'lab'), expected)
                self.assertNotIn('MOSS_API_KEY', launch.call_args.kwargs['env'])

    async def test_expiry_does_not_authorize(self):
        proc = Mock(returncode=2, communicate=AsyncMock(return_value=(b'', None)))
        with patch('asyncio.create_subprocess_exec', return_value=proc):
            with self.assertRaises(TimeoutError):
                await ask('op', {}, {}, 'lab')

    async def test_speech_cancellation_closes_dialog(self):
        proc = Mock(returncode=None, communicate=AsyncMock(side_effect=asyncio.CancelledError),
                    wait=AsyncMock())
        tools = DshTools(Mock(workspace='lab'), {'lab'}, None)
        tools.stats = {}
        with patch('asyncio.create_subprocess_exec', return_value=proc):
            with self.assertRaises(asyncio.CancelledError):
                await tools.desktop_confirm('op', {}, {})
        proc.kill.assert_called_once()
        proc.wait.assert_awaited_once()
        self.assertEqual(tools.stats, {'confirm_requested': 1, 'confirm_cancelled': 1})
