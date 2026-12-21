import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';
import { setup, createClassroomInvitation, joinClassroom } from './helpers.js';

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

test('总观看和中继分别限流，满额仍可直连，调低后保留现有中继',async t=>{
  const stun='stun:127.0.0.1:3478',turn='turn:127.0.0.1:3478';
  const {teacher,pairDevice,platform,origin}=await setup(t,{stunUrl:stun,turnUrls:[turn],turnSecret:'relay-limit-test'});
  const owner=await teacher('relay-limit-owner');
  const {classroomId,token}=await pairDevice(owner,{name:'观看限流测试班'});
  const student=await connect(t,origin,{Authorization:'Bearer '+token});
  const viewer=()=>connect(t,origin,{Cookie:owner.cookie,Origin:origin});
  const send=(connection,message)=>connection.socket.send(JSON.stringify(message));
  const path='/server-protection/watch-limit';
  assert.equal((await platform('/server-protection')).body.maxRelayWatches,null);
  assert.equal((await owner(path,{maxWatches:3,maxRelayWatches:1})).status,403);
  assert.equal((await platform(path,{maxRelayWatches:-1})).status,400);
  assert.equal((await platform(path,{maxRelayWatches:1.5})).status,400);
  assert.equal((await platform(path,{maxWatches:3,maxRelayWatches:1})).status,200);
  async function start(ws){
    send(ws,{type:'watch',classroomId});
    const result=await ws.next('watch-start');
    assert.equal((await student.next('watch-start')).watchId,result.watchId);
    return result;
  }
  const reportRoute=async(ws,watchId,route)=>{
    send(ws,{type:'watch-route',watchId,route});
    send(ws,{type:'quality',watchId,quality:'auto'});
    await student.next('quality');
  };
  const hasTurn=result=>result.iceServers.some(server=>server.urls.includes(turn));
  const first=await viewer(),second=await viewer(),third=await viewer(),fourth=await viewer();
  const a=await start(first);
  assert.equal(hasTurn(a),true);
  const b=await start(second);
  assert.deepEqual(b.iceServers,[{urls:stun}]);
  assert.equal(b.directExtra,true);
  const relayCandidate={candidate:'candidate:1 1 udp 1 192.0.2.1 12345 typ relay'};
  const hostCandidate={candidate:'candidate:2 1 udp 1 192.0.2.2 12345 typ host'};
  send(second,{type:'signal',watchId:b.watchId,candidate:relayCandidate});
  send(second,{type:'signal',watchId:b.watchId,candidate:hostCandidate});
  assert.deepEqual((await student.next('signal')).candidate,hostCandidate);
  await reportRoute(second,b.watchId,'direct');
  await reportRoute(first,a.watchId,'direct');

  const c=await start(third);
  assert.equal(hasTurn(c),true);
  await reportRoute(third,c.watchId,'relay');
  assert.equal((await platform('/server-protection')).body.relayWatches,1);
  send(fourth,{type:'watch',classroomId});
  assert.match((await fourth.next('error')).message,/观看和通话连接已达保护上限/);
  send(first,{type:'watch-route',watchId:a.watchId,route:'relay'});
  assert.match((await first.next('watch-end')).message,/中继观看已达上限/);
  assert.equal((await student.next('watch-end')).watchId,a.watchId);

  const lowered=(await platform(path,{maxRelayWatches:0})).body;
  assert.equal(lowered.maxWatches,3);
  assert.equal(lowered.relayWatches,1);
  assert.equal((await platform(path,{maxWatches:4})).body.maxRelayWatches,0);
  const d=await start(fourth);
  assert.equal(hasTurn(d),false);
  await reportRoute(third,c.watchId,'direct');
  assert.equal((await platform('/server-protection')).body.relayWatches,0);
  assert.equal((await platform(path,{maxRelayWatches:null})).body.maxRelayWatches,null);
  assert.equal(hasTurn(await start(await viewer())),true);
});

test('双画面仅给直连会话开第二路，过滤中继候选且退回中继时保留单画面信令', async t => {
  const stunUrl='stun:127.0.0.1:3478';
  const {teacher:registerTeacher,pairDevice, client, origin}=await setup(t,{stunUrl,turnUrls:['turn:127.0.0.1:3478'],turnSecret:'direct-extra-test'});
  const admin=await registerTeacher('direct-extra-school');
  const device=await pairDevice(admin,{name:'双画面测试班'});
  const {classroomId}=device;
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

test('旧班级关闭值不再限制授权设备，错误只发送给对应来源的观看者', async t => {
  const {application,teacher:registerTeacher,pairDevice, client, origin, platform}=await setup(t, {
    stunUrl:'stun:127.0.0.1:3478',turnUrls:['turn:127.0.0.1:3478'],turnSecret:'test-turn-key',
  });
  const admin=await registerTeacher('media-sharing-school');
  const foreign=await registerTeacher('media-sharing-foreign-school');
  const device=await pairDevice(admin,{name:'媒体共享测试班'});
  const {classroomId}=device;
  application.database.prepare('UPDATE classrooms SET share_camera=0, share_microphone=0 WHERE id=?').run(classroomId);
  const {classroomId:otherClass}=await pairDevice(admin,{name:'未改动的测试班'});
  const change=`/classrooms/${classroomId}/media-sharing`;
  assert.equal((await foreign(change,{camera:true})).status,404);
  assert.equal((await platform(change,{camera:true})).status,403);
  assert.equal((await client()(change,{camera:true})).status,401);
  assert.equal((await admin(change,{camera:'true'})).status,400);
  assert.equal((await admin(change,{camera:false,microphone:false,allowCalls:false})).status,409);
  const teacher=await registerTeacher('media-sharing-teacher');
  assert.equal((await teacher(change,{camera:true})).status,404);
  const ungranted=await connect(t,origin,{Cookie:teacher.cookie,Origin:origin});
  const send=(target,message)=>target.socket.send(JSON.stringify(message));
  send(ungranted,{type:'watch',classroomId});
  assert.match((await ungranted.next('error')).message,/尚未获得/);

  const endpoint=await connect(t,origin,{Authorization:`Bearer ${device.token}`});
  assert.deepEqual((await endpoint.next('ready')).mediaSharing,{camera:true,microphone:true});
  const viewer=await connect(t,origin,{Cookie:admin.cookie,Origin:origin});
  const listener=await connect(t,origin,{Cookie:admin.cookie,Origin:origin});
  send(viewer,{type:'watch',classroomId});
  const {watchId}=await viewer.next('watch-start');
  await endpoint.next('watch-start');
  const deviceList={type:'media-devices',watchId,directExtra:true,cameraAllowed:true,microphoneAllowed:true,cameras:[{id:'fixture',label:'测试摄像头'}]};
  send(endpoint,deviceList);
  assert.equal((await viewer.next('media-devices')).cameraAllowed,true);
  send(viewer,{type:'watch-route',watchId,route:'direct'});
  const extraId=randomUUID();
  send(viewer,{type:'watch-extra',action:'start',watchId,extraId});
  assert.equal((await endpoint.next('watch-extra')).action,'start');
  await viewer.next('watch-extra');
  send(listener,{type:'watch',classroomId,media:{source:'screen',systemAudio:false,microphone:true}});
  const listenerStart=await endpoint.next('watch-start');
  await listener.next('watch-start');
  send(endpoint,{type:'watch-source-error',watchId,source:'camera',reason:'device-missing',extraId});
  assert.deepEqual(await viewer.next('watch-source-error'),{type:'watch-source-error',watchId,source:'camera',reason:'device-missing',extraId});
  send(endpoint,{type:'watch-source-error',watchId:listenerStart.watchId,source:'camera',reason:'device-busy'});
  send(endpoint,{type:'watch-source-error',watchId:listenerStart.watchId,source:'microphone',reason:'permission-denied',message:'not relayed'});
  assert.deepEqual(await listener.next('watch-source-error'),{type:'watch-source-error',watchId:listenerStart.watchId,source:'microphone',reason:'permission-denied'});
  send(endpoint,deviceList);
  const report=await viewer.next('media-devices');
  assert.equal(report.cameraAllowed,true);
  assert.deepEqual(report.cameras,deviceList.cameras);
  assert.equal(report.microphoneAllowed,true);
  send(viewer,{type:'watch',classroomId,media:{source:'camera',systemAudio:false,microphone:false}});
  await viewer.next('watch-start');
  assert.equal((await endpoint.next('watch-start')).media.source,'camera');
  for (const id of [classroomId,otherClass]) {
    const {room}= (await admin('/classroom-memberships/'+id)).body;
    assert.deepEqual([room.shareCamera,room.shareMicrophone,room.allowCalls],[1,1,1]);
  }
  assert.equal((await admin(change,{camera:null})).status,400);

  send(listener,{type:'watch',classroomId,directOnly:true,media:{source:'screen',systemAudio:false,microphone:false}});
  const directViewer=await listener.next('watch-start'), directDevice=await endpoint.next('watch-start');
  for (const endpoint of [directViewer,directDevice]) {
    assert.deepEqual(endpoint.iceServers,[{urls:'stun:127.0.0.1:3478'}]);
    assert.equal(endpoint.directExtra,false);
  }
  const {watchId:directWatchId}=directViewer;
  const directCandidate={candidate:'candidate:1 1 udp 1 192.0.2.1 44000 typ host'};
  send(endpoint,{type:'signal',watchId:directWatchId,candidate:{candidate:'candidate:2 1 udp 1 192.0.2.2 44001 typ relay'}});
  send(endpoint,{type:'signal',watchId:directWatchId,candidate:directCandidate});
  assert.deepEqual((await listener.next('signal')).candidate,directCandidate);
});

test('通话受班级、设备和媒体授权约束，撤销或换绑后结束', async t => {
  const {teacher:registerTeacher,pairDevice,client,origin}=await setup(t,{stunUrl:'stun:127.0.0.1:3478, stun:[::1]:3478',turnUrls:['turn:127.0.0.1:3478'],turnSecret:'test-turn-key'});
  const admin=await registerTeacher('call-policy-school');
  const device=await pairDevice(admin,{name:'通话政策测试班'});
  const {classroomId}=device;
  const teacher=await registerTeacher('call-policy-teacher');
  const endpoint=await connect(t,origin,{Authorization:`Bearer ${device.token}`});
  await endpoint.next('ready');
  const headers=()=>({Cookie:teacher.cookie,Origin:origin});
  const send=(target,message)=>target.socket.send(JSON.stringify(message));
  const dial=(target,mode='voice')=>send(target,{type:'call-request',classroomId,mode});
  const denied=await connect(t,origin,headers());
  dial(denied);
  assert.match((await denied.next('call-error')).message,/尚未获得/);
  const memberships='/classroom-memberships/'+classroomId;
  assert.equal((await joinClassroom(teacher,await createClassroomInvitation(admin,memberships))).status,200);
  assert.equal((await admin(memberships+'/join-decision',{userId:teacher.userId,decision:'approved'})).status,200);
  const administrator=await connect(t,origin,{Cookie:admin.cookie,Origin:origin});
  const media=values=>admin(`/classrooms/${classroomId}/media-sharing`,values);
  assert.equal((await media({allowCalls:false})).status,200);
  dial(administrator);
  assert.match((await administrator.next('call-error')).message,/尚未.*开启通话/);
  const caller=await connect(t,origin,headers()), secondTab=await connect(t,origin,headers());
  dial(caller);
  assert.match((await caller.next('call-error')).message,/尚未.*开启通话/);
  assert.equal((await teacher(`/classrooms/${classroomId}/media-sharing`,{allowCalls:true})).status,404);
  assert.equal((await media({allowCalls:true})).status,200);
  dial(caller);
  assert.match((await caller.next('call-error')).message,/学生端尚未就绪/);
  send(endpoint,{type:'call-ready',microphone:true,camera:false});
  send(endpoint,{type:'call-ready',microphone:'invalid',camera:true});
  await endpoint.next('call-error');
  const foreignAdmin=await registerTeacher('foreign-call-policy-school');
  const foreignCaller=await connect(t,origin,{Cookie:foreignAdmin.cookie,Origin:origin});
  dial(foreignCaller);
  assert.equal((await foreignCaller.next('call-error')).message,'班级不存在或尚未获得授权');
  dial(caller,'video');
  assert.match((await caller.next('call-error')).message,/未获.*摄像头/);
  async function begin(mode){
    dial(caller,mode);
    const {callId,iceServers}=await caller.next('call-start');
    const relay=iceServers.find(server=>Array.isArray(server.urls));
    assert.deepEqual(relay.urls,['turn:127.0.0.1:3478']);
    assert.equal(relay.credential,createHmac('sha1','test-turn-key').update(relay.username).digest('base64'));
    send(caller,{type:'call-open',callId});
    const start=await endpoint.next('call-start');
    assert.deepEqual([start.callId,start.mode,start.teacherName],[callId,mode,'call-policy-teacher']);
    assert.deepEqual(start.iceServers.map(server=>server.urls),iceServers.map(server=>server.urls));
    send(endpoint,{type:'call-accept',callId,directProbe:true});
    assert.equal((await caller.next('call-accept')).callId,callId);
    return callId;
  }
  const voice=await begin('voice');
  dial(secondTab);
  assert.match((await secondTab.next('call-error')).message,/正在通话/);
  send(secondTab,{type:'call-end',callId:voice});
  const offer={type:'offer',sdp:'v=0'};
  send(caller,{type:'call-signal',callId:voice,description:offer});
  assert.deepEqual((await endpoint.next('call-signal')).description,offer);
  const answer={type:'answer',sdp:'v=0'};
  send(endpoint,{type:'call-signal',callId:voice,description:answer});
  assert.deepEqual((await caller.next('call-signal')).description,answer);
  for (const socket of [caller,endpoint]) send(socket,{type:'call-connected',callId:voice});
  send(caller,{type:'call-route',callId:voice,route:'relay'});
  const probeId=randomUUID();
  const probe={type:'call-probe',callId:voice,probeId};
  send(endpoint,{...probe,action:'network'});
  await caller.next('call-probe');
  send(caller,{...probe,action:'start'});
  for (const socket of [caller,endpoint]) {
    assert.deepEqual((await socket.next('call-probe')).iceServers,[{urls:'stun:127.0.0.1:3478'},{urls:'stun:[::1]:3478'}]);
  }
  send(caller,{type:'call-signal',callId:voice,probeId,description:offer});
  assert.equal((await endpoint.next('call-signal')).probeId,probeId);
  send(endpoint,{type:'call-signal',callId:voice,probeId,description:answer});
  await caller.next('call-signal');
  send(caller,{...probe,action:'ready'});
  send(caller,{...probe,action:'ready'});
  send(caller,{...probe,action:'cancel',reason:'connectivity-failed'});
  for (const socket of [caller,endpoint]) assert.equal((await socket.next('call-probe')).action,'cancel');
  send(caller,{type:'call-signal',callId:voice,candidate:{candidate:'original'}});
  assert.equal((await endpoint.next('call-signal')).candidate.candidate,'original');
  send(caller,{type:'call-end',callId:voice});
  assert.equal((await endpoint.next('call-end')).callId,voice);
  await caller.next('call-end');
  send(endpoint,{type:'call-ready',microphone:true,camera:true});
  send(endpoint,{type:'call-ready',microphone:'invalid',camera:true});
  await endpoint.next('call-error');
  const video=await begin('video');
  assert.equal((await media({allowCalls:false})).status,200);
  assert.match((await caller.next('call-end')).message,/关闭班级通话/);
  assert.equal((await endpoint.next('call-end')).callId,video);
  assert.equal((await media({allowCalls:true})).status,200);
  send(endpoint,{type:'call-ready',microphone:false,camera:true});
  send(endpoint,{type:'call-ready',microphone:'invalid',camera:true});
  await endpoint.next('call-error');
  dial(caller);
  assert.match((await caller.next('call-error')).message,/未获.*麦克风/);
  send(endpoint,{type:'call-ready',microphone:true,camera:true});
  send(endpoint,{type:'call-ready',microphone:'invalid',camera:true});
  await endpoint.next('call-error');
  const disabled=await begin('voice');
  assert.equal((await media({allowCalls:false})).status,200);
  assert.equal((await caller.next('call-end')).callId,disabled);
  await endpoint.next('call-end');
  assert.equal((await media({allowCalls:true})).status,200);
  const finalCall=await begin('voice');
  await pairDevice(admin,{classroomId:classroomId,replace:true,deviceName:'替换测试学生端'});
  assert.equal((await caller.next('call-end')).callId,finalCall);
});

test('后台状态只控制当前观看会话，暂停期间不启动第二路', async t => {
  const {teacher:registerTeacher,pairDevice,client,origin}=await setup(t);
  const admin=await registerTeacher('watch-visibility-school');
  const device=await pairDevice(admin,{name:'后台观看测试班'});
  const {classroomId}=device;
  const endpoint=await connect(t,origin,{Authorization:`Bearer ${device.token}`});
  const headers={Cookie:admin.cookie,Origin:origin};
  const viewer=await connect(t,origin,headers), other=await connect(t,origin,headers);
  const send=(to,message)=>to.socket.send(JSON.stringify(message));
  send(viewer,{type:'watch',classroomId,videoPaused:true});
  const {watchId,backgroundVideoPause}=await viewer.next('watch-start');
  assert.equal(backgroundVideoPause,true);
  assert.equal((await endpoint.next('watch-start')).videoPaused,true);
  send(other,{type:'watch',classroomId});
  const {watchId:otherId}=await other.next('watch-start');
  assert.notEqual(otherId,watchId);
  assert.equal((await endpoint.next('watch-start')).videoPaused,false);
  const pause={type:'watch-visibility',watchId,paused:true};
  send(other,{...pause,paused:false});
  assert.match((await other.next('error')).message,/无权访问/);
  send(endpoint,{type:'media-devices',watchId,directExtra:true,cameraAllowed:true,microphoneAllowed:false,cameras:[{id:'test-camera',label:'测试摄像头'}]});
  await viewer.next('media-devices');
  send(viewer,{type:'watch-route',watchId,route:'direct'});
  const extra={type:'watch-extra',action:'start',watchId,extraId:randomUUID()};
  send(viewer,extra);
  assert.equal((await viewer.next('watch-extra')).action,'stop');
  send(viewer,{...pause,paused:false});
  assert.deepEqual(await endpoint.next('watch-visibility'),{...pause,paused:false,audioPaused:false});
  send(viewer,extra);
  assert.equal((await endpoint.next('watch-extra')).action,'start');
  send(viewer,pause);
  assert.equal((await endpoint.next('watch-extra')).action,'stop');
  assert.deepEqual(await endpoint.next('watch-visibility'),{...pause,audioPaused:false});
  send(viewer,{type:'watch-route',watchId,route:'relay'});
  assert.deepEqual(await endpoint.next('watch-visibility'),{...pause,audioPaused:true});
  send(viewer,{type:'watch-route',watchId,route:'unknown'});
  send(viewer,{...pause,paused:false});
  assert.deepEqual(await endpoint.next('watch-visibility'),{...pause,paused:false,audioPaused:false});
  send(viewer,pause);
  assert.deepEqual(await endpoint.next('watch-visibility'),{...pause,audioPaused:true});
  send(viewer,{type:'watch-route',watchId,route:'direct'});
  assert.deepEqual(await endpoint.next('watch-visibility'),{...pause,audioPaused:false});
});

test('麦克风来源仅在已授权观看会话内切换，学生端关闭共享时拒绝切换', async t=>{
  const {teacher:registerTeacher,pairDevice,client,origin}=await setup(t);
  const admin=await registerTeacher('microphone-school');
  const device=await pairDevice(admin,{name:'麦克风测试班'});
  const {classroomId}=device;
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
  const { teacher:registerTeacher,pairDevice, client, platform, origin } = await setup(t, { loadGuard: { sample: async () => reading, intervalMs: 10 } });
  const administrator = await registerTeacher('guard-school');
  const device=await pairDevice(administrator,{name:'一班'});
  const classroom={id:device.classroomId};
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
test('退出登录只结束当前会话的观看，保留另一端的观看和通话',async t=>{
  const {teacher,client,platform,pairDevice,origin}=await setup(t);
  const phone=await teacher('two-sessions'), desktop=client();
  assert.equal((await desktop('/login',{username:'two-sessions',password:'teacher-test-password'})).status,200);
  const {token,classroomId}=await pairDevice(phone,{name:'多端测试'});
  const student=await connect(t,origin,{Authorization:'Bearer '+token});
  await student.next('ready');
  const send=(ws,message)=>ws.socket.send(JSON.stringify(message));
  send(student,{type:'call-ready',microphone:true,camera:true});
  const watch=async account=>{
    const viewer=await connect(t,origin,{Cookie:account.cookie,Origin:origin});
    send(viewer,{type:'watch',classroomId});
    await viewer.next('watch-start');
    return viewer;
  };
  const mobile=await watch(phone), pc=await watch(desktop);
  send(pc,{type:'call-request',classroomId,mode:'voice'});
  await pc.next('call-start');
  assert.equal((await phone('/logout',{})).status,200);
  await mobile.next('watch-end');
  const status=async()=> (await platform('/server-protection')).body;
  const remaining=await status();
  assert.deepEqual([remaining.watches,remaining.calls],[1,1]);
  assert.equal((await desktop('/logout',{})).status,200);
  await pc.next('call-end');
  assert.equal((await status()).totalConnections,0);
});

test('观看和通话共用总上限，准入不受先后顺序影响，挂断后释放名额',async t=>{
  const {teacher,platform,pairDevice,origin}=await setup(t);
  const owner=await teacher('mixed-capacity');
  const {token,classroomId}=await pairDevice(owner,{name:'总上限测试班'});
  const student=await connect(t,origin,{Authorization:'Bearer '+token});
  await student.next('ready');
  const send=(ws,message)=>ws.socket.send(JSON.stringify(message));
  send(student,{type:'call-ready',microphone:true,camera:true});
  const open=()=>connect(t,origin,{Cookie:owner.cookie,Origin:origin});
  const first=await open(),second=await open(),caller=await open();
  const watch=ws=>send(ws,{type:'watch',classroomId});
  const dial=()=>send(caller,{type:'call-request',classroomId,mode:'voice'});
  const status=async()=> (await platform('/server-protection')).body;
  assert.equal((await platform('/server-protection/watch-limit',{maxWatches:2})).status,200);
  watch(first);
  await first.next('watch-start');
  dial();
  const {callId}=await caller.next('call-start');
  const mixed=await status();
  assert.deepEqual([mixed.watches,mixed.calls,mixed.totalConnections],[1,1,2]);
  watch(second);
  assert.match((await second.next('error')).message,/保护上限/);
  watch(first);
  await first.next('watch-start');
  assert.equal((await status()).totalConnections,2);
  send(caller,{type:'call-end',callId});
  await caller.next('call-end');
  assert.equal((await status()).totalConnections,1);
  watch(second);
  await second.next('watch-start');
  dial();
  assert.match((await caller.next('call-error')).message,/繁忙/);
  const full=await status();
  assert.deepEqual([full.watches,full.calls,full.totalConnections],[2,0,2]);
});

test('同班直连与中继逐路统计，设备诊断拒绝越权访问，断开后清除',async t=>{
  const {application,origin,teacher:registerTeacher,pairDevice,platform}=await setup(t);
  const admin=await registerTeacher('route-one');
  const other=await registerTeacher('route-two');
  const device=await pairDevice(admin,{name:'七年级一班'});
  const {classroomId}=device;
  application.database.prepare('UPDATE classrooms SET max_watches=2 WHERE id=?').run(classroomId);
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
  const a=await start('direct'), b=await start('relay');
  const blocked=await connect(t,origin,{Cookie:admin.cookie,Origin:origin});
  send(blocked,{type:'watch',classroomId});
  assert.match((await blocked.next('error')).message,/本班同时观看数量已达限额/);
  assert.equal((await platform('/server-protection/watch-limit',{maxWatches:1})).body.watches,2);
  send(blocked,{type:'watch',classroomId});
  assert.match((await blocked.next('error')).message,/保护上限/);
  const audit = (await platform('/watch-audit')).body.records;
  assert.equal(audit.length,4);
  assert.equal((await other('/watch-audit')).status,403);
  assert.equal((await platform('/watch-audit')).body.total,4);
  assert.equal(JSON.parse(audit.find(row=>row.action==='watch-requested').detail).classroom,'七年级一班');
  assert.equal(audit[0].actor,'route-one');
  const foreign=await connect(t,origin,{Cookie:other.cookie,Origin:origin});
  send(foreign,{type:'watch-route',watchId:b.watchId,route:'direct'});
  assert.match((await foreign.next('error')).message,/无权/);
  send(b.ws,{type:'watch-route',watchId:b.watchId,route:'invalid'});
  assert.match((await b.ws.next('error')).message,/无效/);
  const routes=async account=>(await account('/diagnostics')).body.devices[0].routes;
  assert.deepEqual(await routes(platform),['direct','relay']);
  assert.equal((await admin('/diagnostics')).status,403);
  assert.equal((await other('/diagnostics')).status,403);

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
  const probeReport=(await platform('/diagnostics')).body.devices[0].directProbe;
  assert.deepEqual(probeReport,{result:'connectivity-failed',at:probeReport.at});
  assert.deepEqual(await routes(platform),['direct','relay']);
  assert.deepEqual((await platform(`/diagnostics/${device.id}/export`)).body.directProbe,probeReport);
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
  await page.getByLabel('筛选观看线路').selectOption('relay');
  await page.getByText('中继 1',{exact:true}).waitFor();
  await page.setViewportSize({width:360,height:780});
  await page.getByText('直连 1',{exact:true}).click();
  await page.locator('dialog[open]').getByText('观看连接 2').waitFor();
  await page.locator('dialog[open]').getByText('直连检查未建立连接').waitFor();
  await page.locator('dialog[open]').getByText('已获取',{exact:true}).waitFor();
  await page.locator('dialog[open]').getByText('Windows 忽略 IPv6 默认路由',{exact:true}).last().waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.getByRole('button',{name:'关闭'}).click();
  await page.locator('#menu').click();
  await page.getByRole('link',{name:'审计记录'}).click();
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
  assert.deepEqual(await routes(platform),[]);
  assert.equal((await platform('/watch-audit')).body.records.filter(r=>r.action==='watch-ended').length,2);
});

test('获授权老师在线发送弹幕，离线发送失败；学生端确认接收后可查询结果', async (t) => {
  const { teacher:registerTeacher,pairDevice, client, origin } = await setup(t);
  const administrator = await registerTeacher('school-one');
  const device=await pairDevice(administrator,{name:'一班'});
  const classroom={id:device.classroomId};
  assert.equal((await administrator(`/classrooms/${classroom.id}/messages`, { clientMessageId: randomUUID(), text: '请翻到第 12 页' })).status, 409);
  const connection = await connect(t, origin, { Authorization: `Bearer ${device.token}` });
  await connection.next('ready');
  const clientMessageId = randomUUID();
  const result = await administrator(`/classrooms/${classroom.id}/messages`, { clientMessageId, text: '请翻到第 12 页' });
  assert.equal(result.status, 202);
  const message = await connection.next('notification');
  assert.equal(message.text, '请翻到第 12 页');
  assert.equal(message.playChime, undefined);
  connection.socket.send(JSON.stringify({ type: 'ack', messageId: message.id, status: 'received' }));
  await connection.next('ack-saved');
  assert.equal((await administrator(`/messages/${message.id}`)).body.message.status, 'received');
  const duplicate = await administrator(`/classrooms/${classroom.id}/messages`, { clientMessageId, text: '请翻到第 12 页' });
  assert.equal(duplicate.body.message.id, message.id);
  assert.equal(duplicate.body.message.status, 'received');

  const notifyPath = `/classrooms/${classroom.id}/messages`;
  const withChime = {clientMessageId:randomUUID(), text:'请抬头看黑板', playChime:true};
  assert.equal((await administrator(notifyPath, {...withChime, playChime:'true'})).status, 400);
  assert.equal((await client()(notifyPath, withChime)).status, 401);
  assert.equal((await administrator(notifyPath, withChime)).status, 202);
  const audible = await connection.next('notification');
  assert.equal(audible.text, withChime.text);
  assert.equal(audible.playChime, true);
});

test('发送截图受班级授权、文件限制和设备在线保护，只保存投递结果', async t => {
  const directory=await mkdtemp(join(tmpdir(),'classroom-images-'));
  const databasePath=join(directory,'test.sqlite');
  const {teacher:registerTeacher,pairDevice,client,origin}=await setup(t,{databasePath});
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const admin=await registerTeacher('image-owner');
  const outsider=await registerTeacher('image-outsider');
  const device=await pairDevice(admin,{name:'截图测试班'});
  const classroom={id:device.classroomId};
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==','base64');
  const key=randomUUID();
  const post=(account=admin,bytes=png,type='image/png',headers={})=>fetch(origin+`/api/classrooms/${classroom.id}/messages/image`,{
    method:'POST', headers:{Cookie:account.cookie,'Content-Type':type,'X-Classroom-Request':'1','X-Message-Id':key,...headers}, body:bytes,
  });
  assert.equal((await post(outsider)).status,404);
  assert.equal((await post()).status,409);

  const student=await connect(t,origin,{Authorization:'Bearer '+device.token});
  await student.next('ready');
  assert.equal((await post(admin,Buffer.from('<svg/>'))).status,400);
  const oversized=Buffer.from(png);
  oversized.writeUInt32BE(100_000,16);
  oversized.writeUInt32BE(100_000,20);
  assert.equal((await post(admin,oversized)).status,400);
  assert.equal((await post(admin,Buffer.alloc(5*1024*1024+1))).status,413);
  assert.equal((await post(admin,png,'image/png',{'X-Image-Display-Seconds':'3601'})).status,400);
  const timedHeaders={'X-Image-Display-Seconds':'10','X-Message-Id':randomUUID()};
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
  const timed=await post(admin,png,'image/png',timedHeaders);
  assert.equal(timed.status,202);
  const timedDelivery=await student.next('image-notification');
  assert.equal(timedDelivery.id,(await timed.json()).message.id);
  assert.equal(timedDelivery.displaySeconds,10);
});

test('观看信令仅转发到获授权班级设备，设备替换终止原有观看', async (t) => {
  const { teacher:registerTeacher,pairDevice, client, platform, origin } = await setup(t);
  const administrator = await registerTeacher('school-one');
  const device=await pairDevice(administrator,{name:'一班'});
  const classroom={id:device.classroomId};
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
  const stranger = await registerTeacher('school-two');
  const foreignViewer = await connect(t, origin, { Cookie: stranger.cookie, Origin: origin });
  foreignViewer.socket.send(JSON.stringify({ type: 'watch', classroomId: classroom.id }));
  assert.equal((await foreignViewer.next('error')).message, '班级不存在或尚未获得授权');
  const forbidden = new WebSocket(origin.replace('http:', 'ws:') + '/socket', { headers: { Cookie: platform.cookie, Origin: origin } });
  const rejected = await new Promise((resolve) => { forbidden.on('unexpected-response', (_request, response) => { response.resume(); forbidden.terminate(); resolve(response.statusCode); }); forbidden.on('error', () => {}); });
  assert.equal(rejected, 403);
  await pairDevice(administrator,{classroomId:classroom.id,replace:true,deviceName:'替换测试学生端'});
  assert.equal((await viewer.next('watch-end')).watchId, start.watchId);
});

test('录完发送的语音完整投递并接收确认，同一消息重试返回原结果', async (t) => {
  const { teacher:registerTeacher,pairDevice, client, origin } = await setup(t);
  const administrator = await registerTeacher('school-one');
  const device=await pairDevice(administrator,{name:'一班'});
  const classroom={id:device.classroomId};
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
  const { teacher:registerTeacher,pairDevice, client, origin } = await setup(t);
  const administrator = await registerTeacher('school-one');
  const device=await pairDevice(administrator,{name:'一班'});
  const classroom={id:device.classroomId};
  await connect(t, origin, { Authorization: `Bearer ${device.token}` });
  for (let index = 0; index < 32; index++) {
    assert.equal((await administrator(`/classrooms/${classroom.id}/messages`, { clientMessageId: randomUUID(), text: '请关注课堂通知' })).status, 202);
  }
  const result = await administrator(`/classrooms/${classroom.id}/messages`, { clientMessageId: randomUUID(), text: '这条通知应提示繁忙' });
  assert.equal(result.status, 429);
  assert.match(result.body.message, /繁忙/);
});
