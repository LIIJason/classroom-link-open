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
  return messages.findLast(mail=>mail.to===to&&/验证码|验证邮箱/.test(mail.subject)).body.match(/\b\d{6}\b/)[0];
}

test('免填学校注册仍限制单一来源短时批量注册', async t => {
  const { client } = await setup(t);
  for (let index = 0; index < 20; index++) {
    const result = await client()('/teachers/register', {
      username: 'rate-' + index, password: 'teacher-test-password', confirmPassword: 'teacher-test-password',
    });
    assert.equal(result.status, 201);
  }
  const blocked = await client()('/teachers/register', {
    username: 'rate-final', password: 'teacher-test-password', confirmPassword: 'teacher-test-password',
  });
  assert.equal(blocked.status, 429);
});

test('新数据库不创建停用的校管邀请、交接和恢复辅助表', () => {
  const db = openDatabase(':memory:');
  try {
    const retired = db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
      AND name IN ('school_admin_invitations','account_links','school_mfa_recovery_issuers')`).all();
    assert.deepEqual(retired, []);
  } finally {
    db.close();
  }
});

test('数据库只允许一个平台管理员，即使第一个账号已停用',()=>{
  const db=openDatabase(':memory:');
  try {
    db.prepare("INSERT INTO users (id,username,name,password_hash,role,active,created_at) VALUES (?, ?, ?, 'test', 'platform_admin', 0, 0)").run('first','existing','平台管理员');
    assert.throws(()=>db.prepare("INSERT INTO users (id,username,name,password_hash,role,active,created_at) VALUES (?, ?, ?, 'test', 'platform_admin', 1, 0)").run('second','different','另一个账号'),/UNIQUE/);
  }finally{db.close();}
});

test('旧平台账号验证邮箱后可用邮箱或用户名登录，邮箱找回密码后可以重新登录',async t=>{
  const {messages,options}=mailbox();
  const {client,platform}=await setup(t,options);
  const email='platform@example.com', pwd='platform-test-password';
  assert.equal((await platform('/security/email/send',{email,password:pwd})).status,200);
  assert.equal((await platform('/security/email/confirm',{code:codeFor(messages,email)})).status,200);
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

test('Edge 老师注册验证邮箱，不要求填写学校',async t=>{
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
  await page.goto(publicOrigin+'/#register');
  assert.equal(await page.getByLabel(/学校/).count(),0);
  assert.equal(await page.getByLabel('姓名',{exact:true}).count(),0);
  await page.getByLabel('用户名',{exact:true}).waitFor();
  const email='browser-signup@example.com';
  await page.getByRole('link',{name:'使用邮箱注册'}).click();
  await page.getByLabel('邮箱',{exact:true}).fill(email);
  await page.getByRole('button',{name:'发送注册验证码'}).click();
  await page.getByText('注册验证码已发送，请查收邮件').waitFor();
  await page.getByLabel('邮件里的 6 位验证码').fill(codeFor(messages,email));
  await page.getByLabel('密码',{exact:true}).fill(password);
  await page.getByLabel('确认密码',{exact:true}).fill(password);
  assert.equal(await page.getByLabel('用户名',{exact:true}).count(),0);
  await page.getByRole('button',{name:'注册账号'}).click();
  await page.getByRole('heading',{name:'登录教室连接'}).waitFor();
});
