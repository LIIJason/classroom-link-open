import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { parseEnv } from 'node:util';

const environment = parseEnv(await readFile('.data/deploy/server.env', 'utf8'));
const origin = `https://${environment.DOMAIN}`;
let cookie, session, headers;
async function api(path, body, extra = {}) {
  const response = await fetch(origin + path, { method: 'POST', signal: AbortSignal.timeout(15000), headers: { 'Content-Type': 'application/json', 'X-Classroom-Request': '1', ...(cookie ? { Cookie: cookie } : {}), ...extra }, body: JSON.stringify(body) });
  const incoming = response.headers.get('set-cookie'); if (incoming) cookie = incoming.split(';')[0];
  const result = await response.json(); if (!response.ok) throw new Error(`HTTP${response.status}: ${result.message}`); return result;
}
const report = { startedAt: new Date().toISOString(), scope: 'Bounded random-byte HTTPS upload from current PC to owned server, sequential 8MiB requests; NOT ISP line speed or media capacity', samples: [] };
await mkdir('.data/qa', { recursive: true });
const reportPath = `.data/qa/paired-upload-${Date.now()}.json`;
try {
  await api('/api/login', { username: environment.ADMIN_USERNAME, password: environment.ADMIN_PASSWORD });
  try {
    const previous = JSON.parse(await readFile('.data/qa/paired-session.json', 'utf8'));
    if (previous.client) {
      const previousHeaders = { 'X-Capacity-Ticket': new URLSearchParams(previous.senderUrl.split('#')[1]).get('ticket'), 'X-Capacity-Client': previous.client };
      const response = await fetch(`${origin}/capacity-lab/api/rooms/${previous.id}/events`, { signal: AbortSignal.timeout(10000), headers: previousHeaders });
      const state = await response.json();
      if (response.ok && state.stopped) await api(`/capacity-lab/api/rooms/${previous.id}/release`, {}, previousHeaders);
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  session = await api('/capacity-lab/api/rooms', {});
  headers = { 'X-Capacity-Ticket': new URLSearchParams(session.senderUrl.split('#')[1]).get('ticket'), 'X-Capacity-Client': randomUUID() };
  await api(`/capacity-lab/api/rooms/${session.id}/join`, {}, headers);
  await api(`/capacity-lab/api/rooms/${session.id}/stop`, {}, headers);
  const data = randomBytes(8 * 1024 * 1024);
  for (let index = 0; index < 10; index++) {
    const start = performance.now();
    const response = await fetch(`${origin}/capacity-lab/api/rooms/${session.id}/upload`, { method: 'POST', signal: AbortSignal.timeout(65000), headers: { 'Content-Type': 'application/octet-stream', 'X-Classroom-Request': '1', ...headers }, body: data });
    const result = await response.json(); if (!response.ok) throw new Error(`上传返回${response.status}: ${result.message}`);
    const elapsedMs = performance.now() - start;
    const sample = { index: index + 1, bytes: result.bytes, elapsedMs, clientMbps: result.bytes * 8 / elapsedMs / 1000, receiveMs: result.receiveMs };
    report.samples.push(sample); console.log(JSON.stringify(sample));
  }
  const measured = report.samples.slice(2);
  report.payloadMbpsAfterWarmup = measured.reduce((sum, sample) => sum + sample.bytes, 0) * 8 / measured.reduce((sum, sample) => sum + sample.elapsedMs, 0) / 1000;
  console.log(JSON.stringify({ payloadMbpsAfterWarmup: report.payloadMbpsAfterWarmup, totalBytes: report.samples.reduce((sum, sample) => sum + sample.bytes, 0) }));
} catch (error) { report.failure = error.message; console.error(error.message); process.exitCode = 1; }
finally {
  if (session && headers) await api(`/capacity-lab/api/rooms/${session.id}/release`, {}, headers).catch(() => {});
  await writeFile(reportPath, JSON.stringify(report, null, 2)); console.log(`REPORT ${reportPath}`);
}
