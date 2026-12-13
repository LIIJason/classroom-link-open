#!/usr/bin/python3
"""Read only the current verified database backup."""
import json
import os
import re
import sys
import tarfile
from pathlib import Path

published = Path("/var/lib/classroom-backup-ssh/export")
directory = (published / "current").resolve(strict=True)
if directory.parent != published:
    raise SystemExit("Backup directory invalid")
snapshot = (directory / "latest.json").read_bytes()
manifest = json.loads(snapshot)
filename = manifest["filename"]
if manifest.get("verified") is not True or not re.fullmatch(
    r"classroom-first-\d{4}-\d{2}-\d{2}T[\d-]+Z-[a-f0-9-]{36}\.sqlite", filename
):
    raise SystemExit("Backup manifest invalid")
digest = manifest["sha256"]
if not re.fullmatch(r"[0-9a-f]{64}", digest):
    raise SystemExit("Backup digest invalid")
operation = os.environ.get("SSH_ORIGINAL_COMMAND", "")
if operation == "manifest":
    sys.stdout.buffer.write(snapshot)
elif operation == "download " + digest:
    import io
    with (directory / filename).open("rb") as database:
        with tarfile.open(fileobj=sys.stdout.buffer, mode="w|") as archive:
            for name, contents in [("latest.json", snapshot), ("email-verification.key", (
                (directory / "email-verification.key").read_bytes() if (directory / "email-verification.key").is_file() else b""
            ))]:
                if name == "email-verification.key" and not contents:
                    continue
                entry = tarfile.TarInfo(name)
                entry.size = len(contents)
                entry.mode = 0o600
                archive.addfile(entry, io.BytesIO(contents))
            entry = tarfile.TarInfo(filename)
            entry.size = os.fstat(database.fileno()).st_size
            entry.mode = 0o600
            archive.addfile(entry, database)
else:
    raise SystemExit("Operation unavailable")
