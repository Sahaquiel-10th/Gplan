#!/usr/bin/env python3
"""Build a deterministic, credential-free runtime from the reviewed Darwin arm64 tree."""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import zipfile

name = 'Xiaoxiang-Runtime-darwin-arm64.zip'
entrypoints = {'node', 'bin/codex', 'bin/codex-code-mode-host', 'codex-path/rg',
               'codex-resources/voice/bin/codex-voice-host'}
required = entrypoints | {'CODEX-LICENSE', 'NODE-LICENSE', 'CODEX-NOTICE', 'codex-package.json'}
resources = re.compile(r'codex-resources/voice/(?:NOTICE\.md|(?:sources|manifest|runtime)\.json|licenses/[a-zA-Z0-9_.-]+\.(?:txt|md)|(?:lib|plugins)/lib[a-zA-Z0-9_.-]+\.dylib)')


def verify_binary(path, key):
    team = 'HX7739G8FX' if key == 'node' else '2DC432GLL2'
    requirement = ('anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists '
                   'and certificate leaf[field.1.2.840.113635.100.6.1.13] exists '
                   f'and certificate leaf[subject.OU] = "{team}"')
    subprocess.run(['/usr/bin/codesign', '--verify', '--strict', '-R=' + requirement, str(path)], check=True)
    subprocess.run(['/usr/bin/lipo', '-verify_arch', 'arm64', str(path)], check=True)


def build(root, target):
    if root.is_symlink() or not root.is_dir() or target.name != name:
        raise SystemExit('Pass the runtime directory and the exact release filename')
    files = {}
    for path in root.rglob('*'):
        key = path.relative_to(root).as_posix()
        if not path.is_symlink() and path.is_dir():
            continue
        if path.is_symlink() or not path.is_file() or (key not in required and not resources.fullmatch(key)):
            raise SystemExit(f'Unexpected runtime member: {key}')
        files[key] = path
    if not required <= set(files):
        raise SystemExit('Incomplete runtime layout')
    package = json.loads(files['codex-package.json'].read_text())
    if package['target'] != 'aarch64-apple-darwin' or package['version'] != '0.179.0':
        raise SystemExit('Unexpected Codex build')
    digest = hashlib.sha256()
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        archive = Path(tmp) / name
        with zipfile.ZipFile(archive, 'w', compression=zipfile.ZIP_DEFLATED) as zipped:
            for key, path in sorted(files.items()):
                is_binary = key in entrypoints or key.endswith('.dylib')
                if is_binary:
                    verify_binary(path, key)
                info = zipfile.ZipInfo('runtime/' + key, date_time=(2026, 1, 1, 0, 0, 0))
                info.create_system = 3
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = (stat.S_IFREG | (0o700 if is_binary else 0o600)) << 16
                file_hash = hashlib.sha256()
                with path.open('rb') as source, zipped.open(info, 'w') as out:
                    for block in iter(lambda: source.read(1024 * 1024), b''):
                        file_hash.update(block)
                        out.write(block)
                digest.update(key.encode('ascii') + b'\0' + file_hash.digest())
        os.replace(archive, target)
    print('bytes', target.stat().st_size)
    print('sha256', hashlib.sha256(target.read_bytes()).hexdigest())
    print('tree', digest.hexdigest())
    print('files', len(files))


if __name__ == '__main__':
    if len(sys.argv) != 3:
        raise SystemExit('Usage: python3 pack-runtime.py RUNTIME_DIRECTORY ' + name)
    build(Path(sys.argv[1]), Path(sys.argv[2]))
