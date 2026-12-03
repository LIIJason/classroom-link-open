import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createHmac, randomUUID } from 'node:crypto';
import { chromium } from 'playwright';

const entries = (await readFile('.data/deploy/server.env', 'utf8')).split(/\r?\n/).filter((line) => line && !line.startsWith('#')).map((line) => { const index = line.indexOf('='); return [line.slice(0, index), line.slice(index + 1)]; });
const environment = Object.fromEntries(entries);
const username = `${Math.floor(Date.now() / 1000) + 600}:smoke-${randomUUID()}`;
const credential = createHmac('sha1', environment.TURN_SECRET).update(username).digest('base64');
const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const page = await browser.newPage();
  await page.goto(`https://${environment.DOMAIN}`);
  const report = await page.evaluate(async ({ host, username, credential }) => {
    const iceServers = [{ urls: [`turn:${host}:3478?transport=udp`, `turn:${host}:3478?transport=tcp`], username, credential }];
    const first = new RTCPeerConnection({ iceServers, iceTransportPolicy: 'relay' });
    const second = new RTCPeerConnection({ iceServers, iceTransportPolicy: 'relay' });
    const candidates = [];
    const failures = [];
    const pendingFirst = [];
    const pendingSecond = [];
    first.onicecandidate = (event) => {
      if (!event.candidate) return;
      candidates.push({ type: event.candidate.type, protocol: event.candidate.protocol, relayProtocol: event.candidate.relayProtocol });
      if (second.remoteDescription) second.addIceCandidate(event.candidate).catch((error) => failures.push(error.message));
      else pendingSecond.push(event.candidate);
    };
    second.onicecandidate = (event) => {
      if (!event.candidate) return;
      candidates.push({ type: event.candidate.type, protocol: event.candidate.protocol, relayProtocol: event.candidate.relayProtocol });
      if (first.remoteDescription) first.addIceCandidate(event.candidate).catch((error) => failures.push(error.message));
      else pendingFirst.push(event.candidate);
    };
    for (const peer of [first, second]) peer.onicecandidateerror = (event) => failures.push(`ICE ${event.errorCode}`);
    const channel = first.createDataChannel('relay-verification');
    second.ondatachannel = (event) => { event.channel.onmessage = (message) => event.channel.send(message.data); };
    let timeout;
    const received = new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error(`中继连接超时，候选 ${candidates.length}，${failures.join(', ')}`)), 25_000);
      channel.onopen = () => channel.send('classroom-relay-ok');
      channel.onmessage = (event) => resolve(event.data);
    });
    try {
      await first.setLocalDescription(await first.createOffer());
      await second.setRemoteDescription(first.localDescription);
      for (const candidate of pendingSecond.splice(0)) await second.addIceCandidate(candidate);
      await second.setLocalDescription(await second.createAnswer());
      await first.setRemoteDescription(second.localDescription);
      for (const candidate of pendingFirst.splice(0)) await first.addIceCandidate(candidate);
      const echo = await received;
      const stats = await first.getStats();
      const selected = [...stats.values()].find((entry) => entry.type === 'candidate-pair' && entry.state === 'succeeded' && entry.nominated);
      return { ok: echo === 'classroom-relay-ok', candidates, selectedPair: selected ? { state: selected.state, bytesSent: selected.bytesSent, bytesReceived: selected.bytesReceived } : null, failures };
    } finally { clearTimeout(timeout); first.close(); second.close(); }
  }, { host: environment.TURN_PUBLIC_IP, username, credential });
  await mkdir('.data/qa', { recursive: true });
  await writeFile('.data/qa/cloud-relay.json', JSON.stringify({ measuredAt: new Date().toISOString(), origin: `https://${environment.DOMAIN}`, ...report }, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
} finally { await browser.close(); }
