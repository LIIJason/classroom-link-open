import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup } from './helpers.js';

const password='platform-test-password';

test('连续失败限制持久化，锁定15分钟后恢复；未知账号也计数并按来源限制',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'classroom-lockout-')); const databasePath=join(directory,'live.sqlite');
  const first=await setup(t,{databasePath});const admin=await first.teacher('locked-school');
  const attacker=first.client();
  for(let i=0;i<5;i++)assert.equal((await attacker('/login',{username:'LOCKED-SCHOOL',password:'incorrect-password'})).status,401);
  assert.equal((await admin('/login',{username:'locked-school',password:'teacher-test-password'})).status,429);
  await first.application.close();
  const second=await setup(t,{databasePath});
  assert.equal((await second.client()('/login',{username:'locked-school',password:'teacher-test-password'})).status,429);
  const db=new DatabaseSync(databasePath);
  db.prepare('UPDATE login_failures SET locked_until=?,updated_at=?').run(Date.now()-1000,Date.now()-16*60000);db.close();
  assert.equal((await second.client()('/login',{username:'locked-school',password:'teacher-test-password'})).status,200);
  for(let i=0;i<20;i++)assert.equal((await second.client()('/login',{username:'nonexistent-'+i,password:'incorrect-password'})).status,401);
  assert.equal((await second.client()('/login',{username:'platform',password})).status,429);
  await second.application.close();await rm(directory,{recursive:true,force:true});
});

test('全新库的管理员可以通过已验证的邮箱登录，已停用的验证器入口返回404',async t=>{
  const {application,platform,client}=await setup(t);
  const id=(await platform('/me')).body.user.id;
  application.database.prepare("INSERT INTO administrator_emails VALUES (?,'admin@example.com',0)").run(id);
  assert.equal((await client()('/login',{username:'admin@example.com',password})).body.user.role,'platform_admin');
  assert.equal((await platform('/security/setup',{password})).status,404);
  assert.equal((await client()('/mfa-recovery/begin',{token:'invalid-token'})).status,404);
});
