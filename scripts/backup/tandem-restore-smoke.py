#!/usr/bin/env python3
"""Restore one private logical snapshot into an isolated, disposable PostgreSQL 16."""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import uuid

spec = importlib.util.spec_from_file_location('snapshot', Path(__file__).with_name('tandem-snapshot.py'))
snapshot = importlib.util.module_from_spec(spec)
spec.loader.exec_module(snapshot)


def command(args, data=None, timeout=120):
    result = subprocess.run(['docker', *args], input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    if result.returncode:
        raise RuntimeError(f'isolated Docker operation failed (exit {result.returncode})')
    return result.stdout.decode().strip()


def restore(path):
    if os.geteuid() != snapshot.ROOT_UID:
        raise RuntimeError('must run as root')
    path = snapshot.checked_path(path, private=True)
    if not path.is_dir():
        raise RuntimeError('snapshot must be a directory')
    files = ('database.dump', 'globals.sql', 'metadata.json', 'SHA256SUMS')
    if {p.name for p in path.iterdir()} != set(files):
        raise RuntimeError('unexpected snapshot contents')
    for name in files:
        file = snapshot.checked_path(path / name, private=True)
        if not file.is_file() or file.stat().st_nlink != 1:
            raise RuntimeError('unsafe artifact')
    expected = ''.join(hashlib.sha256((path / name).read_bytes()).hexdigest() + '  ' + name + '\n' for name in files[:3])
    if (path / 'SHA256SUMS').read_text() != expected:
        raise RuntimeError('snapshot checksum mismatch')
    metadata = json.loads((path / 'metadata.json').read_text())
    if metadata.get('kind') != 'logical-not-pitr' or not metadata.get('server_version', '').startswith('16.'):
        raise RuntimeError('this drill supports PostgreSQL 16 logical snapshots only')
    label = uuid.uuid4().hex
    name = 'tandem-restore-drill-' + label
    container = None
    started = time.monotonic()
    try:
        container = command(['run', '-d', '--name', name, '--label', 'ethiccode.backup-drill=' + label,
                             '--network', 'none', '--memory', '1g', '--cpus', '1', '--pids-limit', '256',
                             '--read-only', '--tmpfs', '/tmp:rw,nosuid,noexec,size=64m',
                             '--tmpfs', '/var/run/postgresql:rw,nosuid,noexec,size=16m',
                             '--tmpfs', '/var/lib/postgresql/data:rw,nosuid,noexec,size=512m',
                             '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '-e', 'POSTGRES_DB=restore', 'postgres:16-alpine'])
        for _ in range(60):
            try:
                command(['exec', container, 'pg_isready', '-U', 'postgres', '-d', 'restore'], timeout=5)
                break
            except RuntimeError:
                time.sleep(1)
        else:
            raise RuntimeError('isolated restore database did not become ready')
        roles = metadata.get('role_names')
        if not isinstance(roles, list) or len(roles) > 4096 or any(not isinstance(r, str) or not r or '\x00' in r or len(r.encode()) > 63 for r in roles):
            raise RuntimeError('invalid source role inventory')
        existing = json.loads(command(['exec', container, 'psql', '-XAtw', '-U', 'postgres', '-d', 'restore', '-c',
                                       'SELECT json_agg(rolname)::text FROM pg_roles;']))
        for role in roles:
            if role not in existing:
                # A single SQL identifier, never a literal or executable statement.
                identifier = '"' + role.replace('"', '""') + '"'
                command(['exec', container, 'psql', '-XAtw', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'restore', '-c',
                         'CREATE ROLE ' + identifier + ' NOLOGIN;'])
        command(['exec', '-i', container, 'pg_restore', '--exit-on-error', '--no-owner', '--no-privileges',
                 '--no-password', '-U', 'postgres', '-d', 'restore'], data=(path / 'database.dump').read_bytes(), timeout=600)
        counts = command(['exec', container, 'psql', '-XAtw', '-U', 'postgres', '-d', 'restore', '-c',
                          "SELECT current_database(), count(*) FILTER (WHERE relkind='r'), count(*) FILTER (WHERE relkind='S') FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%';"])
        print(json.dumps({'snapshot': path.name, 'restored_counts_database_tables_sequences': counts,
                          'seconds': round(time.monotonic() - started, 3), 'scope': 'logical-smoke-not-pitr-or-revocation-proof'}))
    finally:
        if not container:
            # Docker may create the container before its client loses the reply.
            # Recover only this invocation's unique name AND ownership label.
            container = command(['ps', '-aq', '--filter', 'name=^/' + name + '$',
                                 '--filter', 'label=ethiccode.backup-drill=' + label])
        if container:
            observed = command(['inspect', '--format', '{{index .Config.Labels "ethiccode.backup-drill"}}', container])
            if observed != label:
                raise RuntimeError('refusing cleanup: drill ownership label differs')
            command(['rm', '-f', container])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('snapshot')
    args = parser.parse_args()
    try:
        restore(args.snapshot)
    except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired) as error:
        print(f'tandem-restore-smoke: {type(error).__name__}: {error}', file=sys.stderr)
        sys.exit(1)
