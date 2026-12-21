import pairing from '../student/pairing.cjs';
import protocol from '../student/protocol.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import QRCode from 'qrcode';
import WebSocket from 'ws';
import { _electron, chromium, devices } from 'playwright';
import { setup, createClassroomInvitation, joinClassroom } from './helpers.js';

const base='/classroom-memberships';
function expect(result,status) {
  assert.equal(result.status,status,JSON.stringify(result.body));
  return result.body;
}
async function register(client,username) {
  const account=client(), credentials={username,password:'test-teacher-password'};
  const {userId}=expect(await account('/teachers/register',{...credentials,confirmPassword:credentials.password}),201);
  expect(await account('/login',credentials),200);
  return {account,userId};
}
const secret=()=>randomBytes(32).toString('base64url');
test('加入班级必须使用有效邀请，生成和作废仅限班主任',async t=>{
  const {application,client,teacher,pairDevice}=await setup(t);
  const owner=await teacher('invite-owner'), member=await teacher('invite-member'), other=await teacher('invite-other');
  const {classroomId}=await pairDevice(owner,{name:'二维码测试班'});
  const path=base+'/'+classroomId;
  const preview=code=>other('/classroom-invitations/preview',{code});
  expect(await other(path+'/invite'),404);
  expect(await other(path+'/join',{}),404);
  expect(await joinClassroom(other,classroomId),400);
  expect(await other(path+'/invitation',{}),404);
  expect(await other(path+'/invitation/revoke',{}),404);
  const invite = await createClassroomInvitation(owner,path);
  expect(await client()('/classroom-invitations/preview',{code:invite}),401);
  expect(await joinClassroom(client(),invite),401);
  const {name,expiresAt}=expect(await preview(invite),200);
  assert.equal(name,'二维码测试班');
  assert.ok(expiresAt > Date.now()+599_000 && expiresAt <= Date.now()+600_000);
  expect(await joinClassroom(member,invite),200);
  assert.deepEqual(expect(await member('/classrooms'),200).classrooms,[]);
  expect(await owner(path+'/join-decision',{userId:member.userId,decision:'approved'}),200);
  expect(await owner(path+'/invitation/revoke',{}),200);
  expect(await preview(invite),410);
  expect(await joinClassroom(other,invite),410);
  assert.equal(expect(await member('/classrooms'),200).classrooms[0].id,classroomId);

  const expired=await createClassroomInvitation(owner,path);
  expect(await preview(expired),200);
  application.database.prepare('UPDATE classroom_invitations SET expires_at=? WHERE classroom_id=?').run(Date.now()-1,classroomId);
  expect(await preview(expired),410);
  expect(await joinClassroom(other,expired),410);
  const replaced=await createClassroomInvitation(owner,path);
  const latest=await createClassroomInvitation(owner,path);
  expect(await preview(replaced),410);
  expect(await joinClassroom(other,replaced),410);
  expect(await preview(latest),200);
  expect(await owner(path+'/transfer',{targetId:other.userId,keepMembers:true,keepFormer:false}),201);
  const invitation=expect(await other(base),200).transfers[0];
  expect(await other('/classroom-transfers/'+invitation.id+'/decision',{action:'accept'}),200);
  expect(await joinClassroom(owner,latest),410);
  const afterTransfer=await createClassroomInvitation(other,path);
  const {revision}=expect(await other('/classrooms/'+classroomId+'/impact'),200);
  expect(await other('/classrooms/'+classroomId+'/manage',{action:'delete',confirmName:'二维码测试班',revision}),200);
  expect(await other('/classrooms/'+classroomId+'/manage',{action:'restore'}),200);
  expect(await joinClassroom(owner,afterTransfer),410);
  assert.deepEqual(expect(await other(path),200).requests,[]);
});

test('邮箱注册保留验证码和密码找回，扫码、班级审批与移交只显示脱敏身份',async t=>{
  const mail=[];
  const {application,client}=await setup(t,{
    emailRegistration:true,publicOrigin:'https://classroom.example',
    sendAccountMail:async (_email,_subject,body)=>mail.push(body),
  });
  const teacher=client(), device=client(), email='pairing-teacher@example.com';
  const challenge=expect(await teacher('/account-registration/email',{email,purpose:'teacher'}),200).challenge;
  const registration={email,emailChallenge:challenge,emailCode:mail[0].match(/\b\d{6}\b/)[0],password:'Pairing8!',confirmPassword:'Pairing8!'};
  expect(await teacher('/teachers/register',{...registration,emailCode:registration.emailCode+'12'}),400);
  expect(await teacher('/teachers/register',{...registration,confirmPassword:'Pairing9!'}),400);
  expect(await teacher('/teachers/register',registration),201);
  expect(await teacher('/teachers/register',registration),403);
  assert.equal(expect(await teacher('/login',{username:email,password:registration.password}),200).user.role,'teacher');
  expect(await teacher('/password-reset/request',{username:email}),200);
  const reset=mail.find(body=>body.includes('#email-reset/')).match(/#email-reset\/([\w-]+)/)[1];
  expect(await teacher('/password-reset/complete',{token:reset,password:'Pairing9!'}),200);
  const {user}=expect(await teacher('/login',{username:email,password:'Pairing9!'}),200);
  const path='/device-pairings/';
  for (const end of ['cancel','expire']) {
    const proof=secret(),code=secret(),name='测试一体机';
    expect(await device(path+'start',{protocol,proof,code,name}),200);
    expect(await teacher(path+'scan',{code,name:'测试班'}),200);
    assert.deepEqual(expect(await device(path+'status',{proof}),200).teacher,
      {id:user.id,name:'pa***@example.com',account:'pa***@example.com'});
    if (end==='cancel') expect(await device(path+'cancel',{proof}),200);
    else application.database.prepare('UPDATE device_pairings SET expires_at=0').run();
    assert.equal(expect(await teacher(path+'progress',{code}),200).status,'expired');
    expect(await device(path+'confirm',{proof,teacherId:user.id}),409);
    expect(await teacher(path+'scan',{code,name:'测试班'}),410);
    assert.deepEqual(expect(await teacher('/classrooms'),200).classrooms,[]);
  }

  const proof=secret(),code=secret();
  expect(await device(path+'start',{protocol,proof,code,name:'测试一体机'}),200);
  expect(await teacher(path+'scan',{code,name:'隐私测试班'}),200);
  const {classroomId}=expect(await device(path+'confirm',{proof,teacherId:user.id}),200);
  const membership=base+'/'+classroomId;
  const member=client(), memberEmail='lin-teacher@example.com';
  const memberChallenge=expect(await member('/account-registration/email',{email:memberEmail}),200).challenge;
  const memberCode=mail.at(-1).match(/\b\d{6}\b/)[0];
  const {userId}=expect(await member('/teachers/register',{...registration,email:memberEmail,emailChallenge:memberChallenge,emailCode:memberCode}),201);
  expect(await member('/login',{username:memberEmail,password:registration.password}),200);
  expect(await joinClassroom(member,await createClassroomInvitation(teacher,membership)),200);
  assert.equal(expect(await teacher(membership),200).requests[0].name,'li***@example.com');
  expect(await teacher(membership+'/join-decision',{userId,decision:'approved'}),200);
  assert.equal(expect(await teacher(membership),200).members[0].name,'li***@example.com');
  expect(await teacher(membership+'/recipient',{account:'lin@example.com'}),404);
  const {target}=expect(await teacher(membership+'/recipient',{account:memberEmail}),200);
  assert.deepEqual(target,{id:userId,name:'li***@example.com'});
  expect(await teacher(membership+'/transfer',{targetId:target.id,keepMembers:true,keepFormer:false}),201);
  assert.equal(expect(await teacher(membership),200).transfer.name,'li***@example.com');
  const invitation=expect(await member(base),200).transfers[0];
  assert.equal(invitation.formerName,'pa***@example.com');
  expect(await member('/classroom-transfers/'+invitation.id+'/decision',{action:'accept'}),200);
  assert.equal(expect(await member(membership),200).room.ownerId,userId);
});

async function pairClass(client,teacher,other) {
  const device=client(), proof=secret(),code=secret(), name='示例测试一体机';
  const path='/device-pairings/';
  expect(await device(path+'start',{protocol,proof,code,name}),200);
  expect(await device(path+'scan',{code,name:'演示1班'}),401);
  assert.equal(expect(await teacher.account(path+'progress',{code}),200).status,'waiting');
  expect(await teacher.account(path+'scan',{code,name:'演示1班'}),200);
  assert.equal(expect(await teacher.account(path+'scan',{code,name:'重复提交'}),200).name,'演示1班');
  assert.equal(expect(await teacher.account('/classrooms'),200).classrooms.length,0);
  expect(await other.account(path+'scan',{code,name:'另一个班'}),409);
  expect(await device(path+'confirm',{proof:code,teacherId:teacher.userId}),409);
  expect(await device(path+'confirm',{proof,teacherId:other.userId}),409);
  assert.equal(expect(await device(path+'status',{proof}),200).teacher.id,teacher.userId);
  const confirmation=expect(await device(path+'confirm',{proof,teacherId:teacher.userId}),200);
  assert.deepEqual(expect(await device(path+'confirm',{proof,teacherId:teacher.userId}),200),confirmation);
  expect(await teacher.account(path+'scan',{code,name:'再次创建'}),410);
  return {id:confirmation.classroomId,token:proof};
}

test('首版拒绝旧设备协议和旧学校入口，平台仍可运维且无法观看课堂',async t=>{
  const {application,client,platform,origin}=await setup(t);
  const device=client();
  const enrollment={proof:secret(),code:secret(),name:'测试旧一体机'};
  expect(await device('/device-pairings/start',enrollment),409);
  expect(await device('/device-pairings/start',{...enrollment,protocol:protocol+1}),409);
  assert.equal(application.database.prepare('SELECT COUNT(*) AS total FROM device_pairings').get().total,0);
  for (const path of ['/school-applications','/platform/schools','/school/invite','/schools/search','/devices/approval']) {
    expect(await platform(path),404);
  }
  expect(await platform('/school-applications',{}),404);
  expect(await platform('/devices/apply',{}),404);
  expect(await platform('/diagnostics'),200);
  expect(await platform('/server-protection'),200);
  expect(await platform('/classrooms'),403);
});

test('首次请求失败不锁地址，未确认配对可离线放弃，确认丢包仍可找回绑定',async()=>{
  let settings={},response;
  const operate=pairing.createPairing({
    getSettings:()=>settings,saveSettings:next=>{settings=next;},
    safeStorage:{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()},
    request:async()=>{if(!response)throw new Error('offline');return {protocol,status:response};},
    onBound:()=>{},
  });
  await assert.rejects(operate('start'),/平台地址/);
  settings.serverUrl='https://example.test';
  await assert.rejects(operate('start'),/offline/);
  assert.equal(settings.pairing,undefined);
  response='waiting';
  await operate('start');
  response=null;
  await assert.rejects(operate('status'),/offline/);
  await operate('discard');
  assert.equal(settings.pairing,undefined);
  response='waiting';
  await operate('start');
  response=null;
  await assert.rejects(operate('confirm',{teacherId:'test'}),/offline/);
  await assert.rejects(operate('discard'),/核实绑定结果/);
  response='bound';
  await operate('status');
  assert.ok(settings.encryptedToken);
  assert.equal(settings.pairingConfirmPending,undefined);
});

test('升级前的配对不能离线丢弃，联网确认后找回原凭据',async()=>{
  const proof=secret();
  const stored=Buffer.from(JSON.stringify({proof,code:secret()})).toString('base64');
  let settings={serverUrl:'https://example.test',pairing:stored},online=false;
  const operate=pairing.createPairing({
    getSettings:()=>settings,saveSettings:value=>{settings=value;},
    safeStorage:{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()},
    request:async(path,body)=>{
      assert.equal(body.proof,proof);
      if(!online) throw new Error('offline');
      return {protocol,status:'bound'};
    },
    onBound:()=>{},
  });
  await assert.rejects(operate('status'),/offline/);
  assert.deepEqual(pairing.pairingRecovery(settings),{pending:true,canDiscard:false});
  await assert.rejects(operate('discard'),/核实绑定结果/);
  assert.equal(settings.pairing,stored);
  online=true;
  await operate('status');
  assert.equal(Buffer.from(settings.encryptedToken,'base64').toString(),proof);
  assert.equal(pairing.pairingRecovery(settings).pending,false);
});

test('首版学生端拒绝没有首版协议标记的服务端应答', async () => {
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(value),
    decryptString: value => value.toString(),
  };
  let settings = {serverUrl:'https://example.test'};
  const operate = pairing.createPairing({
    getSettings: () => settings,
    saveSettings: next => { settings = next; },
    safeStorage,
    request: async () => ({ status: 'bound' }),
    onBound: () => assert.fail('旧服务端不能完成绑定'),
  });
  await assert.rejects(operate('start', { name: '测试一体机' }), /请使用教室连接首版服务端/);
  assert.equal(settings.encryptedToken, undefined);
});

test('班主任可换机、解除绑定和撤销科任老师授权，科任老师无法操作',async t=>{
  const {client,origin,pairDevice}=await setup(t);
  const owner=await register(client,'test-owner'), member=await register(client,'test-member');
  const room=await pairClass(client,owner,member);
  const path=base+'/'+room.id, classPath='/classrooms/'+room.id, qr='/device-pairings/';
  const bearer=token=>({Authorization:'Bearer '+token,'X-Classroom-Request':'1','Content-Type':'application/json'});
  const deviceApi=async (token,endpoint,body)=>{
    const response=await fetch(origin+'/api/devices/'+endpoint,{headers:bearer(token),...(body && {method:'POST',body:JSON.stringify(body)})});
    return {status:response.status,body:await response.json()};
  };
  expect(await joinClassroom(member.account,await createClassroomInvitation(owner.account,path)),200);
  expect(await owner.account(path+'/join-decision',{userId:member.userId,decision:'approved'}),200);
  expect(await owner.account(classPath+'/update-settings',{automatic:true,startHour:20,endHour:6}),404);
  assert.equal(Object.hasOwn(expect(await owner.account(path),200),'updateSettings'),false);
  expect(await owner.account(path+'/revoke-member',{userId:member.userId}),200);
  assert.deepEqual(expect(await member.account('/classrooms'),200).classrooms,[]);
  const device=client(), proof=secret(), code=secret();
  expect(await device(qr+'start',{protocol,proof,code,name:'替换测试一体机'}),200);
  expect(await member.account(qr+'scan',{code,classroomId:room.id,replace:true}),404);
  expect(await owner.account(qr+'scan',{code,classroomId:room.id}),409);
  expect(await owner.account(qr+'scan',{code,classroomId:room.id,replace:true}),200);
  expect(await deviceApi(room.token,'me'),200);
  assert.equal(expect(await device(qr+'status',{proof}),200).replacing,true);
  expect(await device(qr+'confirm',{proof,teacherId:owner.userId}),200);
  expect(await deviceApi(room.token,'me'),401);
  assert.equal(expect(await deviceApi(proof,'me'),200).device.classroomId,room.id);
  expect(await deviceApi(proof,'admin-authorize',{action:'verify',username:'test-member',password:'test-teacher-password'}),403);
  const verify=expect(await deviceApi(proof,'admin-authorize',{action:'verify',username:'test-owner',password:'test-teacher-password'}),200);
  expect(await deviceApi(proof,'admin-authorize',{action:'exit',authorization:verify.authorization}),200);
  expect(await deviceApi(proof,'me'),200);
  expect(await deviceApi(proof,'admin-authorize',{action:'unbind',authorization:verify.authorization}),200);
  expect(await deviceApi(proof,'me'),401);
  const rebound=await pairDevice(Object.assign(owner.account,{userId:owner.userId}),{classroomId:room.id});
  expect(await member.account(classPath+'/unbind-device',{deviceId:rebound.id}),404);
  expect(await owner.account(classPath+'/unbind-device',{deviceId:'stale-device'}),409);
  expect(await owner.account(classPath+'/unbind-device',{deviceId:rebound.id}),200);
  expect(await deviceApi(rebound.token,'me'),401);
  const {name,revision}=expect(await owner.account(classPath+'/impact'),200);
  expect(await owner.account(classPath+'/manage',{action:'delete',confirmName:name,revision}),200);
  assert.equal(expect(await owner.account('/classrooms/deleted'),200).classrooms[0].id,room.id);
  expect(await owner.account(classPath+'/manage',{action:'restore'}),200);
  assert.equal(expect(await owner.account('/classrooms'),200).classrooms[0].deviceId,null);
});
async function connect(t,origin,headers) {
  const socket=new WebSocket(origin.replace('http:','ws:')+'/socket',{headers});
  const messages=[];
  const waiters=new Map();
  socket.on('message',data=>{
    const event=JSON.parse(String(data));
    const waiter=waiters.get(event.type);
    if (waiter) waiter(event);
    else messages.push(event);
  });
  t.after(()=>socket.terminate());
  await once(socket,'open');
  return {
    send:message=>socket.send(JSON.stringify(message)),
    next(type) {
      const index=messages.findIndex(event=>event.type===type);
      if (index!==-1) return Promise.resolve(messages.splice(index,1)[0]);
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{waiters.delete(type);reject(new Error('没有收到 '+type));},4000);
        waiters.set(type,event=>{clearTimeout(timer);waiters.delete(type);resolve(event);});
      });
    },
  };
}

test('班主任批准加入、账号移交和撤权只影响指定班级', async t=>{
  const {client,origin}=await setup(t);
  const teacher=await register(client,'test-class-owner');
  const subject=await register(client,'test-subject-teacher');
  const applicant=await register(client,'test-class-applicant');
  const receiver=await register(client,'test-cross-school-successor');
  expect(await teacher.account('/classrooms',{name:'网页创建'},'POST'),403);
  expect(await teacher.account(base+'/claim',{name:'直接认领'}),404);
  const room=await pairClass(client,teacher,subject);
  const path=base+'/'+room.id;
  const invite = await createClassroomInvitation(teacher.account,path);
  await Promise.all([joinClassroom(subject.account,invite),joinClassroom(subject.account,invite)]).then(items=>items.forEach(item=>expect(item,200)));
  expect(await joinClassroom(applicant.account,invite),200);
  expect(await subject.account(path+'/join-decision',{userId:applicant.userId,decision:'approved'}),404);
  assert.equal(expect(await teacher.account(path),200).requests.length,2);
  expect(await teacher.account(path+'/join-decision',{userId:subject.userId,decision:'approved'}),200);
  assert.ok(expect(await subject.account('/classrooms'),200).classrooms.some(item=>item.id===room.id));

  const device=await connect(t,origin,{Authorization:'Bearer '+room.token});
  await device.next('ready');
  const bound=await fetch(origin+'/api/devices/me',{headers:{Authorization:'Bearer '+room.token}});
  const {device:setupDevice}=await bound.json();
  assert.equal(setupDevice.classroomId,room.id);

  const preview=expect(await teacher.account(path+'/recipient',{account:'test-cross-school-successor'}),200);
  assert.equal(preview.target.id,receiver.userId);
  expect(await teacher.account(path+'/transfer',{targetId:preview.target.id,keepMembers:true,keepFormer:false}),201);
  const outgoing=expect(await receiver.account(base),200).transfers[0];
  assert.equal(outgoing.deviceName,'示例测试一体机');
  expect(await subject.account(`/classroom-transfers/${outgoing.id}/decision`,{action:'accept'}),404);
  expect(await teacher.account(`/classroom-transfers/${outgoing.id}/decision`,{action:'cancel'}),200);
  expect(await receiver.account(`/classroom-transfers/${outgoing.id}/decision`,{action:'accept'}),404);
  expect(await teacher.account(path+'/transfer',{targetId:preview.target.id,keepMembers:true,keepFormer:false}),201);
  const incoming=expect(await receiver.account(base),200).transfers[0];
  expect(await receiver.account(`/classroom-transfers/${incoming.id}/decision`,{action:'accept'}),200);
  expect(await teacher.account(path),404);
  expect(await receiver.account(path),200);
  assert.equal(expect(await receiver.account(path),200).requests[0].id,applicant.userId);
  assert.deepEqual(expect(await receiver.account('/classrooms'),200).classrooms.map(item=>[item.id,item.deviceId,item.isOwner]),
    [[room.id,setupDevice.id,1]]);
  assert.ok(expect(await subject.account('/classrooms'),200).classrooms.some(item=>item.id===room.id));

  const occupied=await connect(t,origin,{Origin:origin,Cookie:subject.account.cookie});
  occupied.send({type:'watch',classroomId:room.id});
  const active=await occupied.next('watch-start');
  expect(await receiver.account(`/classrooms/${room.id}/media-sharing`,{allowCalls:true}),200);
  device.send({type:'call-ready',camera:true,microphone:true});
  // The same WebSocket orders readiness before its next watch message.
  const {watchId}=active;
  device.send({type:'media-devices',watchId,cameraAllowed:true,microphoneAllowed:true,cameras:[]});
  await occupied.next('media-devices');
  occupied.send({type:'call-request',classroomId:room.id,mode:'voice'});
  const {callId}=await occupied.next('call-start');
  occupied.send({type:'call-open',callId});
  await device.next('call-start');
  device.send({type:'call-accept',callId});
  await occupied.next('call-accept');
  const cross=await connect(t,origin,{Origin:origin,Cookie:receiver.account.cookie});
  cross.send({type:'watch',classroomId:'room-without-access'});
  assert.match((await cross.next('error')).message,/班级不存在/);
  cross.send({type:'watch',classroomId:room.id});
  const crossWatch=await cross.next('watch-start');
  assert.ok(crossWatch.watchId);
  expect(await receiver.account(path+'/transfer',{targetId:teacher.userId,keepMembers:false,keepFormer:true}),201);
  const back=expect(await teacher.account(base),200).transfers[0];
  expect(await teacher.account(`/classroom-transfers/${back.id}/decision`,{action:'accept'}),200);
  assert.equal((await occupied.next('call-end')).callId,callId);
  assert.equal((await occupied.next('watch-end')).watchId,active.watchId);
  const receiverClass=expect(await receiver.account('/classrooms'),200).classrooms[0];
  assert.deepEqual([receiverClass.id,receiverClass.deviceId,receiverClass.isOwner],[room.id,setupDevice.id,0]);
  assert.deepEqual(expect(await subject.account('/classrooms'),200).classrooms,[]);
  expect(await teacher.account(path+'/join-decision',{userId:applicant.userId,decision:'approved'}),200);
  assert.ok(expect(await applicant.account('/classrooms'),200).classrooms.some(item=>item.id===room.id));
});

test('Windows 学生端和手机视口完成注册、扫码、确认、加入及移交', {timeout:90_000,skip:process.platform!=='win32'}, async t=>{
  const {application,client,origin}=await setup(t);
  await register(client,'browser-second-teacher');
  const successor=await register(client,'browser-next-teacher');
  const profile=resolve('.data/qa',process.env.CLASSROOM_PAIRING_QA || 'device-pairing-'+secret());
  await mkdir(resolve('.data/qa'),{recursive:true});
  await mkdir(profile);
  const env={...process.env,CLASSROOM_SERVER:origin};
  delete env.ELECTRON_RUN_AS_NODE;
  const student=await _electron.launch({args:[resolve('.'),`--classroom-data=${profile}`,'--background'],env});
  let studentOpen=true;
  student.once('close',()=>{studentOpen=false;});
  t.after(async()=>{if(studentOpen) await student.close();});
  t.diagnostic(`学生端 PID ${student.process().pid}，回环服务 ${origin}，独立配置 ${profile}`);
  let control;
  for (let attempt=0;attempt<100&&!control;attempt++) {
    control=student.windows().find(window=>window.url().endsWith('/student/index.html'));
    if (!control) await new Promise(done=>setTimeout(done,100));
  }
  assert.ok(control,'学生端主窗口已打开');
  await control.getByRole('button',{name:'生成绑定二维码'}).click();
  await control.waitForFunction(()=>document.querySelector('#pairing-qr').naturalWidth>0);
  assert.equal(await control.getByLabel('扫码链接').count(),0);
  await control.getByText(/二维码 5 分钟内有效/).waitFor();
  const {url,qr,expiresAt}=await control.evaluate(()=>window.student.command('pairing-status'));
  assert.ok(expiresAt>Date.now()+290_000&&expiresAt<=Date.now()+300_000);
  assert.ok(url.startsWith(origin+'/#pair/'));
  assert.equal(await control.locator('#pairing-qr').getAttribute('src'),qr);
  assert.equal(qr,await QRCode.toDataURL(url,{width:250,margin:3}));
  const browser=await chromium.launch({channel:process.platform==='win32'?'msedge':undefined,headless:true});
  t.after(()=>browser.close());
  async function pageFor(teacher,path='class-requests'){
    const page=await browser.newPage(devices['iPhone 13']);
    await page.context().addCookies([{name:'classroom_session',value:teacher.account.cookie.split('=')[1],url:origin}]);
    await page.goto(origin+'/#'+path);
    return page;
  }
  const owner=await browser.newPage(devices['iPhone 13']);
  await owner.goto(url);
  await owner.getByRole('link',{name:'老师注册'}).click();
  await owner.getByRole('heading',{name:'老师注册'}).waitFor();
  assert.equal(await owner.getByLabel(/学校/).count(),0);
  assert.equal(await owner.getByLabel('姓名',{exact:true}).count(),0);
  await owner.getByLabel('用户名',{exact:true}).fill('browser-first-teacher');
  await owner.getByLabel('密码',{exact:true}).fill('test-teacher-password');
  await owner.getByLabel('确认密码',{exact:true}).fill('mismatched-password');
  await owner.getByRole('button',{name:'注册账号'}).click();
  await owner.getByText('两次输入的密码不一致',{exact:true}).waitFor();
  await owner.getByLabel('确认密码',{exact:true}).fill('test-teacher-password');
  await owner.getByRole('button',{name:'注册账号'}).click();
  await owner.getByLabel('邮箱或用户名',{exact:true}).fill('browser-first-teacher');
  await owner.getByLabel('密码',{exact:true}).fill('test-teacher-password');
  await owner.getByRole('button',{name:'登录',exact:true}).click();
  await owner.getByLabel('班级名称').fill('浏览器测试一班');
  await owner.getByRole('button',{name:'提交给一体机确认'}).click();
  await owner.getByRole('heading',{name:'请在一体机确认绑定'}).waitFor();
  assert.equal(application.database.prepare('SELECT count(*) AS total FROM classrooms').get().total,0);
  assert.equal(application.database.prepare('SELECT count(*) AS total FROM devices').get().total,0);
  await control.getByText(/browser-first-teacher申请绑定「浏览器测试一班」/).waitFor();
  await control.getByRole('button',{name:'确认绑定'}).click();
  await control.getByRole('button',{name:'验证班主任身份'}).waitFor();
  await owner.getByRole('link',{name:'老师与邀请'}).click();
  await owner.getByRole('heading',{name:'老师加入申请'}).waitFor();
  const route = await owner.evaluate(()=>location.hash);
  const desktop = await browser.newPage({storageState:await owner.context().storageState(),viewport:{width:1280,height:900}});
  await desktop.goto(origin+'/'+route);
  const generated = desktop.waitForResponse(response=>response.url().endsWith('/invitation')&&response.request().method()==='POST');
  await desktop.getByRole('button',{name:'生成邀请二维码',exact:true}).click();
  const {code,qr:invitationQr}=await (await generated).json();
  const joinUrl=origin+'/#join-class/'+code;
  const image=desktop.getByRole('img',{name:'班级邀请二维码'});
  await image.waitFor();
  assert.equal(await image.getAttribute('src'),await QRCode.toDataURL(joinUrl,{width:250,margin:3}));
  assert.equal(await image.getAttribute('src'),invitationQr);
  assert.equal(await desktop.getByLabel('班级加入链接').count(),0);
  assert.equal(await desktop.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await owner.reload();
  await owner.getByText(/北京时间 .*到期/).waitFor();
  assert.equal(await owner.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  const applicant=await browser.newPage(devices['iPhone 13']);
  await applicant.goto(joinUrl);
  await applicant.getByLabel('邮箱或用户名',{exact:true}).fill('browser-second-teacher');
  await applicant.getByLabel('密码',{exact:true}).fill('test-teacher-password');
  await applicant.getByRole('button',{name:'登录',exact:true}).click();
  await applicant.getByRole('button',{name:'申请加入'}).click();
  await applicant.getByText(/待班主任审批/).waitFor();
  await owner.reload();
  await owner.getByRole('button',{name:'批准加入'}).click();
  await owner.getByText('已批准加入',{exact:true}).waitFor();
  await owner.getByRole('button',{name:'重新生成邀请二维码',exact:true}).click();
  await owner.getByRole('img',{name:'班级邀请二维码'}).waitFor();
  assert.equal(await owner.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await owner.getByRole('button',{name:'作废邀请二维码',exact:true}).click();
  await owner.getByRole('img',{name:'班级邀请二维码'}).waitFor({state:'hidden'});
  await owner.getByRole('link',{name:'班级设置'}).click();
  await owner.getByLabel('接任人的登录邮箱或用户名').fill('browser-next-teacher');
  await owner.getByRole('button',{name:'核对账号'}).click();
  await owner.getByText(/接任人：.*browser-next-teacher/).waitFor();
  await owner.getByLabel(/已授权科任老师/).selectOption('revoke');
  owner.once('dialog',dialog=>dialog.accept());
  await owner.getByRole('button',{name:'发出移交邀请'}).click();
  await owner.getByRole('button',{name:'撤回邀请'}).waitFor();
  const recipient=await pageFor(successor);
  await recipient.getByText(/撤销当前科任老师授权/).waitFor();
  await recipient.getByRole('button',{name:'接受移交'}).click();
  await recipient.getByRole('heading',{name:'班级移交'}).waitFor();
  await recipient.locator('.page-heading').getByText('浏览器测试一班',{exact:true}).waitFor();
  assert.equal(await recipient.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
});
