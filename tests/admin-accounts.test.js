import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { setup } from './helpers.js';

const schoolPassword='school-test-password';
const teacherPassword='teacher-test-password';
const schoolReason='已当面核实本校人员及账号操作授权';
const accountOrigin='https://classroom.example';


function mailbox() {
  const messages=[];
  return {messages,options:{publicOrigin:accountOrigin,sendAccountMail:async (to,subject,body)=>messages.push({to,subject,body})}};
}

test('邮箱绑定必须确认当前密码且绑定原会话，更换通知旧地址，重置令牌一次使用',async t=>{
  const {messages,options}=mailbox();
  const {client,platform,school}=await setup(t,options);
  const admin=await school('mail-admin','邮箱测试学校');
  const oldEmail='old@example.com', newEmail='new@example.com';
  assert.equal((await admin('/security/email/send',{email:oldEmail,password:'wrong-password'})).status,403);
  const second=client(),anonymous=client();
  assert.equal((await second('/login',{username:'mail-admin',password:schoolPassword})).status,200);
  async function bind(email) {
    assert.equal((await admin('/security/email/send',{email,password:schoolPassword})).status,200);
    const delivery=messages.findLast(message=>message.to===email&&message.subject.includes('验证邮箱'));
    const emailCode=delivery.body.match(/\b\d{8}\b/)[0];
    assert.equal((await second('/security/email/confirm',{code:emailCode})).status,403);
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

test('校内交接从本校老师邀请并确认密码，禁止跨校和撤销最后一人，校内恢复仅发往本人邮箱',async t=>{
  const {messages,options}=mailbox();
  const {client,platform,school}=await setup(t,options);
  const admin=await school('owner-admin','交接学校');
  const other=await school('other-admin','隔离学校');
  const owner=(await admin('/me')).body.user;
  const outsider=(await other('/me')).body.user;
  const teacher=client();
  const invite=(await admin('/school/invite')).body.token;
  const registration=await teacher('/teachers/register',{inviteToken:invite,name:'陈老师',username:'candidate',password:teacherPassword});
  assert.equal(registration.status,201);
  const candidate=registration.body.userId;
  assert.equal((await admin('/teachers/'+candidate+'/authorization',{active:true,classroomIds:[]})).status,200);
  assert.equal((await teacher('/login',{username:'candidate',password:teacherPassword})).status,200);
  const endpoint=(id,action)=>'/school/administrators/'+id+'/'+action;
  const auth=(password=schoolPassword)=>({password,reason:schoolReason,verified:true});
  assert.equal((await teacher('/school/administrators')).status,403);
  assert.equal((await admin(endpoint(owner.id,'revoke'),auth())).status,409);
  assert.equal((await admin(endpoint(outsider.id,'recover'),auth())).status,404);
  assert.equal((await admin(endpoint(candidate,'invite'),auth())).status,200);
  assert.ok((await teacher('/school/administrator-invitation')).body.invitation);
  assert.equal((await teacher('/school/administrator-invitation/accept',{password:teacherPassword})).status,200);
  assert.equal((await teacher('/me')).status,401);
  assert.equal((await teacher('/login',{username:'candidate',password:teacherPassword})).status,200);
  assert.equal((await teacher('/school/administrators')).body.administrators.length,2);

  const address='school-owner@example.com';
  assert.equal((await admin('/security/email/send',{email:address,password:schoolPassword})).status,200);
  const emailCode=messages.findLast(message=>message.to===address&&message.subject.includes('验证邮箱')).body.match(/\b\d{8}\b/)[0];
  assert.equal((await admin('/security/email/confirm',{code:emailCode})).status,200);
  const recovery=await teacher(endpoint(owner.id,'recover'),auth(teacherPassword));
  assert.deepEqual(recovery,{status:200,body:{ok:true}});
  assert.equal((await admin('/me')).status,200);
  const token=messages.findLast(message=>message.to===address&&message.subject.includes('重置密码')).body.match(/#email-reset\/([\w-]+)/)[1];
  const nextPassword='school-recovery-password';
  assert.equal((await client()('/password-reset/complete',{token,password:nextPassword})).status,200);
  assert.equal((await admin('/me')).status,401);
  assert.equal((await admin('/login',{username:'owner-admin',password:nextPassword})).status,200);
  assert.equal((await admin(endpoint(owner.id,'revoke'),auth(nextPassword))).status,200);
  assert.equal((await admin('/me')).status,401);
  assert.equal((await teacher('/school/administrators')).body.administrators.length,1);
  assert.equal((await teacher(endpoint(candidate,'revoke'),auth(teacherPassword))).status,409);
  const otherView=JSON.stringify((await other('/school/administrators')).body);
  assert.ok(!otherView.includes('owner-admin')&&!otherView.includes('candidate'));
  const audit=JSON.stringify((await platform('/platform/audit')).body);
  assert.match(audit,/school-admin-accepted/);
  assert.match(audit,/school-admin-revoke/);
  assert.ok(!audit.includes(token));
});

test('Edge 管理员能在账号安全绑定邮箱，通过邮件链接重置密码后重新登录',async t=>{
  const {messages,options}=mailbox();
  const {origin,school}=await setup(t,options);
  const admin=await school('browser-mail-admin','浏览器邮箱学校');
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
  const emailForm=page.locator('#email-send-form');
  await emailForm.getByLabel('邮箱地址').fill('browser@example.com');
  await emailForm.getByLabel('当前账号密码').fill(schoolPassword);
  await emailForm.getByRole('button',{name:'发送邮箱验证码'}).click();
  const emailCode=page.getByLabel('邮件里的 8 位验证码');
  await emailCode.waitFor();
  await emailCode.fill(messages.find(m=>m.subject.includes('验证邮箱')).body.match(/\b\d{8}\b/)[0]);
  await page.getByRole('button',{name:'验证并保存邮箱'}).click();
  await page.getByText('已验证 browser@example.com',{exact:true}).waitFor();
  await page.getByRole('link',{name:'学校管理员',exact:true}).click();
  await page.getByRole('heading',{name:'在职管理员'}).waitFor();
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
  await page.getByRole('heading',{name:'班级管理',exact:true}).waitFor();
});
