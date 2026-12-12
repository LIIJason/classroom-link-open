import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { _electron, chromium } from 'playwright';
import { setup } from './helpers.js';

async function waitUntil(operation, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await operation()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('等待实际学生端状态超时');
}

function silentWave(seconds) {
  const length = 8000 * seconds * 2;
  const audio = Buffer.alloc(44 + length);
  audio.write('RIFF', 0); audio.writeUInt32LE(36 + length, 4); audio.write('WAVEfmt ', 8);
  audio.writeUInt32LE(16, 16); audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(8000, 24); audio.writeUInt32LE(16000, 28); audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34);
  audio.write('data', 36); audio.writeUInt32LE(length, 40);
  return audio;
}

const synthetic=process.env.SYNTHETIC_DISPLAY_TEST==='1';
test('实际学生端绑定、'+(synthetic?'合成画面和声音':'Windows画面系统声音')+'、弹幕，以及断网后的语音顺序播放', {
  skip: process.env.RUN_STUDENT_TEST !== '1', timeout: 90_000,
}, async (t) => {
  const { application, school, origin } = await setup(t);
  const administrator = await school('school-one', '学生端验证学校');
  const classroom = (await administrator('/classrooms', { name: '测试班级' })).body;
  const environment = { ...process.env, CLASSROOM_SERVER: origin };
  delete environment.ELECTRON_RUN_AS_NODE;
  const electron = await _electron.launch({ args: [resolve('.'), `--classroom-data=${resolve('.data', `student-qa-${randomUUID()}`)}`, '--background'], env: environment, timeout: 30_000 });
  const testPid=await electron.evaluate(()=>process.pid);
  t.after(async()=>{const closed=electron.waitForEvent('close');process.kill(testPid);await closed;});
  await electron.firstWindow();
  await waitUntil(async () => electron.windows().some((window) => window.url().endsWith('/student/index.html')));
  const control = electron.windows().find((window) => window.url().endsWith('/student/index.html'));
  await control.locator('#configure').waitFor({ state: 'attached' });
  await control.getByLabel('学校完整名称或关键词').fill('学生端验证学校');
  await control.getByRole('button', { name: '搜索学校' }).click();
  await control.getByLabel('学校', { exact: true }).selectOption({ label: '学生端验证学校 · 四川省成都市' });
  await control.getByLabel('班级', { exact: true }).selectOption({ label: '测试班级' });
  await control.getByRole('button', { name: '提交接入申请' }).click();
  await control.getByText('等待学校管理员批准接入', { exact: true }).waitFor();
  const devices = (await administrator('/devices')).body.devices;
  assert.equal(devices.length, 1);
  await administrator('/devices/approval', { deviceIds: [devices[0].id], replace: false });
  await waitUntil(async () => (await administrator('/devices')).body.devices[0].online);
  await control.screenshot({ path: '.data/qa/student-bound.png' });
  await electron.evaluate(({ BrowserWindow }) => { for (const window of BrowserWindow.getAllWindows()) window.webContents.setAudioMuted(true); });
  if(synthetic) await control.evaluate(()=>{
    window.testDisplayCaptures = 0;
    navigator.mediaDevices.getDisplayMedia=async({audio})=>{
      window.testDisplayCaptures++;
      const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');
      const stream=canvas.captureStream(10);
      const frame=setInterval(()=>{ctx.fillStyle='#446644';ctx.fillRect(0,0,300,150);
        if(!stream.active)clearInterval(frame);},100);
      if(audio){
        const context=new AudioContext(),destination=context.createMediaStreamDestination();
        context.createOscillator().connect(destination);
        stream.addTrack(destination.stream.getAudioTracks()[0]);
      }
      return stream;
    };
  });
  const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ permissions: ['microphone'] });
  await context.addCookies([{ name: 'classroom_session', value: administrator.cookie.slice('classroom_session='.length), url: origin, httpOnly: true, sameSite: 'Strict' }]);
  const page = await context.newPage();
  if (synthetic) await page.addInitScript(() => {
    const Peer = window.RTCPeerConnection;
    window.testPeers = [];
    window.RTCPeerConnection = class extends Peer {
      constructor(configuration) {
        super(configuration);
        window.testPeers.push(this);
      }
      async getStats() {
        const stats = await super.getStats();
        if (this !== window.testRelayPeer) return stats;
        // Simulate the primary reporting TURN while keeping the probe's native ICE and video.
        const report = new Map(stats);
        const transport = [...report.values()].find(item => item.selectedCandidatePairId);
        const pair = report.get(transport?.selectedCandidatePairId);
        if (pair) report.set(pair.localCandidateId, { candidateType: 'relay' });
        return report;
      }
      async setRemoteDescription(description) {
        if (window.testRejectProbe && window.testRelayPeer !== this) throw new Error('模拟直连协商失败');
        return super.setRemoteDescription(description);
      }
    };
  });
  async function tryDirect(reject) {
    const captureCount = await control.evaluate(() => window.testDisplayCaptures);
    await page.evaluate(reject => {
      window.testRelayPeer = window.testPeers.at(-1);
      window.testRelayStream = document.querySelector('#screen-video').srcObject;
      window.testRejectProbe = reject;
      window.testPeerCount = window.testPeers.length;
    }, reject);
    await page.locator('#route[data-route="relay"]').waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForFunction(() => window.testPeers.length > window.testPeerCount);
    if (reject) {
      await page.waitForFunction(() => window.testPeers.at(-1).connectionState === 'closed');
      assert.equal(await page.evaluate(() => window.testRelayPeer.connectionState === 'connected' &&
        document.querySelector('#screen-video').srcObject === window.testRelayStream), true);
    } else {
      await page.locator('#route[data-route="direct"]').waitFor();
      await page.waitForFunction(() => window.testRelayPeer.connectionState === 'closed' &&
        document.querySelector('#screen-video').readyState >= 2 &&
        document.querySelector('#screen-video').srcObject !== window.testRelayStream);
    }
    assert.equal(await control.evaluate(() => window.testDisplayCaptures), captureCount);
    await page.evaluate(() => { window.testRelayPeer = null; window.testRejectProbe = false; });
  }
  await page.goto(`${origin}/#classroom/${classroom.id}`);
  await page.locator('#watch-settings summary').click();
  await page.waitForFunction(() => {
    const video = document.querySelector('#screen-video');
    return video?.readyState >= 2 && video.videoWidth > 0;
  }, undefined, { timeout: 25_000 });
  if (synthetic) await tryDirect(true);
  await page.getByLabel('接收系统声音').check();
  await page.waitForFunction(()=>document.querySelector('#remote-system-audio')?.srcObject);
  assert.equal(await page.locator('#remote-system-audio').evaluate((audio) => audio.srcObject.getAudioTracks().length), 1);
  if (synthetic) {
    await tryDirect(false);
    assert.equal(await page.locator('#remote-system-audio').evaluate(audio => audio.srcObject?.getAudioTracks().length), 1);
  }
  await page.getByLabel('通知内容').fill('课堂通知 <测试>');
  await page.getByRole('button', { name: '发送弹幕', exact: true }).click();
  const overlay = electron.windows().find((window) => window.url().endsWith('/student/overlay.html'));
  await overlay.getByText('课堂通知 <测试>', { exact: true }).waitFor();
  assert.equal(await overlay.locator('#bulletins img').count(), 0);
  await page.getByRole('button',{name:'语音',exact:true}).click();
  await page.getByRole('button', { name: '开始录音', exact: true }).click();
  await page.getByText('00:01', { exact: true }).waitFor();
  await page.getByRole('button', { name: '停止录音', exact: true }).click();
  await page.locator('#voice-preview').waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '发送语音', exact: true }).click();
  await page.getByText('已播放', { exact: true }).waitFor();
  await control.evaluate(() => {
    window.audioEvents = [];
    const OriginalAudio = window.Audio;
    window.Audio = function (url) {
      const player = new OriginalAudio(url);
      player.addEventListener('playing', () => window.audioEvents.push('playing'));
      player.addEventListener('ended', () => window.audioEvents.push('ended'));
      return player;
    };
  });
  const messages = [];
  for (let index = 0; index < 2; index++) {
    const response = await fetch(`${origin}/api/classrooms/${classroom.id}/messages/voice`, {
      method: 'POST', headers: { Cookie: administrator.cookie, 'X-Classroom-Request': '1', 'X-Message-Id': randomUUID(), 'Content-Type': 'audio/wav' }, body: silentWave(3),
    });
    assert.equal(response.status, 202);
    messages.push((await response.json()).message.id);
  }
  await waitUntil(async () => (await Promise.all(messages.map((id) => administrator(`/messages/${id}`)))).every((result) => result.body.message.status === 'received'));
  await browser.close();
  await application.close();
  await waitUntil(async () => (await control.evaluate(() => window.audioEvents.filter((event) => event === 'ended').length)) === 2, 12_000);
  assert.deepEqual(await control.evaluate(() => window.audioEvents), ['playing', 'ended', 'playing', 'ended']);
});
