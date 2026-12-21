import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { once } from 'node:events';
import WebSocket from 'ws';
import { setup } from './helpers.js';

const privateGuideDirectory = fileURLToPath(new URL('../server/platform-guide/', import.meta.url));
const hasPrivateGuide = existsSync(new URL('../server/platform-guide/index.html', import.meta.url));

test('首次连接提前关闭后保留原错误提示', async t => {
  const {teacher,pairDevice,origin}=await setup(t);
  const owner=await teacher('watch-early-close');
  const {classroomId}=await pairDevice(owner,{name:'隔离连接班'});
  const browser=await chromium.launch({channel:process.platform==='win32'?'msedge':undefined});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.context().addCookies([{name:'classroom_session',value:owner.cookie.split('=')[1],url:origin}]);
  await page.routeWebSocket(/\/socket$/,socket=>socket.onMessage(()=>socket.close({code:1000,reason:'local test close'})));
  await page.addInitScript(()=>{
    const schedule=window.setTimeout;
    window.setTimeout=(callback,ms,...args)=>ms===22000
      ? schedule(()=>{callback(...args);window.initialWatchTimerRan=true;},1200)
      : schedule(callback,ms,...args);
  });
  await page.goto(origin+'/#classroom/'+classroomId);
  await page.getByText('连接已关闭，请检查网络与权限',{exact:true}).waitFor();
  await page.waitForFunction(()=>window.initialWatchTimerRan===true);
  assert.equal(await page.locator('#watch-status').textContent(),'连接已关闭，请检查网络与权限');
});

test('首次观看超时释放名额，重连后摄像头回退采用屏幕画质', async t => {
  const {teacher,pairDevice,platform,origin}=await setup(t,{maxWatches:1});
  const owner=await teacher('watch-recovery');
  const {classroomId,token}=await pairDevice(owner,{name:'隔离观看班'});
  const student=new WebSocket(origin.replace('http:','ws:')+'/socket',{headers:{Authorization:'Bearer '+token}});
  t.after(()=>student.terminate());
  await once(student,'open');
  let respond=false;
  const messages=[];
  student.on('message',bytes=>{
    const message=JSON.parse(String(bytes));
    messages.push(message);
    const send=payload=>student.send(JSON.stringify({watchId:message.watchId,...payload}));
    if(respond && message.type==='watch-start') {
      send({type:'media-devices',cameraAllowed:true,microphoneAllowed:true,cameras:[]});
      if(message.media.source==='camera') send({type:'watch-source-error',source:'camera',reason:'device-missing',fallback:'screen'});
    }
    if(message.type==='quality') send({type:'quality-result',quality:message.quality,ok:true});
  });
  const browser=await chromium.launch({channel:process.platform==='win32'?'msedge':undefined});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.context().addCookies([{name:'classroom_session',value:owner.cookie.split('=')[1],url:origin}]);
  await page.addInitScript(()=>{
    localStorage.setItem('classroom-quality-screen','smooth');
    localStorage.setItem('classroom-quality-camera','high');
    const setTimer=window.setTimeout;
    window.shortenInitialWatch=true;
    window.setTimeout=(fn,ms,...args)=>setTimer(fn,ms===22000 && window.shortenInitialWatch ? 1200 : ms,...args);
  });
  await page.goto(origin+'/#classroom/'+classroomId);
  await page.getByText('连接超时，请检查网络',{exact:true}).waitFor();
  for(let i=0;i<40 && !messages.some(message=>message.type==='watch-end');i++) {
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  assert.ok(messages.some(message=>message.type==='watch-start'));
  assert.ok(messages.some(message=>message.type==='watch-end'));
  assert.equal((await platform('/server-protection')).body.watches,0);

  respond=true;
  await page.evaluate(()=>{window.shortenInitialWatch=false;});
  await page.getByRole('button',{name:'重新连接',exact:true}).click();
  await page.getByRole('button',{name:'摄像头',exact:true}).click();
  await page.locator('#screen-mode[aria-pressed=true]').waitFor();
  await page.getByText('已应用：流畅 · 文字清晰优先',{exact:true}).waitFor({state:'attached'});
  assert.equal(messages.findLast(message=>message.type==='watch-start').media.quality,'high');
  assert.equal(messages.findLast(message=>message.type==='quality').quality,'smooth');
  assert.equal(await page.getByLabel('画质',{exact:true}).inputValue(),'smooth');
});

test('公共页面和两种工作台共用主题，窄屏无横向溢出并尊重减少动态效果设置',async t=>{
  const {origin,platform,teacher,pairDevice}=await setup(t);
  const owner=await teacher('layout-owner');
  const {classroomId}=await pairDevice(owner,{name:'七年级一班'});
  const browser=await chromium.launch({channel:process.platform==='win32'?'msedge':undefined});
  t.after(()=>browser.close());
  const page=await browser.newPage({reducedMotion:'reduce'});
  const room='/#class-manage/'+classroomId;
  for(const [account,paths] of [
    [null,['/','/#register','/guide.html','/downloads.html','/support.html']],
    [owner,['/',room,room+'/settings','/#class-requests','/#security']],
    [platform,['/#teachers','/#protection','/#diagnostics','/#releases','/#audit']],
  ]){
    if(account)await page.context().addCookies([{name:'classroom_session',value:account.cookie.split('=')[1],url:origin}]);
    for(const path of paths){
      await page.goto('about:blank');
      await page.goto(origin+path);
      const pane=page.locator(account?'.workspace-body':path.endsWith('.html')?'main':'.auth-card');
      await pane.waitFor({timeout:5000});
      for(const width of [360,390,768,1360]){
        await page.setViewportSize({width,height:844});
        const state=await pane.evaluate(el=>({
          overflow:document.documentElement.scrollWidth-innerWidth,
          accent:getComputedStyle(el).getPropertyValue('--green').trim(),
          animation:getComputedStyle(el).animationName,
        }));
        assert.deepEqual(state,{overflow:0,accent:'#0065d8',animation:'none'},path+' at '+width);
        if(account && width===360 && path===paths[0]){
          const menu=page.locator('#menu');
          await menu.click();
          const nav=page.locator('#workspace-navigation');
          assert.ok(await nav.isVisible());
          assert.ok(await nav.evaluate(el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().bottom<=innerHeight));
          await menu.click();
          assert.ok(await nav.isHidden());
        }
      }
    }
  }
});

test('正常动效下班级管理可进退，菜单和弹窗收起后不拦截操作',async t=>{
  const {origin,teacher,pairDevice}=await setup(t);
  const owner=await teacher('motion-owner');
  await pairDevice(owner,{name:'七年级一班'});
  await pairDevice(owner,{name:'七年级二班'});
  const browser=await chromium.launch({channel:process.platform==='win32'?'msedge':undefined});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:844},reducedMotion:'no-preference'});
  page.setDefaultTimeout(5000);
  await page.context().addCookies([{name:'classroom_session',value:owner.cookie.split('=')[1],url:origin}]);
  await page.addInitScript(()=>{
    window.transitions=[];
    document.addEventListener('transitionrun',event=>{
      const el=event.target;
      if(el.matches('dialog,input[name=allowCalls],#feedback')){
        window.transitions.push([el.tagName,event.propertyName,el.open]);
      }
    });
  });
  await page.goto(origin);
  const menu=page.locator('#menu'),nav=page.locator('#workspace-navigation');
  await menu.click();
  await page.keyboard.press('Escape');
  await nav.waitFor({state:'hidden'});
  assert.equal(await menu.getAttribute('aria-expanded'),'false');
  await page.locator('#class-filter').fill('二班');
  assert.equal(await page.locator('.room-row').count(),1);
  await page.locator('#class-filter').clear();
  assert.equal(await page.locator('.room-row').count(),2);
  await page.locator('.room-manage').first().click();
  await page.getByRole('link',{name:'班级设置',exact:true}).click();
  await page.locator('.membership-tabs [aria-current=page] .tab-marker').waitFor();
  await page.goBack();
  const media=page.locator('[data-action=classroom-media]');
  await media.click();
  const toggle=page.locator('input[name=allowCalls]');
  const checked=await toggle.isChecked();
  await toggle.click();
  await page.waitForFunction(()=>window.transitions.some(([tag,property])=>tag==='INPUT' && property==='transform'));
  await page.keyboard.press('Escape');
  await page.locator('.dashboard-dialog').waitFor({state:'detached'});
  assert.ok(await page.evaluate(()=>window.transitions.some(([tag,property,open])=>tag==='DIALOG' && property==='opacity' && !open)));
  await media.click();
  assert.equal(await toggle.isChecked(),checked);
  await page.getByRole('button',{name:'保存通话设置'}).click();
  await page.waitForFunction(()=>window.transitions.some(([tag,property])=>tag==='DIV' && property==='opacity'));
  await page.getByRole('link',{name:'返回我的班级'}).click();
  await page.locator('#class-filter').waitFor();
  const pending=Promise.withResolvers();
  await page.route('**/guide.html',route=>pending.resolve(route));
  await page.locator('.room-dock a[href="#guide/start"]').click();
  const guide=page.locator('.guide-chapters[aria-busy=true]');
  await guide.waitFor();
  assert.equal(await guide.evaluate(el=>getComputedStyle(el,'::after').animationName.includes('skeleton-pulse')),true);
  await (await pending.promise).continue();
  await page.locator('.guide-chapters:not([aria-busy]) .guide-chapter:visible').waitFor();
});

test('观看设置与快捷切班互斥，教室麦克风来源随开关、权限和方向变化',async t=>{
  const {teacher,pairDevice,origin}=await setup(t);
  const owner=await teacher('viewer-panel-owner');
  const a=await pairDevice(owner,{name:'办公室'});
  const b=await pairDevice(owner,{name:'高一3班'});
  const browser=await chromium.launch({channel:process.platform==='win32'?'msedge':undefined});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  page.setDefaultTimeout(5500);
  await page.context().addCookies([{name:'classroom_session',value:owner.cookie.split('=')[1],url:origin}]);
  let sendDevices;
  await page.routeWebSocket('**/socket',socket=>socket.onMessage(raw=>{
    const message=JSON.parse(raw);
    if(message.type!=='watch')return;
    const watchId='test-watch';
    socket.send(JSON.stringify({type:'watch-start',watchId,iceServers:[]}));
    sendDevices=allowed=>socket.send(JSON.stringify({type:'media-devices',watchId,
      cameraAllowed:true,cameras:[],microphoneAllowed:allowed,
      microphones:[{id:'test-source',label:'一体机内置麦克风'}]}));
    sendDevices(true);
  }));
  await page.goto(origin+'/#classroom/'+a.classroomId);
  const mic=page.locator('#request-microphone');
  const source=page.locator('#watch-settings #microphone-source');
  const rooms=page.locator('.quick-rooms');
  const settings=page.locator('#watch-settings');
  await rooms.locator('nav').waitFor();
  assert.equal(await source.count(),1);
  assert.ok(await source.isHidden());
  const video=page.locator('.video-surface');
  await video.evaluate(el=>Promise.all(el.getAnimations().map(animation=>animation.finished)));
  const before=await video.boundingBox();
  await mic.check();
  await source.waitFor();
  await rooms.locator('nav').waitFor({state:'hidden'});
  assert.equal(await source.locator('option').count(),2);
  assert.deepEqual(await video.boundingBox(),before);
  await mic.uncheck();
  await source.waitFor({state:'hidden'});
  await mic.check();
  await source.waitFor();
  await page.setViewportSize({width:844,height:390});
  await page.locator('[data-layout=landscape]').waitFor();
  await settings.locator('summary').click();
  await source.waitFor();
  assert.equal(await source.evaluate(el=>getComputedStyle(el).position),'static');
  await page.setViewportSize({width:320,height:740});
  await page.locator('[data-layout=portrait]').waitFor();
  await source.waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),320);
  const manage=await page.locator('.manage-current').boundingBox();
  const dial=await page.locator('#call-dial').boundingBox();
  assert.ok(manage.x+manage.width<=dial.x);
  const toolbar=await page.locator('#video-quality,.sound-control,#capture-frame,#expand-view,#toggle-notes')
    .evaluateAll(items=>items.map(el=>{const rect=el.getBoundingClientRect();return rect.y+rect.height/2;}));
  assert.ok(Math.max(...toolbar)-Math.min(...toolbar)<2);
  await page.setViewportSize({width:1360,height:900});
  await page.locator('[data-layout=desktop]').waitFor();
  await settings.locator('summary').click();
  await source.waitFor();
  assert.ok(await rooms.isHidden());
  await page.setViewportSize({width:390,height:844});
  await page.locator('[data-layout=portrait]').waitFor();
  await source.waitFor();
  sendDevices(false);
  await source.waitFor({state:'hidden'});
  assert.ok(await mic.isDisabled());
  assert.ok(!await mic.isChecked());
  await rooms.locator('summary').click();
  assert.equal(await settings.evaluate(el=>el.open),false);
  await rooms.locator('a:not([aria-current])').click();
  await page.waitForFunction(id=>document.querySelector('#switch-class')?.value===id,b.classroomId);
  assert.equal(await rooms.locator('a[aria-current] strong').innerText(),'高一3班');
});

test('观看时按班级保留弹幕草稿，可搜索切班、收起通知并适配窄屏', async t=>{
  const {teacher,pairDevice,origin}=await setup(t);
  const owner=await teacher('focus-owner');
  const a=await pairDevice(owner,{name:'三班',deviceName:'东楼'});
  const b=await pairDevice(owner,{name:'四班',deviceName:'西楼'});
  const browser=await chromium.launch({channel:process.platform==='win32'?'msedge':undefined});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1360,height:900}});
  await page.context().addCookies([{name:'classroom_session',value:owner.cookie.split('=')[1],url:origin}]);
  await page.goto(origin+'/#classroom/'+a.classroomId);
  const input=page.locator('#text-message textarea');
  await page.locator('#toggle-notes').waitFor();
  assert.ok(await input.isHidden());
  assert.ok((await page.locator('.video-surface').boundingBox()).width>1200);
  await page.locator('#toggle-notes').click();
  await input.fill('请翻到第 12 页');
  await page.locator('[name=playChime]').check();
  const attempts=[];
  await page.route('**/api/classrooms/*/messages',async route=>{
    attempts.push(route.request().postDataJSON());
    await route.abort();
  });
  const send=page.getByRole('button',{name:'发送弹幕',exact:true});
  await send.click();
  await page.waitForFunction(()=>!document.querySelector('#text-message button').disabled);
  const search=page.locator('.class-rail input');
  await page.locator('#toggle-rail').click();
  await search.fill('西楼');
  const rooms=page.locator('.class-rail nav a');
  assert.equal(await rooms.count(),1);
  await rooms.click();
  await page.waitForFunction(id=>document.querySelector('#switch-class')?.value===id,b.classroomId);
  assert.equal(await input.inputValue(),'');
  await page.locator('#toggle-rail').click();
  await search.fill('');
  await rooms.filter({hasText:'三班'}).click();
  await page.waitForFunction(id=>document.querySelector('#switch-class')?.value===id,a.classroomId);
  assert.equal(await input.inputValue(),'请翻到第 12 页');
  await input.waitFor({state:'hidden'});
  await page.locator('#toggle-notes').click();
  await input.waitFor();
  assert.ok(await page.locator('[name=playChime]').isChecked());
  await send.click();
  await page.waitForFunction(()=>!document.querySelector('#text-message button').disabled);
  assert.equal(attempts.length,2);
  assert.equal(attempts[0].clientMessageId,attempts[1].clientMessageId);
  assert.equal(attempts[1].playChime,true);
  for(const width of [1360,1200,1024,390,320]){
    await page.setViewportSize({width,height:850});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
    assert.ok(await search.isHidden());
    assert.equal(await page.locator('.quick-rooms').isVisible(),width<=850);
  }
  await page.locator('.quick-rooms summary').click();
  await page.locator('.quick-rooms nav').waitFor({state:'hidden'});
  await page.locator('#toggle-notes').click();
  await input.waitFor({state:'hidden'});
  await page.locator('#toggle-notes').click();
  assert.equal(await input.inputValue(),'请翻到第 12 页');
  await page.getByRole('link',{name:'结束观看'}).click();
  await page.locator('#classes').waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),320);
  await page.getByRole('button',{name:'我加入的'}).click();
  assert.equal(await page.locator('.room-row').count(),0);
  await page.getByRole('button',{name:'我负责的'}).click();
  assert.equal(await page.locator('.room-row').count(),2);
  await page.locator('#class-state').selectOption('在线');
  assert.equal(await page.locator('.room-row').count(),0);
});

test('平台管理指南和每张配图都需要平台管理员权限', async t => {
  const { origin, teacher, platform } = await setup(t, {platformGuideDirectory:privateGuideDirectory});
  const account = await teacher('guide-reader');
  const guide = '/api/platform/guide';
  const images = ['guide-teacher-accounts.png', 'guide-platform-rollout.png'];
  const request = (path, cookie, method = 'GET') => fetch(origin + path, {
    method,
    headers: cookie ? { Cookie: cookie } : {},
  });
  const resources = [
    [guide, /text\/html/, /封禁老师账号与班级接管/],
    ...images.map(name => [guide + '/assets/' + name, /image\/png/]),
  ];

  for (const [path, contentType, content] of resources) {
    assert.equal((await request(path)).status, 401);
    assert.equal((await request(path, account.cookie)).status, 403);
    assert.equal((await request(path, undefined, 'HEAD')).status, 401);
    assert.equal((await request(path, account.cookie, 'HEAD')).status, 403);
    const allowed = await request(path, platform.cookie);
    assert.equal(allowed.headers.get('cache-control'), 'no-store');
    if (!hasPrivateGuide) {
      assert.equal(allowed.status, 404);
      assert.deepEqual(await allowed.json(),{message:'尚未部署平台管理指南或配图'});
      continue;
    }
    assert.equal(allowed.status, 200);
    assert.match(allowed.headers.get('content-type'), contentType);
    if (content) assert.match(await allowed.text(), content);
    else assert.equal(Buffer.from(await allowed.arrayBuffer()).subarray(0,8).toString('hex'), '89504e470d0a1a0a');
  }
  for (const name of images) {
    assert.equal((await request('/guide-assets/' + name, platform.cookie)).status, 404);
    assert.equal((await request('/server/platform-guide/' + name)).status, 404);
  }
  const oldSession = platform.cookie;
  assert.equal((await platform('/logout', {})).status, 200);
  assert.equal((await request(guide, oldSession)).status, 401);
});

test('公开源码部署没有私有指南时为平台管理员返回说明', async t => {
  const { platform } = await setup(t, {
    platformGuideDirectory:fileURLToPath(new URL('../server/', import.meta.url)),
  });
  assert.deepEqual(await platform('/platform/guide'), {
    status:404, body:{message:'尚未部署平台管理指南或配图'},
  });
});

test('服务器保护页面可分别设置总观看和中继观看上限',async t=>{
  const {origin,platform}=await setup(t);
  const browser=await chromium.launch({channel:process.platform==='win32'?'msedge':undefined,headless:true});
  t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:1360,height:900}});
  await context.addCookies([{name:'classroom_session',value:platform.cookie.split('=')[1],url:origin}]);
  const page=await context.newPage();
  await page.goto(origin+'/#protection');
  const total=page.getByLabel('总观看上限（路）',{exact:true});
  const relay=page.getByLabel('中继观看上限（路）',{exact:true});
  const relayUnlimited=page.getByRole('checkbox',{name:'中继观看上限不限',exact:true});
  const totalUnlimited=page.getByRole('checkbox',{name:'总观看上限不限',exact:true});
  const save=page.getByRole('button',{name:'保存观看上限',exact:true});
  await total.waitFor();
  assert.equal(await total.inputValue(),'100');
  assert.equal(await relay.isDisabled(),true);
  await total.fill('20');
  await relayUnlimited.uncheck();
  await relay.fill('5');
  await save.click();
  await page.getByText(/已用 0 路（观看 0 路，通话 0 路）\/ 总上限 20 路；当前中继 0 路 \/ 中继上限 5 路/).waitFor();
  await page.setViewportSize({width:390,height:844});
  await page.reload();
  await relay.waitFor();
  assert.equal(await relay.inputValue(),'5');
  await totalUnlimited.check();
  await relay.fill('0');
  await save.click();
  await page.getByText(/总上限 不限；当前中继 0 路 \/ 中继上限 0 路/).waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
});

test('设备诊断在手机和电脑按班主任用户名或完整邮箱识别设备', async t => {
  const { application, origin, teacher, pairDevice, platform } = await setup(t);
  const named = await teacher('named-owner');
  const emailOnly = await teacher('generated-email-account');
  const namedEmail = 'named-owner-verified@example.test';
  const signInEmail = 'another-owner-verified@example.test';
  const verifyEmail = application.database.prepare('INSERT INTO administrator_emails VALUES (?,?,?)');
  verifyEmail.run(named.userId,namedEmail,Date.now());
  verifyEmail.run(emailOnly.userId,signInEmail,Date.now());
  application.database.prepare('INSERT INTO email_registered_users VALUES (?)').run(emailOnly.userId);
  await pairDevice(named,{name:'七年级一班',deviceName:'教学一体机'});
  await pairDevice(emailOnly,{name:'八年级一班',deviceName:'教学一体机'});

  const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : undefined, headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addCookies([{ name:'classroom_session', value:platform.cookie.split('=')[1], url:origin }]);
  const page = await context.newPage();
  await page.goto(origin+'/#diagnostics');
  await page.getByText('直连成功率与中继时长',{exact:true}).click();
  await page.locator('#route-summary').getByText(/视频通话.*首次直连/).first().waitFor();
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.setViewportSize({width:1440,height:900});
  const search = page.getByRole('searchbox',{name:'搜索设备'});
  const first = page.getByRole('button',{name:/七年级一班.*教学一体机.*班主任：named-owner/});
  const second = page.getByRole('button',{name:/八年级一班.*教学一体机.*班主任：another-owner-verified@example.test/});
  await first.waitFor();
  await second.waitFor();
  await search.fill('NAMED-OWNER');
  await second.waitFor({state:'hidden'});
  assert.equal(await first.count(),1);
  await search.fill(namedEmail);
  await first.waitFor();
  assert.equal(await second.count(),0);

  await page.setViewportSize({width:390,height:844});
  await search.fill(signInEmail);
  await second.click();
  const detail = page.getByRole('dialog');
  await detail.getByText('班主任：'+signInEmail,{exact:false}).waitFor();
  assert.equal(await first.count(),0);
  assert.equal(await page.getByText('generated-email-account',{exact:false}).count(),0);
  assert.equal(await detail.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
});

test('浏览器验证平台运维与班主任分离，在手机布局打开班级', async (t) => {
  const { teacher, pairDevice, origin } = await setup(t, {platformGuideDirectory:privateGuideDirectory});
  const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : undefined, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(origin);
  await page.getByRole('heading', { name: '登录教室连接' }).waitFor();
  assert.equal(await page.getByRole('link',{name:'申请开通学校'}).count(),0);
  await page.getByRole('link',{name:'使用指南',exact:true}).click();
  await page.getByRole('link',{name:/我是老师/}).waitFor();
  await page.getByRole('link',{name:/我是班主任/}).waitFor();
  assert.equal(await page.locator('#platform-updates').count(),0);
  assert.equal(await page.locator('a[href*="/api/platform/guide"], img[src*="/api/platform/guide"]').count(),0);
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({width:1440,height:1000});
  await page.goBack();
  await page.getByLabel('邮箱或用户名',{exact:true}).fill('platform');
  await page.getByLabel('密码',{exact:true}).fill('platform-test-password');
  await page.getByRole('button',{name:'登录',exact:true}).click();
  await page.getByRole('heading',{name:'操作记录'}).waitFor();
  assert.equal(await page.getByRole('link',{name:/学校申请|学校管理/}).count(),0);
  await page.getByRole('link',{name:'平台管理指南',exact:true}).click();
  await page.getByRole('heading',{name:'平台管理指南',exact:true}).waitFor();
  if (hasPrivateGuide) {
    await page.getByRole('heading',{name:'封禁老师账号与班级接管',exact:true}).waitFor();
    const accountImage = page.getByRole('img',{name:/搜索并确认封禁/});
    await accountImage.scrollIntoViewIfNeeded();
    await accountImage.evaluate(img => img.decode());
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.setViewportSize({width:390,height:844});
    await page.locator('[aria-label="指南目录"]').getByRole('link',{name:'版本发布',exact:true}).click();
    await page.getByRole('heading',{name:'平台管理员怎么推送学生端更新',exact:true}).waitFor();
    const releaseImage = page.getByRole('img',{name:/发布设置显示推送开关/});
    await releaseImage.scrollIntoViewIfNeeded();
    await releaseImage.evaluate(img => img.decode());
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  } else {
    await page.getByText('当前部署尚未配置平台管理指南。',{exact:true}).waitFor();
  }
  await page.setViewportSize({width:1440,height:1000});
  await page.getByRole('navigation',{name:'平台管理'}).getByRole('link',{name:'设备诊断',exact:true}).click();
  await page.getByRole('heading',{name:'设备诊断'}).waitFor();
  await page.getByText('暂无匹配设备').waitFor();
  await page.getByRole('button',{name:'退出登录'}).click();
  await page.getByRole('heading',{name:'登录教室连接'}).waitFor();
  const owner=await teacher('browser-owner');
  await pairDevice(owner,{name:'七年级一班'});
  await page.getByLabel('邮箱或用户名',{exact:true}).fill('browser-owner');
  await page.getByLabel('密码',{exact:true}).fill('teacher-test-password');
  await page.getByRole('button',{name:'登录',exact:true}).click();
  await page.getByRole('heading',{name:'七年级一班',exact:true}).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  const sessionPage = await page.evaluate(() => performance.timeOrigin);
  await page.locator('#menu').click();
  await page.getByRole('link', { name: '使用指南', exact: true }).click();
  await page.getByRole('heading', { name: '老师怎么用', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => performance.timeOrigin), sessionPage);
  await page.goBack();
  await page.getByRole('link', { name: '进入班级：七年级一班',exact:true }).click();
  await page.getByText('学生端离线', { exact: true }).first().waitFor();
  await page.getByLabel('通知内容').fill('请翻到第 12 页');
  await page.getByRole('button', { name: '发送弹幕', exact: true }).click();
  await page.getByText('学生端离线，发送失败，请在线后重新发送', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.evaluate(() => { location.hash = 'guide/owner'; });
  await page.getByRole('heading', { name: '班主任怎么管理班级', exact: true }).waitFor();
  await page.getByRole('heading', { name: '解除一体机绑定', exact: true }).waitFor();
  await page.getByRole('heading', { name: '删除或恢复班级', exact: true }).waitFor();
  await page.getByText('学生端更新由平台管理员安排。',{exact:true}).waitFor();
  assert.equal(await page.getByRole('link',{name:'平台管理指南',exact:true}).count(),0);
  assert.equal(await page.locator('#platform-updates').count(),0);
  await page.evaluate(() => { location.hash = 'guide/platform-updates'; });
  await page.getByRole('heading', { name: '老师怎么用', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => performance.timeOrigin), sessionPage);
  assert.deepEqual(errors, []);
});
