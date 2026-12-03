import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';
import { openDatabase } from '../server/database.js';
import { hashToken } from '../server/auth.js';
import { setup } from './helpers.js';

const publicOrigin='https://classroom.example';
const password='New8Key!';
function mailbox() {
  const messages=[];
  return {messages,options:{publicOrigin,emailRegistration:true,sendAccountMail:async (to,subject,body)=>messages.push({to,subject,body})}};
}
function codeFor(messages,to) {
  return messages.findLast(mail=>mail.to===to&&/验证码|验证邮箱/.test(mail.subject)).body.match(/\b\d{8}\b/)[0];
}

test('数据库只允许一个平台管理员，即使第一个账号已停用',()=>{
  const db=openDatabase(':memory:');
  try {
    db.prepare("INSERT INTO users VALUES (?, ?, ?, 'test', 'platform_admin', NULL, 0, 0)").run('first','existing','平台管理员');
    assert.throws(()=>db.prepare("INSERT INTO users VALUES (?, ?, ?, 'test', 'platform_admin', NULL, 1, 0)").run('second','different','另一个账号'),/UNIQUE/);
  }finally{db.close();}
});

test('邮箱注册保留学校和老师审批，单次验证码绑定学校，管理员用邮箱和密码进入后台',async t=>{
  const {messages,options}=mailbox();
  const {client,platform}=await setup(t,options);
  const admin=client(), teacher=client();
  const adminEmail='admin@example.com', teacherEmail='teacher@example.com';
  const school={schoolName:'邮箱注册学校',region:'四川成都',contact:'王老师',phone:'13800138000',email:adminEmail,password};
  const send=await admin('/account-registration/email',{email:adminEmail.toUpperCase(),purpose:'school'});
  assert.equal(send.status,200);
  assert.equal((await admin('/school-applications',{...school,username:'legacy'})).status,400);
  const attempt={...school,emailChallenge:send.body.challenge,emailCode:codeFor(messages,adminEmail),role:'platform_admin'};
  assert.equal((await admin('/school-applications',{...attempt,password:'Seven7!'})).status,400);
  const submitted=await admin('/school-applications',attempt);
  assert.equal(submitted.status,201);
  assert.equal((await admin('/school-applications',{...attempt,schoolName:'重复验证码学校'})).status,403);
  assert.equal((await admin('/login',{username:adminEmail,password})).status,403);
  assert.equal((await platform('/school-applications/'+submitted.body.schoolId+'/decision',{decision:'approved'})).status,200);
  assert.equal((await admin('/login',{username:adminEmail,password})).body.user.role,'school_admin');
  assert.equal((await admin('/school/invite')).status,200);
  const inviteToken=(await admin('/school/invite')).body.token;
  const sent=await teacher('/account-registration/email',{email:teacherEmail,purpose:'teacher',inviteToken});
  assert.equal(sent.status,200);
  const registration={email:teacherEmail,emailChallenge:sent.body.challenge,emailCode:codeFor(messages,teacherEmail),inviteToken,name:'张老师',password,role:'platform_admin'};
  assert.equal((await teacher('/teachers/register',{...registration,email:'substitute@example.com'})).status,403);
  const registered=await teacher('/teachers/register',registration);
  assert.equal(registered.status,201);
  assert.equal((await teacher('/login',{username:teacherEmail,password})).status,403);
  const id=registered.body.userId;
  assert.equal((await admin('/teachers/'+id+'/authorization',{active:true,classroomIds:[]})).status,200);
  assert.equal((await teacher('/login',{username:teacherEmail.toUpperCase(),password})).body.user.role,'teacher');
  assert.equal((await teacher('/classrooms',{name:'不可创建'})).status,403);
  const duplicate=await teacher('/account-registration/email',{email:teacherEmail,purpose:'teacher',inviteToken});
  assert.equal((await teacher('/teachers/register',{...registration,emailChallenge:duplicate.body.challenge,emailCode:codeFor(messages,teacherEmail)})).status,409);
  assert.equal((await teacher('/security/email/send',{email:adminEmail,password})).status,409);
  assert.equal((await client()('/login',{username:adminEmail,password})).status,200);

  await client()('/password-reset/request',{username:teacherEmail});
  const token=messages.findLast(mail=>mail.to===teacherEmail&&mail.subject.includes('重置密码')).body.match(/#email-reset\/([\w-]+)/)[1];
  assert.equal((await client()('/password-reset/complete',{token,password:'Reset8x!'})).status,200);
  assert.equal((await teacher('/me')).status,401);
  assert.equal((await teacher('/login',{username:teacherEmail,password:'Reset8x!'})).body.user.role,'teacher');
});

test('旧平台账号验证邮箱后可用邮箱或用户名登录，邮箱找回密码后可以重新登录',async t=>{
  const {messages,options}=mailbox();
  const {client,platform}=await setup(t,options);
  const email='platform@example.com', pwd='platform-test-password';
  assert.equal((await platform('/security/email/send',{email,password:pwd})).status,200);
  assert.equal((await platform('/security/email/confirm',{code:codeFor(messages,email)})).status,200);
  const applicant = client();
  const applicantEmail = 'applicant@example.com';
  const sent = await applicant('/account-registration/email',{email:applicantEmail,purpose:'school'});
  const application = {
    schoolName:'待审核学校', region:'四川成都', contact:'王老师', phone:'13800138000', password:'School8!',
    email:applicantEmail, emailChallenge:sent.body.challenge, emailCode:codeFor(messages,applicantEmail),
  };
  assert.equal((await applicant('/school-applications',{...application,phone:'invalid'})).status,400);
  assert.equal(messages.filter(mail=>mail.subject.includes('新的学校申请')).length,0);
  assert.equal((await applicant('/school-applications',application)).status,201);
  assert.equal((await applicant('/school-applications',application)).status,403);
  assert.deepEqual(messages.filter(mail=>mail.subject.includes('新的学校申请')).map(mail=>mail.to),[email]);
  assert.equal((await client()('/login',{username:email,password:pwd})).body.user.role,'platform_admin');
  assert.equal((await client()('/login',{username:'platform',password:pwd})).body.user.role,'platform_admin');
  for (let attempt=0;attempt<5;attempt++) {
    const username=attempt%2===0?email:'platform';
    assert.equal((await client()('/login',{username,password:'wrong-password'})).status,401);
  }
  assert.equal((await client()('/login',{username:email,password:pwd})).status,429);
  assert.equal((await client()('/password-reset/request',{username:email})).status,200);
  const token=messages.findLast(mail=>mail.to===email&&mail.subject.includes('重置密码')).body.match(/#email-reset\/([\w-]+)/)[1];
  assert.equal((await client()('/login',{username:'platform',password:pwd})).status,429);
  assert.equal((await client()('/password-reset/complete',{token,password:'Admin8x!'})).status,200);
  assert.equal((await client()('/password-reset/complete',{token,password:'Admin8x!'})).status,410);
  assert.equal((await client()('/login',{username:email,password:'Admin8x!'})).body.user.role,'platform_admin');
});

test('邮件重置仅解除本账号的锁定，保留同一来源和其他账号的锁定',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'classroom-account-unlock-'));
  const databasePath=join(directory,'account.sqlite');
  const {messages,options}=mailbox();
  const {application,client,platform}=await setup(t,{...options,databasePath});
  t.after(async()=>{await application.close();await rm(directory,{recursive:true,force:true});});
  const email='locked-platform@example.com', pwd='platform-test-password';
  assert.equal((await platform('/security/email/send',{email,password:pwd})).status,200);
  assert.equal((await platform('/security/email/confirm',{code:codeFor(messages,email)})).status,200);

  const keys=['account:'+hashToken('platform'),'ip:'+hashToken('127.0.0.1'),'account:'+hashToken('other-account')];
  const db=new DatabaseSync(databasePath);
  try {
    const now=Date.now();
    for (const key of keys) {
      db.prepare('INSERT OR REPLACE INTO login_failures(key,failures,updated_at,locked_until) VALUES (?,20,?,?)').run(key,now,now+15*60_000);
    }
    assert.equal((await client()('/password-reset/request',{username:email})).status,200);
    const token=messages.findLast(mail=>mail.to===email&&mail.subject.includes('重置密码')).body.match(/#email-reset\/([\w-]+)/)[1];
    assert.equal((await client()('/password-reset/complete',{token,password:'Reset8x!'})).status,200);
    const lock=db.prepare('SELECT locked_until FROM login_failures WHERE key=?');
    assert.equal(lock.get(keys[0]),undefined);
    assert.equal(lock.get(keys[1]).locked_until,now+15*60_000);
    assert.equal(lock.get(keys[2]).locked_until,now+15*60_000);
    assert.equal((await client()('/login',{username:email,password:'Reset8x!'})).status,429);
  } finally {db.close();}
});

test('Edge 学校申请只需邮箱、验证码和密码',async t=>{
  const {messages,options}=mailbox();
  const {origin}=await setup(t,options);
  const browser=await chromium.launch({channel:process.platform==='win32'?'msedge':undefined,headless:true});
  t.after(()=>browser.close());
  const context=await browser.newContext();
  await context.route(publicOrigin+'/**',async route=>{
    const request=new URL(route.request().url());
    await route.fulfill({response:await route.fetch({url:origin+request.pathname+request.search})});
  });
  const page=await context.newPage();
  await page.goto(publicOrigin+'/#apply');
  await page.getByLabel('学校完整名称').fill('Edge 邮箱申请学校');
  await page.getByLabel('所在地区').fill('四川成都');
  await page.getByLabel('联系人',{exact:true}).fill('陈老师');
  await page.getByLabel('联系电话').fill('13800138000');
  const email='browser-signup@example.com';
  await page.getByLabel('邮箱',{exact:true}).fill(email);
  await page.getByRole('button',{name:'发送注册验证码'}).click();
  await page.getByText('注册验证码已发送，请查收邮件').waitFor();
  await page.getByLabel('邮件里的 8 位验证码').fill(codeFor(messages,email));
  await page.getByLabel('密码',{exact:true}).fill(password);
  assert.equal(await page.getByLabel('用户名',{exact:true}).count(),0);
  await page.getByRole('button',{name:'提交学校申请'}).click();
  await page.getByRole('heading',{name:'登录教室连接'}).waitFor();
});
