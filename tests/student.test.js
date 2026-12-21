import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { _electron, chromium } from 'playwright';
import { bindStudent, createClassroomInvitation, joinClassroom, setup } from './helpers.js';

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
test('实际学生端在弹幕显示时按一体机限频播放提示音', {
  skip:process.env.RUN_STUDENT_TEST !== '1', timeout:45_000,
}, async t => {
  const {teacher,origin} = await setup(t);
  const owner = await teacher('chime-owner');
  const guest = await teacher('chime-guest');
  const userData = resolve(process.env.CLASSROOM_BULLETIN_TEST_DATA ?? `.data/qa/bulletin-chime-${randomUUID()}`);
  assert.equal(existsSync(userData),false,'使用新的独立学生端目录');
  const environment = {...process.env, CLASSROOM_SERVER:origin};
  delete environment.ELECTRON_RUN_AS_NODE;
  const electron = await _electron.launch({args:[resolve('.'), `--classroom-data=${userData}`],env:environment,timeout:30_000});
  t.after(() => electron.close());
  t.diagnostic(`学生端 PID ${await electron.evaluate(()=>process.pid)}，回环服务 ${origin}，隔离配置 ${userData}`);
  await electron.firstWindow();
  const studentWindow = (name) => electron.windows().find(window => window.url().endsWith('/student/'+name+'.html'));
  await waitUntil(() => studentWindow('index') && studentWindow('overlay'));
  const {classroomId} = await bindStudent(studentWindow('index'),owner,'提示音测试班');
  await waitUntil(async () => (await owner('/classrooms')).body.classrooms[0].online);
  assert.deepEqual(await studentWindow('index').evaluate(()=>window.student.command('media-permissions')),
    {microphone:false,camera:false},'班级默认开启共享不能代替本机安装授权');
  const overlay = studentWindow('overlay');
  await electron.evaluate(({BrowserWindow}) => {
    for (const window of BrowserWindow.getAllWindows()) window.webContents.setAudioMuted(true);
  });
  await overlay.waitForFunction(() => document.querySelector('#bulletin-chime')?.readyState >= 3);
  await overlay.evaluate(() => {
    window.chimes = [];
    document.querySelector('#bulletin-chime').addEventListener('playing', () => {
      window.chimes.push({
        at:performance.now(),
        shown:[...document.querySelectorAll('.bulletin')].map(bulletin => bulletin.textContent),
      });
    });
  });

  const browser = await chromium.launch({channel:'msedge',headless:true});
  t.after(() => browser.close());
  const context = await browser.newContext({viewport:{width:390,height:844}});
  await context.addCookies([{name:'classroom_session',value:owner.cookie.split('=')[1],url:origin}]);
  const page = await context.newPage();
  await page.goto(origin+'/#classroom/'+classroomId);
  const chimeOption = page.getByLabel('播放提示音',{exact:true});
  const send = page.getByRole('button',{name:'发送弹幕',exact:true});
  const readChimes = () => overlay.evaluate(() => window.chimes);
  const post = (account,text) => account(`/classrooms/${classroomId}/messages`, {text,clientMessageId:randomUUID(),playChime:true});
  const show = (text) => overlay.getByText(text,{exact:true}).waitFor();

  await chimeOption.waitFor();
  assert.equal(await chimeOption.isChecked(),false);
  await page.getByLabel('通知内容').fill('默认静音');
  await send.click();
  await show('默认静音');
  assert.deepEqual(await readChimes(),[]);
  await chimeOption.check();
  await page.getByLabel('通知内容').fill('第一声提示');
  await send.click();
  await show('第一声提示');
  await overlay.waitForFunction(() => window.chimes.length===1);
  await page.waitForFunction(() => !document.querySelector('[name="playChime"]').checked);
  assert.ok((await readChimes())[0].shown.includes('第一声提示'));
  assert.equal((await post(guest,'无权发送')).status,404);
  const membership = '/classroom-memberships/'+classroomId;
  assert.equal((await joinClassroom(guest,await createClassroomInvitation(owner,membership))).status,200);
  assert.equal((await owner(membership+'/join-decision',{userId:guest.userId,decision:'approved'})).status,200);
  assert.equal((await post(guest,'限频期间照常显示')).status,202);
  await show('限频期间照常显示');

  await overlay.evaluate(() => {
    for (const item of document.querySelectorAll('.bulletin')) item.getAnimations()[0].pause();
  });
  await overlay.waitForFunction(() => performance.now()-window.chimes[0].at>=5100);
  assert.equal((await readChimes()).length,1,'限频期间的声音不会补响');
  const queued = await post(owner,'五秒后的提示');
  assert.equal(queued.status,202);
  await waitUntil(async () => (await owner('/messages/'+queued.body.message.id)).body.message.status==='received');
  assert.equal(await overlay.getByText('五秒后的提示',{exact:true}).count(),0);
  assert.equal((await readChimes()).length,1,'排队的弹幕还没显示时不能响');
  await overlay.evaluate(() => {
    for (const item of document.querySelectorAll('.bulletin')) item.getAnimations()[0]?.finish();
  });
  await show('五秒后的提示');
  await overlay.waitForFunction(() => window.chimes.length===2);
  const [first,second] = await readChimes();
  assert.ok(second.at-first.at>=5000);
  assert.ok(second.shown.includes('五秒后的提示'));
});

test('实际学生端绑定、'+(synthetic?'合成画面和声音':'Windows画面系统声音')+'、弹幕，以及断网后的语音顺序播放', {
  skip: process.env.RUN_STUDENT_TEST !== '1', timeout: 90_000,
}, async (t) => {
  const { application, teacher, origin } = await setup(t);
  const administrator = await teacher('student-owner');
  const environment = { ...process.env, CLASSROOM_SERVER: origin };
  delete environment.ELECTRON_RUN_AS_NODE;
  const electron = await _electron.launch({ args: [resolve('.'), `--classroom-data=${resolve('.data', `student-qa-${randomUUID()}`)}`, '--background'], env: environment, timeout: 30_000 });
  const testPid=await electron.evaluate(()=>process.pid);
  t.after(async()=>{const closed=electron.waitForEvent('close');process.kill(testPid);await closed;});
  await electron.firstWindow();
  await waitUntil(async () => electron.windows().some((window) => window.url().endsWith('/student/index.html')));
  const control = electron.windows().find((window) => window.url().endsWith('/student/index.html'));
  await control.locator('#configure').waitFor({ state: 'attached' });
  const {classroomId}=await bindStudent(control,administrator,'测试班级');
  const classroom={id:classroomId};
  await waitUntil(async ()=>(await administrator('/classrooms')).body.classrooms[0].online);
  await control.screenshot({ path: '.data/qa/student-bound.png' });
  await electron.evaluate(({ BrowserWindow }) => { for (const window of BrowserWindow.getAllWindows()) window.webContents.setAudioMuted(true); });
  const watch = electron.windows().find(window => window.url().endsWith('/student/watch.html'));
  if(synthetic) await watch.evaluate(()=>{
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
    const captureCount = await watch.evaluate(() => window.testDisplayCaptures);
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
    assert.equal(await watch.evaluate(() => window.testDisplayCaptures), captureCount);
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
  await page.locator('#toggle-notes').click();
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
  // Simulate one unconfirmed response, then fetch the actual student's result.
  let delayed=false;
  await page.route('**/api/messages/*',async route=>{
    if(delayed)return route.continue();
    const response=await route.fetch();
    const body=await response.json();
    if(body.message.kind==='voice'){
      body.message.status='unknown';
      delayed=true;
    }
    await route.fulfill({response,json:body});
  });
  await page.getByRole('button', { name: '发送语音', exact: true }).click();
  await page.getByText(/结果未确认，请检查后决定是否重发/).waitFor();
  await page.getByText('已播放', { exact: true }).waitFor({timeout:40000});
  await overlay.evaluate(() => {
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
  await waitUntil(async () => (await overlay.evaluate(() => window.audioEvents.filter((event) => event === 'ended').length)) === 2, 12_000);
  assert.deepEqual(await overlay.evaluate(() => window.audioEvents), ['playing', 'ended', 'playing', 'ended']);
});
