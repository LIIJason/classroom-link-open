import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { createNetworkDiagnostics } = createRequire(import.meta.url)('../student/network-diagnostics.cjs');
const adapter = address => ({ WiFi: [{ address, family: 'IPv6', internal: false }] });

test('网络自检区分公网通过、忽略默认路由和测试地址不可达', async () => {
  for (const [connected, ignored, expected] of [
    [true, true, 'reachable'],
    [false, true, 'default-route-ignored'],
    [false, false, 'unreachable'],
  ]) {
    let routeChecks = 0;
    const diagnostics = createNetworkDiagnostics({
      interfaces: () => adapter('2001:db8::1'), probe: async () => connected, platform: 'win32', now: () => 1000,
      ignoresDefaultRoutes: async () => { routeChecks++; return ignored; },
    });
    await diagnostics.refresh();
    assert.deepEqual(diagnostics.snapshot(), { ipv6: expected, checkedAt: 1000 });
    assert.equal(routeChecks, connected ? 0 : 1);
  }
});

test('网络变化触发限频复测，链路本地地址不触发公网探测', async () => {
  let address = 'fe80::1', time = 1000, calls = 0;
  const diagnostics = createNetworkDiagnostics({
    interfaces: () => adapter(address), probe: async () => { calls++; return true; }, now: () => time,
  });
  await diagnostics.refresh();
  assert.equal(diagnostics.snapshot().ipv6, 'no-global-address');
  address = '2001:db8::1';
  time += 1000;
  await diagnostics.refresh();
  assert.equal(diagnostics.snapshot(), undefined);
  assert.equal(calls, 0);
  time += 29_000;
  await diagnostics.refresh();
  await diagnostics.refresh();
  assert.equal(diagnostics.snapshot().ipv6, 'reachable');
  assert.equal(calls, 2);
  time += 300_000;
  await diagnostics.refresh();
  assert.equal(calls, 4);
});
