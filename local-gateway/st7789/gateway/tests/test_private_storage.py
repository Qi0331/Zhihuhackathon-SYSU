import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from private_storage import private_archive, private_file, UnsafeStorage
from q11 import configuration


class StorageTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.store = self.root / "private" / "board.json"

    def test_replacement_inherits_private_directory(self):
        private_archive(self.store)
        self.store.write_bytes(b'{}')
        with tempfile.NamedTemporaryFile(dir=self.store.parent, delete=False) as tmp:
            tmp.write(b'{"example":true}')
        os.replace(tmp.name, self.store)
        private_archive(self.store)
        self.assertEqual(self.store.read_bytes(), b'{"example":true}')

    def test_hardlinked_backup_rejected_without_modifying_it(self):
        private_archive(self.store)
        backup = self.store.with_suffix('.bak')
        backup.write_bytes(b'{}')
        os.link(backup, self.root / 'other')
        with self.assertRaises(UnsafeStorage):
            private_archive(self.store)
        self.assertEqual(backup.read_bytes(), b'{}')

    @unittest.skipUnless(os.name == 'nt', 'Windows DACL')
    def test_untrusted_grants_on_directory_or_existing_files_fail_closed(self):
        for name in ('directory', 'token', 'board.json', 'board.bak', 'board.json.experiences.sqlite3-wal'):
            with self.subTest(name=name):
                store = self.root / name / 'board.json'
                private_archive(store)
                target = store.parent if name == 'directory' else store.parent / name
                if name != 'directory':
                    target.write_text('synthetic', encoding='ascii')
                    private_file(target)
                # Only this disposable synthetic fixture receives a local Users grant.
                subprocess.run(['icacls', str(target), '/grant', '*S-1-5-32-545:(R)'],
                               check=True, stdout=subprocess.DEVNULL)
                with self.assertRaises(UnsafeStorage):
                    if name == 'token':
                        configuration('http://127.0.0.1:1234', target, [])
                    else:
                        private_archive(store)
