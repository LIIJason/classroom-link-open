import test from 'node:test';
import assert from 'node:assert/strict';
import { on, once } from 'node:events';
import { chromium } from 'playwright';
import WebSocket from 'ws';
import { createClassroomInvitation, joinClassroom, setup } from './helpers.js';

const accountPassword='teacher-test-password';
const accountOrigin='https://classroom.example';


function mailbox() {
  const messages=[];
  return {messages,options:{publicOrigin:accountOrigin,sendAccountMail:async (to,subject,body)=>messages.push({to,subject,body})}};
}

test('封禁老师会注销会话并结束观看和通话，保留班级和一体机绑定，可解除封禁', {timeout:15000}, async t=>{
  const {application,client,origin,pairDevice,platform,teacher}=await setup(t);
  const target=await teacher('ban-target'), member=await teacher('ban-member');
  const device=await pairDevice(target,{name:'测试封禁班'});
  const path='/classroom-memberships/'+device.classroomId;
  const invite=await createClassroomInvitation(target,path);
  assert.equal((await joinClassroom(member,invite)).status,200);
  assert.equal((await target(path+'/join-decision',{userId:member.userId,decision:'approved'})).status,200);
  const change='/platform/teachers/'+target.userId+'/status';
  assert.equal((await target(change,{active:false})).status,403);
  assert.equal((await target('/platform/teachers/search',{})).status,403);
  assert.equal((await client()('/platform/teachers/search',{})).status,401);
  const {user:platformUser}=(await platform('/me')).body;
  assert.equal((await platform('/platform/teachers/'+platformUser.id+'/status',{active:false})).status,404);
  const hardware=new WebSocket(origin.replace('http','ws')+'/socket',{headers:{Authorization:'Bearer '+device.token}});
  const socket=new WebSocket(origin.replace('http','ws')+'/socket',{headers:{Cookie:target.cookie,Origin:origin}});
  t.after(()=>socket.terminate());
  t.after(()=>hardware.terminate());
  await Promise.all([once(socket,'open'),once(hardware,'open')]);
  async function next(connection,type){
    for await(const [data] of on(connection,'message',{close:['close']})){
      const event=JSON.parse(data);
      if(event.type===type)return event;
    }
    throw new Error('连接关闭前未收到 '+type);
  }
  const send=(connection,message)=>connection.send(JSON.stringify(message));
  const watchStarted=next(socket,'watch-start');
  send(socket,{type:'watch',classroomId:device.classroomId});
  const {watchId}=await watchStarted;
  send(hardware,{type:'call-ready',microphone:true,camera:true});
  const ping=once(hardware,'pong');
  hardware.ping();
  await ping;
  const callStarted=next(socket,'call-start');
  send(socket,{type:'call-request',classroomId:device.classroomId,mode:'voice'});
  const {callId}=await callStarted;
  const incoming=next(hardware,'call-start');
  send(socket,{type:'call-open',callId});
  await incoming;
  const accepted=next(socket,'call-accept');
  send(hardware,{type:'call-accept',callId});
  await accepted;
  const watchEnded=next(hardware,'watch-end'), callEnded=next(hardware,'call-end');
  const closed=once(socket,'close');
  assert.equal((await platform(change,{active:false})).status,200);
  assert.equal((await closed)[0],4003);
  assert.equal((await watchEnded).watchId,watchId);
  assert.equal((await callEnded).callId,callId);
  assert.equal((await target('/me')).status,401);
  assert.equal((await target('/login',{username:'ban-target',password:accountPassword})).status,403);
  assert.equal((await platform('/platform/classroom-takeovers')).body.classrooms[0].id,device.classroomId);
  assert.equal((await member('/classroom-invitations/preview',{code:invite})).status,410);
  assert.equal((await member('/classrooms')).body.classrooms[0].id,device.classroomId);
  assert.equal((await fetch(origin+'/api/devices/me',{headers:{Authorization:'Bearer '+device.token}})).status,200);
  const accounts=(await platform('/platform/teachers/search',{query:'BAN-TARGET',status:'banned'})).body.teachers;
  assert.deepEqual(accounts.map(row=>[row.username,row.active]),[['ban-target',0]]);
  assert.equal(application.database.prepare('SELECT COUNT(*) AS total FROM sessions WHERE user_id=?').get(target.userId).total,0);
  assert.equal((await platform(change,{active:true})).status,200);
  assert.deepEqual((await platform('/platform/classroom-takeovers')).body.classrooms,[]);
  assert.equal((await target('/me')).status,401);
  assert.equal((await target('/login',{username:'ban-target',password:accountPassword})).status,200);
  assert.equal((await target('/classrooms')).body.classrooms[0].deviceId,device.id);
  const audit=(await platform('/platform/audit')).body.records;
  assert.ok(audit.some(row=>row.action==='teacher-banned'));
  assert.ok(audit.some(row=>row.action==='teacher-unbanned'));
});

test('封禁按班级保留或回收，并由指定接任人接受后完成接管', {timeout:15000}, async t=>{
  const {application,origin,pairDevice,platform,teacher}=await setup(t);
  const former=await teacher('former-owner'), other=await teacher('other-owner');
  const member=await teacher('approved-member'), candidate=await teacher('pending-member');
  const newOwner=await teacher('next-owner'), secondOwner=await teacher('second-owner');
  application.database.prepare('INSERT INTO administrator_emails VALUES (?,?,?)').run(secondOwner.userId,'second-owner@example.test',Date.now());
  const keep=await pairDevice(former,{name:'继续运行班'});
  const drop=await pairDevice(former,{name:'回收测试班'});
  const unaffected=await pairDevice(other,{name:'其他班级'});
  const membership=device=>'/classroom-memberships/'+device.classroomId;
  const checkDevice=device=>fetch(origin+'/api/devices/me',{headers:{Authorization:'Bearer '+device.token}});
  async function joinAs(owner,device,applicant,approve=false){
    const token=await createClassroomInvitation(owner,membership(device));
    assert.equal((await joinClassroom(applicant,token)).status,200);
    if (approve) assert.equal((await owner(membership(device)+'/join-decision',{userId:applicant.userId,decision:'approved'})).status,200);
    return token;
  }
  await joinAs(former,keep,member,true);
  await joinAs(former,keep,candidate);
  await joinAs(former,drop,member,true);
  const dropInvite=await joinAs(former,drop,candidate);
  await joinAs(other,unaffected,former,true);
  await joinAs(other,unaffected,member,true);
  await former(membership(keep)+'/transfer',{targetId:candidate.userId,keepMembers:false,keepFormer:false});
  const oldTransfer=(await candidate('/classroom-memberships')).body.transfers[0].id;
  const status='/platform/teachers/'+former.userId+'/status';
  const impact='/platform/teachers/'+former.userId+'/ban-impact';
  const getImpact=()=>platform(impact);
  assert.equal((await other(impact)).status,403);
  const info=(await getImpact()).body;
  assert.equal(info.personalGrantCount,1);
  const room=info.classrooms.find(room=>room.id===drop.classroomId);
  assert.deepEqual([room.devices.length,room.teacherCount,room.pendingCount],[1,1,1]);
  const decision={active:false,revokePersonalGrants:true,reclaim:[{id:room.id,revision:room.revision,confirmName:room.name}]};
  decision.reclaim[0].confirmName='错误班名';
  assert.equal((await platform(status,decision)).status,409);
  decision.reclaim[0].confirmName=room.name;
  assert.equal((await former(membership(drop)+'/join-decision',{userId:candidate.userId,decision:'approved'})).status,200);
  assert.equal((await platform(status,decision)).status,409);
  assert.equal((await former('/me')).status,200);
  await joinAs(former,drop,newOwner);
  decision.reclaim[0].revision=(await getImpact()).body.classrooms.find(room=>room.id===drop.classroomId).revision;
  const hardware=new WebSocket(origin.replace('http','ws')+'/socket',{headers:{Authorization:'Bearer '+drop.token}});
  t.after(()=>hardware.terminate());
  await once(hardware,'open');
  const deviceClosed=once(hardware,'close');
  assert.equal((await platform(status,decision)).status,200);
  assert.equal((await deviceClosed)[0],4003);
  assert.equal((await checkDevice(drop)).status,401);
  assert.equal((await checkDevice(keep)).status,200);
  assert.equal((await checkDevice(unaffected)).status,200);
  assert.equal((await candidate('/classroom-invitations/preview',{code:dropInvite})).status,410);
  assert.equal((await candidate('/classroom-transfers/'+oldTransfer+'/decision',{action:'accept'})).status,404);
  assert.deepEqual((await member('/classrooms')).body.classrooms.map(room=>room.id).sort(),[keep.classroomId,unaffected.classroomId].sort());
  const list='/platform/classroom-takeovers';
  const assign=device=>list+'/'+device.classroomId+'/assign';
  assert.equal((await member(list)).status,403);
  assert.equal((await member(assign(keep),{account:'next-owner'})).status,403);
  assert.equal((await platform(assign(unaffected),{account:'next-owner'})).status,404);
  assert.equal((await platform(assign(keep),{account:'next-owner'})).status,201);
  const keptTransfer=(await newOwner('/classroom-memberships')).body.transfers[0];
  assert.equal(keptTransfer.platformTakeover,1);
  assert.equal((await member('/classroom-transfers/'+keptTransfer.id+'/decision',{action:'accept'})).status,404);
  assert.equal((await newOwner('/classroom-transfers/'+keptTransfer.id+'/decision',{action:'accept'})).status,200);
  const kept=(await newOwner(membership(keep))).body;
  assert.equal(kept.device.id,keep.id);
  assert.equal(kept.members[0].id,member.userId);
  assert.equal(kept.requests[0].id,candidate.userId);
  assert.equal((await platform(status,{active:true})).status,200);
  assert.equal((await former('/login',{username:'former-owner',password:accountPassword})).status,200);
  assert.deepEqual((await former('/classrooms')).body.classrooms,[]);
  assert.equal((await former(membership(drop))).status,409);
  assert.equal((await former('/classrooms/'+drop.classroomId+'/media-sharing',{camera:false})).status,404);
  assert.equal((await platform(list)).body.classrooms[0].reclaimed,1);
  assert.equal((await platform(assign(drop),{account:'second-owner@example.test'})).status,201);
  const dropTransfer=(await secondOwner('/classroom-memberships')).body.transfers[0].id;
  assert.equal((await secondOwner('/classroom-transfers/'+dropTransfer+'/decision',{action:'decline'})).status,200);
  assert.equal((await platform(list)).body.classrooms[0].targetAccount,null);
  assert.equal((await platform(assign(drop),{account:'second-owner@example.test'})).status,201);
  const newTransfer=(await secondOwner('/classroom-memberships')).body.transfers[0].id;
  assert.equal((await secondOwner('/classroom-transfers/'+newTransfer+'/decision',{action:'accept'})).status,200);
  const recovered=(await secondOwner(membership(drop))).body;
  assert.equal(recovered.device,undefined);
  assert.deepEqual(recovered.requests,[]);
  assert.deepEqual(recovered.members,[]);
  assert.deepEqual((await platform(list)).body.classrooms,[]);
  assert.equal((await pairDevice(secondOwner,{classroomId:drop.classroomId})).classroomId,drop.classroomId);
  const audit=(await platform('/platform/audit')).body.records;
  assert.ok(audit.some(row=>row.action==='classroom-takeover-assigned'));
  assert.ok(audit.some(row=>row.action==='classroom-takeover-decided'));
});

test('封禁科任老师时可独立保留或撤销其个人班级授权和申请',async t=>{
  const {pairDevice,platform,teacher}=await setup(t);
  const owner=await teacher('subject-ban-owner'), subject=await teacher('subject-to-ban');
  const approved=await pairDevice(owner,{name:'已授权测试班'});
  const pending=await pairDevice(owner,{name:'待审批测试班'});
  const path=device=>'/classroom-memberships/'+device.classroomId;
  for (const room of [approved,pending]) {
    assert.equal((await joinClassroom(subject,await createClassroomInvitation(owner,path(room)))).status,200);
  }
  assert.equal((await owner(path(approved)+'/join-decision',{userId:subject.userId,decision:'approved'})).status,200);
  const status='/platform/teachers/'+subject.userId+'/status';
  const signIn=()=>subject('/login',{username:'subject-to-ban',password:accountPassword});
  assert.equal((await platform(status,{active:false})).status,200);
  assert.equal((await platform(status,{active:true})).status,200);
  assert.equal((await signIn()).status,200);
  assert.equal((await subject('/classrooms')).body.classrooms[0].id,approved.classroomId);
  assert.equal((await subject('/classroom-memberships')).body.applications[0].status,'pending');
  assert.equal((await platform(status,{active:false,revokePersonalGrants:true})).status,200);
  assert.equal((await platform(status,{active:true})).status,200);
  assert.equal((await signIn()).status,200);
  assert.deepEqual((await subject('/classrooms')).body.classrooms,[]);
  assert.deepEqual((await subject('/classroom-memberships')).body.applications,[]);
  assert.equal((await owner('/classrooms')).body.classrooms.length,2);
  assert.deepEqual((await platform('/platform/classroom-takeovers')).body.classrooms,[]);
});

test('手机和电脑端可按班级确认回收、指定接任并由老师接受',async t=>{
  const {origin,teacher,pairDevice,platform}=await setup(t);
  const owner=await teacher('browser-ban-owner'), successor=await teacher('browser-successor');
  const {classroomId}=await pairDevice(owner,{name:'网页验收班'});
  const browser=await chromium.launch({channel:'msedge',headless:true});
  t.after(()=>browser.close());
  const pageFor=async(client,width,path)=>{
    const context=await browser.newContext({viewport:{width,height:900}});
    await context.addCookies([{name:'classroom_session',value:client.cookie.split('=')[1],url:origin}]);
    const page=await context.newPage();
    await page.goto(origin+path);
    return page;
  };
  const admin=await pageFor(platform,390,'/#teachers');
  await admin.locator('.account-row').filter({hasText:'browser-ban-owner'}).getByRole('button',{name:'封禁账号'}).click();
  const dialog=admin.getByRole('dialog');
  const choice=dialog.getByLabel('处理方式');
  assert.equal(await choice.inputValue(),'keep');
  await choice.selectOption('reclaim');
  const confirm=dialog.getByRole('button',{name:'确认封禁账号'});
  assert.equal(await confirm.isDisabled(),true);
  await dialog.getByLabel('输入班级名称确认回收').fill('网页验收班');
  assert.equal(await confirm.isEnabled(),true);
  assert.equal(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
  await confirm.click();
  await admin.getByText('已封禁账号',{exact:true}).waitFor();
  await admin.setViewportSize({width:1360,height:900});
  await admin.getByRole('link',{name:'待接管',exact:true}).click();
  await admin.getByRole('heading',{name:'网页验收班',exact:true}).waitFor();
  await admin.getByLabel('接任老师的用户名或邮箱').fill('browser-successor');
  await admin.getByRole('button',{name:'发出接管邀请',exact:true}).click();
  await admin.getByText('待接任人接受',{exact:true}).waitFor();
  const receiver=await pageFor(successor,390,'/#class-requests');
  await receiver.getByText(/发起人 平台管理员/).waitFor();
  await receiver.getByRole('button',{name:'接受移交',exact:true}).click();
  await receiver.getByRole('heading',{name:'班级移交',exact:true}).waitFor();
  assert.equal((await successor('/classrooms')).body.classrooms[0].id,classroomId);
  await admin.reload();
  await admin.getByText('暂无待接管班级',{exact:true}).waitFor();
});

test('邮箱绑定必须确认当前密码且绑定原会话，更换通知旧地址，重置令牌一次使用',async t=>{
  const {messages,options}=mailbox();
  const {client,platform,teacher}=await setup(t,options);
  const admin=await teacher('mail-admin');
  const oldEmail='old@example.com', newEmail='new@example.com';
  assert.equal((await admin('/security/email/send',{email:oldEmail,password:'wrong-password'})).status,403);
  const second=client(),anonymous=client();
  assert.equal((await second('/login',{username:'mail-admin',password:accountPassword})).status,200);
  async function bind(email) {
    assert.equal((await admin('/security/email/send',{email,password:accountPassword})).status,200);
    const delivery=messages.findLast(message=>message.to===email&&message.subject.includes('验证邮箱'));
    const emailCode=delivery.body.match(/\b\d{6}\b/)[0];
    assert.equal((await second('/security/email/confirm',{code:emailCode})).status,403);
    assert.equal((await admin('/security/email/confirm',{code:emailCode+'12'})).status,403);
    assert.equal((await admin('/security/email/confirm',{code:emailCode})).body.email,email);
    assert.equal((await admin('/security/email/confirm',{code:emailCode})).status,403);
  }
  await bind(oldEmail);
  const trigger=await anonymous('/password-reset/request',{username:'mail-admin'});
  const unknown=await anonymous('/password-reset/request',{username:'missing-admin'});
  assert.deepEqual(trigger,unknown);
  const readToken=email=>messages.findLast(message=>message.to===email&&message.subject.includes('重置密码'))
    .body.match(/#email-reset\/([\w-]+)/)[1];
  const first=readToken(oldEmail);
  await bind(newEmail);
  assert.ok(messages.some(message=>message.to===oldEmail&&message.subject.includes('已更换')));
  assert.equal((await anonymous('/password-reset/complete',{token:first,password:'password-after-reset'})).status,410);
  await anonymous('/password-reset/request',{username:'mail-admin'});
  const token=readToken(newEmail);
  const request={token,password:'password-after-reset'};
  const final=await Promise.all([anonymous('/password-reset/complete',request),client()('/password-reset/complete',request)]);
  assert.deepEqual(final.map(result=>result.status).sort(),[200,410]);
  assert.equal((await admin('/me')).status,401);
  assert.equal((await second('/me')).status,401);
  assert.equal((await anonymous('/login',{username:'mail-admin',password:request.password})).status,200);
  assert.ok(messages.some(message=>message.to===newEmail&&message.subject.includes('密码已重置')));
  const audit=JSON.stringify((await platform('/platform/audit')).body);
  assert.match(audit,/account-email-changed/);
  assert.match(audit,/email-password-reset-complete/);
  assert.ok(!audit.includes(token)&&!audit.includes(newEmail));
});

test('Edge 管理员能在账号安全绑定邮箱，通过邮件链接重置密码后重新登录',async t=>{
  const {messages,options}=mailbox();
  const {origin,teacher}=await setup(t,options);
  const admin=await teacher('browser-mail-admin');
  const browser=await chromium.launch({channel:'msedge',headless:true});
  t.after(()=>browser.close());
  const context=await browser.newContext();
  await context.addCookies([{name:'classroom_session',value:admin.cookie.slice('classroom_session='.length),url:accountOrigin,httpOnly:true,sameSite:'Strict'}]);
  await context.route(accountOrigin+'/**',async route=>{
    const request=new URL(route.request().url());
    const response=await route.fetch({url:origin+request.pathname+request.search});
    await route.fulfill({response});
  });
  const page=await context.newPage();
  await page.goto(accountOrigin+'/#security');
  await page.getByRole('heading',{name:'绑定邮箱有什么用？',exact:true}).waitFor();
  await page.getByRole('button',{name:'绑定邮箱',exact:true}).click();
  const emailForm=page.locator('#email-send-form');
  await emailForm.getByLabel('邮箱地址').fill('browser@example.com');
  await emailForm.getByLabel('当前账号密码').fill(accountPassword);
  await emailForm.getByRole('button',{name:'发送邮箱验证码'}).click();
  const emailCode=page.getByLabel('邮件里的 6 位验证码');
  await emailCode.waitFor();
  await emailCode.fill(messages.find(m=>m.subject.includes('验证邮箱')).body.match(/\b\d{6}\b/)[0]);
  await page.getByRole('button',{name:'验证并保存邮箱'}).click();
  await page.getByText('browser@example.com',{exact:true}).waitFor();
  await page.getByText('已验证',{exact:true}).waitFor();
  await page.getByRole('button',{name:'退出登录'}).click();
  await page.getByRole('link',{name:'忘记密码'}).click();
  await page.locator('form[data-action="forgot-password"]').getByLabel('邮箱或用户名').fill('browser@example.com');
  const [reply]=await Promise.all([
    page.waitForResponse(response=>response.url().endsWith('/password-reset/request')),
    page.getByRole('button',{name:'发送重置链接'}).click(),
  ]);
  assert.equal(reply.status(),200,await reply.text());
  await page.waitForFunction(()=>document.querySelector('#reset-request-result')?.textContent.includes('一次性密码重置链接'));
  const resetLink=messages.findLast(m=>m.subject.includes('重置密码')).body.match(/https:\/\/[^\s]+/)[0];
  await page.goto(resetLink);
  await page.getByLabel('新密码',{exact:true}).fill('browser-new-admin-password');
  await page.getByLabel('再次输入新密码').fill('browser-new-admin-password');
  await page.getByRole('button',{name:'保存新密码'}).click();
  await page.getByLabel('邮箱或用户名',{exact:true}).fill('browser@example.com');
  await page.getByLabel('密码',{exact:true}).fill('browser-new-admin-password');
  await page.getByRole('button',{name:'登录',exact:true}).click();
  await page.getByRole('heading',{name:'我的班级',exact:true}).waitFor();
});
