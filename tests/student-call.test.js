import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron, chromium } from 'playwright';
import { bindStudent, setup, createClassroomInvitation, joinClassroom, seedMediaConsent } from './helpers.js';

async function waitFor(operation, label) {
  for (let attempt=0; attempt<130; attempt++) {
    const value=await operation();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`等待超时：${label}`);
}

test('实际学生端自动接通语音和视频，托盘恢复，授权撤销后关闭视频窗口', {
  skip:process.platform !== 'win32' || process.env.RUN_STUDENT_TEST !== '1',timeout:155_000,
}, async t => {
  const turnUrl=process.env.CLASSROOM_CALL_TEST_TURN_URL;
  const {application,origin,platform,teacher:register}=await setup(t,turnUrl ? {turnUrls:[turnUrl],turnSecret:'classroom-test-turn-secret'} : {});
  const admin=await register('call-test-owner');
  application.database.prepare('INSERT INTO administrator_emails VALUES (?,?,?)').run(admin.userId,'owner-first@example.com',Date.now());
  application.database.prepare('INSERT INTO email_registered_users VALUES (?)').run(admin.userId);
  const teacher=await register('call-testing-teacher');
  application.database.prepare('UPDATE users SET name=? WHERE id=?').run('caller@example.com', teacher.userId);
  const env={...process.env,CLASSROOM_SERVER:origin};
  delete env.ELECTRON_RUN_AS_NODE;
  const profile=resolve('.data/qa',process.env.CLASSROOM_CALL_QA || 'student-call-'+randomUUID());
  await mkdir(resolve('.data/qa'),{recursive:true});
  await mkdir(profile);
  await seedMediaConsent(profile);
  const cameraFile=resolve(profile,'synthetic-camera.y4m');
  const frame=Buffer.concat([Buffer.from('FRAME\n'),Buffer.alloc(320*240,90),Buffer.alloc(320*240/2,128)]);
  await writeFile(cameraFile,Buffer.concat([Buffer.from('YUV4MPEG2 W320 H240 F20:1 Ip A1:1 C420\n'),...Array(30).fill(frame)]));
  const student=await _electron.launch({
    args:[resolve('.'),`--classroom-data=${profile}`,'--background','--use-fake-device-for-media-stream',`--use-file-for-fake-video-capture=${cameraFile}`],env,
  });
  t.after(()=>student.close());
  t.diagnostic(`学生端 PID ${await student.evaluate(()=>process.pid)}，回环服务 ${origin}`);
  await student.evaluate(({app,Tray,ipcMain})=>{
    const setToolTip=Tray.prototype.setToolTip;
    Tray.prototype.setToolTip=function(value){ globalThis.callTestTooltip=value; return setToolTip.call(this,value); };
    const setImage=Tray.prototype.setImage;
    Tray.prototype.setImage=function(value){ globalThis.callTestTrayIcon=value.toDataURL(); return setImage.call(this,value); };
    globalThis.callTestEvents=[];
    ipcMain.on('student-call-event',(_event,message)=>{if(message.type!=='call-signal')globalThis.callTestEvents.push(message.type);});
    app.on('browser-window-created',(_event,window)=>{
      window.webContents.setAudioMuted(true);
      window.webContents.on('render-process-gone',(_event,details)=>globalThis.callTestEvents.push(details.reason));
    });
  });
  const control=await waitFor(()=>student.windows().find(page=>page.url().endsWith('/student/index.html')),'学生端管理窗口');
  const watch=await waitFor(()=>student.windows().find(page=>page.url().endsWith('/student/watch.html')),'学生端采集窗口');
  await watch.evaluate(()=>{
    navigator.mediaDevices.getDisplayMedia=async({audio})=>{
      const canvas=document.createElement('canvas'); canvas.width=320; canvas.height=180;
      document.body.append(canvas); canvas.hidden=true;
      const context=canvas.getContext('2d');
      const draw=()=>{ context.fillStyle='#426f60';context.fillRect(0,0,320,180); context.fillStyle='#fff';context.fillRect(10,10,40,30); };
      draw();
      const stream=canvas.captureStream(8);
      let sound;
      if (audio) {
        sound=new AudioContext();
        const oscillator=sound.createOscillator(), output=sound.createMediaStreamDestination();
        oscillator.connect(output);
        oscillator.start();
        stream.addTrack(output.stream.getAudioTracks()[0]);
      }
      const timer=setInterval(()=>{if(stream.active)draw();else {clearInterval(timer);canvas.remove();sound?.close();}},125);
      return stream;
    };
  });
  const {classroomId}=await bindStudent(control,admin,'双向通话测试班','call-test-owner（ow***@example.com）');
  await waitFor(async()=>(await admin('/classrooms')).body.classrooms[0].online,'设备上线');
  const membership='/classroom-memberships/'+classroomId;
  assert.equal((await joinClassroom(teacher,await createClassroomInvitation(admin,membership))).status,200);
  assert.equal((await admin(membership+'/join-decision',{userId:teacher.userId,decision:'approved'})).status,200);

  const browser=await chromium.launch({channel:'msedge',headless:true,args:['--use-fake-device-for-media-stream']});
  t.after(()=>browser.close());
  const setupPage=async(account,permissions=[],options={})=>{
    const context=await browser.newContext({...options,permissions});
    await context.addCookies([{name:'classroom_session',value:account.cookie.split('=')[1],url:origin}]);
    return context.newPage();
  };
  const management=await setupPage(admin);
  await management.goto(origin+'/#class-manage/'+classroomId);
  async function openSharing() {
    await management.getByRole('button',{name:'通话设置',exact:true}).click();
    return management.getByRole('dialog');
  }
  let dialog=await openSharing();
  const optIn=dialog.getByRole('checkbox',{name:/允许获授权的老师发起通话/});
  assert.equal(await optIn.isChecked(),true);
  assert.equal(await dialog.getByRole('combobox').count(),0);
  await dialog.getByRole('button',{name:'保存通话设置'}).click();
  await dialog.waitFor({state:'hidden'});
  await waitFor(()=>control.evaluate(async()=>{
    const permissions=await window.student.command('media-permissions');
    return permissions.camera&&permissions.microphone;
  }),'班级媒体权限生效');

  const page=await setupPage(teacher,['camera','microphone'],{viewport:{width:412,height:860},isMobile:true,hasTouch:true});
  const callEvents=[];
  page.on('websocket',socket=>socket.on('framereceived',({payload})=>{
    const {type,message}=JSON.parse(String(payload));
    if (type.startsWith('call-') && type !== 'call-signal') callEvents.push([type,message]);
  }));
  await page.addInitScript(forceRelay=>{
    const NativePeer=window.RTCPeerConnection;
    window.testConnections=[];
    window.testPeerEvents=[];
    const capture=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia=async constraints=>{
      const stream=await capture({audio:constraints.audio,video:false});
      if (constraints.video) {
        const canvas=document.createElement('canvas');
        canvas.width=320; canvas.height=240;
        const ctx=canvas.getContext('2d');
        let offset=0;
        const paint=()=>{ctx.fillStyle='#3f566d';ctx.fillRect(0,0,320,240);ctx.fillStyle='#e4e46a';ctx.fillRect(offset++%260,40,60,40);};
        paint();
        const capture=canvas.captureStream(10);
        stream.addTrack(capture.getVideoTracks()[0]);
        const timer=setInterval(()=>{if(capture.active)paint();else clearInterval(timer);},100);
      }
      return stream;
    };
    window.RTCPeerConnection=class extends NativePeer {
      async getStats(...args) {
        const stats=await super.getStats(...args);
        if (window.failAfterSwitch && this!==window.fakeRelayPeer &&
            this.getReceivers().some(r=>r.track===document.querySelector('#call-video')?.srcObject?.getVideoTracks()[0])) {
          window.failedProbe=this;
          return new Map();
        }
        if (this!==window.fakeRelayPeer) return stats;
        // Only the initial route label is simulated. The second peer actually negotiates and carries media.
        const result=new Map(stats);
        for(const transport of stats.values()) {
          const pair=stats.get(transport.selectedCandidatePairId);
          if (pair) result.set(pair.localCandidateId,{...stats.get(pair.localCandidateId),candidateType:'relay'});
        }
        return result;
      }
      constructor(options){
        super(forceRelay && window.testConnections.length ? {...options,iceTransportPolicy:'relay'} : options);
        if (!forceRelay && (!window.testConnections.length || window.nextCallRelay)) {
          window.fakeRelayPeer=this;
          window.nextCallRelay=false;
        }
        window.testConnections.push(this);
        window.testPeerEvents.push(['ice-servers',options.iceServers.length]);
        this.addEventListener('connectionstatechange',()=>window.testPeerEvents.push(['state',this.connectionState]));
        this.addEventListener('icecandidateerror',event=>window.testPeerEvents.push(['ice',event.errorCode]));
        this.addEventListener('icecandidate',event=>window.testPeerEvents.push(['candidate',event.candidate?.type??'complete']));
        this.addEventListener('icegatheringstatechange',()=>window.testPeerEvents.push(['gathering',this.iceGatheringState]));
      }
    };
  },!!turnUrl);
  await page.goto(`${origin}/#classroom/${classroomId}`);
  await page.waitForFunction(()=>document.querySelector('#screen-video')?.videoWidth>0);
  async function verifySwitch(mode,remote) {
    if (turnUrl) return;
    await page.waitForFunction(()=>window.fakeRelayPeer.connectionState==='closed',undefined,{timeout:23_000});
    if (remote) {
      await checkAudio(page,'#call-audio');
      await checkAudio(remote,'#teacher-audio');
      assert.equal(await page.evaluate(()=>{
        const peer=window.testConnections.findLast(p=>p.connectionState==='connected' && p.getSenders().some(s=>s.track));
        return peer.getSenders().every(s=>s.track?.readyState==='live' && !s.track.enabled);
      }),true);
      if (mode==='video') {
        await page.waitForFunction(()=>document.querySelector('#call-video').videoWidth>0);
        await remote.waitForFunction(()=>document.querySelector('#teacher-video').videoWidth>0);
      }
    } else await page.waitForFunction(()=>document.querySelector('#screen-video').videoWidth>0);
    await waitFor(async()=>(await platform('/diagnostics')).body.routeStats.modes[mode].converted===1,mode+' 只统计一次转直连');
  }
  await verifySwitch('watch');
  const settings=page.locator('#watch-settings');
  assert.ok(await page.locator('.stream-tools #video-quality').isVisible());
  await settings.locator('summary').click();
  for (const width of [320,412]) {
    await page.setViewportSize({width,height:860});
    const positions=await Promise.all(['#screen-mode','#camera-mode','[data-call-mode=voice]','[data-call-mode=video]']
      .map(selector=>page.locator(selector).boundingBox()));
    const [screen,camera,voice,video]=positions;
    assert.ok(Math.abs(screen.y-camera.y)<5 && Math.abs(voice.y-video.y)<5);
    assert.ok(positions.every(box=>box.x>=0 && box.x+box.width<=width));
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  }
  await page.getByLabel('画质',{exact:true}).selectOption('smooth');
  await page.getByLabel('接收系统声音',{exact:true}).check();
  await page.waitForFunction(()=>document.querySelector('#remote-system-audio')?.srcObject);
  const watchingIcon=await student.evaluate(()=>globalThis.callTestTrayIcon);
  const otherViewer=await setupPage(teacher);
  await otherViewer.goto(`${origin}/#classroom/${classroomId}`);
  await otherViewer.waitForFunction(()=>document.querySelector('#screen-video')?.videoWidth>0);
  const otherStream=await otherViewer.locator('#screen-video').evaluate(video=>video.srcObject.id);
  const callWindow=()=>student.windows().find(page=>page.url().endsWith('/student/call.html'));
  const callVisible=()=>student.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()
    .find(window=>window.webContents.getURL().endsWith('/student/call.html'))?.isVisible()??false);
  const tooltip=()=>student.evaluate(()=>globalThis.callTestTooltip);
  const controlCall=()=>control.evaluate(async()=>(await window.student.command('state')).call);
  const tracks=()=>page.evaluate(()=>window.testConnections.findLast(peer=>peer.getSenders().some(sender=>sender.track))
    .getSenders().map(sender=>[sender.track.kind,sender.track.enabled]));
  const selectedVideoEncoding=()=>page.evaluate(()=>window.testConnections.findLast(peer=>peer.getSenders().some(sender=>sender.track?.kind==='video'))
    .getSenders().find(sender=>sender.track?.kind==='video').getParameters().encodings[0]);
  async function checkAudio(browserPage,selector) {
    await browserPage.waitForFunction(selector=>{
      const audio=document.querySelector(selector);
      return audio?.srcObject?.getAudioTracks()[0]?.readyState==='live' && audio.currentTime>0;
    },selector);
  }
  async function checkRelay() {
    if (!turnUrl) return;
    const route=await page.evaluate(async()=>{
      const {selectedRoute}=await import('/watch-route.js');
      return selectedRoute(await window.testConnections.at(-1).getStats());
    });
    assert.equal(route,'relay');
  }
  async function simulateCallRoute(browserPage) {
    await browserPage.evaluate(()=>{
      const nativeStats=RTCPeerConnection.prototype.getStats;
      const nativeSetParameters=RTCRtpSender.prototype.setParameters;
      RTCPeerConnection.prototype.getStats=async function(...args) {
        const stats=await nativeStats.apply(this,args);
        if (!window.testRelayStats || !this.getSenders().some(sender=>sender.track?.kind==='video')) return stats;
        const simulated=new Map(stats);
        for (const transport of stats.values()) {
          const pair=stats.get(transport.selectedCandidatePairId);
          const candidate=stats.get(pair?.localCandidateId);
          if (candidate) simulated.set(pair.localCandidateId,{...candidate,candidateType:'relay'});
        }
        return simulated;
      };
      RTCRtpSender.prototype.setParameters=async function(parameters) {
        await nativeSetParameters.call(this,parameters);
        if (this.track?.kind==='video') window.testVideoSender=this;
      };
      window.testRelayStats=true;
    });
  }

  const initialWatch = await page.locator('#screen-video').evaluate(video=>({id:video.srcObject.id,time:video.currentTime}));
  const systemAudioId = await page.locator('#remote-system-audio').evaluate(audio=>audio.srcObject.id);
  await page.evaluate(()=>{window.nextCallRelay=true;});
  await page.getByRole('button',{name:'语音通话',exact:true}).click();
  try {
    await page.locator('#call-status').getByText('语音通话中',{exact:true}).waitFor({timeout:20_000});
  } catch(error) {
    t.diagnostic(JSON.stringify({callEvents,teacherStatus:await page.locator('#call-status').textContent(),teacherPeer:await page.evaluate(()=>window.testPeerEvents),
      peer:await page.evaluate(async()=>{
        const connection=window.testConnections.at(-1);
        const stats=await connection?.getStats();
        return {local:connection?.localDescription?.type,remote:connection?.remoteDescription?.type,
          candidates:[...(stats?.values()??[])].filter(item=>item.type==='local-candidate').map(item=>item.candidateType)};
      })}));
    throw error;
  }
  const voice=await waitFor(callWindow,'语音处理窗口');
  assert.equal(await callVisible(),false);
  assert.equal(await voice.locator('button').count(),0);
  await checkAudio(page,'#call-audio');
  await checkAudio(voice,'#teacher-audio');
  await checkRelay();
  await page.waitForFunction(({id,time})=>{
    const video=document.querySelector('#screen-video');
    return video.srcObject?.id===id && video.currentTime>time;
  },initialWatch);
  assert.equal(await page.locator('#screen-video').isVisible(),true);
  assert.equal(await page.locator('#remote-system-audio').evaluate(audio=>audio.srcObject.id),systemAudioId);
  assert.equal(await otherViewer.locator('#screen-video').evaluate(video=>video.srcObject.id),otherStream);
  await waitFor(async()=>(await tooltip()).includes('2 人'),'语音通话期间两个观看会话继续播放');
  assert.deepEqual(await tracks(),[['audio',true]]);
  assert.equal(await page.getByRole('button',{name:'我的摄像头'}).isVisible(),false);
  await page.setViewportSize({width:667,height:375});
  await page.locator('[data-layout=landscape]').waitFor();
  for (const id of ['screen-mode','camera-mode']) {
    await page.locator('#'+id).click({trial:true,timeout:3000});
  }
  assert.match(await tooltip(),/ca\*\*\*@example\.com 语音通话/);
  assert.ok(!(await tooltip()).includes('caller@example.com'));
  assert.notEqual(await student.evaluate(()=>globalThis.callTestTrayIcon),watchingIcon);
  await waitFor(async()=>{
    const call=await controlCall();
    return call?.microphone && !call.camera;
  },'语音通话只启用教室麦克风');
  assert.equal(await control.getByText(/正在与.*语音通话/).count(),0);
  await page.getByRole('button',{name:'我的麦克风'}).click();
  assert.deepEqual(await tracks(),[['audio',false]]);
  await verifySwitch('voice',voice);
  await page.getByRole('button',{name:'我的麦克风'}).click();
  assert.deepEqual(await tracks(),[['audio',true]]);
  await page.getByRole('button',{name:'挂断',exact:true}).click();
  await waitFor(()=>!callWindow(),'语音窗口释放');
  await page.locator('#call-dial [data-call-mode=voice]').click({trial:true,timeout:3000});
  await page.locator('#call-dial [data-call-mode=video]').click({trial:true,timeout:3000});
  await page.setViewportSize({width:412,height:860});
  await page.waitForFunction(()=>document.querySelector('#screen-video')?.videoWidth>0 && document.querySelector('#remote-system-audio')?.srcObject);
  await waitFor(async()=>(await tooltip()).includes('2 人'),'恢复观看和托盘提示');
  assert.equal(await student.evaluate(()=>globalThis.callTestTrayIcon),watchingIcon);
  assert.equal(await page.getByLabel('画质',{exact:true}).inputValue(),'smooth');
  assert.equal(await page.getByLabel('接收系统声音',{exact:true}).isChecked(),true);

  await page.evaluate(()=>{window.nextCallRelay=true;});
  await page.getByRole('button',{name:'视频通话',exact:true}).click();
  await page.locator('#call-status').getByText('视频通话中',{exact:true}).waitFor();
  const video=await waitFor(callWindow,'视频窗口');
  try {
    await video.waitForFunction(()=>document.querySelector('#teacher-video').videoWidth>0,undefined,{timeout:12_000});
  } catch (error) {
    t.diagnostic(JSON.stringify({callEvents,teacherStatus:await page.locator('#call-status').textContent(),teacherPeer:await page.evaluate(()=>window.testPeerEvents),studentEvents:await student.evaluate(()=>globalThis.callTestEvents)}));
    throw error;
  }
  await page.waitForFunction(()=>document.querySelector('#call-video').videoWidth>0);
  assert.equal(await page.locator('.video-surface #call-video').isVisible(),true);
  if (!turnUrl) {
    await page.locator('#call-microphone').click();
    await page.locator('#call-camera').click();
    await verifySwitch('video',video);
    await page.locator('#call-microphone').click();
    await page.locator('#call-camera').click();
  }
  const callStream=await page.locator('#call-video').evaluate(v=>v.srcObject.id);
  await page.setViewportSize({width:844,height:390});
  await page.locator('[data-layout=landscape]').waitFor();
  assert.ok(await page.locator('#call-hangup').isVisible());
  assert.equal(await page.locator('#call-video').evaluate(v=>v.srcObject.id),callStream);
  await page.setViewportSize({width:412,height:860});
  await page.locator('[data-layout=portrait]').waitFor();
  assert.equal(await page.locator('#call-video').evaluate(v=>v.srcObject.id),callStream);
  await page.evaluate(()=>{
    const surface=document.querySelector('.video-surface');
    surface.requestFullscreen=()=>Promise.reject(new Error('使用移动浏览器的视频全屏回退'));
    for (const video of surface.querySelectorAll('video')) {
      video.webkitEnterFullscreen=()=>{surface.dataset.fullscreenTarget=video.id;};
    }
  });
  await page.getByRole('button',{name:'全屏',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('.video-surface').dataset.fullscreenTarget==='call-video');
  await checkAudio(video,'#teacher-audio');
  await checkAudio(page,'#call-audio');
  await checkRelay();
  const swap=page.locator('#swap-video');
  const callSurface=page.locator('.video-surface');
  if (!turnUrl) {
    await swap.waitFor();
    const small=await swap.boundingBox(), large=await callSurface.boundingBox();
    assert.ok(small.x>large.x+large.width/2 && small.y>large.y+large.height/2);
    await page.waitForFunction(()=>document.querySelector('#remote-system-audio').srcObject===null);
    const screenStream=await page.locator('#screen-video').evaluate(video=>video.srcObject.id);
    const touch=await page.context().newCDPSession(page);
    await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:small.x+12,y:small.y+12}]});
    await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:large.x+20,y:large.y+20}]});
    await page.locator('.video-surface[data-small-dragging]').waitFor({state:'attached'});
    await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await page.locator('.video-surface[data-small-top][data-small-left]').waitFor({state:'attached'});
    assert.equal(await callSurface.getAttribute('data-call-screen-main'),null);
    await swap.tap();
    assert.equal(await callSurface.getAttribute('data-call-screen-main'),'');
    await callSurface.evaluate(surface=>Promise.all([...surface.querySelectorAll('video')].flatMap(video=>video.getAnimations().map(animation=>animation.finished))));
    assert.ok((await page.locator('#screen-video').boundingBox()).width>(await page.locator('#call-video').boundingBox()).width);
    const topVideo=await swap.evaluate(button=>{
      const {x,y,width,height}=button.getBoundingClientRect();
      return document.elementsFromPoint(x+width/2,y+height/2).find(el=>el.tagName==='VIDEO')?.id;
    });
    assert.equal(topVideo,'call-video');
    assert.equal(await page.locator('#screen-video').evaluate(video=>video.srcObject.id),screenStream);

    const original=await selectedVideoEncoding();
    const audioStream=await page.locator('#call-audio').evaluate(audio=>audio.srcObject.id);
    await Promise.all([simulateCallRoute(page),simulateCallRoute(video)]);
    await page.locator('#call-route[data-route=relay]').waitFor();
    await swap.waitFor({state:'hidden'});
    assert.equal(await callSurface.getAttribute('data-call-screen-main'),null);
    assert.equal(await page.locator('#screen-video').isVisible(),false);
    assert.equal(await page.locator('#screen-video').evaluate(video=>video.srcObject),null);
    await waitFor(async()=>(await selectedVideoEncoding()).maxBitrate===350_000,'中继画质上限');
    await video.waitForFunction(()=>window.testVideoSender?.getParameters().encodings[0].maxBitrate===350_000);
    assert.equal((await selectedVideoEncoding()).maxFramerate,15);
    await Promise.all([page,video].map(browserPage=>browserPage.evaluate(()=>{window.testRelayStats=false;})));
    await swap.waitFor();
    assert.equal(await callSurface.getAttribute('data-call-screen-main'),null);
    await waitFor(async()=>(await selectedVideoEncoding()).maxBitrate===original.maxBitrate,'稳定直连后恢复编码');
    await video.waitForFunction(()=>window.testVideoSender.getParameters().encodings[0].maxBitrate===undefined);
    assert.equal((await selectedVideoEncoding()).maxFramerate,original.maxFramerate);
    assert.equal(await page.locator('#call-video').evaluate(video=>video.srcObject.id),callStream);
    assert.equal(await page.locator('#call-audio').evaluate(audio=>audio.srcObject.id),audioStream);
  } else {
    await page.locator('#call-route[data-route=relay]').waitFor();
    assert.equal(await swap.isVisible(),false);
    assert.equal(await page.locator('#screen-video').evaluate(video=>video.srcObject),null);
  }
  await waitFor(callVisible,'视频窗口显示');
  assert.equal(await video.locator('button,video[controls],audio[controls]').count(),0);
  assert.equal(await student.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(window=>
    window.webContents.getURL().endsWith('/student/call.html')).isClosable()),false);
  assert.match(await tooltip(),/ca\*\*\*@example\.com 视频通话/);
  await waitFor(async()=>{
    const call=await controlCall();
    return call?.microphone && call.camera;
  },'视频通话启用教室麦克风和摄像头');
  const microphoneButton=page.getByRole('button',{name:'我的麦克风'});
  const cameraButton=page.getByRole('button',{name:'我的摄像头'});
  await microphoneButton.click();
  assert.equal(await microphoneButton.getAttribute('aria-pressed'),'false');
  assert.ok((await tracks()).some(([kind,enabled])=>kind==='audio'&&!enabled));
  await microphoneButton.click();
  assert.ok((await tracks()).some(([kind,enabled])=>kind==='audio'&&enabled));
  await cameraButton.click();
  assert.ok((await tracks()).some(([kind,enabled])=>kind==='video'&&!enabled));
  assert.equal(await cameraButton.evaluate(button=>getComputedStyle(button,'::after').content),'""');
  await cameraButton.click();
  assert.ok((await tracks()).some(([kind,enabled])=>kind==='video'&&enabled));
  assert.equal(await cameraButton.evaluate(button=>getComputedStyle(button,'::after').content),'none');
  assert.equal(await page.locator('#call-video').evaluate(element=>element.srcObject.id),callStream);
  await page.getByRole('button',{name:'挂断',exact:true}).click();
  await waitFor(()=>!callWindow(),'挂断后视频窗口关闭');
  await page.waitForFunction(()=>document.querySelector('#screen-video')?.videoWidth>0 && document.querySelector('#remote-system-audio')?.srcObject);
  assert.equal(await page.locator('#call-bar').isVisible(),false);
  await page.evaluate(()=>{window.nextCallRelay=true;});
  await page.getByRole('button',{name:'视频通话',exact:true}).click();
  await page.locator('#call-status').getByText('视频通话中',{exact:true}).waitFor();
  await waitFor(callVisible,'重新拨通后显示视频窗口');
  if (!turnUrl) {
    await page.locator('#call-route[data-route=relay]').waitFor();
    await page.evaluate(()=>{window.failAfterSwitch=true;});
    await callWindow().evaluate(()=>window.dispatchEvent(new Event('online')));
    await page.waitForFunction(()=>window.failedProbe?.connectionState==='closed',undefined,{timeout:9000});
    await page.waitForFunction(()=>window.fakeRelayPeer.connectionState==='connected' &&
      window.fakeRelayPeer.getReceivers().some(r=>r.track===document.querySelector('#call-video').srcObject.getVideoTracks()[0])
      && document.querySelector('#call-video').videoWidth>0);
    await checkAudio(page,'#call-audio');
    await checkAudio(callWindow(),'#teacher-audio');
    assert.equal((await platform('/diagnostics')).body.routeStats.modes.video.converted,1);
  }
  dialog=await openSharing();
  await optIn.uncheck();
  await dialog.getByRole('button',{name:'保存通话设置'}).click();
  await page.locator('#call-status').getByText(/关闭班级通话/).waitFor();
  await waitFor(()=>!callWindow(),'撤销后视频窗口关闭');
  await waitFor(async()=>!(await controlCall()),'撤销后清除本机通话状态');
  await waitFor(async()=>!(await tooltip()).includes('ca***@example.com'),'撤销后恢复托盘提示');
  await page.waitForFunction(()=>document.querySelector('#screen-video')?.videoWidth>0);

  const adminCaller=await setupPage(admin,['camera','microphone']);
  await adminCaller.goto(`${origin}/#classroom/${classroomId}`);
  await adminCaller.getByRole('button',{name:'视频通话',exact:true}).click();
  await adminCaller.locator('#call-status').getByText(/尚未.*开启通话/).waitFor();
  dialog=await openSharing();
  await optIn.check();
  await dialog.getByRole('button',{name:'保存通话设置'}).click();
  await dialog.waitFor({state:'hidden'});
  await adminCaller.getByRole('button',{name:'语音通话',exact:true}).click();
  await adminCaller.locator('#call-status').getByText('语音通话中',{exact:true}).waitFor();
  await checkAudio(adminCaller,'#call-audio');
  await adminCaller.getByRole('button',{name:'挂断',exact:true}).click();
  await waitFor(()=>!callWindow(),'学校管理员挂断后释放语音通话');

  await adminCaller.getByRole('button',{name:'视频通话',exact:true}).click();
  await adminCaller.locator('#call-status').getByText('视频通话中',{exact:true}).waitFor();
  await adminCaller.waitForFunction(()=>document.querySelector('#call-video').videoWidth>0);
  await waitFor(callVisible,'学校管理员发起视频后显示教室通话窗口');
  dialog=await openSharing();
  await optIn.uncheck();
  await dialog.getByRole('button',{name:'保存通话设置'}).click();
  await adminCaller.locator('#call-status').getByText(/关闭班级通话/).waitFor();
  await waitFor(()=>!callWindow(),'撤销班级通话权限后关闭窗口');
});
