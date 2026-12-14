import json
from pathlib import Path
import unittest
from unittest.mock import patch

from desktop_runtime import DesktopClient, discover
from dsh_client import DshClient, DshError
from desktop_start import web_environment


class DiscoveryTests(unittest.TestCase):
    @patch('desktop_runtime.listener', return_value=True)
    @patch('desktop_runtime.private_file', side_effect=lambda p: p)
    def test_wrong_profile_cursor_or_port_fails_closed(self, private, listener):
        record = dict(origin='http://127.0.0.1:55555', pid=1, instance='a', profile='desktop',
                      workspace_id='lab', sync_cursor_field='event_cursor')

        def read(path, *args):
            return {'runtime.json': json.dumps(record), 'workspace.json': '{"id":"lab"}',
                    'api-token': 'a' * 64}[path.name]
        with patch.object(Path, 'read_text', read):
            self.assertEqual(discover()[2], 'lab')
            for key, bad in [('origin', 'http://example.org:5'), ('profile', 'qi-m0'),
                             ('workspace_id', 'other'), ('sync_cursor_field', 'latest_event_id')]:
                with patch.dict(record, {key: bad}), self.assertRaises(ValueError):
                    discover()
            listener.return_value = False
            with self.assertRaises(ValueError):
                discover()

    @patch('desktop_runtime.discover')
    def test_read_rediscovery_does_not_retarget_a_pending_write(self, find):
        find.return_value = ('http://127.0.0.1:1', 'synthetic', 'lab', 'one')
        client = DesktopClient(())
        find.return_value = ('http://127.0.0.1:2', 'synthetic', 'lab', 'two')
        with patch.object(DshClient, '_send', autospec=True) as send:
            client._send('GET', '/health', None, None)
            self.assertEqual(send.call_args.args[0].url.port, 2)
            with self.assertRaisesRegex(DshError, 'BINDING_VERSION_CONFLICT'):
                client._send('POST', '/tasks', b'{}', 'key')
            self.assertEqual(send.call_count, 1)

    @patch.dict('os.environ', {'MOSS_API_KEY': 'x', 'DEEPSEEK_API_KEY': 'y',
                               'QI_DSH_API_TOKEN': 'z', 'QI_DSH_DESKTOP': '1'}, clear=True)
    def test_browser_process_gets_no_cloud_keys(self):
        self.assertEqual(web_environment(), {'QI_DSH_DESKTOP': '1'})
