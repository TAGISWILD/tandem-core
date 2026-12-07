#!/usr/bin/env python3
"""Private, atomic local logical snapshots; deliberately not a PITR implementation."""
import argparse
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import time
import uuid

ROOT_UID = 0
CONFIG = '/etc/tandem-backup/config.json'


def checked_path(path, private=False):
    path = Path(os.path.abspath(path))
    for item in [*reversed(path.parents), path]:
        if item.is_symlink():
            raise RuntimeError(f'symlink refused: {item}')
        if item.exists():
            info = item.stat()
            if info.st_uid not in {0, ROOT_UID} or info.st_mode & 0o022:
                raise RuntimeError(f'not root-controlled: {item}')
    if private and path.exists() and path.stat().st_mode & 0o077:
        raise RuntimeError(f'not private: {path}')
    return path


def config_read(path):
    path = checked_path(path, private=True)
    if not path.is_file():
        raise RuntimeError('config must be a regular private file')
    cfg = json.loads(path.read_text())
    required = {'container', 'compose_project', 'compose_service', 'database', 'user',
                'destination', 'minimum_free_bytes', 'retention_days', 'command_timeout_seconds'}
    if set(cfg) != required:
        raise RuntimeError('config fields differ from the supported fixed schema')
    for key in ('container', 'compose_project', 'compose_service', 'database', 'user'):
        if not isinstance(cfg[key], str) or not re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}', cfg[key]):
            raise RuntimeError('invalid fixed container/database identity')
    if cfg['container'] != 'tandem-postgres-1' or cfg['compose_project'] != 'tandem' or cfg['compose_service'] != 'postgres':
        raise RuntimeError('unexpected Tandem container identity')
    for key in ('minimum_free_bytes', 'retention_days', 'command_timeout_seconds'):
        if type(cfg[key]) is not int:
            raise RuntimeError(f'{key} must be an integer')
    if cfg['minimum_free_bytes'] < 256 * 1024 * 1024 or cfg['retention_days'] < 8 or not 30 <= cfg['command_timeout_seconds'] <= 3600:
        raise RuntimeError('unsafe disk, retention or timeout settings')
    return cfg


def docker(cfg, args, output=None):
    # Do not emit stderr: database/command failures can include deployment details.
    result = subprocess.run(['docker', *args], stdout=output or subprocess.PIPE,
                            stderr=subprocess.PIPE, timeout=cfg['command_timeout_seconds'], check=False)
    if result.returncode:
        raise RuntimeError(f'docker operation failed (exit {result.returncode}); no snapshot published')
    return result.stdout


def identity(cfg):
    raw = docker(cfg, ['inspect', '--format', '{{json .Config.Labels}}', cfg['container']])
    labels = json.loads(raw)
    if labels.get('com.docker.compose.project') != cfg['compose_project'] or labels.get('com.docker.compose.service') != cfg['compose_service']:
        raise RuntimeError('container labels do not match the configured Tandem database')


def capture(cfg, stage, filename, command):
    file = stage / filename
    fd = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'wb') as stream:
        docker(cfg, ['exec', cfg['container'], *command], stream)
        stream.flush()
        os.fsync(stream.fileno())
    if file.stat().st_size == 0:
        raise RuntimeError(f'empty {filename}; no snapshot published')


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_private(path, data):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'wb') as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())


def prune(root, retention_days):
    cutoff = time.time() - retention_days * 86400
    candidates = [p for p in root.iterdir() if re.fullmatch(r'\d{8}T\d{6}Z-[0-9a-f]{12}', p.name) and not p.is_symlink() and p.is_dir()]
    newest = max(candidates, key=lambda p: p.stat().st_mtime_ns, default=None)
    for entry in root.iterdir():
        if entry == newest:
            continue
        # Never follow a symlink, recursively delete an arbitrary tree, or remove latest.
        if not re.fullmatch(r'\d{8}T\d{6}Z-[0-9a-f]{12}', entry.name) or entry.is_symlink():
            continue
        info = entry.stat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != ROOT_UID or info.st_mode & 0o077 or info.st_mtime >= cutoff:
            continue
        children = list(entry.iterdir())
        if {p.name for p in children} != {'database.dump', 'globals.sql', 'metadata.json', 'SHA256SUMS'}:
            continue
        if any(p.is_symlink() or not p.is_file() or p.stat().st_uid != ROOT_UID or p.stat().st_nlink != 1 for p in children):
            continue
        for child in children:
            child.unlink()
        entry.rmdir()


def run(cfg):
    root = checked_path(cfg['destination'], private=True)
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    checked_path(root, private=True)
    if not root.is_dir():
        raise RuntimeError('destination is not a directory')
    lockfd = os.open(root / '.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(lockfd, 'w') as lock:
        info = os.fstat(lock.fileno())
        if info.st_uid != ROOT_UID or info.st_nlink != 1 or info.st_mode & 0o077:
            raise RuntimeError('unsafe lock file')
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError('another snapshot is running') from None
        identity(cfg)
        size = int(docker(cfg, ['exec', cfg['container'], 'psql', '-XAtw', '-U', cfg['user'], '-d', cfg['database'], '-c', 'SELECT pg_database_size(current_database());']).decode().strip())
        if size <= 0 or shutil.disk_usage(root).free < cfg['minimum_free_bytes'] + size * 3:
            raise RuntimeError('insufficient free disk space; no snapshot started')
        started = dt.datetime.now(dt.timezone.utc)
        name = started.strftime('%Y%m%dT%H%M%SZ') + '-' + uuid.uuid4().hex[:12]
        stage = root / ('.incomplete-' + name)
        stage.mkdir(mode=0o700)
        try:
            capture(cfg, stage, 'database.dump', ['pg_dump', '-Fc', '--no-password', '--lock-wait-timeout=10s', '-U', cfg['user'], '-d', cfg['database']])
            # Includes role password hashes; this artifact must remain private.
            capture(cfg, stage, 'globals.sql', ['pg_dumpall', '--globals-only', '--no-password', '--lock-wait-timeout=10s', '-U', cfg['user']])
            version = docker(cfg, ['exec', cfg['container'], 'psql', '-XAtw', '-U', cfg['user'], '-d', cfg['database'], '-c', 'SHOW server_version;']).decode().strip()
            roles = json.loads(docker(cfg, ['exec', cfg['container'], 'psql', '-XAtw', '-U', cfg['user'], '-d', cfg['database'], '-c', "SELECT coalesce(json_agg(rolname ORDER BY rolname), '[]'::json)::text FROM pg_roles;"]).decode())
            metadata = dict(role_names=roles, format=1, kind='logical-not-pitr', container=cfg['container'], database=cfg['database'], server_version=version,
                            started_at=started.isoformat(), completed_at=dt.datetime.now(dt.timezone.utc).isoformat())
            write_private(stage / 'metadata.json', (json.dumps(metadata, sort_keys=True) + '\n').encode())
            sums = ''.join(hashlib.sha256((stage / file).read_bytes()).hexdigest() + '  ' + file + '\n' for file in ('database.dump', 'globals.sql', 'metadata.json'))
            write_private(stage / 'SHA256SUMS', sums.encode())
            sync_directory(stage)
            stage.rename(root / name)
            sync_directory(root)
            # No success/latest pointer: a completed atomic directory is the receipt.
            print(json.dumps({'snapshot': name, 'kind': 'logical-not-pitr', 'completed_at': metadata['completed_at']}))
            prune(root, cfg['retention_days'])
        finally:
            if stage.exists():
                # Only paths created by this invocation; never follow replacement symlinks.
                for child in stage.iterdir():
                    if child.is_file() and not child.is_symlink():
                        child.unlink()
                stage.rmdir()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', default=CONFIG)
    args = parser.parse_args()
    if os.geteuid() != ROOT_UID:
        raise RuntimeError('must run as root')
    os.umask(0o077)
    run(config_read(args.config))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired) as error:
        print(f'tandem-snapshot: {type(error).__name__}: {error}', file=sys.stderr)
        sys.exit(1)
