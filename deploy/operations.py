#!/usr/bin/env python3
"""Independent host watchdog. No classroom content or credentials enter public status."""
import datetime as dt
import json
import os
from pathlib import Path
import shutil
import smtplib
import ssl
import subprocess
import sys
import time
import urllib.request
from email.message import EmailMessage

ROOT = Path('/opt/classroom-platform')
ZONE = dt.timezone(dt.timedelta(hours=8))


def atomic_json(path, value, mode=0o600):
    temporary = path.with_suffix('.pending')
    temporary.write_text(json.dumps(value, ensure_ascii=False))
    temporary.chmod(mode)
    os.replace(temporary, path)


def send_mail(config, subject, body):
    message = EmailMessage()
    message['From'] = config['username']
    message['To'] = config['recipient']
    message['Subject'] = subject
    message.set_content(body)
    with smtplib.SMTP_SSL(config['host'], config.get('port', 465), context=ssl.create_default_context(), timeout=15) as smtp:
        smtp.login(config['username'], config['password'])
        smtp.send_message(message)


class Incidents:
    def __init__(self, saved=None):
        self.entries = saved or {}

    def update(self, problems, now, notify):
        for key in set(self.entries) | set(problems):
            entry = self.entries.setdefault(key, {'bad': 0, 'good': 0, 'active': False, 'lastSent': 0, 'lastAttempt': 0})
            bad = key in problems
            entry['bad'] = entry['bad'] + 1 if bad else 0
            entry['good'] = 0 if bad else entry['good'] + 1
            if entry['bad'] >= 3:
                entry['active'] = True
            recovery = entry['active'] and entry['good'] >= 3
            due = entry['active'] and bad and (not entry['lastSent'] or now - entry['lastSent'] >= 1800)
            if (due or (recovery and entry['lastSent'])) and now - entry['lastAttempt'] >= 300:
                entry['lastAttempt'] = now
                if notify(('已恢复：' if recovery else '故障告警：') + key):
                    entry['lastSent'] = now
                    if recovery:
                        entry['lastSent'] = 0
                        entry['active'] = False
            if recovery and not entry['lastSent']:
                entry['active'] = False
        return [key for key, entry in self.entries.items() if entry['active']]


def command(arguments, timeout=20):
    return subprocess.run(arguments, cwd=ROOT, check=True, capture_output=True, text=True, timeout=timeout).stdout


def inspect_services():
    raw = command(['docker', 'compose', 'ps', '--all', '--format', 'json'])
    rows = json.loads(raw) if raw.lstrip().startswith('[') else [json.loads(line) for line in raw.splitlines() if line.strip()]
    return all(any(row.get('Service') == service and row.get('State') == 'running' and row.get('Health', '') in ('', 'healthy') for row in rows) for service in ('app', 'web', 'turn'))


def read_json(path, default):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return default


def main():
    private = ROOT / '.data/operations'
    private.mkdir(parents=True, exist_ok=True, mode=0o700)
    public = ROOT / '.data/host-metrics'
    public.mkdir(parents=True, exist_ok=True)
    saved = read_json(private / 'state.json', {})
    incidents = Incidents(saved.get('incidents'))
    last_backup_attempt = saved.get('lastBackupAttempt', 0)
    last_backup_failed = saved.get('lastBackupFailed', False)
    mail = saved.get('mail', {'configured': False, 'lastSuccessAt': None, 'failed': False})
    previous = None
    while True:
        now = time.time()
        config = read_json(Path('/etc/classroom-platform/alerts.json'), {})
        mail['configured'] = all(config.get(key) for key in ('host', 'username', 'password', 'recipient'))
        tested = read_json(private / 'email-test.json', {}).get('sentAt', 0)
        if tested > (mail.get('lastSuccessAt') or 0):
            mail['lastSuccessAt'] = tested
            mail['failed'] = False
        problems = []
        try:
            origin = json.loads((private / 'settings.json').read_text())['origin']
            with urllib.request.urlopen(origin + '/api/health', timeout=8) as response:
                if response.status != 200 or json.load(response).get('ok') is not True:
                    problems.append('网站健康检查失败')
        except Exception:
            problems.append('网站健康检查失败')
        try:
            if not inspect_services():
                problems.append('平台或中继服务异常')
        except Exception:
            problems.append('平台或中继服务异常')
        disk = shutil.disk_usage(ROOT)
        if disk.free < max(2 * 1024 ** 3, disk.total * .1):
            problems.append('服务器磁盘空间不足')
        snapshot = read_json(public / 'snapshot.json', {})
        if now * 1000 - snapshot.get('createdAt', 0) > 15000:
            problems.append('宿主负载采集异常')
        else:
            try:
                ticks = [int(value) for value in snapshot['stat'].split()[1:9]]
                interface = json.loads((private / 'settings.json').read_text()).get('interface', 'eth0')
                transmitted = int(next(line for line in snapshot['network'].splitlines() if line.strip().startswith(interface + ':')).split(':')[1].split()[8])
                current = (sum(ticks), ticks[3] + ticks[4], transmitted, now)
                if previous and current[0] > previous[0] and current[2] >= previous[2]:
                    cpu = 1 - (current[1] - previous[1]) / (current[0] - previous[0])
                    mbps = (current[2] - previous[2]) * 8 / (now - previous[3]) / 1_000_000
                    if cpu >= .85 or mbps >= 130:
                        problems.append('服务器持续高负载')
                previous = current
                available = int(snapshot['memory'].split()[1]) * 1024
                if available < 256 * 1024 ** 2:
                    problems.append('服务器可用内存不足')
            except (ValueError, KeyError, StopIteration, IndexError):
                problems.append('宿主负载采集异常')
        latest = read_json(ROOT / '.data/backups/first/latest.json', {})
        latest_at = latest.get('createdAt', 0) / 1000
        local = dt.datetime.fromtimestamp(now, ZONE)
        same_day = latest_at and dt.datetime.fromtimestamp(latest_at, ZONE).date() == local.date()
        due = not latest_at or (not same_day and local.hour >= 3) or now - latest_at > 30 * 3600
        if due and now - last_backup_attempt >= 1800:
            last_backup_attempt = now
            try:
                output = command(['docker', 'compose', 'exec', '-T', 'app', 'timeout', '120', 'node', 'server/backup.js', '/app/.data/first/classroom.sqlite', '/app/backups/first'], timeout=140)
                latest = json.loads(output)
                latest_at = latest['createdAt'] / 1000
                last_backup_failed = not latest.get('verified')
            except Exception:
                last_backup_failed = True
        if last_backup_failed or not latest_at or now - latest_at > 30 * 3600:
            problems.append('数据库自动备份失败或过期')

        def notify(text):
            if not mail['configured']:
                return False
            try:
                send_mail(config, '教室连接 · ' + text, text + '\n时间：' + dt.datetime.now(ZONE).isoformat() + '\n请登录平台管理员后台检查服务器保护与备份状态。')
                mail['lastSuccessAt'] = int(time.time() * 1000)
                mail['failed'] = False
                return True
            except Exception:
                mail['failed'] = True
                return False

        alerts = incidents.update(problems, now, notify)
        if mail.get('failed'):
            alerts.append('告警邮件发送失败，请检查SMTP配置或网络')
        state = {'updatedAt': int(time.time() * 1000), 'alerts': alerts, 'backup': {'createdAt': latest.get('createdAt'), 'verified': latest.get('verified', False), 'bytes': latest.get('bytes'), 'retention': 14, 'failed': last_backup_failed}, 'mail': mail, 'diskFreeBytes': disk.free}
        atomic_json(public / 'operations.json', state, 0o644)
        atomic_json(private / 'state.json', {'incidents': incidents.entries, 'lastBackupAttempt': last_backup_attempt, 'lastBackupFailed': last_backup_failed, 'mail': mail})
        time.sleep(30)


if __name__ == '__main__':
    if '--test-email' in sys.argv:
        send_mail(json.loads(Path('/etc/classroom-platform/alerts.json').read_text()), '教室连接 · 告警邮件测试', '这是一封配置验证邮件。收到后说明服务器能够向你的邮箱发送故障提醒。')
        atomic_json(ROOT / '.data/operations/email-test.json', {'sentAt': int(time.time() * 1000)})
        print('TEST_EMAIL_SENT')
    else:
        main()
