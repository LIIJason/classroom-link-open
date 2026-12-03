#!/usr/bin/env python3
"""Publish host counters without granting the application host process access."""
import json
import os
from pathlib import Path
import sys
import time

directory = Path(sys.argv[1])
directory.mkdir(parents=True, exist_ok=True)
while True:
    try:
        snapshot = {
            'createdAt': int(time.time() * 1000),
            'stat': Path('/proc/stat').read_text().splitlines()[0],
            'memory': '\n'.join(line for line in Path('/proc/meminfo').read_text().splitlines() if line.startswith('MemAvailable:')),
            'network': Path('/proc/net/dev').read_text(),
        }
        temporary = directory / 'snapshot.tmp'
        temporary.write_text(json.dumps(snapshot))
        temporary.chmod(0o644)
        os.replace(temporary, directory / 'snapshot.json')
    except OSError as error:
        print(f'host-metrics: {type(error).__name__}', flush=True)
    time.sleep(2)
