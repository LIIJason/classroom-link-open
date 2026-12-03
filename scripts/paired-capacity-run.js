import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { chromium } from 'playwright';

const environment = parseEnv(await readFile('.data/deploy/server.env', 'utf8'));
const origin = `https://${environment.DOMAIN}`;
let cookie;
const sessionPath = '.data/qa/paired-session.json';
const reportPath = `.data/qa/paired-run-${Date.now()}.json`;
const smoke = process.argv.includes('--smoke');
const diagnose = process.argv.includes('--diagnose');
const stability = process.argv.includes('--stability');
const plans = smoke ? (process.argv.includes('--paths') ? [
  { label: 'smoke-UDP', count: 1, policy: 'relay', transport: 'udp', duration: 30 },
  { label: 'smoke-TCP', count: 1, policy: 'relay', transport: 'tcp', duration: 30 },
] : [{ label: 'smoke', count: 1, policy: 'relay', transport: 'both', duration: 30 }])
  : stability ? [{ label: 'relay-10-stability', count: 10, policy: 'relay', transport: 'udp', duration: 300 }]
  : diagnose ? [
    { label: 'LAN-auto', count: 25, policy: 'all', transport: 'both', duration: 60 },
    { label: 'relay-UDP', count: 25, policy: 'relay', transport: 'udp', duration: 60 },
    { label: 'relay-TCP', count: 25, policy: 'relay', transport: 'tcp', duration: 60 },
    { label: 'relay-UDP-repeat', count: 25, policy: 'relay', transport: 'udp', duration: 60 },
  ] : [10, 25, 50].map(count => ({ label: `relay-${count}`, count, policy: 'relay', transport: 'both', duration: 60 }));
async function http(path, body, headers = {}) {
  const response = await fetch(origin + path, { method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(15000), headers: { 'Content-Type': 'application/json', 'X-Classroom-Request': '1', ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const incoming = response.headers.get('set-cookie'); if (incoming) cookie = incoming.split(';')[0];
  const result = await response.json();
  if (!response.ok) throw new Error(`请求返回${response.status}：${result.message ?? ''}`);
  return result;
}
await mkdir('.data/qa', { recursive: true });
await http('/api/login', { username: environment.ADMIN_USERNAME, password: environment.ADMIN_PASSWORD });
// Only release a stopped session created by this same local runner.
try {
  const previous = JSON.parse(await readFile(sessionPath, 'utf8'));
  if (previous.client) {
    const token = new URLSearchParams(previous.senderUrl.split('#')[1]).get('ticket');
    const headers = { 'X-Capacity-Ticket': token, 'X-Capacity-Client': previous.client };
    const state = await http(`/capacity-lab/api/rooms/${previous.id}/events`, undefined, headers).catch(() => null);
    if (state?.stopped) await http(`/capacity-lab/api/rooms/${previous.id}/release`, {}, headers);
  }
} catch (error) { if (error.code !== 'ENOENT') throw error; }
const session = await http('/capacity-lab/api/rooms', {});
await writeFile(sessionPath, JSON.stringify(session, null, 2), { mode: 0o600 });
const report = { startedAt: new Date().toISOString(), scope: 'Paired synthetic video/audio, one sender browser and one receiver browser; no classroom capture', phases: [], snapshots: [] };
report.diagnosticComparison = diagnose;
report.stabilityRun = stability;
if (smoke) report.scope = 'Deployment smoke: two browser contexts on the same computer over forced public TURN; NOT a two-machine capacity result';
const browser = await chromium.launch({ channel: 'msedge', headless: true });
let page, monitor;
try {
  page = await browser.newPage();
  await page.goto(origin + session.senderUrl);
  await page.locator('#join').click();
  await page.waitForFunction(() => window.capacityLabState.joined);
  session.client = await page.evaluate(() => sessionStorage.getItem(`capacity-client-${new URLSearchParams(location.hash.slice(1)).get('room')}`));
  await writeFile(sessionPath, JSON.stringify(session, null, 2), { mode: 0o600 });
  if (!smoke) console.log(`RECEIVER_URL ${origin}${session.receiverUrl}`);
  console.log(`REPORT ${reportPath}`);
  let sampling = false;
  monitor = setInterval(async () => {
    if (sampling) return; sampling = true;
    try {
      const state = await page.evaluate(() => window.capacityLabState);
      report.snapshots.push({ at: Date.now(), sender: state.latest, receiver: state.remoteReports?.receiver });
      if (report.snapshots.length > 1000) report.snapshots.shift();
      await writeFile('.data/qa/paired-live.json', JSON.stringify({ ...state, reportPath }, null, 2));
      await writeFile(reportPath, JSON.stringify(report, null, 2));
    } catch { /* Main loop reports page or connection failure. */ }
    finally { sampling = false; }
  }, 2000);
  console.log('WAITING_FOR_RECEIVER');
  if (smoke) {
    const receiver = await browser.newPage(); await receiver.goto(origin + session.receiverUrl);
    await receiver.locator('#join').click();
  }
  await page.waitForFunction(() => !document.getElementById('start').disabled, null, { timeout: 15 * 60_000 });
  for (const plan of plans) {
    const { count, policy, transport, duration } = plan;
    await page.locator('#count').selectOption(String(count));
    await page.locator('#duration').selectOption(String(duration));
    await page.locator('#policy').selectOption(policy);
    await page.locator('#transport').selectOption(transport);
    const previousId = await page.evaluate(() => window.capacityLabState.phase?.id);
    await page.locator('#start').click();
    await page.waitForFunction(({ previousId, count }) => window.capacityLabState.phase?.id !== previousId && window.capacityLabState.phase?.count === count && !window.capacityLabState.finished, { previousId, count }, { timeout: 20000 });
    console.log(`START ${plan.label} streams=${count} target=1280x720@30 duration=${duration}s policy=${policy} transport=${transport}`);
    await page.waitForFunction(() => window.capacityLabState.finished || window.capacityLabState.error, null, { timeout: duration * 1000 + 150000 });
    const state = await page.evaluate(() => window.capacityLabState);
    if (state.error) throw new Error(state.error);
    const phase = state.phase;
    const summaries = {};
    for (const side of ['sender', 'receiver']) {
      const unique = new Map();
      for (const snapshot of report.snapshots) {
        const sample = snapshot[side];
        if (sample?.phaseId === phase.id && phase.startedAt && sample.at >= phase.startedAt + 5000 && sample.at <= phase.startedAt + phase.duration * 1000) unique.set(sample.at, sample);
      }
      const samples = [...unique.values()]; const rows = samples.flatMap(sample => sample.rows);
      const fps = rows.map(row => row.fps).filter(value => typeof value === 'number');
      const averageFps = fps.length ? fps.reduce((sum, value) => sum + value, 0) / fps.length : 0;
      const minimumFps = fps.length ? Math.min(...fps) : 0;
      const max = key => { const values = rows.map(row => row[key]).filter(value => typeof value === 'number'); return values.length ? Math.max(...values) : null; };
      const losses = rows.filter(row => typeof row.lostDelta === 'number' && row.lostDelta >= 0 && typeof row.receivedDelta === 'number' && row.receivedDelta >= 0);
      const lost = losses.reduce((sum, row) => sum + row.lostDelta, 0);
      const received = losses.reduce((sum, row) => sum + row.receivedDelta, 0);
      const routes = [...new Set(rows.map(row => row.route))];
      const expectedRoute = policy === 'all' ? 'direct' : 'relay';
      const transportVerified = transport === 'both' || rows.every(row => row.relayProtocol === transport);
      const passed = samples.length >= Math.min(15, Math.floor((phase.duration - 5) / 2) - 1) && samples.every(sample => !sample.hidden && sample.rows.length === count)
        && rows.every(row => row.state === 'connected' && row.width === 1280 && row.height === 720 && row.route === expectedRoute && row.audioPackets > 0)
        && transportVerified && averageFps >= 25 && minimumFps >= 20;
      summaries[side] = { samples: samples.length, averageFps, minimumFps, passed, routes,
        maxProcessingMs: max('processingMs'), maxJitterBufferMs: max('jitterBufferMs'), maxJitterMs: max('jitterMs'), maxRttMs: max('rttMs'),
        rtpIntervalLossPercent: lost + received > 0 ? 100 * lost / (lost + received) : null,
        maxFreezeCount: max('freezeCount'), maxFreezeSeconds: max('totalFreezesDuration'),
        relayProtocols: [...new Set(rows.map(row => row.relayProtocol).filter(Boolean))], transportVerified };
    }
    const result = { label: plan.label, phase, summaries, passed: summaries.sender.passed && summaries.receiver.passed };
    report.phases.push(result); await writeFile(reportPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(result));
    if (!result.passed && !diagnose) { console.log('STOP: target not met; do not increase load'); break; }
    if (!result.passed && diagnose) console.log('DIAGNOSTIC: retain failed result and compare another path at the same stream count');
    await new Promise(resolve => setTimeout(resolve, 3000));
  }
} catch (error) {
  report.failure = error.message; console.error(`PAIRED_TEST_FAILED ${error.message}`); process.exitCode = 1;
} finally {
  clearInterval(monitor);
  if (session.client) {
    const token = new URLSearchParams(session.senderUrl.split('#')[1]).get('ticket');
    await http(`/capacity-lab/api/rooms/${session.id}/stop`, {}, { 'X-Capacity-Ticket': token, 'X-Capacity-Client': session.client }).catch(() => {});
    if (smoke) await http(`/capacity-lab/api/rooms/${session.id}/release`, {}, { 'X-Capacity-Ticket': token, 'X-Capacity-Client': session.client }).catch(() => {});
  }
  await new Promise(resolve => setTimeout(resolve, 1500));
  await browser.close(); await writeFile(reportPath, JSON.stringify(report, null, 2));
}
