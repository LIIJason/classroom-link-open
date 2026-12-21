import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {_electron, chromium} from 'playwright';
import {mkdir,writeFile,readFile,rename} from 'node:fs/promises';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createRequire} from 'node:module';
import { bindStudent, setup, seedMediaConsent } from './helpers.js';

const qaDirectory = process.env.CLASSROOM_TEST_PROFILE_ROOT ?? '.data/qa';

test('学生端启动异常在退出前写入本地诊断文件',{skip:process.platform!=='win32',timeout:20000},async()=>{
  const data=resolve(qaDirectory,'startup-failure-'+randomUUID());
  await mkdir(data,{recursive:true});
  await writeFile(join(data,'inbox.json'),'not valid JSON');
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
  const electron=createRequire(import.meta.url)('electron');
  await promisify(execFile)(electron,[resolve('.'),`--classroom-data=${data}`,'--background'],{env,windowsHide:true,timeout:12000});
  const result=JSON.parse(await readFile(join(data,'updates','startup.json'),'utf8'));
  assert.equal(result.startup.status,'failed');
  assert.deepEqual(result.lastStartupFailure,result.startup);
  assert.deepEqual(Object.keys(result.startup).sort(),['at','stage','status','version']);
});

test('播放回执已保存但本地写入受阻，学生端重启后恢复记录并继续队列',{skip:process.platform!=='win32',timeout:60000},async t=>{
  const {teacher,origin}=await setup(t),owner=await teacher('journal-restart');
  const data=resolve(qaDirectory,'journal-restart-'+randomUUID());
  const env={...process.env,CLASSROOM_SERVER:origin};
  delete env.ELECTRON_RUN_AS_NODE;
  let app;
  t.after(async()=>{if(app)await app.close();});
  async function launch(){
    app=await _electron.launch({args:[resolve('.'),`--classroom-data=${data}`,'--background'],env});
    t.diagnostic(`隔离学生端 PID ${app.process().pid}，回环服务 ${origin}`);
    for(let i=0;i<100;i++){
      const control=app.windows().find(page=>page.url().endsWith('/student/index.html'));
      if(control)return control;
      await new Promise(done=>setTimeout(done,100));
    }
    assert.fail('学生端未打开');
  }
  const journal=async()=>JSON.parse(await readFile(join(data,'inbox.json'),'utf8')).entries;
  const first=await launch();
  const device=await bindStudent(first,owner,'重启恢复班');
  const mockPlayers=()=>{window.players=[];window.Audio=class {
    play(){window.players.push(this);}
    pause(){}
  };};
  const firstOverlay=app.windows().find(page=>page.url().endsWith('/student/overlay.html'));
  await firstOverlay.evaluate(mockPlayers);
  await first.waitForFunction(async()=>(await window.student.command('state')).connected);
  const ids=[];
  for(let i=0;i<2;i++){
    const response=await fetch(origin+'/api/classrooms/'+device.classroomId+'/messages/voice',{
      method:'POST',headers:{Cookie:owner.cookie,'X-Classroom-Request':'1','X-Message-Id':randomUUID(),'Content-Type':'audio/wav'},
      body:Buffer.from('RIFF0000WAVEfmt '+'0'.repeat(100)),
    });
    assert.equal(response.status,202);
    ids.push((await response.json()).message.id);
  }
  async function waitPlayed(id){
    for(let n=0;n<50;n++){
      if((await owner('/messages/'+id)).body.message.status==='played')return;
      await new Promise(done=>setTimeout(done,100));
    }
    assert.fail('服务端未保存播放结果');
  }
  await firstOverlay.waitForFunction(()=>window.players.length===1);
  for(let i=0;i<50 && (await journal()).length<2;i++)await new Promise(done=>setTimeout(done,100));
  const blocked=join(data,'inbox.json.tmp');
  await mkdir(blocked);
  await firstOverlay.evaluate(()=>window.players[0].onended());
  await waitPlayed(ids[0]);
  await app.close();
  app=null;
  assert.deepEqual((await journal()).map(e=>e.status),['playing','received']);
  const second=await launch();
  const secondOverlay=app.windows().find(page=>page.url().endsWith('/student/overlay.html'));
  await secondOverlay.evaluate(mockPlayers);
  await second.waitForFunction(async()=>(await window.student.command('state')).connected);
  assert.equal(await secondOverlay.evaluate(()=>window.players.length),0);
  await rename(blocked,blocked+'.released');
  await secondOverlay.waitForFunction(()=>window.players.length===1,null,{timeout:12000});
  await secondOverlay.evaluate(()=>window.players[0].onended());
  await waitPlayed(ids[1]);
  for(let i=0;i<50 && (await journal()).some(e=>e.needsAck);i++)await new Promise(done=>setTimeout(done,100));
  assert.deepEqual((await journal()).map(e=>[e.id,e.status,e.needsAck]),ids.map(id=>[id,'played',false]));
});

async function checkVoiceQueue(overlay,admin,origin,classroomId,data) {
  await overlay.evaluate(()=>{
    window.players=[];
    window.Audio=class {
      play(){window.players.push(this);}
      pause(){}
    };
  });
  const ids=[];
  for(let n=0;n<2;n++){
    const response=await fetch(origin+'/api/classrooms/'+classroomId+'/messages/voice',{
      method:'POST',headers:{Cookie:admin.cookie,'X-Classroom-Request':'1','X-Message-Id':randomUUID(),'Content-Type':'audio/wav'},
      body:Buffer.from('RIFF0000WAVEfmt '+'0'.repeat(100)),
    });
    assert.equal(response.status,202);
    ids.push((await response.json()).message.id);
  }
  async function waitStatus(id,status){
    for(let n=0;n<50;n++){
      if((await admin('/messages/'+id)).body.message.status===status)return;
      await new Promise(done=>setTimeout(done,100));
    }
    assert.fail('未收到语音回执 '+status);
  }
  await waitStatus(ids[1],'received');
  await overlay.waitForFunction(()=>window.players.length===1);
  const cache=join(data,'voice',ids[0]+'.audio');
  await rename(cache,cache+'.original');
  await mkdir(cache);
  // Block the atomic journal write until the first playback acknowledgement arrives.
  const blocked=join(data,'inbox.json.tmp');
  await mkdir(blocked);
  await overlay.evaluate(()=>window.players[0].onended());
  await waitStatus(ids[0],'played');
  assert.equal(await overlay.evaluate(()=>window.players.length),1);
  await rename(blocked,blocked+'.released');
  await overlay.waitForFunction(()=>window.players.length===2,null,{timeout:12000});
  const saved=JSON.parse(await readFile(join(data,'inbox.json'),'utf8'));
  assert.deepEqual(saved.entries.map(item=>item.status),['played','playing']);
  await overlay.evaluate(()=>window.players[1].onended());
  await waitStatus(ids[1],'played');
}

test('实际学生端上报版本和诊断，合成休眠恢复后重连，不启动屏幕或硬件采集',{skip:process.platform!=='win32',timeout:45000},async t=>{
  const {teacher,platform,origin,application}=await setup(t),admin=await teacher('health-client');
  let connections=0;application.server.on('upgrade',()=>{connections++;});
  const env={...process.env,CLASSROOM_SERVER:origin};delete env.ELECTRON_RUN_AS_NODE;
  const data=resolve(qaDirectory,'health-client-'+randomUUID());
  // Force cleanup failures during startup recovery and again during binding.
  const id=randomUUID();
  await mkdir(join(data,'voice',id+'.audio'),{recursive:true});
  await writeFile(join(data,'inbox.json'),JSON.stringify({entries:[{id,kind:'voice',status:'playing'}]}));
  const app=await _electron.launch({args:[resolve('.'),`--classroom-data=${data}`,'--background','--use-fake-device-for-media-stream'],env});t.after(()=>app.close());
  t.diagnostic(`隔离学生端 PID ${app.process().pid}，回环服务 ${origin}`);
  await app.firstWindow();
  let control;
  for(let n=0;n<100;n++){control=app.windows().find(page=>page.url().endsWith('/student/index.html'));if(control)break;await new Promise(r=>setTimeout(r,100));}
  const recovered=JSON.parse(await readFile(join(data,'inbox.json'),'utf8'));
  assert.deepEqual(recovered.entries,[{id,kind:'voice',status:'failed',needsAck:true}]);
  const device=await bindStudent(control,admin,'测试班');
  assert.equal((await admin(`/classrooms/${device.classroomId}/media-sharing`,{camera:false,microphone:false})).status,409);
  async function waitHealthy(){
    for(let n=0;n<100;n++){
      const row=(await platform('/diagnostics')).body.devices.find(row=>row.id===device.id);
      if(row?.online && typeof row.diagnostics?.microphoneAllowed==='boolean' &&
          typeof row.diagnostics.cameraAllowed==='boolean')return row;
      await new Promise(r=>setTimeout(r,200));
    }
    throw new Error('Health report with resolved permissions did not arrive');
  }
  const first=await waitHealthy();assert.equal(first.diagnostics.version,createRequire(import.meta.url)('../package.json').version);assert.equal(first.diagnostics.microphoneAllowed,false);assert.equal(first.diagnostics.cameraAllowed,false);
  assert.equal(first.diagnostics.lastError,'voice-cleanup');
  assert.deepEqual({status:first.diagnostics.startup?.status,stage:first.diagnostics.startup?.stage},{status:'ready',stage:'ready'});
  await checkVoiceQueue(app.windows().find(page=>page.url().endsWith('/student/overlay.html')),admin,origin,device.classroomId,data);
  await app.evaluate(({powerMonitor})=>powerMonitor.emit('resume'));
  for(let n=0;n<100&&connections<2;n++)await new Promise(r=>setTimeout(r,100));assert.ok(connections>=2);
  const next=await waitHealthy();assert.equal(next.id,device.id);
  const state=await control.evaluate(()=>window.student.command('state'));assert.equal(state.hasBinding,true);
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().endsWith('/student/index.html')).webContents.forcefullyCrashRenderer());
  let restored;
  for(let n=0;n<100;n++){
    await new Promise(r=>setTimeout(r,100));
    restored=await app.evaluate(async({BrowserWindow})=>{
      const window=BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().endsWith('/student/index.html'));
      try{return await window.webContents.executeJavaScript('window.student.command("state")');}catch{return null;}
    });
    if(restored?.hasBinding)break;
  }
  assert.equal(restored?.hasBinding,true);
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().endsWith('/student/overlay.html')).webContents.forcefullyCrashRenderer());
  let overlayRestored=false;
  for(let n=0;n<100;n++){
    await new Promise(r=>setTimeout(r,100));
    overlayRestored=await app.evaluate(async({BrowserWindow})=>{try{return await BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().endsWith('/student/overlay.html')).webContents.executeJavaScript('!!window.student');}catch{return false;}});
    if(overlayRestored)break;
  }
  assert.equal(overlayRestored,true);
});

function useSyntheticScreen(app) {
  return app.evaluate(async({BrowserWindow})=>{
    const window=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().endsWith('/student/watch.html'));
    window.webContents.session.setDisplayMediaRequestHandler((_request,callback)=>callback(null));
    await window.webContents.executeJavaScript(`
      window.systemAudioCaptures = 0;
      navigator.mediaDevices.getDisplayMedia = async ({audio}) => {
        if (audio) window.systemAudioCaptures++;
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d');
        const stream = canvas.captureStream(10);
        let sound;
        if (audio) {
          sound = new AudioContext();
          const oscillator = sound.createOscillator();
          const output = sound.createMediaStreamDestination();
          oscillator.connect(output);
          oscillator.start();
          stream.addTrack(output.stream.getAudioTracks()[0]);
        }
        let frame = 0;
        const timer = setInterval(() => {
          if (!stream.active) { clearInterval(timer); sound?.close(); return; }
          context.fillStyle = (++frame % 2) ? '#335588' : '#887755';
          context.fillRect(0,0,300,150);
        },100);
        return stream;
      };
      true;
    `);
  });
}

test('管理窗口卡死及重载时设备保持在线，同一观看继续出帧和收音且可新增观看', {
  skip:process.platform !== 'win32', timeout:80000,
}, async t => {
  const {application,teacher,origin}=await setup(t);
  const owner=await teacher('control-recovery');
  let connections=0;
  application.server.on('upgrade',request=>{ if (request.headers.authorization) connections++; });
  const env={...process.env,CLASSROOM_SERVER:origin};
  delete env.ELECTRON_RUN_AS_NODE;
  const data=resolve(qaDirectory,'control-recovery-'+randomUUID());
  await seedMediaConsent(data);
  const app=await _electron.launch({args:[resolve('.'),'--classroom-data='+data,'--background','--use-fake-device-for-media-stream'],env});
  t.after(()=>app.close());
  t.diagnostic(`隔离学生端 PID ${app.process().pid}，回环服务 ${origin}`);
  let control;
  for(let n=0;n<100 && !control;n++){
    control=app.windows().find(page=>page.url().endsWith('/student/index.html'));
    if(!control)await new Promise(resolve=>setTimeout(resolve,100));
  }
  const device=await bindStudent(control,owner,'界面恢复测试');
  await control.waitForFunction(async()=>(await window.student.command('state')).connected);
  await useSyntheticScreen(app);
  const browser=await chromium.launch({channel:'msedge'});
  t.after(()=>browser.close());
  const context=await browser.newContext();
  const page=await context.newPage();
  await context.addCookies([{name:'classroom_session',value:owner.cookie.slice('classroom_session='.length),url:origin}]);
  const watch=app.windows().find(window=>window.url().endsWith('/student/watch.html'));
  const rendererPids=()=>app.evaluate(({BrowserWindow})=>Object.fromEntries(BrowserWindow.getAllWindows().map(window=>
    [window.webContents.getURL().split('/').at(-1),window.webContents.getOSProcessId()])));
  const before=await rendererPids();
  assert.notEqual(before['index.html'],before['watch.html']);
  assert.notEqual(before['index.html'],before['overlay.html']);
  let watchEnded=false;
  await page.addInitScript(()=>{
    const Peer=window.RTCPeerConnection;
    window.isolationPeers=[];
    window.RTCPeerConnection=class extends Peer {
      constructor(configuration) { super(configuration); window.isolationPeers.push(this); }
    };
  });
  page.on('websocket', socket => socket.on('framereceived', ({payload}) => {
    if (JSON.parse(String(payload)).type === 'watch-end') watchEnded=true;
  }));
  await page.goto(origin+'/#classroom/'+device.classroomId);
  await page.waitForFunction(()=>document.querySelector('#screen-video')?.videoWidth>0,null,{timeout:12000});
  await page.locator('#watch-settings summary').click();
  await page.getByLabel('接收系统声音').check();
  await page.waitForFunction(()=>document.querySelector('#remote-system-audio')?.srcObject?.getAudioTracks()[0]?.readyState==='live');
  const playback=()=>page.evaluate(async()=>{
    const video=document.querySelector('#screen-video');
    const audio=document.querySelector('#remote-system-audio').srcObject;
    const track=audio.getAudioTracks()[0];
    const receiver=window.isolationPeers.flatMap(peer=>peer.getReceivers()).find(item=>item.track.id===track.id);
    const stats=await receiver.getStats();
    const audioBytes=[...stats.values()].find(item=>item.type==='inbound-rtp')?.bytesReceived ?? 0;
    return {video:video.srcObject.id,audio:audio.id,track:track.id,audioBytes,frames:video.getVideoPlaybackQuality().totalVideoFrames};
  });
  const initial=await playback();
  watchEnded=false;
  const captureCount=await watch.evaluate(()=>window.systemAudioCaptures);
  const pid=await app.evaluate(({BrowserWindow})=>{
    const contents=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().endsWith('/student/index.html')).webContents;
    // Simulate a hung event loop only in this isolated test page.
    void contents.executeJavaScript('setTimeout(() => { const end = performance.now()+35000; while(performance.now()<end) {} }, 0)');
    return contents.getOSProcessId();
  });
  await new Promise(resolve=>setTimeout(resolve,200));
  const other=await context.newPage();
  await other.goto(origin+'/#classroom/'+device.classroomId);
  await other.waitForFunction(()=>document.querySelector('#screen-video')?.videoWidth>0,null,{timeout:12000});
  assert.equal((await rendererPids())['index.html'],pid,'新观看开始时管理进程仍卡住');
  assert.equal((await owner('/classrooms')).body.classrooms[0].online,true);
  await other.close();
  const duringHang=await assertContinuous(initial);
  assert.equal((await rendererPids())['index.html'],pid,'采样音视频时管理进程仍卡住');
  await app.evaluate(({app})=>app.emit('second-instance'));
  let recovered;
  for(let n=0;n<165;n++){
    await new Promise(resolve=>setTimeout(resolve,200));
    recovered=await app.evaluate(async({BrowserWindow},oldPid)=>{
      const window=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().endsWith('/student/index.html'));
      if(!window || window.webContents.getOSProcessId()===oldPid || window.webContents.isLoading())return null;
      try{return await window.webContents.executeJavaScript('window.student.command("state")');}
      catch{return null;}
    },pid);
    if(recovered?.connected) break;
  }
  assert.equal(recovered?.connected,true);
  assert.equal(recovered.device.id,device.id);
  const diagnostic=JSON.parse(await readFile(join(data,'last-timeout.json'),'utf8'));
  assert.equal(diagnostic.stage,'control');
  assert.deepEqual(Object.keys(diagnostic).sort(),['at','stage','version']);
  async function assertContinuous(previous) {
    await page.waitForFunction(frames=>document.querySelector('#screen-video').getVideoPlaybackQuality().totalVideoFrames>frames,previous.frames);
    let now=await playback();
    for(let n=0;n<25 && now.audioBytes<=previous.audioBytes;n++){
      await new Promise(resolve=>setTimeout(resolve,100));
      now=await playback();
    }
    assert.deepEqual([now.video,now.audio,now.track],[previous.video,previous.audio,previous.track]);
    assert.ok(now.audioBytes>previous.audioBytes,'同一条音轨在持续接收数据');
    assert.equal(watchEnded,false);
    assert.equal(connections,1);
    assert.equal((await rendererPids())['watch.html'],before['watch.html']);
    assert.equal(await watch.evaluate(()=>window.systemAudioCaptures),captureCount);
    return now;
  }
  const afterHang=await assertContinuous(duringHang);
  const reloaded=await app.evaluate(async({BrowserWindow})=>{
    const contents=BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().endsWith('/student/index.html')).webContents;
    await new Promise(resolve=>{contents.once('did-finish-load',resolve);contents.reload();});
    return contents.executeJavaScript('window.student.command("state")');
  });
  assert.equal(reloaded.device.id,device.id);
  await assertContinuous(afterHang);
  assert.equal(await page.locator('#camera-mode').isEnabled(),true);
  const visible=await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().some(w=>w.webContents.getURL().endsWith('/student/index.html') && w.isVisible()));
  assert.equal(visible,true);
});

test('收起不打断连接，控制窗口意外销毁后自动重建并恢复管理、观看和麦克风', {
  skip:process.platform !== 'win32', timeout:55000,
}, async t=>{
  const {application,teacher,origin}=await setup(t);
  const owner=await teacher('control-close-test');
  const data=resolve(qaDirectory,'control-close-'+randomUUID());
  await seedMediaConsent(data);
  let connections=0;
  let deviceSocket;
  application.server.on('upgrade',(request,socket)=>{
    if (request.headers.authorization) {
      deviceSocket=socket;
      connections++;
    }
  });
  const env={...process.env,CLASSROOM_SERVER:origin};
  delete env.ELECTRON_RUN_AS_NODE;
  const app=await _electron.launch({
    args:[resolve('.'),'--classroom-data='+data,'--background','--use-fake-device-for-media-stream'],env,
  });
  t.after(()=>app.close());
  t.diagnostic(`隔离学生端 PID ${app.process().pid}，回环服务 ${origin}`);
  const getControl=async (original)=>{
    for(let n=0;n<100;n++){
      const page=app.windows().find(p=>p!==original && p.url().endsWith('/student/index.html'));
      if (page) return page;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.fail('未找到控制窗口');
  };
  const original=await getControl();
  const device=await bindStudent(original,owner,'窗口重建测试');
  async function waitForMedia(page) {
    for(let n=0;n<120;n++){
      const ready=await page.evaluate(async()=>{
        const state=await window.student.command('state');
        const permissions=await window.student.command('media-permissions');
        return state.connected && permissions.microphone && permissions.camera;
      });
      if(ready) return;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.fail('等待学生端恢复在线与媒体授权超时');
  }
  await waitForMedia(original);
  await app.evaluate(({app})=>app.emit('second-instance'));
  await original.getByLabel('班主任密码').fill('temporary-input');
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()
    .find(w=>w.webContents.getURL().endsWith('/student/index.html')).close());
  await original.waitForFunction(()=>document.querySelector('[name=password]').value==='');
  assert.equal(connections,1);
  assert.equal(original.isClosed(),false);
  await useSyntheticScreen(app);
  const browser=await chromium.launch({channel:'msedge',args:['--mute-audio']});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.context().addCookies([{name:'classroom_session',value:owner.cookie.slice('classroom_session='.length),url:origin}]);
  await page.goto(origin+'/#classroom/'+device.classroomId);
  await page.waitForFunction(()=>document.querySelector('#screen-video')?.videoWidth>0,null,{timeout:12000});
  assert.equal(await page.locator('#camera-mode').isEnabled(),true);
  await page.getByLabel('接收教室麦克风',{exact:true}).check({timeout:4000});
  await page.waitForFunction(()=>document.querySelector('#remote-microphone-audio')?.srcObject?.getAudioTracks().some(track=>track.readyState==='live'),null,{timeout:6000});

  const currentMedia=()=>page.evaluate(()=>{
    const video=document.querySelector('#screen-video');
    return {stream:video.srcObject.id,frame:video.getVideoPlaybackQuality().totalVideoFrames,
      microphone:document.querySelector('#remote-microphone-audio').srcObject.getAudioTracks()[0].id};
  });
  const playing=await currentMedia();
  // Renderer-initiated close can bypass BrowserWindow's cancellable close event.
  const closed=original.waitForEvent('close',{timeout:3000});
  await original.evaluate(()=>window.close()).catch(error=>{
    if(!original.isClosed()) throw error;
  });
  await closed;
  assert.equal(deviceSocket.destroyed,false);
  await page.waitForFunction(frame=>document.querySelector('#screen-video').getVideoPlaybackQuality().totalVideoFrames>frame,playing.frame);
  const uninterrupted=await currentMedia();
  assert.deepEqual([uninterrupted.stream,uninterrupted.microphone],[playing.stream,playing.microphone]);
  const restored=await getControl(original);
  await waitForMedia(restored);
  const state=await restored.evaluate(()=>window.student.command('state'));
  assert.equal(state.device.id,device.id);
  assert.equal(state.connected,true);
  assert.equal(connections,1);
  assert.equal((await owner('/classrooms')).body.classrooms[0].online,true);
  await app.evaluate(({app})=>app.emit('second-instance'));
  await restored.getByRole('button',{name:'验证班主任身份'}).waitFor();
  assert.equal(await restored.getByLabel('班主任密码').inputValue(),'');
  assert.equal(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()
    .filter(w=>w.webContents.getURL().endsWith('/student/index.html') && w.isVisible()).length),1);
  const stillPlaying=await currentMedia();
  assert.deepEqual([stillPlaying.stream,stillPlaying.microphone],[playing.stream,playing.microphone]);


  const oldWatchPid=await app.evaluate(({BrowserWindow})=>{
    const contents=BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().endsWith('/student/watch.html')).webContents;
    const pid=contents.getOSProcessId();
    contents.forcefullyCrashRenderer();
    return pid;
  });
  await page.locator('#retry-watch').waitFor();
  assert.equal(connections,1);
  assert.equal((await owner('/classrooms')).body.classrooms[0].online,true);
  let recoveredWatch=false;
  for(let n=0;n<100&&!recoveredWatch;n++){
    recoveredWatch=await app.evaluate(({BrowserWindow},oldPid)=>{
      const contents=BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().endsWith('/student/watch.html'))?.webContents;
      return !!contents && contents.getOSProcessId()>0 && contents.getOSProcessId()!==oldPid && !contents.isLoading();
    },oldWatchPid);
    if(!recoveredWatch) await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert.equal(recoveredWatch,true);
  await useSyntheticScreen(app);
  await page.getByRole('button',{name:'重新连接',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('#screen-video')?.videoWidth>0,null,{timeout:12000});
  assert.equal(connections,1);
});
