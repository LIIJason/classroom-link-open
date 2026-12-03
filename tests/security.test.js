import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup } from './helpers.js';
import { hashToken } from '../server/auth.js';

const password='platform-test-password';

test('连续失败限制持久化，锁定15分钟后恢复；未知账号也计数并按来源限制',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'classroom-lockout-')); const databasePath=join(directory,'live.sqlite');
  const first=await setup(t,{databasePath});const admin=await first.school('locked-school','锁定学校');
  const attacker=first.client();
  for(let i=0;i<5;i++)assert.equal((await attacker('/login',{username:'LOCKED-SCHOOL',password:'incorrect-password'})).status,401);
  assert.equal((await admin('/login',{username:'locked-school',password:'school-test-password'})).status,429);
  await first.application.close();
  const second=await setup(t,{databasePath});
  assert.equal((await second.client()('/login',{username:'locked-school',password:'school-test-password'})).status,429);
  const db=new DatabaseSync(databasePath);
  db.prepare('UPDATE login_failures SET locked_until=?,updated_at=?').run(Date.now()-1000,Date.now()-16*60000);db.close();
  assert.equal((await second.client()('/login',{username:'locked-school',password:'school-test-password'})).status,200);
  for(let i=0;i<20;i++)assert.equal((await second.client()('/login',{username:'nonexistent-'+i,password:'incorrect-password'})).status,401);
  assert.equal((await second.client()('/login',{username:'platform',password})).status,429);
  await second.application.close();await rm(directory,{recursive:true,force:true});
});

test('升级会清除旧版仅用于设置验证器的会话，管理员可用原密码重新登录',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'classroom-retire-totp-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const databasePath=join(directory,'live.sqlite');
  const first=await setup(t,{databasePath});
  const id=(await first.platform('/me')).body.user.id;
  const oldHash=hashToken(first.platform.cookie.split('=')[1]);
  await first.application.close();
  const db=new DatabaseSync(databasePath);
  db.prepare("INSERT INTO administrator_emails VALUES (?,'admin@example.com',0)").run(id);
  db.prepare("INSERT INTO user_mfa VALUES (?,'legacy-secret',0)").run(id);
  db.prepare("DELETE FROM schema_migrations WHERE name='retire-dynamic-code'").run();
  db.close();
  const second=await setup(t,{databasePath});
  const verify=new DatabaseSync(databasePath);
  assert.equal(verify.prepare('SELECT 1 FROM sessions WHERE token_hash=?').get(oldHash),undefined);
  verify.close();
  assert.equal((await second.client()('/login',{username:'admin@example.com',password})).body.user.role,'platform_admin');
  assert.equal((await second.platform('/security/setup',{password})).status,404);
  assert.equal((await second.client()('/mfa-recovery/begin',{token:'invalid-token'})).status,404);
  await second.application.close();
});
