"""Send one account message using the server's existing SMTP settings."""
import json
import sys
from pathlib import Path

from operations import send_mail


def main():
    config = json.loads(Path(sys.argv[1]).read_text())
    message = json.load(sys.stdin)
    config['recipient'] = message['recipient']
    send_mail(config, message['subject'], message['body'])


if __name__ == '__main__':
    try:
        main()
    except Exception:
        sys.exit(1)
