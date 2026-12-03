import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLoadPolicy, createHostSampler } from '../server/load-guard.js';

const healthy = { cpu: .2, memoryAvailable: 600 * 1024 ** 2, outboundMbps: 20, lagMs: 0 };
test('保护需持续压力触发；严重暂停、分级恢复、异常监测进入保护', () => {
  const policy = createLoadPolicy();
  assert.equal(policy.update({ ...healthy, outboundMbps: 140 }).level, 'normal');
  policy.update(healthy);
  for (let i = 0; i < 3; i++) policy.update({ ...healthy, outboundMbps: 140 });
  assert.equal(policy.update(healthy).level, 'degraded');
  policy.update({ ...healthy, cpu: .99 });
  assert.equal(policy.update({ ...healthy, cpu: .99 }).level, 'critical');
  for (let i = 0; i < 11; i++) assert.equal(policy.update(healthy).level, 'critical');
  assert.equal(policy.update(healthy).level, 'degraded');
  for (let i = 0; i < 11; i++) policy.update(healthy);
  assert.equal(policy.update(healthy).level, 'normal');
  policy.update(undefined);
  const state = policy.update(undefined);
  assert.equal(state.level, 'critical');
  assert.equal(state.telemetryHealthy, false);
});

test('宿主指标读取发送字节而非接收字节，重置计数不当作低负载', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'classroom-guard-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  async function metrics(cpu, tx) {
    await writeFile(join(directory, 'snapshot.json'), JSON.stringify({ createdAt: Date.now(), stat: `cpu ${cpu} 0 0 100 0 0 0 0\n`, memory: 'MemAvailable: 600000 kB\n', network: ` eth0: 999999 0 0 0 0 0 0 0 ${tx} 0 0 0 0 0 0 0\n` }));
  }
  await metrics(100, 100);
  const sample = createHostSampler(directory);
  assert.equal(await sample(), null);
  await metrics(200, 100);
  const state = await sample(5);
  assert.equal(state.cpu, 1);
  assert.equal(state.outboundMbps, 0);
  assert.equal(state.memoryAvailable, 600000 * 1024);
  await metrics(300, 0);
  await assert.rejects(sample(), /reset/);
  await writeFile(join(directory, 'snapshot.json'), JSON.stringify({ createdAt: Date.now() - 20000 }));
  await assert.rejects(sample(), /Stale/);
});
