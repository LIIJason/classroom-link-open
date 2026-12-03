#!/usr/bin/env bash
# Run from the deployed Compose directory. Uses synthetic packets only.
set -euo pipefail
protocol=${1:-tcp}
# UDP probe allocations can outlive the test process and accumulate across runs.
# Restrict this production-host harness to TCP client connections for cleanup.
if [ "$protocol" != tcp ]; then echo 'Use tcp: UDP test allocations can linger' >&2; exit 2; fi
output=".data/qa/native-relay-$(date -u +%Y%m%dT%H%M%SZ)-$protocol"
mkdir -p "$output"
echo "REPORT $output"
(
  while true; do
    date -u +%FT%TZ
    free -m | head -n 2
    ss -u -a -n | awk '$4 ~ /:49[0-9][0-9][0-9]$/ {n++} END {print "relay_sockets",n+0}'
    docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}'
    sleep 1
  done
) > "$output/resources.log" 2>&1 &
monitor=$!
trap 'kill "$monitor" 2>/dev/null || true; wait "$monitor" 2>/dev/null || true' EXIT
for clients in 20 100 200; do
  used=$(ss -u -a -n | awk '$4 ~ /:49[0-9][0-9][0-9]$/ {n++} END {print n+0}')
  if (( used + clients + 64 > 401 )); then
    echo "STOP: $used relay ports in use; reserving 64 ports for normal users" >&2
    exit 3
  fi
  echo "START clients=$clients protocol=$protocol $(date -u +%FT%TZ)"
  # Two clients per pair, each sends 1200 bytes every 5 ms in both directions.
  # 200 clients means 100 traffic pairs, approximately 384 Mbps nominal payload.
  # The tool also creates short-lived probe allocations during setup.
  # in aggregate. Traffic stays on this server; this is NOT a WAN capacity test.
  docker compose exec -T app node -e '
    const {createHmac}=require("node:crypto");
    const u=`${Math.floor(Date.now()/1000)+600}:capacity-native`;
    console.log(u);
    console.log(createHmac("sha1",process.env.TURN_SECRET).update(u).digest("base64"));
  ' </dev/null | timeout 90 docker compose exec -T turn sh -c '
    read -r u; read -r w
    transport=""
    [ "$2" = tcp ] && transport="-t"
    exec turnutils_uclient $transport -y -c --no-even-port -m "$1" -n 3000 -l 1200 -z 5 -u "$u" -w "$w" "$3"
  ' sh "$clients" "$protocol" 172.19.14.217 > "$output/clients-$clients.log" 2>&1
  tail -n 6 "$output/clients-$clients.log"
  sleep 2
done
