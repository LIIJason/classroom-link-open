import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { _electron, chromium } from 'playwright';
import { bindStudent, setup, seedMediaConsent } from './helpers.js';

async function until(operation, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await operation()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('等待媒体状态超时');
}

function setPageHidden(page, hidden) {
  return page.evaluate(value => {
    Object.defineProperty(document, 'hidden', {value, configurable:true});
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

test('独立音轨、后台暂停和恢复视频、媒体故障恢复与管理员退出', { skip: process.env.RUN_STUDENT_TEST !== '1', timeout: 125_000 }, async (t) => {
  const { application, teacher, platform, origin } = await setup(t);
  const admin = await teacher('media-admin');
  const env = { ...process.env, CLASSROOM_SERVER: origin };
  delete env.ELECTRON_RUN_AS_NODE;
  const profile=resolve(process.env.CLASSROOM_TEST_MEDIA_PROFILE ?? `.data/qa/media-test-${process.pid}`);
  await seedMediaConsent(profile);
  const frames = Array.from({length:30}, (_, index) => {
    const pixels = Buffer.alloc(640 * 360, 90);
    for (let y=110; y<250; y++) pixels.fill(210, y*640+index*12, y*640+index*12+120);
    return Buffer.concat([Buffer.from('FRAME\n'), pixels, Buffer.alloc(640 * 360 / 2, 128)]);
  });
  const cameraFile = resolve(profile,'synthetic-camera.y4m');
  await writeFile(cameraFile, Buffer.concat([Buffer.from('YUV4MPEG2 W640 H360 F30:1 Ip A1:1 C420\n'), ...frames]));
  const electron = await _electron.launch({ args: [resolve('.'), `--classroom-data=${profile}`, '--background', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${cameraFile}`], env });
  let exited = false;
  t.after(async () => { if (!exited) await electron.close(); });
  t.diagnostic(`学生端 PID ${await electron.evaluate(()=>process.pid)}，回环服务 ${origin}`);
  await electron.firstWindow();
  await electron.evaluate(({Tray})=>{
    const original=Tray.prototype.setToolTip;
    Tray.prototype.setToolTip=function(value){globalThis.testSharingTooltip=value;return original.call(this,value);};
  });
  const waitForSharingTooltip=label=>until(()=>electron.evaluate((_modules,label)=>globalThis.testSharingTooltip?.split('\n').at(-1)===label,label));
  await until(async () => electron.windows().some((window) => window.url().endsWith('/student/index.html')));
  const control = electron.windows().find((window) => window.url().endsWith('/student/index.html'));
  const watch = electron.windows().find(window => window.url().endsWith('/student/watch.html'));
  await control.locator('#configure').waitFor({ state: 'attached' });
  const {classroomId}=await bindStudent(control,admin,'媒体测试班');
  const classroom={id:classroomId},endpoint=`/classrooms/${classroomId}/media-sharing`;
  application.database.prepare('UPDATE classrooms SET share_camera=0, share_microphone=0 WHERE id=?').run(classroomId);
  assert.equal((await admin(endpoint,{camera:false,microphone:false})).status,409);
  await until(async()=>(await admin('/classrooms')).body.classrooms[0].online);
  assert.equal(await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith('/student/index.html')).isVisible()), false);
  await control.locator('#admin-panel').waitFor({ state: 'attached' });
  await until(() => control.locator('#admin-panel').isVisible());
  assert.equal(await control.locator('#admin-actions').isHidden(), true);
  assert.equal(await control.locator('#unbound-exit').isHidden(), true);
  await control.getByLabel('班主任邮箱或用户名', { exact: true }).fill('media-admin');
  await control.getByLabel('班主任密码', { exact: true }).fill('incorrect-password');
  await control.getByRole('button', { name: '验证班主任身份', exact: true }).click();
  await control.getByText(/请使用班主任账号授权/).waitFor();
  assert.equal(await control.locator('#admin-actions').isHidden(), true);
  await control.getByLabel('班主任密码', { exact: true }).fill('teacher-test-password');
  await control.getByRole('button', { name: '验证班主任身份', exact: true }).click();
  await control.getByRole('button', { name: '授权退出学生端', exact: true }).waitFor();
  assert.equal(await control.locator('#admin-settings input[type=checkbox]').count(), 0);
  await electron.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find((item) => item.webContents.getURL().endsWith('/student/index.html'));
    window.show();
    window.close();
  });
  await until(() => control.locator('#admin-actions').isHidden());
  assert.equal(await control.getByLabel('班主任密码', { exact: true }).inputValue(), '');
  assert.equal(await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith('/student/index.html')).isVisible()), false);
  assert.deepEqual(await control.evaluate(() => window.student.command('media-permissions')), { microphone: true, camera: true });
  assert.equal(await control.evaluate(async () => { try { await window.student.command('request-exit'); return false; } catch { return true; } }), true);
  const authorize = (action, username = 'media-admin') => control.evaluate(async ({ action, username }) => {
    try { await window.student.command('admin', { action, username, password: 'teacher-test-password' }); return true; }
    catch { return false; }
  }, { action, username });
  assert.equal(await authorize('permissions'), false);
  // 两个逻辑摄像头映射到 Chromium 测试摄像头。没有访问物理镜头或麦克风。
  await watch.evaluate(() => {
    const OriginalPeer = window.RTCPeerConnection;
    window.qualityPeers = [];
    window.RTCPeerConnection = class extends OriginalPeer { constructor(configuration) { super(configuration); window.qualityPeers.push(this); } };
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.testMediaStreams = [];
    window.testCameraTracks = [];
    window.testCameraSelections = [];
    window.testMicrophoneSelections = [];
    navigator.mediaDevices.getDisplayMedia=({audio})=>original({video:true,audio});
    navigator.mediaDevices.enumerateDevices = async () => [
      ...['test-camera-a', 'test-camera-b'].map((id, index) => ({ kind: 'videoinput', deviceId: id, label: `测试摄像头 ${index + 1}` })),
      ...['test-mic-a', 'test-mic-b', 'test-mic-busy'].map((id, index) => ({kind:'audioinput',deviceId:id,label:`测试麦克风 ${index+1}`})),
    ];
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      if (window.failCamera && constraints.video) throw new DOMException('Device busy','NotReadableError');
      if (window.failMicrophone && constraints.audio) throw new DOMException('Permission denied','NotAllowedError');
      if (constraints.video?.deviceId) {
        window.testCameraSelections.push(constraints.video.deviceId.exact);
        constraints = { ...constraints, video: { ...constraints.video } };
        delete constraints.video.deviceId;
      }
      if (constraints.audio?.deviceId) {
        const requested=constraints.audio.deviceId.exact;
        if (requested==='test-mic-busy') throw new DOMException('Device busy','NotReadableError');
        window.testMicrophoneSelections.push(requested);
        constraints={...constraints,audio:{...constraints.audio}};
        delete constraints.audio.deviceId;
      }
      const stream = await original(constraints);
      window.testMediaStreams.push(stream);
      if (constraints.video) window.testCameraTracks.push(...stream.getVideoTracks());
      return stream;
    };
  });
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.addCookies([{ name: 'classroom_session', value: admin.cookie.slice('classroom_session='.length), url: origin, httpOnly: true, sameSite: 'Strict' }]);
  const page = await context.newPage();
  await page.goto(`${origin}/#classroom/${classroom.id}`);
  await page.locator('#watch-settings summary').click();
  await page.waitForFunction(() => document.querySelector('#screen-video')?.videoWidth > 0);
  await page.locator('#route[data-route=direct]').waitFor();
  assert.equal(await watch.evaluate(() => window.testMediaStreams.length), 0);
  await watch.evaluate(()=>window.failCamera=true);
  await page.getByRole('button',{name:'摄像头',exact:true}).click();
  await page.locator('#screen-mode[aria-pressed=true]').waitFor();
  await page.locator('#media-permission-status').getByText(/教室摄像头：设备无法启动/).waitFor();
  await page.waitForFunction(()=>document.querySelector('#screen-video')?.videoWidth>0);
  await watch.evaluate(()=>window.failCamera=false);
  await page.getByRole('button',{name:'摄像头',exact:true}).click();
  await page.getByLabel('接收系统声音').check();
  const microphoneSource=page.getByLabel('教室麦克风来源',{exact:true});
  const listenToMicrophone=page.getByLabel('接收教室麦克风',{exact:true});
  await microphoneSource.waitFor({state:'hidden'});
  await watch.evaluate(()=>window.failMicrophone=true);
  await listenToMicrophone.check();
  await page.locator('#media-permission-status').getByText(/教室麦克风：系统拒绝访问/).waitFor();
  await page.waitForFunction(() => document.querySelector('#screen-video')?.videoWidth > 0 && document.querySelector('#remote-system-audio')?.srcObject);
  assert.equal(await control.locator('#error').textContent(), '');
  await watch.evaluate(()=>window.failMicrophone=false);
  await listenToMicrophone.uncheck();
  await watch.evaluate(()=>new Promise(resolve=>setTimeout(resolve,300)));
  await listenToMicrophone.check();
  await page.waitForFunction(() => document.querySelector('#screen-video')?.videoWidth > 0 && document.querySelector('#remote-microphone-audio')?.srcObject?.getAudioTracks().length === 1);
  await microphoneSource.waitFor({state:'visible'});
  await microphoneSource.selectOption('test-mic-a');
  await page.getByText('已切换麦克风。',{exact:true}).waitFor();
  assert.equal(await page.locator('#remote-system-audio').evaluate((audio) => audio.srcObject.getAudioTracks().length), 1);
  await waitForSharingTooltip('共享中：系统声音、麦克风、摄像头 · 1 人');
  const beforeSwitch=await page.evaluate(()=>({
    video:document.querySelector('#screen-video').srcObject.id,
    frame:document.querySelector('#screen-video').currentTime,
    microphone:document.querySelector('#remote-microphone-audio').srcObject.id,
  }));
  const originalSender=await watch.evaluate(()=>window.qualityPeers.find(peer=>peer.connectionState==='connected').getSenders().filter(sender=>sender.track.kind==='audio').at(-1).track.id);
  await microphoneSource.selectOption('test-mic-b');
  await page.getByText('已切换麦克风。',{exact:true}).waitFor();
  await page.waitForFunction(({video,frame,microphone})=>{
    const active=document.querySelector('#screen-video');
    return active.srcObject?.id===video && active.currentTime>frame &&
      document.querySelector('#remote-microphone-audio').srcObject?.id===microphone;
  },beforeSwitch);
  assert.notEqual(await watch.evaluate(()=>window.qualityPeers.find(peer=>peer.connectionState==='connected').getSenders().filter(sender=>sender.track.kind==='audio').at(-1).track.id),originalSender);
  assert.deepEqual(await watch.evaluate(()=>window.testMicrophoneSelections),['test-mic-a','test-mic-b']);
  await microphoneSource.selectOption('test-mic-busy');
  await page.getByText(/麦克风切换失败/).waitFor();
  assert.equal(await microphoneSource.inputValue(),'test-mic-b');
  assert.equal(await page.locator('#screen-video').evaluate(video=>video.srcObject.id),beforeSwitch.video);
  await page.getByLabel('教室摄像头', { exact: true }).selectOption('test-camera-b');
  await page.getByLabel('接收系统声音', { exact: true }).uncheck();
  await page.waitForFunction(()=>!document.querySelector('#remote-system-audio').srcObject);
  await page.waitForFunction(() => document.querySelector('#screen-video')?.videoWidth > 0 && document.querySelector('#remote-microphone-audio')?.srcObject);
  assert.equal(await page.locator('#remote-system-audio').evaluate((audio) => audio.srcObject), null);
  assert.deepEqual(await watch.evaluate(() => window.testCameraSelections), ['test-camera-b']);
  const secondViewer = await context.newPage();
  await secondViewer.addInitScript(() => Object.defineProperty(document, 'hidden', {value:true, configurable:true}));
  await secondViewer.goto(`${origin}/#classroom/${classroom.id}`);
  await secondViewer.locator('#watch-settings summary').click();
  await until(() => watch.evaluate(() => window.qualityPeers.some(peer => peer.connectionState === 'connected' &&
    peer.getSenders().some(sender => sender.track?.kind === 'video' && sender.getParameters().encodings[0]?.active === false))));
  assert.equal(await secondViewer.locator('#screen-video').evaluate(video => video.videoWidth), 0);
  await setPageHidden(secondViewer, false);
  await secondViewer.waitForFunction(() => document.querySelector('#screen-video')?.videoWidth > 0);
  assert.equal(await page.locator('#remote-microphone-audio').evaluate((audio) => audio.srcObject.getAudioTracks().length), 1);
  await secondViewer.getByRole('button',{name:'摄像头',exact:true}).click();
  await secondViewer.getByLabel('教室摄像头', { exact: true }).selectOption('test-camera-b');
  await secondViewer.getByLabel('接收教室麦克风', { exact: true }).check();
  await secondViewer.getByLabel('接收系统声音', { exact: true }).uncheck();
  await secondViewer.waitForFunction(() => document.querySelector('#screen-video')?.videoWidth > 0 && document.querySelector('#remote-microphone-audio')?.srcObject);
  await waitForSharingTooltip('共享中：麦克风、摄像头 · 2 人');
  await page.locator('#route[data-route=direct]').waitFor();
  await until(async()=>JSON.stringify((await platform('/diagnostics')).body.devices[0].routes)==='["direct","direct"]');
  const tracksBeforeQuality = await page.evaluate(() => ({ video: document.querySelector('#screen-video').srcObject.id, microphone: document.querySelector('#remote-microphone-audio').srcObject.id }));
  await page.getByLabel('画质', { exact: true }).selectOption('smooth');
  await page.getByText('已应用：流畅 · 目标 30 帧/秒', { exact: true }).waitFor();
  await secondViewer.getByLabel('画质', { exact: true }).selectOption('high');
  await secondViewer.getByText('已应用：高清 · 目标 30 帧/秒', { exact: true }).waitFor();
  const senderParameters = await watch.evaluate(() => window.qualityPeers.filter((peer) => peer.connectionState === 'connected').map((peer) => peer.getSenders().find((sender) => sender.track?.kind === 'video').getParameters()));
  assert.deepEqual(senderParameters.map((parameters) => parameters.encodings[0].maxBitrate).sort((a, b) => a - b), [650000, 3500000]);
  assert.ok(senderParameters.every((parameters) => parameters.encodings[0].maxFramerate === 30 && parameters.degradationPreference === 'maintain-framerate'));
  assert.deepEqual(await page.evaluate(() => ({ video: document.querySelector('#screen-video').srcObject.id, microphone: document.querySelector('#remote-microphone-audio').srcObject.id })), tracksBeforeQuality);
  await page.getByText(/实际画面：\d+×\d+ · \d+ 帧\/秒/).waitFor();
  const outbound = () => watch.evaluate(async () => {
    const results = {};
    for (const peer of [...window.qualityPeers]) {
      // A probe can close while awaiting getStats() on the preceding peer.
      if (peer.connectionState !== 'connected') continue;
      const sender = peer.getSenders().find(item => item.track?.kind === 'video');
      const encoding = sender.getParameters().encodings[0];
      const audioActive = peer.getSenders().filter(item => item.track?.kind === 'audio')
        .flatMap(item => item.getParameters().encodings.map(encoding => encoding.active));
      const totals = { active: encoding.active, fps:encoding.maxFramerate, audioActive, video: 0, audio: 0 };
      for (const stat of (await peer.getStats()).values()) {
        if (stat.type === 'outbound-rtp') totals[stat.kind] += stat.bytesSent;
      }
      results[encoding.maxBitrate] = totals;
    }
    return results;
  });
  const initial = await outbound();
  assert.ok(initial[650000].video > 0 && initial[650000].audio > 0 && initial[3500000].video > 0);
  await setPageHidden(page, true);
  await until(async () => (await outbound())[650000]?.active === false);
  await page.getByLabel('画质', { exact: true }).selectOption('standard');
  await page.getByText('已应用：标准 · 目标 30 帧/秒', { exact: true }).waitFor();
  assert.equal((await outbound())[1800000].active, false);
  await page.getByLabel('画质', { exact: true }).selectOption('smooth');
  await page.getByText('已应用：流畅 · 目标 30 帧/秒', { exact: true }).waitFor();
  const paused = await outbound();
  await until(async () => {
    const current = await outbound();
    return current[650000]?.audio > paused[650000].audio && current[3500000]?.video > paused[3500000].video;
  });
  const later = await outbound();
  assert.equal(later[650000].active, false);
  assert.equal(later[650000].video, paused[650000].video);
  assert.equal(later[3500000].active, true);
  await setPageHidden(page, false);
  await until(async () => {
    const current = (await outbound())[650000];
    return current?.active && current.video > later[650000].video;
  });
  assert.deepEqual(await page.evaluate(() => ({ video: document.querySelector('#screen-video').srcObject.id, microphone: document.querySelector('#remote-microphone-audio').srcObject.id })), tracksBeforeQuality);
  assert.deepEqual(await watch.evaluate(() => window.testCameraSelections), ['test-camera-b']);

  await page.getByLabel('接收系统声音', { exact: true }).check();
  await page.waitForFunction(() => document.querySelector('#remote-system-audio').srcObject &&
    document.querySelector('#remote-microphone-audio').srcObject);
  const relayWatch = await page.locator('#screen-video').evaluate(video => video.srcObject.id);
  await watch.evaluate(() => {
    const getStats = RTCPeerConnection.prototype.getStats;
    window.testPath = {relay:true, bandwidth:5_000_000};
    RTCPeerConnection.prototype.getStats = async function (...args) {
      const stats = await getStats.apply(this, args);
      if (!window.testPath.relay || (!window.testPath.screen && this.getSenders().filter(s=>s.track?.kind==='audio').length !== 2)) return stats;
      const routed = new Map(stats);
      for (const sample of stats.values()) {
        if (sample.type==='outbound-rtp' && sample.kind==='video') routed.set(sample.id,{...sample,qualityLimitationReason:'none'});
      }
      for (const transport of stats.values()) {
        const pair = stats.get(transport.selectedCandidatePairId);
        const candidate = stats.get(pair?.localCandidateId);
        if (candidate) {
          routed.set(candidate.id, {...candidate, candidateType:'relay'});
          routed.set(pair.id, {...pair, availableOutgoingBitrate:window.testPath.bandwidth});
        }
      }
      return routed;
    };
  });
  await page.evaluate(() => {
    const getStats = RTCPeerConnection.prototype.getStats;
    window.simulateRelay = true;
    RTCPeerConnection.prototype.getStats = async function (...args) {
      const stats = await getStats.apply(this, args);
      if (!window.simulateRelay) return stats;
      const routed = new Map(stats);
      for (const transport of stats.values()) {
        const pair = stats.get(transport.selectedCandidatePairId);
        const candidate = stats.get(pair?.localCandidateId);
        if (candidate) routed.set(candidate.id, {...candidate, candidateType:'relay'});
      }
      return routed;
    };
  });
  await page.locator('#route[data-route=relay]').waitFor();
  await page.getByText('中继 · 省流',{exact:true}).waitFor();
  assert.equal(await page.getByLabel('画质',{exact:true}).isDisabled(),true);
  assert.equal(await page.getByLabel('画质',{exact:true}).inputValue(),'smooth');
  await until(async()=> (await outbound())[600000]?.fps === 24);
  await page.waitForFunction(() => document.querySelector('#screen-video').videoWidth === 640 &&
    document.querySelector('#screen-video').videoHeight === 360);
  await setPageHidden(page, true);
  await until(async () => {
    const current = (await outbound())[600000];
    return current && !current.active && current.audioActive.length === 2 && current.audioActive.every(active => !active);
  });
  const quiet = await outbound();
  await until(async () => (await outbound())[3500000]?.video > quiet[3500000].video);
  const stillQuiet = await outbound();
  assert.equal(stillQuiet[600000].video, quiet[600000].video);
  // Chromium can finish sending a tiny audio packet queued just before the encodings became inactive.
  assert.ok(stillQuiet[600000].audio - quiet[600000].audio <= 32);
  await setPageHidden(page, false);
  await until(async () => {
    const current = (await outbound())[600000];
    return current?.active && current.audioActive.every(Boolean) &&
      current.video > stillQuiet[600000].video && current.audio > stillQuiet[600000].audio;
  });
  await watch.evaluate(() => { window.testPath.bandwidth = 200_000; });
  await until(async()=> (await outbound())[450000]?.fps === 20);
  await until(async()=> (await outbound())[300000]?.fps === 15);
  const stillPlaying = await page.locator('#screen-video').evaluate(video => ({id:video.srcObject.id,time:video.currentTime}));
  await page.waitForFunction(({id,time})=>{
    const video=document.querySelector('#screen-video');
    return video.srcObject?.id===id && video.currentTime>time;
  },stillPlaying);
  assert.equal(await page.locator('#screen-video').evaluate(video=>video.srcObject.id), relayWatch);
  await watch.evaluate(() => { window.testPath.relay = false; });
  await page.evaluate(() => { window.simulateRelay = false; });
  await until(async()=> (await outbound())[650000]?.fps === 30);
  await until(() => page.getByLabel('画质',{exact:true}).isEnabled());
  assert.equal(await page.getByLabel('画质',{exact:true}).inputValue(),'smooth');
  assert.equal(await page.locator('#screen-video').evaluate(video=>video.srcObject.id),relayWatch);
  await page.getByLabel('接收系统声音', { exact: true }).uncheck();
  await listenToMicrophone.uncheck();
  await microphoneSource.waitFor({state:'hidden'});
  await listenToMicrophone.check();
  await microphoneSource.waitFor({state:'visible'});
  assert.equal(await microphoneSource.inputValue(),'test-mic-b');
  await page.close();
  await waitForSharingTooltip('共享中：麦克风、摄像头 · 1 人');
  await watch.evaluate(() => {
    // Render a moving 720p slide independently of the synthetic webcam.
    navigator.mediaDevices.getDisplayMedia = () => {
      const canvas = Object.assign(document.createElement('canvas'), {width:1280, height:720});
      const painter = canvas.getContext('2d');
      const stream = canvas.captureStream(30);
      window.testMediaStreams.push(stream);
      let frame = 0;
      const timer = setInterval(() => {
        if (!stream.active) return clearInterval(timer);
        painter.fillStyle = 'white';
        painter.fillRect(0, 0, 1280, 720);
        painter.fillStyle = '#182a48';
        painter.font = '18px sans-serif';
        for (let row=0; row<15; row++) painter.fillText(`课堂示例 第 ${row+1} 行  2026-12  ${row*23}`,40,45+row*38);
        painter.fillRect(500+(frame++ % 40)*10, 320, 35, 35);
      }, 33);
      return stream;
    };
    Object.assign(window.testPath, {relay:true, screen:true, bandwidth:5_000_000});
  });
  await secondViewer.setViewportSize({width:390,height:844});
  await secondViewer.getByRole('button',{name:'屏幕',exact:true}).click();
  await until(async()=> (await outbound())[800000]?.fps === 10);
  await secondViewer.waitForFunction(() => {
    const video=document.querySelector('#screen-video');
    return video.videoWidth===1280 && video.videoHeight===720 && video.currentTime>0;
  });
  assert.equal(await secondViewer.getByLabel('画质',{exact:true}).isDisabled(),true);
  await watch.evaluate(() => { window.testPath.relay = false; });
  await until(() => secondViewer.getByLabel('画质',{exact:true}).isEnabled());
  assert.equal(await secondViewer.locator('#screen-video').evaluate((video) => video.videoWidth > 0), true);
  assert.equal(await watch.evaluate(() => window.testMediaStreams.some((stream) => stream.getTracks().some((track) => track.readyState === 'live'))), true);
  assert.equal((await admin(endpoint,{camera:false,microphone:false})).status,409);
  await waitForSharingTooltip('共享中：屏幕、麦克风 · 1 人');
  const oldScreen = await secondViewer.locator('#screen-video').evaluate(video=>video.srcObject.id);
  await watch.evaluate(() => {
    const replace = RTCRtpSender.prototype.replaceTrack;
    const timer = window.setTimeout;
    window.setTimeout = (fn,ms,...args)=>timer(fn,ms===9000 ? 450 : ms,...args);
    RTCRtpSender.prototype.replaceTrack = function(track) {
      if (track?.kind !== 'audio') return replace.call(this,track);
      RTCRtpSender.prototype.replaceTrack = replace;
      window.testHungMicrophone = true;
      return new Promise(()=>{});
    };
  });
  const secondMicrophone = secondViewer.getByLabel('教室麦克风来源',{exact:true});
  if (!await secondViewer.locator('#watch-settings').evaluate(settings=>settings.open)) {
    await secondViewer.locator('#watch-settings summary').click();
  }
  await secondMicrophone.selectOption('test-mic-a');
  await until(() => watch.evaluate(()=>window.testHungMicrophone===true));
  await secondViewer.waitForFunction(oldId => {
    const video = document.querySelector('#screen-video');
    return video.srcObject?.id && video.srcObject.id!==oldId && video.videoWidth>0 &&
      !!document.querySelector('#remote-microphone-audio').srcObject;
  }, oldScreen);
  assert.equal(await secondMicrophone.inputValue(),'');
  await secondMicrophone.selectOption('test-mic-b');
  await secondViewer.getByText('已切换麦克风。',{exact:true}).waitFor();

  await secondViewer.evaluate(()=>localStorage.setItem('classroom-quality-screen','high'));
  await secondViewer.getByRole('button',{name:'摄像头',exact:true}).click();
  await secondViewer.getByLabel('直连时显示双画面').check();
  await secondViewer.locator('.video-surface[data-dual]').waitFor();
  const savedCameraQuality = await secondViewer.evaluate(()=>localStorage.getItem('classroom-quality-camera'));
  let reconnectedSocket=false;
  secondViewer.on('websocket',socket=>{if(new URL(socket.url()).pathname==='/socket') reconnectedSocket=true;});
  // There is no spare viewing slot during the fallback.
  assert.equal((await platform('/server-protection/watch-limit',{maxWatches:1})).status,200);
  await watch.evaluate(() => {
    window.failCamera=true;
    for (const track of window.testCameraTracks.filter(track=>track.readyState==='live')) {
      track.stop();
      track.dispatchEvent(new Event('ended'));
    }
  });
  await secondViewer.locator('#screen-mode[aria-pressed=true]').waitFor();
  await secondViewer.waitForFunction(()=>{
    const screen = document.querySelector('#screen-video');
    return screen.videoWidth===1280 && screen.currentTime>0 && !!document.querySelector('#remote-microphone-audio').srcObject;
  });
  assert.equal(reconnectedSocket,false);
  assert.equal(await secondViewer.getByLabel('画质',{exact:true}).inputValue(),'high');
  await until(async()=> (await outbound())[3000000]?.fps===20);
  await secondViewer.getByLabel('直连时显示双画面').uncheck();
  const restoredScreen = await secondViewer.locator('#screen-video').evaluate(video=>video.srcObject.id);
  await setPageHidden(secondViewer,true);
  await until(async()=> (await outbound())[3000000]?.active===false);
  const pausedScreen = (await outbound())[3000000].video;
  await setPageHidden(secondViewer,false);
  await until(async()=> {
    const current=(await outbound())[3000000];
    return current?.active && current.video>pausedScreen;
  });
  assert.equal(await secondViewer.locator('#screen-video').evaluate(video=>video.srcObject.id),restoredScreen);
  await secondViewer.getByLabel('画质',{exact:true}).selectOption('standard');
  await until(async()=> (await outbound())[2000000]?.fps===15);
  assert.equal(await secondViewer.evaluate(()=>localStorage.getItem('classroom-quality-camera')),savedCameraQuality);
  await waitForSharingTooltip('共享中：屏幕、麦克风 · 1 人');
  await secondViewer.close();
  await until(() => watch.evaluate(() => window.testMediaStreams.every((stream) => stream.getTracks().every((track) => track.readyState === 'ended'))));
  // The next device-state poll may already have replaced the version tooltip with the idle online status.
  const idleVersionTooltip='教室连接学生端 · '+await electron.evaluate(({app})=>app.getVersion());
  await until(()=>electron.evaluate((_modules,versionTooltip)=>
    [versionTooltip,'教室连接学生端 · 在线'].includes(globalThis.testSharingTooltip),idleVersionTooltip));
  assert.equal(await authorize('exit', 'wrong-admin'), false);
  // 调试器会阻止 app.quit 完成进程退出；在系统退出边界确认授权结果。
  await electron.evaluate(({ app }) => {
    globalThis.originalQuit = app.quit;
    globalThis.authorizedQuit = false;
    app.quit = () => { globalThis.authorizedQuit = true; };
  });
  assert.equal(await authorize('exit', 'wrong-admin'), false);
  assert.equal(await electron.evaluate(() => globalThis.authorizedQuit), false);
  assert.equal(await authorize('exit'), true);
  await until(() => electron.evaluate(() => globalThis.authorizedQuit));
  await electron.evaluate(({ app }) => { app.quit = globalThis.originalQuit; });
  const applicationPid = await electron.evaluate(() => process.pid);
  const closed = electron.waitForEvent('close');
  exited = true;
  process.kill(applicationPid);
  await closed;
  await browser.close();
});
