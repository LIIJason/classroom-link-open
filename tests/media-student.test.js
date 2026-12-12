import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { _electron, chromium } from 'playwright';
import { setup } from './helpers.js';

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

test('独立音轨、后台暂停和恢复视频、媒体切换与管理员退出', { skip: process.env.RUN_STUDENT_TEST !== '1', timeout: 100_000 }, async (t) => {
  const { school, origin } = await setup(t);
  const admin = await school('media-admin');
  const classroom = (await admin('/classrooms', { name: '媒体测试班' })).body;
  const endpoint = `/classrooms/${classroom.id}/media-sharing`;
  assert.equal((await admin(endpoint, {camera:false,microphone:false})).status, 200);
  const env = { ...process.env, CLASSROOM_SERVER: origin };
  delete env.ELECTRON_RUN_AS_NODE;
  const profile=resolve('.data',`media-test-${randomUUID()}`);
  await mkdir(profile, { recursive: true });
  const frame = Buffer.concat([Buffer.from('FRAME\n'), Buffer.alloc(320 * 240, 90), Buffer.alloc(320 * 240 / 2, 128)]);
  const cameraFile = resolve(profile,'synthetic-camera.y4m');
  await writeFile(cameraFile, Buffer.concat([Buffer.from('YUV4MPEG2 W320 H240 F20:1 Ip A1:1 C420\n'), ...Array(40).fill(frame)]));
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
  await control.locator('#configure').waitFor({ state: 'attached' });
  // 通过真实学生端申请，避免直接写入其受保护的本地凭据。
  await control.getByLabel('学校完整名称或关键词').fill('media-admin');
  await control.getByRole('button', { name: '搜索学校', exact: true }).click();
  await control.getByLabel('学校', { exact: true }).selectOption({ label: 'media-admin · 四川省成都市' });
  await control.getByLabel('班级', { exact: true }).selectOption(classroom.id);
  await control.getByRole('button', { name: '提交接入申请', exact: true }).click();
  await control.getByText('等待学校管理员批准接入', { exact: true }).waitFor();
  const devices = (await admin('/devices')).body.devices;
  const pending = devices[0];
  await admin('/devices/approval', { deviceIds: [pending.id], replace: false });
  await until(async () => (await admin('/devices')).body.devices.some((item) => item.id === pending.id && item.online));
  assert.equal(await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith('/student/index.html')).isVisible()), false);
  await control.locator('#admin-panel').waitFor({ state: 'attached' });
  await until(() => control.locator('#admin-panel').isVisible());
  assert.equal(await control.locator('#admin-actions').isHidden(), true);
  assert.equal(await control.locator('#unbound-exit').isHidden(), true);
  await control.getByLabel('学校管理员邮箱或用户名', { exact: true }).fill('media-admin');
  await control.getByLabel('学校管理员密码', { exact: true }).fill('incorrect-password');
  await control.getByRole('button', { name: '验证管理员身份', exact: true }).click();
  await control.getByText(/请使用本校学校管理员账号授权/).waitFor();
  assert.equal(await control.locator('#admin-actions').isHidden(), true);
  await control.getByLabel('学校管理员密码', { exact: true }).fill('school-test-password');
  await control.getByRole('button', { name: '验证管理员身份', exact: true }).click();
  await control.getByRole('button', { name: '授权退出学生端', exact: true }).waitFor();
  assert.equal(await control.locator('#admin-settings input[type=checkbox]').count(), 0);
  await electron.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find((item) => item.webContents.getURL().endsWith('/student/index.html'));
    window.show();
    window.close();
  });
  await until(() => control.locator('#admin-actions').isHidden());
  assert.equal(await control.getByLabel('学校管理员密码', { exact: true }).inputValue(), '');
  assert.equal(await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith('/student/index.html')).isVisible()), false);
  assert.deepEqual(await control.evaluate(() => window.student.command('media-permissions')), { microphone: false, camera: false });
  assert.equal(await control.evaluate(async () => { try { await window.student.command('request-exit'); return false; } catch { return true; } }), true);
  assert.equal(await control.evaluate(async () => { try { await navigator.mediaDevices.getUserMedia({ audio: true }); return false; } catch { return true; } }), true);
  const authorize = (action, username = 'media-admin') => control.evaluate(async ({ action, username }) => {
    try { await window.student.command('admin', { action, username, password: 'school-test-password' }); return true; }
    catch { return false; }
  }, { action, username });
  assert.equal(await authorize('permissions'), false);
  assert.equal((await admin(endpoint, {camera:true,microphone:true})).status, 200);
  await until(() => control.evaluate(async () => {
    const permissions = await window.student.command('media-permissions');
    return permissions.camera && permissions.microphone;
  }));
  // 两个逻辑摄像头映射到 Chromium 测试摄像头。没有访问物理镜头或麦克风。
  await control.evaluate(() => {
    const OriginalPeer = window.RTCPeerConnection;
    window.qualityPeers = [];
    window.RTCPeerConnection = class extends OriginalPeer { constructor(configuration) { super(configuration); window.qualityPeers.push(this); } };
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.testMediaStreams = [];
    window.testCameraSelections = [];
    window.testMicrophoneSelections = [];
    navigator.mediaDevices.getDisplayMedia=({audio})=>original({video:true,audio});
    navigator.mediaDevices.enumerateDevices = async () => [
      ...['test-camera-a', 'test-camera-b'].map((id, index) => ({ kind: 'videoinput', deviceId: id, label: `测试摄像头 ${index + 1}` })),
      ...['test-mic-a', 'test-mic-b', 'test-mic-busy'].map((id, index) => ({kind:'audioinput',deviceId:id,label:`测试麦克风 ${index+1}`})),
    ];
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      if (window.failCamera && constraints.video) throw new DOMException('Device busy','NotReadableError');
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
  await control.evaluate(()=>window.failCamera=true);
  await page.getByRole('button',{name:'摄像头',exact:true}).click();
  await page.locator('#screen-mode[aria-pressed=true]').waitFor();
  await page.waitForFunction(()=>document.querySelector('#screen-video')?.videoWidth>0);
  await control.evaluate(()=>window.failCamera=false);
  await page.getByRole('button',{name:'摄像头',exact:true}).click();
  await page.getByLabel('接收系统声音').check();
  const microphoneSource=page.getByLabel('教室麦克风来源',{exact:true});
  const listenToMicrophone=page.getByLabel('接收教室麦克风',{exact:true});
  await microphoneSource.waitFor({state:'hidden'});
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
  const originalSender=await control.evaluate(()=>window.qualityPeers.find(peer=>peer.connectionState==='connected').getSenders().filter(sender=>sender.track.kind==='audio').at(-1).track.id);
  await microphoneSource.selectOption('test-mic-b');
  await page.getByText('已切换麦克风。',{exact:true}).waitFor();
  await page.waitForFunction(({video,frame,microphone})=>{
    const active=document.querySelector('#screen-video');
    return active.srcObject?.id===video && active.currentTime>frame &&
      document.querySelector('#remote-microphone-audio').srcObject?.id===microphone;
  },beforeSwitch);
  assert.notEqual(await control.evaluate(()=>window.qualityPeers.find(peer=>peer.connectionState==='connected').getSenders().filter(sender=>sender.track.kind==='audio').at(-1).track.id),originalSender);
  assert.deepEqual(await control.evaluate(()=>window.testMicrophoneSelections),['test-mic-a','test-mic-b']);
  await microphoneSource.selectOption('test-mic-busy');
  await page.getByText(/麦克风切换失败/).waitFor();
  assert.equal(await microphoneSource.inputValue(),'test-mic-b');
  assert.equal(await page.locator('#screen-video').evaluate(video=>video.srcObject.id),beforeSwitch.video);
  await page.getByLabel('教室摄像头', { exact: true }).selectOption('test-camera-b');
  await page.getByLabel('接收系统声音', { exact: true }).uncheck();
  await page.waitForFunction(()=>!document.querySelector('#remote-system-audio').srcObject);
  await page.waitForFunction(() => document.querySelector('#screen-video')?.videoWidth > 0 && document.querySelector('#remote-microphone-audio')?.srcObject);
  assert.equal(await page.locator('#remote-system-audio').evaluate((audio) => audio.srcObject), null);
  assert.deepEqual(await control.evaluate(() => window.testCameraSelections), ['test-camera-b']);
  const secondViewer = await context.newPage();
  await secondViewer.addInitScript(() => Object.defineProperty(document, 'hidden', {value:true, configurable:true}));
  await secondViewer.goto(`${origin}/#classroom/${classroom.id}`);
  await secondViewer.locator('#watch-settings summary').click();
  await until(() => control.evaluate(() => window.qualityPeers.some(peer => peer.connectionState === 'connected' &&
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
  await until(async()=>JSON.stringify((await admin('/diagnostics')).body.devices[0].routes)==='["direct","direct"]');
  const tracksBeforeQuality = await page.evaluate(() => ({ video: document.querySelector('#screen-video').srcObject.id, microphone: document.querySelector('#remote-microphone-audio').srcObject.id }));
  await page.getByLabel('画质', { exact: true }).selectOption('smooth');
  await page.getByText('已应用：流畅 · 目标 30 帧/秒', { exact: true }).waitFor();
  await secondViewer.getByLabel('画质', { exact: true }).selectOption('high');
  await secondViewer.getByText('已应用：高清 · 目标 30 帧/秒', { exact: true }).waitFor();
  const senderParameters = await control.evaluate(() => window.qualityPeers.filter((peer) => peer.connectionState === 'connected').map((peer) => peer.getSenders().find((sender) => sender.track?.kind === 'video').getParameters()));
  assert.deepEqual(senderParameters.map((parameters) => parameters.encodings[0].maxBitrate).sort((a, b) => a - b), [650000, 3500000]);
  assert.ok(senderParameters.every((parameters) => parameters.encodings[0].maxFramerate === 30 && parameters.degradationPreference === 'maintain-framerate'));
  assert.deepEqual(await page.evaluate(() => ({ video: document.querySelector('#screen-video').srcObject.id, microphone: document.querySelector('#remote-microphone-audio').srcObject.id })), tracksBeforeQuality);
  await page.getByText(/实际画面：\d+×\d+ · \d+ 帧\/秒/).waitFor();
  const outbound = () => control.evaluate(async () => {
    const results = {};
    for (const peer of window.qualityPeers.filter(peer => peer.connectionState === 'connected')) {
      const sender = peer.getSenders().find(item => item.track?.kind === 'video');
      const encoding = sender.getParameters().encodings[0];
      const audioActive = peer.getSenders().filter(item => item.track?.kind === 'audio')
        .flatMap(item => item.getParameters().encodings.map(encoding => encoding.active));
      const totals = { active: encoding.active, audioActive, video: 0, audio: 0 };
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
  assert.deepEqual(await control.evaluate(() => window.testCameraSelections), ['test-camera-b']);

  await page.getByLabel('接收系统声音', { exact: true }).check();
  await page.waitForFunction(() => document.querySelector('#remote-system-audio').srcObject &&
    document.querySelector('#remote-microphone-audio').srcObject);
  const relayWatch = await page.locator('#screen-video').evaluate(video => video.srcObject.id);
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
  await setPageHidden(page, true);
  await until(async () => {
    const current = (await outbound())[650000];
    return current && !current.active && current.audioActive.length === 2 && current.audioActive.every(active => !active);
  });
  const quiet = await outbound();
  await until(async () => (await outbound())[3500000]?.video > quiet[3500000].video);
  const stillQuiet = await outbound();
  assert.equal(stillQuiet[650000].video, quiet[650000].video);
  assert.equal(stillQuiet[650000].audio, quiet[650000].audio);
  await setPageHidden(page, false);
  await until(async () => {
    const current = (await outbound())[650000];
    return current?.active && current.audioActive.every(Boolean) &&
      current.video > stillQuiet[650000].video && current.audio > stillQuiet[650000].audio;
  });
  assert.equal(await page.locator('#screen-video').evaluate(video=>video.srcObject.id), relayWatch);
  await page.evaluate(() => { window.simulateRelay = false; });
  await page.getByLabel('接收系统声音', { exact: true }).uncheck();
  await listenToMicrophone.uncheck();
  await microphoneSource.waitFor({state:'hidden'});
  await listenToMicrophone.check();
  await microphoneSource.waitFor({state:'visible'});
  assert.equal(await microphoneSource.inputValue(),'test-mic-b');
  await page.close();
  await waitForSharingTooltip('共享中：麦克风、摄像头 · 1 人');
  assert.equal(await secondViewer.locator('#screen-video').evaluate((video) => video.videoWidth > 0), true);
  assert.equal(await control.evaluate(() => window.testMediaStreams.some((stream) => stream.getTracks().some((track) => track.readyState === 'live'))), true);
  const management = await context.newPage();
  await management.goto(origin);
  const setSharing = async (label, value) => {
    await management.getByText('更多 ⋯', {exact:true}).click();
    await management.getByRole('button', {name:'媒体共享',exact:true}).click();
    await management.getByRole('combobox', {name:label,exact:true}).selectOption(value);
    await management.getByRole('button', {name:'保存共享设置',exact:true}).click();
    await management.getByRole('dialog').waitFor({state:'hidden'});
  };
  await setSharing('教室麦克风', '0');
  await until(() => control.evaluate(() => window.testMediaStreams.every((stream) => stream.getTracks().every((track) => track.readyState === 'ended'))));
  assert.deepEqual(await control.evaluate(() => window.student.command('media-permissions')), {camera:true,microphone:false});
  await secondViewer.reload();
  await secondViewer.locator('#watch-settings summary').click();
  await setPageHidden(secondViewer, false);
  await secondViewer.waitForFunction(() => document.querySelector('#screen-video')?.videoWidth > 0);
  await secondViewer.getByLabel('接收系统声音',{exact:true}).uncheck();
  await secondViewer.getByRole('button',{name:'摄像头',exact:true}).click();
  await secondViewer.waitForFunction(() => document.querySelector('#camera-mode')?.getAttribute('aria-pressed') === 'true' && document.querySelector('#screen-video')?.videoWidth > 0);
  await waitForSharingTooltip('共享中：摄像头 · 1 人');
  await setSharing('教室摄像头', '0');
  await until(() => control.evaluate(() => window.testMediaStreams.every((stream) => stream.getTracks().every((track) => track.readyState === 'ended'))));
  assert.deepEqual(await control.evaluate(() => window.student.command('media-permissions')), {camera:false,microphone:false});
  await secondViewer.close();
  await until(() => control.evaluate(() => window.testMediaStreams.every((stream) => stream.getTracks().every((track) => track.readyState === 'ended'))));
  await waitForSharingTooltip('教室连接学生端 · '+await electron.evaluate(({app})=>app.getVersion()));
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
