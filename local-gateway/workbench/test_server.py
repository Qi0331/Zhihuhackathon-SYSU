"""Exercise the real workbench HTTP route without opening any personal archive."""
import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.request import Request, urlopen

import server


class MemoryRouteTests(unittest.TestCase):
    def setUp(self):
        http = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        self.addCleanup(http.server_close)
        self.addCleanup(http.shutdown)
        thread = threading.Thread(target=http.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        self.url = f"http://127.0.0.1:{http.server_port}/api/memory"
        http.gateway_port, http.space_port = 1, 2
        http.store = Path(self.enterContext(tempfile.TemporaryDirectory())) / "board.json"
        http.store.write_text('[{"id":"legacy","content":"old"}]', encoding="utf-8")
        self.mode = "governed"
        self.rows = []

        def local(origin, path):
            if path == "/health":
                return dict(ok=True, protocol=1, memory=self.mode)
            self.assertEqual((origin, path), ("http://127.0.0.1:2", "/api/memories"))
            if self.rows is None:
                raise OSError()
            return {"memories": self.rows}

        self.enterContext(patch.object(server, "read_local", side_effect=local))

    def read(self):
        with urlopen(Request(self.url, headers={"X-Qi-Workbench": "1"}), timeout=3) as r:
            return json.load(r)

    def test_governed_refresh_and_no_fallback(self):
        self.assertEqual(self.read()["notes"], [])
        self.rows = [dict(id="new", content="星河蓝", kind="preference",
                          created_at="2026-12-14", evidence="private")]
        note, = self.read()["notes"]
        self.assertEqual((note["title"], note["atom"], note["role"]), ("星河蓝", "星河蓝", "Primary"))
        self.assertNotIn("private", str(note))
        self.rows = None
        self.assertEqual(self.read(), {"status": "unavailable", "notes": []})

    def test_legacy_and_off(self):
        for self.mode in ("local", "deepseek", None):
            self.assertEqual(self.read()["notes"][0]["id"], "legacy")
        self.mode = "off"
        self.assertEqual(self.read()["notes"], [])


class SessionScopeTests(unittest.TestCase):
    @patch.dict('os.environ', {'QI_DSH_DESKTOP': '1'}, clear=True)
    @patch('server.discover', return_value=('http://127.0.0.1:1', 'fixture', 'lab', 'host'))
    @patch('server.read_local')
    def test_manual_desktop_work_is_distinct_from_qi_tasks(self, read, discover):
        binding = {'bound': True, 'session_id': 'desk', 'binding_version': 3}
        row = {'session_id': 'desk', 'workspace_id': 'lab', 'running': True}
        for workspace in ('lab', 'private'):
            detail = dict(row, workspace_id=workspace, pending_input=True, blank=False, body='secret')
            read.side_effect = [{'data': item} for item in
                                (binding, {'items': [row.copy()]}, detail, {'items': []}, binding)]
            result = server.sessions()
            self.assertNotIn('secret', str(result))
            if workspace == 'private':
                self.assertEqual(result, {'status': 'restricted'})
            else:
                self.assertEqual(result['tasks'], [])
                self.assertIs(result['items'][0]['pending_input'], True)
                self.assertIs(result['items'][0]['blank'], False)

    @patch.dict('os.environ', {'QI_DSH_ORIGIN': 'http://127.0.0.1:1', 'QI_DSH_API_TOKEN': 'test',
                               'QI_WORKSPACE_IDS': 'lab'}, clear=True)
    @patch('server.read_local')
    def test_external_binding_and_ignored_workspace_filter(self, read):
        row = {'session_id': 'other', 'workspace_id': 'private', 'title': 'secret'}
        binding = {'bound': True, 'session_id': 'other', 'binding_version': 1}
        read.side_effect = [{'data': binding}, {'data': {'items': [row]}}]
        self.assertEqual(server.sessions(), {'status': 'restricted'})
        binding['session_id'] = 'allowed'
        read.side_effect = [{'data': binding}, {'data': {'items': [row, {'session_id': 'allowed', 'workspace_id': 'lab'}]}},
                            {'data': {'items': [{'session_id': 'other', 'result_summary': 'secret'}]}}, {'data': binding}]
        result = server.sessions()
        self.assertEqual(result['bound'], 'allowed')
        self.assertNotIn('secret', str(result))


    @patch.dict('os.environ', {'QI_DSH_DESKTOP': '1', 'QI_DSH_ORIGIN': 'http://127.0.0.1:1',
                               'QI_DSH_API_TOKEN': 'fixture', 'QI_WORKSPACE_IDS': 'old'}, clear=True)
    @patch('server.discover', side_effect=ValueError)
    @patch('server.read_local')
    def test_discovery_failure_does_not_fall_back(self, read, discover):
        self.assertEqual(server.sessions(), {'status': 'unavailable'})
        read.assert_not_called()
