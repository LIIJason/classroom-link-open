set -eu
if [ "$#" -ne 1 ]; then
  printf 'Usage: sh install-cloud.sh <archive-sha256> < bundle.tar\n' >&2
  exit 2
fi
case "$1" in
  *[!0-9a-fA-F]*) printf 'Invalid archive SHA-256\n' >&2; exit 2 ;;
esac
if [ "${#1}" -ne 64 ]; then
  printf 'Invalid archive SHA-256\n' >&2
  exit 2
fi
expected_sha256=$(printf '%s' "$1" | tr 'A-F' 'a-f')
umask 077
tmp=$(mktemp -d)
trap 'rm -f "$tmp/bundle" "$tmp/export.py" "$tmp/backup.key.pub" "$tmp/publish.py" "$tmp/classroom-backup-export.service" "$tmp/classroom-backup-export.timer"; rmdir "$tmp"' EXIT
cat > "$tmp/bundle"
printf '%s  %s\n' "$expected_sha256" "$tmp/bundle" | sha256sum -c -
tar -xf "$tmp/bundle" -C "$tmp" -- export.py publish.py classroom-backup-export.service classroom-backup-export.timer backup.key.pub
name=classroom-backup
homedir=/var/lib/classroom-backup-ssh
keyfile=$homedir/.ssh/authorized_keys
key=$(awk 'NR==1 && $1=="ssh-ed25519" && $2~/^[a-zA-Z0-9+\/=]+$/ {print $1,$2}' "$tmp/backup.key.pub")
test -n "$key"
line="restrict,command=\"/usr/local/sbin/classroom-backup-export\" $key classroom-nas"
if getent passwd "$name" >/dev/null; then
  test "$(getent passwd "$name" | cut -d: -f6)" = "$homedir"
  test "$(cat "$keyfile")" = "$line"
else
  test ! -e "$homedir"
  test ! -e /usr/local/sbin/classroom-backup-export
  test ! -e /usr/local/sbin/classroom-backup-publish
  test ! -e /etc/systemd/system/classroom-backup-export.timer
  useradd --system --user-group --home-dir "$homedir" --shell /bin/sh "$name"
  install -d -m 755 -o root -g root "$homedir" "$homedir/.ssh"
  printf '%s\n' "$line" > "$keyfile"
  chmod 644 "$keyfile"
fi

install -d -m 750 -o root -g "$name" "$homedir/export"
install -m 0755 -o root -g root "$tmp/export.py" /usr/local/sbin/classroom-backup-export
install -m 0700 -o root -g root "$tmp/publish.py" /usr/local/sbin/classroom-backup-publish
install -m 0644 "$tmp/classroom-backup-export.service" "$tmp/classroom-backup-export.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl start classroom-backup-export.service
runuser -u "$name" -- env SSH_ORIGINAL_COMMAND=manifest /usr/local/sbin/classroom-backup-export | python3 -c 'import json,sys; assert json.load(sys.stdin)["verified"] is True; print("BACKUP_EXPORT_READY")'
systemctl enable --now classroom-backup-export.timer
