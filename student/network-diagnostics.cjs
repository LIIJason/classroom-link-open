const { execFile } = require('node:child_process');
const { createConnection } = require('node:net');
const { networkInterfaces } = require('node:os');
const path = require('node:path');

const PUBLIC_IPV6_TARGETS = ['2400:3200::1', '2606:4700:4700::1111'];
const MIN_INTERVAL_MS = 30_000;
const RECHECK_MS = 5 * 60_000;

function checkTcp(host) {
  return new Promise(resolve => {
    const socket = createConnection({ host, family: 6, port: 443, timeout: 3000 });
    function finish(result) {
      socket.destroy();
      resolve(result);
    }
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

// Return only whether all interfaces with a public IPv6 address ignore defaults.
// The netsh fallback also works on Windows where the NetTCPIP CIM query is restricted.
const ROUTE_CHECK = String.raw`
$adapters = @([Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | Where-Object {
  $_.OperationalStatus -eq 'Up' -and @($_.GetIPProperties().UnicastAddresses | Where-Object {
    $_.Address.AddressFamily -eq 'InterNetworkV6' -and (($_.Address.GetAddressBytes()[0] -band 224) -eq 32)
  }).Count -gt 0
})
if (-not $adapters.Count) { return }
foreach ($adapter in $adapters) {
  $index = $adapter.GetIPProperties().GetIPv6Properties().Index
  try {
    $setting = (Get-NetIPInterface -InterfaceIndex $index -AddressFamily IPv6 -PolicyStore ActiveStore -ErrorAction Stop).IgnoreDefaultRoutes
    if ([string]$setting -ne 'Enabled') { return }
  } catch {
    $lines = & "$env:SystemRoot\System32\netsh.exe" interface ipv6 show interface "$index"
    if (-not ($lines -match '^\s*(?:Ignore Default Routes|忽略默认路由)\s*[:：]\s*(?:enabled|已启用|启用)\s*$')) { return }
  }
}
'ignored'
`;

function windowsIgnoresDefaultRoutes() {
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = Buffer.from(ROUTE_CHECK, 'utf16le').toString('base64');
  return new Promise(resolve => {
    execFile(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', command],
      { windowsHide: true, timeout: 5000, maxBuffer: 8192 }, (error, stdout) => {
        resolve(!error && stdout.trim() === 'ignored');
      });
  });
}

function createNetworkDiagnostics({
  interfaces = networkInterfaces, probe = checkTcp, ignoresDefaultRoutes = windowsIgnoresDefaultRoutes,
  platform = process.platform, now = Date.now,
} = {}) {
  let observedKey, checkedKey, checkedAt, pending, report;
  return {
    refresh() {
      const entries = Object.entries(interfaces()).flatMap(([name, addresses]) =>
        addresses.filter(address => !address.internal).map(address => [name, address.family, address.address]));
      const key = JSON.stringify(entries.map(entry => JSON.stringify(entry)).sort());
      if (key !== observedKey) report = undefined;
      observedKey = key;
      const time = now();
      if (pending || (checkedAt !== undefined && time - checkedAt < (key === checkedKey && report ? RECHECK_MS : MIN_INTERVAL_MS))) return pending;
      checkedAt = time;
      checkedKey = key;
      pending = (async () => {
        if (!entries.some(([, family, address]) => family === 'IPv6' && /^[23]/i.test(address))) return 'no-global-address';
        const reachable = await Promise.all(PUBLIC_IPV6_TARGETS.map(host => probe(host)));
        if (reachable.some(Boolean)) return 'reachable';
        if (platform === 'win32' && await ignoresDefaultRoutes()) return 'default-route-ignored';
        return 'unreachable';
      })().then(ipv6 => {
        if (observedKey === key) report = { ipv6, checkedAt: now() };
      }).catch(() => {
        if (observedKey === key) report = { ipv6: 'unknown', checkedAt: now() };
      }).finally(() => { pending = undefined; });
      return pending;
    },
    snapshot() { return report; },
  };
}

module.exports = { createNetworkDiagnostics };
