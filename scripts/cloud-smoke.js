import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { parseEnv } from 'node:util';
import { resolve } from 'node:path';
import { _electron, chromium } from 'playwright';

const environment = parseEnv(await readFile('.data/deploy/server.env', 'utf8'));
const origin = `https://${environment.DOMAIN}`;
const fixturePath = '.data/deploy/cloud-fixture.json';
let fixture;
try { fixture = JSON.parse(await readFile(fixturePath, 'utf8')); }
catch (error) {
  if (error.code !== 'ENOENT') throw error;
  const suffix = randomBytes(4).toString('hex');
  fixture = { suffix, schoolName: `部署验收学校（测试 ${suffix}）`, username: `qa-school-${suffix}`, password: randomBytes(24).toString('base64url'), teacherUsername: `qa-teacher-${suffix}`, teacherPassword: randomBytes(24).toString('base64url') };
  await writeFile(fixturePath, JSON.stringify(fixture, null, 2), { mode: 0o600 });
}
function client() {
  const request = async (path, body) => {
    const response = await fetch(`${origin}/api${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', 'X-Classroom-Request': '1', ...(request.cookie ? { Cookie: request.cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const cookie = response.headers.get('set-cookie');
    if (cookie) request.cookie = cookie.split(';')[0];
    const result = await response.json();
    return { status: response.status, ...result };
  };
  return request;
}
function expectStatus(result, expected) {
  if (result.status !== expected) throw new Error(`云端验证返回 ${result.status}，${result.message ?? '结果不符合预期'}`);
  return result;
}
function forceRelay() {
  const OriginalPeer = window.RTCPeerConnection;
  window.verificationPeers = [];
  window.RTCPeerConnection = class extends OriginalPeer {
    constructor(configuration) {
      super({ ...configuration, iceTransportPolicy: 'relay' });
      window.verificationPeers.push(this);
    }
  };
}
async function waitUntil(operation, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await operation()) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('等待云端设备状态超时');
}
const platform = client();
expectStatus(await platform('/login', { username: environment.ADMIN_USERNAME, password: environment.ADMIN_PASSWORD }), 200);
expectStatus(await platform('/classrooms'), 403);
const schools = expectStatus(await platform('/school-applications'), 200).schools;
let school = schools.find((entry) => entry.name === fixture.schoolName);
if (!school) {
  const result = expectStatus(await client()('/school-applications', { schoolName: fixture.schoolName, region: '部署测试', contact: '自动验收', phone: '00000000000', username: fixture.username, password: fixture.password }), 201);
  school = { id: result.schoolId, status: 'pending' };
}
if (school.status === 'pending') expectStatus(await platform(`/school-applications/${school.id}/decision`, { decision: 'approved' }), 200);
if (school.status === 'rejected') throw new Error('测试学校已被拒绝，停止自动审批');
const administrator = client();
expectStatus(await administrator('/login', { username: fixture.username, password: fixture.password }), 200);
let classroom = expectStatus(await administrator('/classrooms'), 200).classrooms.find((entry) => entry.name === '部署测试班级');
if (!classroom) classroom = expectStatus(await administrator('/classrooms', { name: '部署测试班级' }), 201);
const teachers = expectStatus(await administrator('/teachers'), 200).teachers;
let teacher = teachers.find((entry) => entry.username === fixture.teacherUsername);
if (!teacher) {
  const invite = expectStatus(await administrator('/school/invite'), 200);
  const result = expectStatus(await client()('/teachers/register', { inviteToken: invite.token, username: fixture.teacherUsername, password: fixture.teacherPassword, name: '部署测试老师' }), 201);
  teacher = { id: result.userId };
}
expectStatus(await administrator(`/teachers/${teacher.id}/authorization`, { active: true, classroomIds: [classroom.id] }), 200);
const teacherClient = client();
expectStatus(await teacherClient('/login', { username: fixture.teacherUsername, password: fixture.teacherPassword }), 200);
console.log('Cloud accounts verified');
let electron;
let browser;
try {
  const childEnvironment = { ...process.env, CLASSROOM_SERVER: origin };
  delete childEnvironment.ELECTRON_RUN_AS_NODE;
  electron = await _electron.launch({ args: [resolve('.'), `--classroom-data=${resolve('.data', `cloud-student-${fixture.suffix}`)}`, '--background'], env: childEnvironment, timeout: 30_000 });
  await electron.firstWindow();
  await waitUntil(async () => electron.windows().some((window) => window.url().endsWith('/student/index.html')));
  const control = electron.windows().find((window) => window.url().endsWith('/student/index.html'));
  await control.locator('#configure').waitFor({ state: 'attached' });
  let storedSettings;
  try { storedSettings = JSON.parse(await readFile(resolve('.data', `cloud-student-${fixture.suffix}`, 'settings.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (storedSettings?.encryptedToken) await waitUntil(async () => !!(await control.evaluate(() => window.student.command('state'))).device);
  const initialState = await control.evaluate(() => window.student.command('state'));
  if (!initialState.device) {
    await control.getByLabel('学校完整名称或关键词').fill(fixture.schoolName);
    await control.getByRole('button', { name: '搜索学校', exact: true }).click();
    await control.getByLabel('学校', { exact: true }).selectOption({ label: `${fixture.schoolName} · 部署测试` });
    await control.getByLabel('班级', { exact: true }).selectOption({ label: '部署测试班级' });
    await control.getByLabel('设备名称').fill(`部署验收学生端 ${fixture.suffix}`);
    await control.getByRole('button', { name: '提交接入申请' }).click();
    await control.getByText('等待学校管理员批准接入', { exact: true }).waitFor();
  }
  const devices = expectStatus(await administrator('/devices'), 200).devices;
  const pending = devices.find((device) => device.classroomId === classroom.id && device.status === 'pending' && device.name === `部署验收学生端 ${fixture.suffix}`);
  if (pending) expectStatus(await administrator('/devices/approval', { deviceIds: [pending.id], replace: true }), 200);
  await waitUntil(async () => expectStatus(await administrator('/devices'), 200).devices.some((device) => device.classroomId === classroom.id && device.online));
  console.log('Student online');
  await electron.evaluate(({ BrowserWindow }) => { for (const window of BrowserWindow.getAllWindows()) window.webContents.setAudioMuted(true); });
  await control.evaluate(forceRelay);
  browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  const context = await browser.newContext({ permissions: ['microphone'], viewport: { width: 1440, height: 1000 } });
  await context.addInitScript(forceRelay);
  await context.addCookies([{ name: 'classroom_session', value: teacherClient.cookie.slice('classroom_session='.length), url: origin, httpOnly: true, secure: true, sameSite: 'Strict' }]);
  const page = await context.newPage();
  await page.goto(origin);
  await page.getByRole('heading', { name: '部署测试班级', exact: true }).waitFor();
  await mkdir('.data/qa', { recursive: true });
  await page.screenshot({ path: '.data/qa/cloud-classrooms.png', fullPage: true });
  await page.getByRole('link', { name: '进入班级 →' }).click();
  console.log('Waiting for relay media');
  await page.waitForFunction(() => {
    const video = document.querySelector('#screen-video');
    return video?.readyState >= 2 && video.videoWidth > 0;
  }, undefined, { timeout: 30_000 });
  const media = await page.evaluate(async () => {
    const video = document.querySelector('#screen-video');
    const peer = window.verificationPeers.at(-1);
    const stats = await peer.getStats();
    const transport = [...stats.values()].find((entry) => entry.type === 'transport' && entry.selectedCandidatePairId);
    const pair = stats.get(transport?.selectedCandidatePairId);
    const local = stats.get(pair?.localCandidateId);
    const remote = stats.get(pair?.remoteCandidateId);
    return { width: video.videoWidth, height: video.videoHeight, audioTracks: document.querySelector('#remote-system-audio').srcObject?.getAudioTracks().length ?? 0, localCandidate: local?.candidateType, remoteCandidate: remote?.candidateType, bytesReceived: pair?.bytesReceived };
  });
  if (media.audioTracks !== 1 || media.localCandidate !== 'relay' || media.remoteCandidate !== 'relay' || !(media.bytesReceived > 0)) throw new Error(`中继媒体验证失败 ${JSON.stringify(media)}`);
  const streamIds = await page.evaluate(() => [document.querySelector('#screen-video').srcObject.id, document.querySelector('#remote-system-audio').srcObject.id]);
  await page.getByLabel('画质', { exact: true }).selectOption('smooth');
  await page.getByText('已应用：流畅 · 文字清晰优先', { exact: true }).waitFor();
  await page.waitForFunction(() => { const video = document.querySelector('#screen-video'); return video.videoWidth > 0 && video.videoWidth <= 1280 && video.videoHeight <= 720; });
  await page.getByLabel('画质', { exact: true }).selectOption('high');
  await page.getByText('已应用：高清 · 文字清晰优先', { exact: true }).waitFor();
  if (JSON.stringify(await page.evaluate(() => [document.querySelector('#screen-video').srcObject.id, document.querySelector('#remote-system-audio').srcObject.id])) !== JSON.stringify(streamIds)) throw new Error('画质切换中断了原音视频轨道');
  await page.getByLabel('通知内容').fill('云端部署验收通知');
  await page.getByRole('button', { name: '发送弹幕', exact: true }).click();
  await page.getByText('学生端已接收', { exact: true }).waitFor();
  const overlay = electron.windows().find((window) => window.url().endsWith('/student/overlay.html'));
  await overlay.getByText('云端部署验收通知', { exact: true }).waitFor();
  await page.getByRole('button', { name: '开始录音', exact: true }).click();
  await page.getByText('00:01', { exact: true }).waitFor();
  await page.getByRole('button', { name: '停止录音', exact: true }).click();
  await page.getByRole('button', { name: '发送语音', exact: true }).click();
  await page.getByText('已播放', { exact: true }).waitFor();
  const report = { measuredAt: new Date().toISOString(), origin, strictHttps: true, platformClassroomAccessDenied: true, schoolRegistrationApproval: true, teacherApprovalAndClassroomGrant: true, windowsStudentEnrollment: true, forcedRelayScreenAndAudio: media, qualityHotSwitch: true, textReceivedAndDisplayed: true, browserVoiceReceivedAndPlayed: true, schoolId: school.id, classroomId: classroom.id, limitations: '测试学校与班级为自动验收数据。本机Windows11通过公网服务器强制中继，不代表实际学校Windows10、物理手机或100路真实媒体容量验收。未保存屏幕画面。' };
  await writeFile('.data/qa/cloud-smoke.json', JSON.stringify(report, null, 2));
  await writeFile('.data/deploy/test-school-login.txt', [`平台地址 ${origin}`, `测试学校 ${fixture.schoolName}`, `学校管理员 ${fixture.username}`, `学校管理员密码 ${fixture.password}`, `测试老师 ${fixture.teacherUsername}`, `测试老师密码 ${fixture.teacherPassword}`, ''].join('\n'), { mode: 0o600 });
  console.log(JSON.stringify(report, null, 2));
} finally { await browser?.close(); await electron?.close(); }
