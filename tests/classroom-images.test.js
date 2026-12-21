import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {_electron, chromium, devices} from 'playwright';
import { bindStudent, setup, seedMediaConsent } from './helpers.js';

async function until(check) {
  for (let i = 0; i < 150; i++) {
    const found = await check();
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('等待学生端状态超时');
}

test('直连双画面可拖动小窗，学生端截图可拖动并定时关闭', {skip:process.platform !== 'win32', timeout:90_000}, async t => {
  const turnUrl=process.env.CLASSROOM_TEST_TURN_URL;
  const {application,teacher,origin}=await setup(t,turnUrl ? {turnUrls:[turnUrl],turnSecret:'classroom-test-turn-secret'} : {});
  const admin=await teacher('classroom-image-owner');
  const env={...process.env,CLASSROOM_SERVER:origin};
  delete env.ELECTRON_RUN_AS_NODE;
  const profile=resolve('.data/qa','classroom-images-'+randomUUID());
  await seedMediaConsent(profile);
  const student=await _electron.launch({
    args:[resolve('.'),`--classroom-data=${profile}`,'--background','--use-fake-device-for-media-stream'],
    env,
  });
  t.after(()=>student.close());
  t.diagnostic(`学生端 PID ${await student.evaluate(()=>process.pid)}，回环服务 ${origin}`);
  await student.evaluate(({Tray})=>{
    const setToolTip=Tray.prototype.setToolTip;
    Tray.prototype.setToolTip=function(value) {
      globalThis.sharingTestTooltip=value;
      return setToolTip.call(this,value);
    };
  });
  await student.firstWindow();
  const control=await until(()=>student.windows().find(page=>page.url().endsWith('/student/index.html')));
  const watch=await until(()=>student.windows().find(page=>page.url().endsWith('/student/watch.html')));
  await watch.evaluate(()=>{
    // Keep this test independent of the real Windows desktop and physical media devices.
    function videoStream(width, height) {
      const canvas=document.createElement('canvas');
      canvas.width=width; canvas.height=height;
      const ctx=canvas.getContext('2d');
      let frame=0;
      const paint=()=>{ctx.fillStyle='#35684a';ctx.fillRect(0,0,width,height);ctx.fillStyle='#dfedb7';ctx.fillRect(frame++%(width-30),75,25,12);};
      paint();
      const stream=canvas.captureStream(10);
      const timer=setInterval(()=>{if(stream.active)paint();else clearInterval(timer);},100);
      return stream;
    }
    navigator.mediaDevices.getDisplayMedia=async()=>videoStream(300,160);
    navigator.mediaDevices.enumerateDevices=async()=>window.cameraMissing ? [] : [{deviceId:'fixture-camera',kind:'videoinput',label:'测试摄像头'}];
    navigator.mediaDevices.getUserMedia=async()=>{
      window.cameraRequested=true;
      await new Promise(resolve=>{window.releaseCamera=resolve;});
      return videoStream(256,144);
    };
  });
  const {classroomId}=await bindStudent(control,admin,'课堂截图测试班');
  const classroom={id:classroomId};
  await until(async()=>(await admin('/classrooms')).body.classrooms[0]?.online);
  await until(()=>control.evaluate(async()=>(await window.student.command('media-permissions')).camera));

  const browser=await chromium.launch({channel:'msedge'});
  t.after(()=>browser.close());
  async function classroomPage(options, exerciseSwitch = false) {
    const context=await browser.newContext(options);
    await context.addCookies([{name:'classroom_session',value:admin.cookie.split('=')[1],url:origin}]);
    const page=await context.newPage();
    if (exerciseSwitch) await page.addInitScript(({realTurn}) => {
      const NativePeer=window.RTCPeerConnection;
      window.testWatchPeers=[];
      window.RTCPeerConnection=class extends NativePeer {
        constructor(configuration) {
          const hasTurn=configuration.iceServers.some(server=>[server.urls].flat().some(url=>/^turns?:/.test(url)));
          super(realTurn && hasTurn ? {...configuration,iceTransportPolicy:'relay'} : configuration);
          window.testWatchPeers.push(this);
        }
        async getStats(...args) {
          const stats=await super.getStats(...args);
          if (this!==window.forceRelayPeer && (realTurn || this!==window.testWatchPeers[0])) return stats;
          const marked=new Map(stats);
          for (const transport of stats.values()) {
            const pair=stats.get(transport.selectedCandidatePairId);
            const candidate=stats.get(pair?.remoteCandidateId);
            if (candidate) marked.set(candidate.id,{...candidate,candidateType:'relay'});
          }
          return marked;
        }
      };
    },{realTurn:!!turnUrl});
    await page.goto(origin+'/#classroom/'+classroom.id);
    await page.locator('#watch-settings summary').click();
    return page;
  }
  const {defaultBrowserType, ...phone}=devices['Pixel 7'];
  const desktop=await classroomPage(phone,true);
  const phoneMode=await desktop.evaluate(()=>({touch:navigator.maxTouchPoints,width:innerWidth,agent:navigator.userAgent}));
  assert.ok(phoneMode.touch>0 && phoneMode.width<500 && /Android.*Mobile/.test(phoneMode.agent));
  t.diagnostic('Pixel 7 手机模拟，视口宽度 '+phoneMode.width+' CSS 像素');
  const dual=desktop.getByLabel('直连时显示双画面');
  const save=desktop.locator('.stream-state').getByRole('button',{name:'保存观看截图'});
  assert.equal(await desktop.locator('.video-surface #capture-frame').count(),0);
  async function download() {
    const waiting=desktop.waitForEvent('download');
    await save.click();
    const file=await waiting;
    assert.match(file.suggestedFilename(),/^classroom-.*\.png$/);
    const bytes=await readFile(await file.path());
    assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    assert.ok(bytes.length>100);
    return [bytes.readUInt32BE(16),bytes.readUInt32BE(20)];
  }
  await desktop.waitForFunction(()=>document.querySelector('#screen-video').videoWidth===300);
  await desktop.locator('#route[data-route="relay"]').waitFor();
  assert.equal(await dual.isChecked(),false);
  assert.equal(await desktop.locator('.video-surface[data-dual]').count(),0);
  assert.deepEqual(await download(),[300,160]);
  await desktop.evaluate(()=>window.dispatchEvent(new Event('online')));
  await desktop.locator('#route[data-route="direct"]').waitFor();
  // Stay direct long enough to reach the second-stream startup gate.
  await desktop.waitForTimeout(2500);
  assert.equal(await desktop.locator('.video-surface[data-dual]').count(),0);
  assert.equal(await watch.evaluate(()=>!!window.cameraRequested),false);
  await dual.check();
  await until(()=>watch.evaluate(()=>window.cameraRequested));
  assert.equal(await desktop.locator('.video-surface[data-dual]').count(),0);
  await watch.evaluate(()=>window.releaseCamera());
  await desktop.locator('.video-surface[data-dual][data-extra-main]').waitFor();
  await until(()=>student.evaluate(()=>globalThis.sharingTestTooltip?.includes('共享中：屏幕、摄像头 · 1 人')));
  assert.equal(await desktop.locator('#main-video-label').textContent(),'摄像头');
  assert.deepEqual(await desktop.evaluate(()=>window.testWatchPeers[2].getConfiguration().iceServers),[]);
  assert.deepEqual(await download(),[256,144]);
  const surface=desktop.locator('.video-surface');
  const smallWindow=desktop.locator('#swap-video');
  const pictureIds=()=>desktop.evaluate(()=>['screen-video','extra-video'].map(id=>document.getElementById(id).srcObject.id));
  const beforeDrag=await pictureIds();
  const zoomTouch=await desktop.context().newCDPSession(desktop);
  const touch=(type,...points)=>zoomTouch.send('Input.dispatchTouchEvent',{
    type,touchPoints:points.map(([x,y],id)=>({x,y,id})),
  });
  const originalSize=desktop.viewportSize();
  const pictureBounds=await surface.boundingBox();
  const cx=pictureBounds.x+pictureBounds.width/2,cy=pictureBounds.y+pictureBounds.height/2;
  const pinch=async()=>{
    await touch('touchStart',[cx-36,cy],[cx+36,cy]);
    await touch('touchMove',[cx-90,cy],[cx+90,cy]);
    await touch('touchEnd');
    await surface.locator('#reset-zoom').waitFor({timeout:3000});
  };
  await pinch();
  const main=desktop.locator('#extra-video');
  assert.ok((await main.boundingBox()).width>pictureBounds.width*2);
  assert.ok((await smallWindow.boundingBox()).width<pictureBounds.width/2);
  const startZoom=await main.boundingBox();
  await touch('touchStart',[cx,cy]);
  await touch('touchMove',[cx+65,cy-38]);
  await touch('touchEnd');
  const movedZoom=await main.boundingBox();
  assert.ok(movedZoom.x>startZoom.x+50 && movedZoom.y<startZoom.y-25);
  await desktop.locator('#reset-zoom').tap();
  assert.ok(Math.abs((await main.boundingBox()).width-pictureBounds.width)<1);
  await pinch();
  await zoomTouch.detach();
  // Let the portrait inactivity timer expire before rotating without any further input.
  await desktop.waitForTimeout(4250);
  await desktop.setViewportSize({width:844,height:390});
  await desktop.locator('[data-layout=landscape]').waitFor();
  assert.ok((await surface.boundingBox()).height>=389);
  assert.ok(await desktop.locator('#reset-zoom').isHidden());
  const currentTime=await main.evaluate(v=>v.currentTime);
  await desktop.waitForFunction(time=>document.querySelector('#extra-video').currentTime>time,currentTime);
  await desktop.locator('.watch-main.idle').waitFor({timeout:6000});
  assert.equal(await desktop.locator('.stream-tools').evaluate(el=>getComputedStyle(el).pointerEvents),'none');
  await desktop.touchscreen.tap(410,195);
  await desktop.locator('.watch-main:not(.idle)').waitFor();
  assert.deepEqual(await pictureIds(),beforeDrag);
  await desktop.setViewportSize(originalSize);
  await desktop.locator('[data-layout=portrait]').waitFor();
  assert.deepEqual(await pictureIds(),beforeDrag);
  const area=await surface.boundingBox();
  const start=await smallWindow.boundingBox();
  await desktop.mouse.move(start.x+start.width/2,start.y+start.height/2);
  await desktop.mouse.down();
  await desktop.mouse.move(area.x+20,area.y+20,{steps:8});
  await desktop.locator('.video-surface[data-small-dragging]').waitFor();
  const moving=await smallWindow.boundingBox();
  assert.ok(moving.x>=area.x && moving.y>=area.y);
  assert.ok(moving.x+moving.width<=area.x+area.width+1 && moving.y+moving.height<=area.y+area.height+1);
  await desktop.mouse.up();
  await desktop.locator('.video-surface[data-small-left][data-small-top][data-extra-main]').waitFor();
  const corner=await smallWindow.boundingBox();
  assert.ok(Math.abs(corner.x-area.x-10)<2 && Math.abs(corner.y-area.y-10)<2);

  const cdp=await desktop.context().newCDPSession(desktop);
  try {
    await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:corner.x+20,y:corner.y+20}]});
    await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:area.x+area.width-20,y:area.y+area.height-20}]});
    await desktop.locator('.video-surface[data-small-dragging]').waitFor();
    await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  } finally {
    await cdp.detach();
  }
  await desktop.locator('.video-surface[data-extra-main]:not([data-small-left]):not([data-small-top])').waitFor();
  assert.equal(await desktop.locator('#main-video-label').textContent(),'摄像头');
  assert.deepEqual(await pictureIds(),beforeDrag);
  await desktop.getByRole('button',{name:'将教室屏幕切换为主画面'}).tap();
  assert.deepEqual(await download(),[300,160]);
  await desktop.getByRole('button',{name:'将摄像头切换为主画面'}).tap();
  await dual.uncheck();
  assert.equal(await desktop.locator('.video-surface[data-dual]').count(),0);
  assert.deepEqual(await download(),[300,160]);
  if (turnUrl) {
    const began=Date.now();
    await desktop.evaluate(()=>{
      const primary=window.testWatchPeers[1];
      Object.defineProperty(primary,'connectionState',{value:'failed'});
      primary.dispatchEvent(new Event('connectionstatechange'));
    });
    await desktop.locator('#route[data-route="relay"]').waitFor();
    await desktop.waitForFunction(()=>document.querySelector('#screen-video').videoWidth===300);
    t.diagnostic('本地 TURN 恢复单画面并确认线路用时 ' + (Date.now()-began) + ' ms');
  } else {
    await desktop.evaluate(()=>{
      window.previousPrimary=document.querySelector('#screen-video').srcObject;
      window.forceRelayPeer=window.testWatchPeers[1];
    });
    await desktop.locator('#route[data-route="relay"]').waitFor();
    assert.equal(await desktop.evaluate(()=>document.querySelector('#screen-video').srcObject===window.previousPrimary),true);
  }
  await desktop.locator('#swap-video').waitFor({state:'hidden'});
  await dual.check();
  assert.deepEqual(await download(),[300,160]);
  if (!turnUrl) {
    await watch.evaluate(()=>{window.cameraRequested=false;});
    await desktop.evaluate(()=>{window.forceRelayPeer=null;});
    await desktop.locator('#route[data-route="direct"]').waitFor();
    await until(()=>watch.evaluate(()=>window.cameraRequested));
    assert.equal(await desktop.locator('.video-surface[data-dual]').count(),0);
    await watch.evaluate(()=>window.releaseCamera());
    await desktop.locator('.video-surface[data-dual][data-extra-main]').waitFor();
    const primaryBeforePause=await desktop.locator('#screen-video').evaluate(video=>video.srcObject.id);
    const setHidden=hidden=>desktop.evaluate(value=>{
      Object.defineProperty(document,'hidden',{value,configurable:true});
      document.dispatchEvent(new Event('visibilitychange'));
    },hidden);
    await setHidden(true);
    await desktop.locator('#swap-video').waitFor({state:'hidden'});
    assert.equal(await desktop.locator('#extra-video').evaluate(video=>video.srcObject),null);
    assert.equal(await dual.isChecked(),true);
    await watch.evaluate(()=>{window.cameraRequested=false;});
    await setHidden(false);
    await until(()=>watch.evaluate(()=>window.cameraRequested));
    assert.equal(await desktop.locator('.video-surface[data-dual]').count(),0);
    await watch.evaluate(()=>window.releaseCamera());
    await desktop.locator('.video-surface[data-dual][data-extra-main]').waitFor();
    assert.equal(await desktop.locator('#screen-video').evaluate(video=>video.srcObject.id),primaryBeforePause);
  }

  async function makeImage(page,type,width) {
    const bytes = await page.evaluate(async ({type,width}) => {
      const canvas=document.createElement('canvas');
      canvas.width=width; canvas.height=95;
      const ctx=canvas.getContext('2d');
      ctx.fillStyle='#da804d';ctx.fillRect(0,0,width,95);
      ctx.fillStyle='#132947';ctx.fillRect(10,15,95,45);
      const blob=await new Promise(resolve=>canvas.toBlob(resolve,type,0.9));
      return [...new Uint8Array(await blob.arrayBuffer())];
    },{type,width});
    return Buffer.from(bytes);
  }
  async function showOnStudent(page,width) {
    const opening=student.waitForEvent('window');
    await page.getByRole('button',{name:'发送截图',exact:true}).click();
    const display=await opening;
    await display.waitForURL('**/student/image.html');
    await display.waitForFunction(expected=>document.querySelector('main img')?.naturalWidth===expected,width);
    await page.locator('.message-result').first().getByText('已显示',{exact:true}).waitFor();
    return display;
  }

  async function closeStudentImage(display) {
    const closing=display.waitForEvent('close');
    await student.evaluate(({BrowserWindow}, url) => {
      BrowserWindow.getAllWindows().find(window=>window.webContents.getURL()===url).close();
    },display.url());
    await closing;
  }

  async function chooseImage(page, file) {
    const opening=page.waitForEvent('filechooser');
    await page.getByRole('button',{name:'选择截图',exact:true}).click();
    await (await opening).setFiles(file);
    await page.getByRole('button',{name:'更换截图',exact:true}).waitFor();
    await page.getByAltText('待发送截图预览').waitFor();
  }

  await desktop.getByRole('button',{name:'截图',exact:true}).click();
  const largePng=Buffer.from(await desktop.evaluate(()=>{
    const canvas=document.createElement('canvas');
    canvas.width=1850;
    canvas.height=1120;
    const ctx=canvas.getContext('2d');
    const pixels=ctx.createImageData(canvas.width,canvas.height);
    let state=1234567;
    for(let i=0;i<pixels.data.length;i+=4){
      state^=state<<13;
      state^=state>>>17;
      state^=state<<5;
      pixels.data[i]=state&255;
      pixels.data[i+1]=(state>>>8)&255;
      pixels.data[i+2]=(state>>>16)&255;
      pixels.data[i+3]=255;
    }
    ctx.putImageData(pixels,0,0);
    return canvas.toDataURL('image/png').split(',')[1];
  }),'base64');
  assert.ok(largePng.length>5*1024*1024);
  const imageFile={name:'large.png',mimeType:'image/png',buffer:largePng};
  await chooseImage(desktop,imageFile);
  await desktop.getByRole('button',{name:'取消选择',exact:true}).click();
  assert.equal(await desktop.getByAltText('待发送截图预览').isHidden(),true);
  assert.equal(await desktop.getByRole('button',{name:'取消选择',exact:true}).isHidden(),true);
  assert.equal(await desktop.getByRole('button',{name:'发送截图',exact:true}).isDisabled(),true);
  assert.equal(await desktop.locator('#image-file').inputValue(),'');
  // Pick the same file again to test that cancellation resets both the input and preview.
  await chooseImage(desktop,imageFile);
  assert.equal(await desktop.locator('#image-file-status').textContent(),'large.png');
  assert.equal(await desktop.getByLabel('显示时长',{exact:true}).inputValue(),'');
  const upload=desktop.waitForRequest(request=>request.method()==='POST' && request.url().endsWith('/messages/image'));
  const display=await showOnStudent(desktop,1850);
  const request=await upload;
  assert.equal(request.headers()['content-type'],'image/jpeg');
  assert.equal(request.headers()['x-image-display-seconds'],undefined);
  assert.equal(await display.getByRole('button',{name:'关闭截图'}).count(),0);
  const image=display.locator('main img');
  const fitWidth=(await image.boundingBox()).width;
  await display.getByRole('button',{name:'放大',exact:true}).click();
  assert.ok((await image.boundingBox()).width>fitWidth);
  assert.ok(await display.locator('main').evaluate(viewport=>viewport.scrollWidth>viewport.clientWidth));
  assert.equal(await display.locator('#zoom-level').textContent(),'125%');
  await display.getByRole('button',{name:'缩小',exact:true}).click();
  assert.equal((await image.boundingBox()).width,fitWidth);
  await display.locator('main').hover();
  await display.mouse.wheel(0,-120);
  await display.getByText('125%',{exact:true}).waitFor();
  assert.ok((await image.boundingBox()).width>fitWidth);
  await display.getByRole('button',{name:'适应窗口',exact:true}).click();
  assert.equal((await image.boundingBox()).width,fitWidth);
  for (let index=0;index<3;index++) await display.getByRole('button',{name:'放大',exact:true}).click();
  const viewport=display.locator('main');
  await viewport.evaluate(element=>element.scrollTo(0,0));
  const bounds=await viewport.boundingBox();
  const center={x:bounds.x+bounds.width/2,y:bounds.y+bounds.height/2};
  const position=()=>viewport.evaluate(element=>[element.scrollLeft,element.scrollTop]);
  await display.mouse.move(center.x,center.y);
  await display.mouse.down();
  await display.mouse.move(center.x-130,center.y-130,{steps:5});
  await display.mouse.up();
  const dragged=await position();
  assert.ok(dragged[0]>0 && dragged[1]>0);
  await display.mouse.move(center.x+130,center.y+130);
  assert.deepEqual(await position(),dragged);
  await display.mouse.move(center.x,center.y);
  await display.mouse.down();
  await display.mouse.move(center.x+240,center.y+240,{steps:5});
  await display.mouse.up();
  assert.deepEqual(await position(),[0,0]);
  await display.getByRole('button',{name:'适应窗口',exact:true}).click();
  await display.getByRole('button',{name:'缩小',exact:true}).click();
  assert.ok((await image.boundingBox()).width<fitWidth);
  await closeStudentImage(display);
  await desktop.reload();
  await desktop.locator('#watch-settings summary').click();
  await dual.waitFor();
  assert.equal(await dual.isChecked(),true);
  await dual.uncheck();
  await desktop.reload();
  await dual.waitFor({state:'attached'});
  assert.equal(await dual.isChecked(),false);
  await desktop.close();

  await watch.evaluate(()=>{window.cameraMissing=true;window.cameraRequested=false;});
  const mobile=await classroomPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  await mobile.locator('#route[data-route="direct"]').waitFor();
  await mobile.getByLabel('直连时显示双画面').check();
  assert.equal(await mobile.locator('.video-surface[data-dual]').count(),0);
  await mobile.getByRole('button',{name:'截图',exact:true}).click();
  const jpeg=await makeImage(mobile,'image/jpeg',168);
  await chooseImage(mobile,{name:'test.jpg',mimeType:'image/jpeg',buffer:jpeg});
  const duration=mobile.getByLabel('显示时长',{exact:true});
  await duration.selectOption('custom');
  const seconds=mobile.getByLabel('自定义时长（秒）');
  await seconds.fill('0');
  await mobile.getByRole('button',{name:'发送截图',exact:true}).click();
  assert.equal(await seconds.evaluate(input=>input.validity.rangeUnderflow),true);
  await seconds.fill('5');
  const mobileDisplay=await showOnStudent(mobile,168);
  assert.equal(await mobile.locator('.video-surface[data-dual]').count(),0);
  assert.equal(await watch.evaluate(()=>window.cameraRequested),false);
  assert.equal(await mobileDisplay.locator('#zoom-level').textContent(),'100%');
  const replacement=await makeImage(mobile,'image/jpeg',260);
  await chooseImage(mobile,{name:'replacement.jpg',mimeType:'image/jpeg',buffer:replacement});
  assert.equal(await duration.inputValue(),'');
  await mobile.getByRole('button',{name:'发送截图',exact:true}).click();
  await mobileDisplay.waitForFunction(()=>document.querySelector('main img')?.naturalWidth===260);
  await mobileDisplay.waitForTimeout(5500);
  await closeStudentImage(mobileDisplay);

  await chooseImage(mobile,{name:'timed.jpg',mimeType:'image/jpeg',buffer:jpeg});
  await duration.selectOption('custom');
  await seconds.fill('3');
  const timedDisplay=await showOnStudent(mobile,168);
  const shownAt=Date.now();
  const expired=timedDisplay.waitForEvent('close',{timeout:7000}).then(()=>Date.now());
  const stopping=application.close();
  application.server.closeAllConnections();
  await stopping;
  await control.waitForFunction(async()=>!(await window.student.command('state')).connected);
  assert.equal(await control.getByText(/连接已断开/).count(),0);
  assert.equal(timedDisplay.isClosed(),false);
  assert.ok((await expired)-shownAt>=1800);
});
