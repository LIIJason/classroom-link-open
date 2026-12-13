import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { setup } from './helpers.js';

test('paired capacity room isolates roles, limits signals and stops a real synthetic stream', async t => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close());
  const { origin, platform, teacher } = await setup(t, { capacityLabEnabled: true });
  const call = async (path, body, headers = {}) => {
    const response = await fetch(`${origin}/capacity-lab/api/${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', 'X-Classroom-Request': '1', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await call('rooms', {})).status, 401);
  const schoolAdmin = await teacher('paired-school');
  assert.equal((await call('rooms', {}, { Cookie: schoolAdmin.cookie })).status, 403);
  assert.equal((await call('rooms', {}, { Cookie: platform.cookie, Origin: 'https://invalid.example' })).status, 403);
  const created = await call('rooms', {}, { Cookie: platform.cookie });
  assert.equal(created.status, 201);
  assert.equal((await call('rooms', {}, { Cookie: platform.cookie })).status, 409);
  const token = new URLSearchParams(created.body.receiverUrl.split('#')[1]).get('ticket');
  const headers = { 'X-Capacity-Ticket': token, 'X-Capacity-Client': 'receiver-test-client-123456' };
  assert.equal((await call(`rooms/${created.body.id}/join`, {}, { ...headers, 'X-Capacity-Ticket': 'invalid' })).status, 401);
  const sender = await browser.newPage(), receiver = await browser.newPage();
  const errors = [];
  for (const page of [sender, receiver]) page.on('pageerror', error => errors.push(error.message));
  await sender.goto(origin + created.body.senderUrl);
  await receiver.goto(origin + created.body.receiverUrl);
  await sender.locator('#join').click();
  await receiver.locator('#join').click();
  await sender.locator('#count').selectOption('1');
  await sender.locator('#duration').selectOption('30');
  await sender.locator('#policy').selectOption('all');
  await sender.locator('#start').click();
  t.diagnostic('Synthetic phase started');
  await receiver.waitForFunction(() => window.capacityLabState.latest?.rows.some(row => row.width === 1280 && row.frames > 5 && row.audioPackets > 0 && typeof row.processingMs === 'number' && typeof row.lossPercent === 'number'), null, { timeout: 25000 });
  await sender.waitForFunction(() => window.capacityLabState.phase?.startedAt, { timeout: 25000 });
  const state = await receiver.evaluate(() => window.capacityLabState);
  assert.equal(state.latest.rows[0].route, 'direct');
  assert.ok(state.latest.rows[0].packetsReceived > 0);
  assert.equal(typeof state.latest.rows[0].jitterBufferMs, 'number');
  assert.equal((await call(`rooms/${created.body.id}/join`, {}, headers)).status, 409);
  const senderTicket = new URLSearchParams(created.body.senderUrl.split('#')[1]).get('ticket');
  const senderHeaders = { 'X-Capacity-Ticket': senderTicket, 'X-Capacity-Client': await sender.evaluate(() => sessionStorage.getItem(`capacity-client-${new URLSearchParams(location.hash.slice(1)).get('room')}`)) };
  assert.equal((await call(`rooms/${created.body.id}/start`, { count: 1, duration: 30, policy: 'all', preference: 'maintain-resolution', transport: 'invalid' }, senderHeaders)).status, 400);
  assert.equal((await call(`rooms/${created.body.id}/start`, { count: 1, duration: 30, policy: 'relay', preference: 'maintain-resolution', transport: 'tcp' }, senderHeaders)).status, 409);
  assert.equal(state.phase.transport, 'both');
  const forbidden = await call(`rooms/${created.body.id}/signals`, { messages: [{ phaseId: state.phase.id, index: 999, type: 'candidate', candidate: { candidate: 'fake' } }] }, { 'X-Capacity-Ticket': senderTicket, 'X-Capacity-Client': await sender.evaluate(() => sessionStorage.getItem(`capacity-client-${new URLSearchParams(location.hash.slice(1)).get('room')}`)) });
  assert.equal(forbidden.status, 400);
  await receiver.locator('#stop').click();
  await sender.getByText('压测会话已结束', { exact: true }).waitFor();
  assert.equal(await sender.locator('canvas').count(), 0);
  assert.deepEqual(errors, []);
});

test('paired capacity API is absent unless enabled', async t => {
  const { origin } = await setup(t);
  const response = await fetch(`${origin}/capacity-lab/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(response.status, 404);
});

test('bounded upload requires a stopped sender session and does not persist payload', async t => {
  const { origin, platform } = await setup(t, { capacityLabEnabled: true });
  const post = (path, body, headers = {}) => fetch(`${origin}/capacity-lab/api/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Classroom-Request': '1', Cookie: platform.cookie, ...headers }, body: JSON.stringify(body) });
  const session = await (await post('rooms', {})).json();
  const sender = { 'X-Capacity-Ticket': new URLSearchParams(session.senderUrl.split('#')[1]).get('ticket'), 'X-Capacity-Client': 'upload-sender-test-123456' };
  const receiver = { 'X-Capacity-Ticket': new URLSearchParams(session.receiverUrl.split('#')[1]).get('ticket'), 'X-Capacity-Client': 'upload-receiver-test-123456' };
  await post(`rooms/${session.id}/join`, {}, sender); await post(`rooms/${session.id}/join`, {}, receiver);
  const upload = (headers, bytes = 32768) => fetch(`${origin}/capacity-lab/api/rooms/${session.id}/upload`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Classroom-Request': '1', ...headers }, body: Buffer.alloc(bytes) });
  const active = await upload(sender); assert.equal(active.status, 409); await active.arrayBuffer();
  await post(`rooms/${session.id}/stop`, {}, sender);
  const forbidden = await upload(receiver); assert.equal(forbidden.status, 403); await forbidden.arrayBuffer();
  const invalid = await upload(sender, 9 * 1024 * 1024); assert.equal(invalid.status, 413); await invalid.arrayBuffer();
  const accepted = await upload(sender); assert.equal(accepted.status, 200);
  const result = await accepted.json(); assert.equal(result.bytes, 32768); assert.ok(result.receiveMs >= 0);
  const state = await fetch(`${origin}/capacity-lab/api/rooms/${session.id}/events`, { headers: sender });
  const data = await state.json(); assert.equal(data.reports.sender, undefined); assert.equal(data.phase, null);
});
