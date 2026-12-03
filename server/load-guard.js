import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';

// Sustained pressure trips quickly; recovery requires a full minute of headroom.
export function createLoadPolicy() {
  let level = 'normal', hot = 0, critical = 0, healthy = 0;
  return {
    update(sample) {
      const bad = !sample || ![sample.cpu, sample.memoryAvailable, sample.outboundMbps, sample.lagMs].every(Number.isFinite);
      const severe = bad || sample.cpu >= .95 || sample.memoryAvailable < 128 * 1024 ** 2 || sample.outboundMbps >= 170 || sample.lagMs >= 1000;
      const warm = severe || sample.cpu >= .8 || sample.memoryAvailable < 256 * 1024 ** 2 || sample.outboundMbps >= 130 || sample.lagMs >= 200;
      const cool = !bad && sample.cpu < .65 && sample.memoryAvailable > 384 * 1024 ** 2 && sample.outboundMbps < 100 && sample.lagMs < 100;
      hot = warm ? hot + 1 : 0;
      critical = severe ? critical + 1 : 0;
      healthy = cool ? healthy + 1 : 0;
      if (critical >= 2) level = 'critical';
      else if (hot >= 3 && level === 'normal') level = 'degraded';
      else if (healthy >= 12) { level = level === 'critical' ? 'degraded' : 'normal'; healthy = 0; }
      return { level, sample, telemetryHealthy: !bad };
    },
  };
}

export function createHostSampler(directory, networkInterface = 'eth0') {
  let previous;
  return async function sample(lagMs = 0) {
    const snapshot = JSON.parse(await readFile(`${directory}/snapshot.json`, 'utf8'));
    if (!Number.isFinite(snapshot.createdAt) || Date.now() - snapshot.createdAt > 15000 || snapshot.createdAt > Date.now() + 5000) throw new Error('Stale host metrics');
    const { stat, memory, network } = snapshot;
    const ticks = stat.match(/^cpu\s+(.+)$/m)?.[1].trim().split(/\s+/).slice(0, 8).map(Number);
    const available = Number(memory.match(/^MemAvailable:\s+(\d+)/m)?.[1]) * 1024;
    const row = network.split('\n').find(line => line.trim().startsWith(`${networkInterface}:`));
    const bytes = Number(row?.split(':')[1].trim().split(/\s+/)[8]);
    const now = performance.now();
    if (!ticks || ticks.length !== 8 || !Number.isFinite(bytes) || !Number.isFinite(available)) throw new Error('Invalid host metrics');
    const current = { total: ticks.reduce((a, b) => a + b, 0), idle: ticks[3] + ticks[4], bytes, now };
    const prior = previous; previous = current;
    if (!prior) return null;
    if (current.total <= prior.total || bytes < prior.bytes || now <= prior.now) throw new Error('Host counters reset');
    return { cpu: 1 - (current.idle - prior.idle) / (current.total - prior.total), memoryAvailable: available, outboundMbps: (bytes - prior.bytes) * 8 / (now - prior.now) / 1000, lagMs };
  };
}

export function startLoadGuard({ sample, onChange, intervalMs = 5000 }) {
  const policy = createLoadPolicy();
  let state = { level: 'normal', telemetryHealthy: false, sample: null }, busy = false, closed = false;
  let expected = performance.now() + intervalMs;
  async function tick() {
    const lag = Math.max(0, performance.now() - expected); expected = performance.now() + intervalMs;
    if (busy || closed) return;
    busy = true;
    try {
      let reading;
      try { reading = await sample(lag); } catch { reading = undefined; }
      if (closed || reading === null) return; // first sample establishes counter baseline
      const next = policy.update(reading);
      const changed = next.level !== state.level;
      state = { ...next, updatedAt: Date.now() };
      if (changed) onChange(state);
    } finally { busy = false; }
  }
  const timer = setInterval(tick, intervalMs); timer.unref();
  return { status: () => state, close() { closed = true; clearInterval(timer); } };
}
