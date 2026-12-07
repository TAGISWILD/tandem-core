"""Non-production tests: Docker calls are faked, private artifacts are real files."""
import hashlib
import fcntl
import subprocess
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).parent


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, HERE / file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


backup = load('backup', 'tandem-snapshot.py')
restore = load('restore', 'tandem-restore-smoke.py')


class BackupTests(unittest.TestCase):
    def setUp(self):
        # Avoid world-writable /tmp: production correctly refuses that ancestry.
        self.temp = tempfile.TemporaryDirectory(prefix='.tandem-backup-test-', dir=Path.home())
        self.root = Path(self.temp.name)
        self.cfg = json.loads((HERE / 'config.example.json').read_text())
        self.cfg['destination'] = str(self.root / 'snapshots')
        self.uid = patch.object(backup, 'ROOT_UID', os.getuid())
        self.uid.start()
        self.addCleanup(self.uid.stop)
        self.addCleanup(self.temp.cleanup)

    def docker(self, cfg, args, output=None):
        if args[0] == 'inspect':
            return b'{"com.docker.compose.project":"tandem","com.docker.compose.service":"postgres"}'
        if 'pg_dump' in args:
            output.write(b'PGDMP-fixture')
        elif 'pg_dumpall' in args:
            output.write(b'private-role-hashes-fixture')
        elif 'SELECT pg_database_size(current_database());' in args:
            return b'11000000\n'
        elif 'SELECT coalesce(json_agg(rolname ORDER BY rolname)' in ' '.join(args):
            return b'["postgres","tandem_web","a\\\"; DROP ROLE postgres; --"]'
        else:
            return b'16.12\n'
        return b''

    def snapshot(self):
        with patch.object(backup, 'docker', self.docker):
            backup.run(self.cfg)
        return next(p for p in Path(self.cfg['destination']).iterdir() if p.is_dir())

    def test_atomic_receipt_private_files_and_integrity(self):
        path = self.snapshot()
        self.assertEqual(path.stat().st_mode & 0o777, 0o700)
        for file in path.iterdir():
            self.assertEqual(file.stat().st_mode & 0o777, 0o600)
        expected = ''.join(hashlib.sha256((path / n).read_bytes()).hexdigest() + '  ' + n + '\n' for n in ('database.dump', 'globals.sql', 'metadata.json'))
        self.assertEqual((path / 'SHA256SUMS').read_text(), expected)
        self.assertFalse(any(p.name.startswith('.incomplete') for p in path.parent.iterdir()))

    def test_failure_after_dump_never_publishes_snapshot(self):
        def failing(cfg, args, output=None):
            if 'pg_dumpall' in args:
                raise RuntimeError('simulated interruption')
            return self.docker(cfg, args, output)
        with patch.object(backup, 'docker', failing), self.assertRaises(RuntimeError):
            backup.run(self.cfg)
        self.assertEqual([p.name for p in Path(self.cfg['destination']).iterdir()], ['.lock'])

    def test_concurrent_run_is_refused(self):
        root = Path(self.cfg['destination'])
        root.mkdir(mode=0o700)
        with (root / '.lock').open('w') as lock:
            os.chmod(root / '.lock', 0o600)
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaisesRegex(RuntimeError, 'another snapshot'):
                backup.run(self.cfg)

    def test_timeout_never_publishes_snapshot(self):
        def timeout(cfg, args, output=None):
            if 'pg_dump' in args:
                raise subprocess.TimeoutExpired('docker', 300)
            return self.docker(cfg, args, output)
        with patch.object(backup, 'docker', timeout), self.assertRaises(subprocess.TimeoutExpired):
            backup.run(self.cfg)
        self.assertEqual([p.name for p in Path(self.cfg['destination']).iterdir()], ['.lock'])

    def test_identity_mismatch_refuses_before_dump(self):
        with patch.object(backup, 'docker', return_value=b'{}') as fake, self.assertRaises(RuntimeError):
            backup.run(self.cfg)
        self.assertEqual(fake.call_count, 1)

    def test_low_disk_refuses_before_dump(self):
        with patch.object(backup, 'docker', self.docker), patch.object(backup.shutil, 'disk_usage') as disk:
            disk.return_value.free = self.cfg['minimum_free_bytes']
            with self.assertRaisesRegex(RuntimeError, 'disk'):
                backup.run(self.cfg)

    def test_symlink_destination_refused(self):
        Path(self.cfg['destination']).symlink_to(self.root, target_is_directory=True)
        with self.assertRaisesRegex(RuntimeError, 'symlink'):
            backup.run(self.cfg)

    def test_retention_skips_symlinks_and_unknown_contents(self):
        path = self.snapshot()
        os.utime(path, (1, 1))
        external = self.root / 'do-not-touch'
        external.write_text('keep')
        (path / 'unexpected').symlink_to(external)
        backup.prune(path.parent, 8)
        self.assertTrue(path.exists())
        self.assertEqual(external.read_text(), 'keep')
        (path / 'unexpected').unlink()
        # Never discard the final backup, even if stale.
        backup.prune(path.parent, 8)
        self.assertTrue(path.exists())
        with patch.object(backup.uuid, 'uuid4') as unique:
            unique.return_value.hex = 'ffffffffffff'
            self.snapshot()
        os.utime(path, (1, 1))
        backup.prune(path.parent, 8)
        self.assertFalse(path.exists())

    def test_restore_checksum_failure_does_not_start_docker(self):
        path = self.snapshot()
        (path / 'database.dump').write_bytes(b'corruption')
        with patch.object(restore.snapshot, 'ROOT_UID', os.getuid()), patch.object(restore, 'command') as fake:
            with self.assertRaisesRegex(RuntimeError, 'checksum'):
                restore.restore(path)
        fake.assert_not_called()

    def test_failed_restore_cleans_only_owned_container(self):
        path = self.snapshot()
        calls = []
        label = None
        def command(args, data=None, timeout=120):
            nonlocal label
            calls.append(args)
            if args[0] == 'run':
                self.assertIn('none', args)
                self.assertNotIn('-p', args)
                self.assertIn('--memory', args)
                label = args[args.index('--label') + 1].split('=', 1)[1]
                return 'owned-container-id'
            if 'SELECT json_agg(rolname)::text FROM pg_roles;' in args:
                return '["postgres"]'
            if any(arg.startswith('CREATE ROLE') for arg in args):
                self.assertIn(args[-1], ['CREATE ROLE "tandem_web" NOLOGIN;', 'CREATE ROLE "a""; DROP ROLE postgres; --" NOLOGIN;'])
            if 'pg_restore' in args:
                self.assertIn('--no-owner', args)
                self.assertIn('--no-privileges', args)
                raise RuntimeError('restore failed')
            if args[0] == 'inspect':
                return label
            return ''
        with patch.object(restore.snapshot, 'ROOT_UID', os.getuid()), patch.object(restore, 'command', command):
            with self.assertRaisesRegex(RuntimeError, 'restore failed'):
                restore.restore(path)
        self.assertEqual(calls[-1], ['rm', '-f', 'owned-container-id'])

    def test_run_timeout_cleans_container_created_before_acknowledgement(self):
        path = self.snapshot()
        calls = []
        name = label = None

        def command(args, data=None, timeout=120):
            nonlocal name, label
            calls.append(args)
            if args[0] == 'run':
                name = args[args.index('--name') + 1]
                label = args[args.index('--label') + 1].split('=', 1)[1]
                raise subprocess.TimeoutExpired('docker run', timeout)
            if args[0] == 'ps':
                self.assertIn('name=^/' + name + '$', args)
                self.assertIn('label=ethiccode.backup-drill=' + label, args)
                return name
            if args[0] == 'inspect':
                self.assertEqual(args[-1], name)
                return label
            return ''

        with patch.object(restore.snapshot, 'ROOT_UID', os.getuid()), patch.object(restore, 'command', command):
            with self.assertRaises(subprocess.TimeoutExpired):
                restore.restore(path)
        self.assertEqual(calls[-1], ['rm', '-f', name])


if __name__ == '__main__':
    unittest.main()
