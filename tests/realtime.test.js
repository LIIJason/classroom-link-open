import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';
import { setup } from './helpers.js';

async function connect(t, origin, headers) {
  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/socket', { headers });
  const queued = [];
  const waiters = [];
  socket.on('message', (data) => {
    const message = JSON.parse(data.toString());
    const index = waiters.findIndex((entry) => entry.type === message.type);
    if (index < 0) queued.push(message);
    else { const [entry] = waiters.splice(index, 1); clearTimeout(entry.timeout); entry.resolve(message); }
  });
  await once(socket, 'open');
  t.after(() => socket.close());
  return {
    socket,
    next(type) {
      const index = queued.findIndex((message) => message.type === type);
      if (index >= 0) return Promise.resolve(queued.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const entry = { type, resolve, timeout: setTimeout(() => reject(new Error(`没有收到 ${type}`)), 5000) };
        waiters.push(entry);
      });
    },
  };
}

test('双画面仅给直连会话开第二路，过滤中继候选且退回中继时保留单画面信令', async t => {
  const stunUrl='stun:127.0.0.1:3478';
  const {school, client, origin}=await setup(t,{stunUrl,turnUrls:['turn:127.0.0.1:3478'],turnSecret:'direct-extra-test'});
  const admin=await school('direct-extra-school');
  const schoolId=(await admin('/me')).body.user.schoolId;
  const classroomId=(await admin('/classrooms',{name:'双画面测试班'})).body.id;
  const device=(await client()('/devices/apply',{schoolId,classroomId,name:'测试学生端'})).body;
  await admin('/devices/approval',{deviceIds:[device.id],replace:false});
  const endpoint=await connect(t,origin,{Authorization:`Bearer ${device.token}`});
  const viewer=await connect(t,origin,{Cookie:admin.cookie,Origin:origin});
  const send=(target,message)=>target.socket.send(JSON.stringify(message));
  send(viewer,{type:'watch',classroomId});
  const {watchId,iceServers}=await viewer.next('watch-start');
  assert.ok(iceServers.some(server=>server.urls.includes('turn:127.0.0.1:3478')));
  await endpoint.next('watch-start');
  send(endpoint,{type:'media-devices',watchId,directExtra:true,cameraAllowed:true,microphoneAllowed:false,cameras:[{id:'test-camera',label:'测试摄像头'}]});
  assert.equal((await viewer.next('media-devices')).directExtra,true);
  const start={type:'watch-extra',action:'start',watchId,extraId:randomUUID()};
  send(viewer,{type:'watch-route',watchId,route:'relay'});
  send(viewer,start);
  assert.equal((await viewer.next('watch-extra')).action,'stop');
  send(viewer,{type:'watch-route',watchId,route:'direct'});
  send(viewer,start);
  assert.deepEqual((await viewer.next('watch-extra')).iceServers,[{urls:stunUrl}]);
  assert.deepEqual((await endpoint.next('watch-extra')).iceServers,[{urls:stunUrl}]);
  const relay='candidate:1 1 udp 1 192.0.2.1 12345 typ relay';
  const host='candidate:2 1 udp 1 192.0.2.2 12345 typ host';
  send(viewer,{type:'signal',watchId,extraId:start.extraId,candidate:{candidate:relay}});
  send(viewer,{type:'signal',watchId,extraId:start.extraId,description:{type:'answer',sdp:`v=0\r\na=${relay}\r\n`}});
  send(viewer,{type:'signal',watchId,extraId:start.extraId,candidate:{candidate:host}});
  assert.equal((await endpoint.next('signal')).candidate.candidate,host);
  send(viewer,{type:'watch-route',watchId,route:'relay'});
  assert.equal((await viewer.next('watch-extra')).action,'stop');
  assert.equal((await endpoint.next('watch-extra')).action,'stop');
  send(viewer,{type:'signal',watchId,extraId:start.extraId,candidate:{candidate:host}});
  send(viewer,{type:'signal',watchId,candidate:{candidate:relay}});
  assert.deepEqual(await endpoint.next('signal'),{type:'signal',watchId,candidate:{candidate:relay}});
});

test('麦克风来源仅在已授权观看会话内切换，学生端关闭共享时拒绝切换', async t=>{
  const {school,client,origin}=await setup(t);
  const admin=await school('microphone-school');
  const schoolId=(await admin('/me')).body.user.schoolId;
  const classroomId=(await admin('/classrooms',{name:'麦克风测试班'})).body.id;
  const device=(await client()('/devices/apply',{schoolId,classroomId,name:'测试设备'})).body;
  await admin('/devices/approval',{deviceIds:[device.id],replace:false});
  const endpoint=await connect(t,origin,{Authorization:`Bearer ${device.token}`});
  const headers={Cookie:admin.cookie,Origin:origin};
  const viewer=await connect(t,origin,headers), other=await connect(t,origin,headers);
  const send=(to,message)=>to.socket.send(JSON.stringify(message));
  send(viewer,{type:'watch',classroomId,media:{source:'screen',systemAudio:false,microphone:true,microphoneId:'mic-a'}});
  const {watchId}=await viewer.next('watch-start');
  assert.equal((await endpoint.next('watch-start')).media.microphoneId,'mic-a');
  const inventory={type:'media-devices',watchId,cameras:[],cameraAllowed:false,microphoneAllowed:true,microphones:[{id:'mic-a',label:'麦克风 A'},{id:'mic-b',label:'麦克风 B'}]};
  send(endpoint,inventory);
  assert.deepEqual((await viewer.next('media-devices')).microphones,inventory.microphones);
  const switchTo=microphoneId=>({type:'watch-microphone',watchId,requestId:randomUUID(),microphoneId});
  send(viewer,switchTo('unknown'));
  assert.equal((await viewer.next('microphone-result')).ok,false);
  send(other,switchTo('mic-b'));
  assert.match((await other.next('error')).message,/无权访问/);
  const request=switchTo('mic-b');
  send(viewer,request);
  assert.deepEqual(await endpoint.next('watch-microphone'),request);
  send(endpoint,{type:'watch-microphone',watchId,requestId:request.requestId,ok:true});
  assert.deepEqual(await viewer.next('microphone-result'),{type:'microphone-result',watchId,requestId:request.requestId,ok:true});
  send(endpoint,{...inventory,microphoneAllowed:false});
  assert.equal((await viewer.next('media-devices')).microphones,undefined);
  send(viewer,switchTo('mic-a'));
  assert.equal((await viewer.next('microphone-result')).ok,false);
});

test('服务器保护降低现有画质、限制新观看，通知仍可投递；恢复保留老师选择', async t => {
  let reading = { cpu: .1, memoryAvailable: 600 * 1024 ** 2, outboundMbps: 20, lagMs: 0 };
  const { school, client, platform, origin } = await setup(t, { loadGuard: { sample: async () => reading, intervalMs: 10 } });
  const administrator = await school('guard-school', '保护学校');
  const classroom = (await administrator('/classrooms', { name: '一班' })).body;
  const schoolId = (await administrator('/me')).body.user.schoolId;
  const device = (await client()('/devices/apply', { schoolId, classroomId: classroom.id, name: '学生端' })).body;
  await administrator('/devices/approval', { deviceIds: [device.id], replace: false });
  const endpoint = await connect(t, origin, { Authorization: `Bearer ${device.token}` });
  const viewer = await connect(t, origin, { Cookie: administrator.cookie, Origin: origin });
  viewer.socket.send(JSON.stringify({ type: 'watch', classroomId: classroom.id, media: { source: 'screen', systemAudio: true, microphone: false, quality: 'high' } }));
  const start = await endpoint.next('watch-start');
  assert.equal(start.media.quality, 'high');
  reading = { ...reading, outboundMbps: 150 };
  assert.equal((await endpoint.next('quality')).quality, 'smooth');
  assert.equal((await viewer.next('server-protection')).level, 'degraded');
  viewer.socket.send(JSON.stringify({ type: 'quality', watchId: start.watchId, quality: 'standard' }));
  assert.equal((await endpoint.next('quality')).quality, 'smooth');
  reading = { ...reading, outboundMbps: 180 };
  await endpoint.next('quality');
  const second = await connect(t, origin, { Cookie: administrator.cookie, Origin: origin });
  second.socket.send(JSON.stringify({ type: 'watch', classroomId: classroom.id }));
  assert.match((await second.next('error')).message, /保护现有连接/);
  assert.equal((await administrator('/server-protection')).status, 403);
  assert.equal((await platform('/server-protection')).body.level, 'critical');
  assert.equal((await administrator(`/classrooms/${classroom.id}/messages`, { clientMessageId: randomUUID(), text: '正常通知' })).status, 202);
  assert.equal((await endpoint.next('notification')).text, '正常通知');
  reading = { ...reading, outboundMbps: 20 };
  assert.equal((await endpoint.next('quality')).quality, 'smooth');
  assert.equal((await endpoint.next('quality')).quality, 'standard');
  assert.equal((await platform('/server-protection')).body.level, 'normal');
});
test('同班直连与中继逐路统计，按学校筛选，拒绝代报，断开后清除',async t=>{
  const {origin,school,platform,client}=await setup(t);
  const admin=await school('route-one','成都市第一实验学校');
  const other=await school('route-two','成都市第二实验学校');
  const schoolId=(await admin('/me')).body.user.schoolId;
  const classroomId=(await admin('/classrooms',{name:'七年级一班'})).body.id;
  const device=(await client()('/devices/apply',{schoolId,classroomId,name:'教学一体机'})).body;
  await admin('/devices/approval',{deviceIds:[device.id],replace:false});
  const student=await connect(t,origin,{Authorization:'Bearer '+device.token});
  const send=(ws,msg)=>ws.socket.send(JSON.stringify(msg));
  async function start(route){
    const ws=await connect(t,origin,{Cookie:admin.cookie,Origin:origin});
    send(ws,{type:'watch',classroomId});
    const {watchId}=await ws.next('watch-start');
    send(ws,{type:'watch-route',watchId,route});
    send(ws,{type:'quality',watchId,quality:'auto'});
    await student.next('quality');
    return {ws,watchId};
  }
  assert.equal((await platform('/server-protection')).body.maxWatches,100);
  assert.equal((await admin('/server-protection/watch-limit',{maxWatches:null})).status,403);
  assert.equal((await platform('/server-protection/watch-limit',{maxWatches:0})).status,400);
  assert.equal((await platform('/server-protection/watch-limit',{maxWatches:null})).body.maxWatches,null);
  const changeSchool = maxWatches => platform('/platform/schools/'+schoolId+'/manage',{
    action:'limits',reason:'测试观看上限',maxClasses:100,maxDevices:100,maxWatches,
  });
  assert.equal((await changeSchool(6000)).status,200);
  assert.equal((await changeSchool(null)).status,200);
  assert.equal((await platform('/platform/schools')).body.schools.find(s=>s.id===schoolId).maxWatches,null);
  const a=await start('direct'), b=await start('relay');
  assert.equal((await platform('/server-protection/watch-limit',{maxWatches:1})).body.watches,2);
  const blocked=await connect(t,origin,{Cookie:admin.cookie,Origin:origin});
  send(blocked,{type:'watch',classroomId});
  assert.match((await blocked.next('error')).message,/保护上限/);
  const audit = (await admin('/watch-audit')).body.records;
  assert.equal(audit.length,4);
  assert.equal((await other('/watch-audit?schoolId='+schoolId)).body.total,0);
  assert.equal((await platform('/watch-audit?schoolId='+schoolId)).body.total,4);
  assert.equal(JSON.parse(audit.find(row=>row.action==='watch-requested').detail).classroom,'七年级一班');
  assert.equal(audit[0].actor,'route-one');
  const foreign=await connect(t,origin,{Cookie:other.cookie,Origin:origin});
  send(foreign,{type:'watch-route',watchId:b.watchId,route:'direct'});
  assert.match((await foreign.next('error')).message,/无权/);
  send(b.ws,{type:'watch-route',watchId:b.watchId,route:'invalid'});
  assert.match((await b.ws.next('error')).message,/无效/);
  const routes=async account=>(await account('/diagnostics')).body.devices[0].routes;
  assert.deepEqual(await routes(platform),['direct','relay']);
  assert.deepEqual(await routes(admin),['direct','relay']);
  assert.deepEqual((await other('/diagnostics')).body.devices,[]);
  assert.equal((await other('/diagnostics')).body.schools.length,1);

  send(student,{type:'media-devices',watchId:b.watchId,directProbe:true,cameraAllowed:false,microphoneAllowed:false,cameras:[]});
  await b.ws.next('media-devices');
  const probeId = randomUUID();
  send(b.ws,{type:'watch-probe',action:'start',watchId:b.watchId,probeId});
  await b.ws.next('watch-probe');
  await student.next('watch-probe');
  const foreignProbe=await connect(t,origin,{Cookie:other.cookie,Origin:origin});
  send(foreignProbe,{type:'watch-probe',action:'cancel',watchId:b.watchId,probeId,reason:'video-not-ready'});
  assert.match((await foreignProbe.next('error')).message,/无权/);
  send(b.ws,{type:'watch-probe',action:'cancel',watchId:b.watchId,probeId,reason:'connectivity-failed',address:'2001:db8::1'});
  assert.deepEqual(await student.next('watch-probe'),{type:'watch-probe',action:'cancel',watchId:b.watchId,probeId});
  const probeReport=(await admin('/diagnostics')).body.devices[0].directProbe;
  assert.deepEqual(probeReport,{result:'connectivity-failed',at:probeReport.at});
  assert.deepEqual(await routes(admin),['direct','relay']);
  assert.deepEqual((await admin(`/diagnostics/${device.id}/export`)).body.directProbe,probeReport);
  const report = await fetch(origin+'/api/devices/heartbeat',{
    method:'POST',headers:{Authorization:'Bearer '+device.token,'Content-Type':'application/json','X-Classroom-Request':'1'},
    body:JSON.stringify({version:'0.4.0',os:'Windows 11',arch:'x64',microphoneAllowed:false,cameraAllowed:false,lastError:'none',
      cameraCount:null,microphoneCount:null,cpuPercent:null,memoryFreeMB:null,uptimeSeconds:null,updateStatus:'idle',
      network:{ipv6:'default-route-ignored',checkedAt:Date.now()}}),
  });
  assert.equal(report.status,200);

  const {chromium}=await import('playwright');
  const browser=await chromium.launch({channel:process.platform==='win32'?'msedge':undefined});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  await page.context().addCookies([{name:'classroom_session',value:platform.cookie.split('=')[1],url:origin}]);
  await page.goto(origin+'/#diagnostics');
  await page.getByLabel('搜索学校名或地区').fill('第一');
  assert.equal(await page.locator('#school-list button').count(),2);
  await page.locator('#school-list').getByText('成都市第一实验学校').click();
  await page.getByLabel('筛选观看线路').selectOption('relay');
  await page.getByText('中继 1',{exact:true}).waitFor();
  await page.screenshot({path:'.data/qa/diagnostics-desktop.png'});
  await page.setViewportSize({width:360,height:780});
  await page.getByText('直连 1',{exact:true}).click();
  await page.locator('dialog[open]').getByText('观看连接 2').waitFor();
  await page.locator('dialog[open]').getByText('直连检查未建立连接').waitFor();
  await page.locator('dialog[open]').getByText('Windows 忽略 IPv6 默认路由',{exact:true}).last().waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.getByRole('button',{name:'关闭'}).click();
  await page.screenshot({path:'.data/qa/diagnostics-small.png'});
  await page.locator('#choose-school').click();
  await page.getByLabel('搜索学校名或地区').fill('第二');
  await page.locator('#school-list').getByText('成都市第二实验学校').click();
  await page.getByText('暂无匹配设备').waitFor();
  await page.locator('#menu').click();
  await page.getByRole('link',{name:'观看审计'}).click();
  await page.getByRole('heading',{name:'观看审计'}).waitFor();
  const requests = page.getByRole('row').filter({hasText:'请求观看'});
  assert.equal(await requests.count(),2);
  assert.match(await requests.first().innerText(),/七年级一班.*学生端屏幕/);
  b.ws.socket.close();
  await student.next('watch-end');
  assert.deepEqual(await routes(platform),['direct']);
  send(a.ws,{type:'watch-end',watchId:a.watchId});
  await student.next('watch-end');
  assert.deepEqual(await routes(admin),[]);
  assert.equal((await admin('/watch-audit')).body.records.filter(r=>r.action==='watch-ended').length,2);
});

test('获授权老师在线发送弹幕，离线发送失败；学生端确认接收后可查询结果', async (t) => {
  const { school, client, origin } = await setup(t);
  const administrator = await school('school-one', '第一学校');
  const classroom = (await administrator('/classrooms', { name: '一班' })).body;
  const schoolId = (await administrator('/me')).body.user.schoolId;
  const device = (await client()('/devices/apply', { schoolId, classroomId: classroom.id, name: '学生端' })).body;
  await administrator('/devices/approval', { deviceIds: [device.id], replace: false });
  assert.equal((await administrator(`/classrooms/${classroom.id}/messages`, { clientMessageId: randomUUID(), text: '请翻到第 12 页' })).status, 409);
  const connection = await connect(t, origin, { Authorization: `Bearer ${device.token}` });
  await connection.next('ready');
  const clientMessageId = randomUUID();
  const result = await administrator(`/classrooms/${classroom.id}/messages`, { clientMessageId, text: '请翻到第 12 页' });
  assert.equal(result.status, 202);
  const message = await connection.next('notification');
  assert.equal(message.text, '请翻到第 12 页');
  connection.socket.send(JSON.stringify({ type: 'ack', messageId: message.id, status: 'received' }));
  await connection.next('ack-saved');
  assert.equal((await administrator(`/messages/${message.id}`)).body.message.status, 'received');
  const duplicate = await administrator(`/classrooms/${classroom.id}/messages`, { clientMessageId, text: '请翻到第 12 页' });
  assert.equal(duplicate.body.message.id, message.id);
  assert.equal(duplicate.body.message.status, 'received');
});

test('发送截图受班级授权、文件限制和学生端版本保护，只保存投递结果', async t => {
  const directory=await mkdtemp(join(tmpdir(),'classroom-images-'));
  const databasePath=join(directory,'test.sqlite');
  const {school,client,origin}=await setup(t,{databasePath});
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const admin=await school('image-owner','截图测试学校');
  const outsider=await school('image-outsider','外校截图测试学校');
  const classroom=(await admin('/classrooms',{name:'截图测试班'})).body;
  const schoolId=(await admin('/me')).body.user.schoolId;
  const device=(await client()('/devices/apply',{schoolId,classroomId:classroom.id,name:'截图测试设备'})).body;
  await admin('/devices/approval',{deviceIds:[device.id],replace:false});
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==','base64');
  const key=randomUUID();
  const post=(account=admin,bytes=png,type='image/png',headers={})=>fetch(origin+`/api/classrooms/${classroom.id}/messages/image`,{
    method:'POST', headers:{Cookie:account.cookie,'Content-Type':type,'X-Classroom-Request':'1','X-Message-Id':key,...headers}, body:bytes,
  });
  assert.equal((await post(outsider)).status,404);
  assert.equal((await post()).status,409);

  const student=await connect(t,origin,{Authorization:'Bearer '+device.token});
  await student.next('ready');
  const legacy=await post();
  assert.equal(legacy.status,409);
  assert.match((await legacy.json()).message,/还不支持/);
  student.socket.send(JSON.stringify({type:'image-notifications-ready'}));
  student.socket.send(JSON.stringify({type:'invalid'}));
  await student.next('error');
  assert.equal((await post(admin,Buffer.from('<svg/>'))).status,400);
  const oversized=Buffer.from(png);
  oversized.writeUInt32BE(100_000,16);
  oversized.writeUInt32BE(100_000,20);
  assert.equal((await post(admin,oversized)).status,400);
  assert.equal((await post(admin,Buffer.alloc(5*1024*1024+1))).status,413);
  assert.equal((await post(admin,png,'image/png',{'X-Image-Display-Seconds':'3601'})).status,400);
  const timedHeaders={'X-Image-Display-Seconds':'10','X-Message-Id':randomUUID()};
  const timedLegacy=await post(admin,png,'image/png',timedHeaders);
  assert.equal(timedLegacy.status,409);
  assert.match((await timedLegacy.json()).message,/还不支持定时关闭/);

  const sent=await post();
  assert.equal(sent.status,202);
  const {message}=await sent.json();
  const delivered=await student.next('image-notification');
  assert.equal(delivered.id,message.id);
  assert.equal(delivered.displaySeconds,undefined);
  assert.deepEqual(Buffer.from(delivered.imageBase64,'base64'),png);
  const database=new DatabaseSync(databasePath,{readOnly:true});
  try {
    const saved=database.prepare('SELECT kind, audio, text FROM messages WHERE id = ?').get(message.id);
    assert.deepEqual({...saved},{kind:'image',audio:null,text:null});
  } finally { database.close(); }
  student.socket.send(JSON.stringify({type:'ack',messageId:message.id,status:'played'}));
  await student.next('ack-saved');
  assert.equal((await admin(`/messages/${message.id}`)).body.message.status,'played');
  assert.equal((await outsider(`/messages/${message.id}`)).status,404);
  assert.equal((await (await post()).json()).message.id,message.id);
  student.socket.send(JSON.stringify({type:'image-notifications-ready',imageDuration:true}));
  student.socket.send(JSON.stringify({type:'invalid'}));
  await student.next('error');
  const timed=await post(admin,png,'image/png',timedHeaders);
  assert.equal(timed.status,202);
  const timedDelivery=await student.next('image-notification');
  assert.equal(timedDelivery.id,(await timed.json()).message.id);
  assert.equal(timedDelivery.displaySeconds,10);
});

test('观看信令仅转发到获授权班级设备，设备替换终止原有观看', async (t) => {
  const { school, client, platform, origin } = await setup(t);
  const administrator = await school('school-one', '第一学校');
  const classroom = (await administrator('/classrooms', { name: '一班' })).body;
  const schoolId = (await administrator('/me')).body.user.schoolId;
  const device = (await client()('/devices/apply', { schoolId, classroomId: classroom.id, name: '学生端' })).body;
  await administrator('/devices/approval', { deviceIds: [device.id], replace: false });
  const deviceConnection = await connect(t, origin, { Authorization: `Bearer ${device.token}` });
  const viewer = await connect(t, origin, { Cookie: administrator.cookie, Origin: origin });
  viewer.socket.send(JSON.stringify({ type: 'watch', classroomId: classroom.id }));
  const start = await deviceConnection.next('watch-start');
  assert.equal((await viewer.next('watch-start')).watchId, start.watchId);
  assert.deepEqual(start.media, { source: 'screen', systemAudio: true, microphone: false });
  deviceConnection.socket.send(JSON.stringify({ type: 'media-devices', watchId: start.watchId, cameraAllowed: true, microphoneAllowed: true, cameras: [{ id: 'camera-one', label: '摄像头一' }] }));
  assert.equal((await viewer.next('media-devices')).cameras[0].id, 'camera-one');
  deviceConnection.socket.send(JSON.stringify({ type: 'signal', watchId: start.watchId, description: { type: 'offer', sdp: 'v=0\r\n' } }));
  assert.equal((await viewer.next('signal')).description.type, 'offer');
  const stranger = await school('school-two', '第二学校');
  const foreignViewer = await connect(t, origin, { Cookie: stranger.cookie, Origin: origin });
  foreignViewer.socket.send(JSON.stringify({ type: 'watch', classroomId: classroom.id }));
  assert.equal((await foreignViewer.next('error')).message, '班级不存在');
  const forbidden = new WebSocket(origin.replace('http:', 'ws:') + '/socket', { headers: { Cookie: platform.cookie, Origin: origin } });
  const rejected = await new Promise((resolve) => { forbidden.on('unexpected-response', (_request, response) => { response.resume(); forbidden.terminate(); resolve(response.statusCode); }); forbidden.on('error', () => {}); });
  assert.equal(rejected, 403);
  const replacement = (await client()('/devices/apply', { schoolId, classroomId: classroom.id, name: '新学生端' })).body;
  await administrator('/devices/approval', { deviceIds: [replacement.id], replace: true });
  assert.equal((await viewer.next('watch-end')).watchId, start.watchId);
});

test('录完发送的语音完整投递并接收确认，同一消息重试返回原结果', async (t) => {
  const { school, client, origin } = await setup(t);
  const administrator = await school('school-one', '第一学校');
  const classroom = (await administrator('/classrooms', { name: '一班' })).body;
  const schoolId = (await administrator('/me')).body.user.schoolId;
  const device = (await client()('/devices/apply', { schoolId, classroomId: classroom.id, name: '学生端' })).body;
  await administrator('/devices/approval', { deviceIds: [device.id], replace: false });
  const connection = await connect(t, origin, { Authorization: `Bearer ${device.token}` });
  const audio = Buffer.alloc(16044);
  audio.write('RIFF', 0); audio.writeUInt32LE(16036, 4); audio.write('WAVEfmt ', 8);
  audio.writeUInt32LE(16, 16); audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(8000, 24); audio.writeUInt32LE(16000, 28); audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34);
  audio.write('data', 36); audio.writeUInt32LE(16000, 40);
  const key = randomUUID();
  async function upload() {
    const response = await fetch(`${origin}/api/classrooms/${classroom.id}/messages/voice`, {
      method: 'POST', headers: { Cookie: administrator.cookie, 'X-Classroom-Request': '1', 'X-Message-Id': key, 'Content-Type': 'audio/wav' }, body: audio,
    });
    return { status: response.status, body: await response.json() };
  }
  const result = await upload();
  assert.equal(result.status, 202);
  const message = await connection.next('notification');
  assert.equal(message.kind, 'voice');
  assert.equal(message.mime, 'audio/wav');
  assert.deepEqual(Buffer.from(message.audioBase64, 'base64'), audio);
  connection.socket.send(JSON.stringify({ type: 'ack', messageId: message.id, status: 'received' }));
  await connection.next('ack-saved');
  const duplicate = await upload();
  assert.equal(duplicate.body.message.id, message.id);
  assert.equal(duplicate.body.message.status, 'received');
});

test('学生端未确认接收时限制积压，返回繁忙提示以保护服务器资源', async (t) => {
  const { school, client, origin } = await setup(t);
  const administrator = await school('school-one', '第一学校');
  const classroom = (await administrator('/classrooms', { name: '一班' })).body;
  const schoolId = (await administrator('/me')).body.user.schoolId;
  const device = (await client()('/devices/apply', { schoolId, classroomId: classroom.id, name: '学生端' })).body;
  await administrator('/devices/approval', { deviceIds: [device.id], replace: false });
  await connect(t, origin, { Authorization: `Bearer ${device.token}` });
  for (let index = 0; index < 32; index++) {
    assert.equal((await administrator(`/classrooms/${classroom.id}/messages`, { clientMessageId: randomUUID(), text: '请关注课堂通知' })).status, 202);
  }
  const result = await administrator(`/classrooms/${classroom.id}/messages`, { clientMessageId: randomUUID(), text: '这条通知应提示繁忙' });
  assert.equal(result.status, 429);
  assert.match(result.body.message, /繁忙/);
});
