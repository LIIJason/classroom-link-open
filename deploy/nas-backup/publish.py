#!/usr/bin/python3
"""Publish a read-only copy of the existing daily backup for the NAS account."""
import grp
import hashlib
import json
import os
import re
import shutil
import tempfile
from pathlib import Path

source = Path("/opt/classroom-platform/.data/backups/first")
target = Path("/var/lib/classroom-backup-ssh/export")
group = grp.getgrnam("classroom-backup").gr_gid
os.umask(0o077)

def publish():
    payload = (source / "latest.json").read_bytes()
    manifest = json.loads(payload)
    filename = manifest["filename"]
    if manifest.get("verified") is not True or not re.fullmatch(
        r"classroom-first-\d{4}-\d{2}-\d{2}T[\d-]+Z-[a-f0-9-]{36}\.sqlite", filename
    ):
        raise ValueError("Invalid daily backup")
    destination = target / filename.removesuffix(".sqlite")
    current = target / "current"
    if current.is_symlink() and current.readlink() == Path(destination.name):
        return
    if not destination.exists():
        staged = Path(tempfile.mkdtemp(prefix=".publish-", dir=target))
        try:
            database = staged / filename
            shutil.copyfile(source / filename, database)
            with database.open("rb") as handle:
                actual = hashlib.file_digest(handle, "sha256").hexdigest()
            if actual != manifest["sha256"] or database.stat().st_size != manifest["bytes"]:
                raise ValueError("Daily backup does not match manifest")
            (staged / "latest.json").write_bytes(payload)
            key = source / "email-verification.key"
            if key.is_file():
                shutil.copyfile(key, staged / "email-verification.key")
            for item in staged.iterdir():
                os.chown(item, 0, group)
                item.chmod(0o640)
            os.chown(staged, 0, group)
            staged.chmod(0o750)
            staged.rename(destination)
        finally:
            if staged.exists():
                shutil.rmtree(staged)
    pending = target / ".next"
    pending.unlink(missing_ok=True)
    pending.symlink_to(destination.name)
    pending.replace(current)
    # Keep one previous export so an ongoing fetch can finish during publication.
    old = sorted((item for item in target.iterdir() if not item.is_symlink() and item.is_dir()
                  and re.fullmatch(r"classroom-first-\d{4}-\d{2}-\d{2}T[\d-]+Z-[a-f0-9-]{36}", item.name)
                  and item != destination), reverse=True)
    for item in old[1:]:
        shutil.rmtree(item)

if __name__ == "__main__":
    publish()
