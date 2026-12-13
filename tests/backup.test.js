import { openDatabase } from '../server/database.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { restoreDatabase } from '../scripts/restore-database.js';
import { backupDatabase } from '../server/backup.js';
import { operationsStatus } from '../server/operations.js';
import { setup, createClassroomInvitation, joinClassroom } from './helpers.js';

test('在线WAL数据库可备份并恢复，校验通过后仅轮转最近14份', async t => {
  const root = await mkdtemp(join(tmpdir(), 'classroom-backups-'));
  const source = join(root, 'live.sqlite'), destination = join(root, 'backups');
  const db = openDatabase(source);
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE classes(name TEXT); INSERT INTO classes VALUES('一班')");
  await mkdir(destination);
  await writeFile(join(destination, 'manual-backup.sqlite'), 'keep');
  let latest;
  for (let day = 1; day <= 15; day++) latest = await backupDatabase(source, destination, new Date(Date.UTC(2026, 10, day)));
  const restored = new DatabaseSync(join(destination, latest.filename), { readOnly: true });
  try { assert.equal(restored.prepare('SELECT name FROM classes').get().name, '一班'); } finally { restored.close(); }
  assert.equal(latest.verified, true);
  assert.match(latest.sha256, /^[a-f0-9]{64}$/);
  assert.equal((await readdir(destination)).filter(name => name.startsWith('classroom-first-')).length, 14);
  assert.equal(await readFile(join(destination, 'manual-backup.sqlite'), 'utf8'), 'keep');
  assert.deepEqual(JSON.parse(await readFile(join(destination, 'latest.json'), 'utf8')), latest);
  const newDirectory = join(root, 'restored');
  assert.equal((await restoreDatabase(destination, newDirectory)).verified, true);
  await assert.rejects(restoreDatabase(destination, newDirectory), { code:'EEXIST' });
  const restoredCopy = new DatabaseSync(join(newDirectory, 'classroom.sqlite'), { readOnly: true });
  try { assert.equal(restoredCopy.prepare('SELECT name FROM classes').get().name, '一班'); }
  finally { restoredCopy.close(); }
  await assert.rejects(backupDatabase(join(root, 'missing.sqlite'), destination));
  assert.deepEqual(JSON.parse(await readFile(join(destination, 'latest.json'), 'utf8')), latest);
});
test('恢复后的平台保留老师授权和设备绑定，原测试账号可登录', async t => {
  const root = await mkdtemp(join(tmpdir(), 'classroom-restore-'));
  const databasePath = join(root,'source.sqlite');
  const backups = join(root,'backup');
  const state = await setup(t, { databasePath });
  const admin=await state.teacher('restore-owner'), teacher=await state.teacher('restore-teacher');
  const device=await state.pairDevice(admin,{name:'恢复验收一班'});
  const {classroomId}=device, teacherAccount={username:'restore-teacher',password:'teacher-test-password'};
  const path='/classroom-memberships/'+classroomId;
  assert.equal((await joinClassroom(teacher,await createClassroomInvitation(admin,path))).status,200);
  assert.equal((await admin(path+'/join-decision',{userId:teacher.userId,decision:'approved'})).status,200);
  await backupDatabase(databasePath,backups);
  const destination = join(root,'recovery');
  await restoreDatabase(backups,destination);
  const {createApplication} = await import('../server/app.js');
  const recovered = await createApplication({databasePath:join(destination,'classroom.sqlite')});
  t.after(async()=>{
    await recovered.close();
    await state.application.close();
    await rm(root,{recursive:true,force:true});
  });
  await new Promise(resolve=>recovered.server.listen(0,'127.0.0.1',resolve));
  const origin = 'http://127.0.0.1:'+recovered.server.address().port;
  const login = await fetch(origin+'/api/login',{
    method:'POST', headers:{'Content-Type':'application/json','X-Classroom-Request':'1'},
    body:JSON.stringify(teacherAccount),
  });
  assert.equal(login.status,200);
  const classes = await fetch(origin+'/api/classrooms',{headers:{Cookie:login.headers.get('set-cookie').split(';')[0]}});
  const [restoredClass] = (await classes.json()).classrooms;
  assert.equal(restoredClass.id,classroomId);
  assert.equal(restoredClass.deviceId,device.id);
});

test('运维状态缺失可见异常，只有平台管理员可以读取', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'classroom-ops-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.equal((await operationsStatus(directory)).stale, true);
  await writeFile(join(directory, 'operations.json'), JSON.stringify({ updatedAt: Date.now(), alerts: [], backup: { verified: true } }));
  const { teacher, platform, client } = await setup(t, { loadGuard: { directory, intervalMs: 60000 } });
  assert.equal((await client()('/operations')).status, 401);
  const administrator = await teacher('ops-owner');
  assert.equal((await administrator('/operations')).status, 403);
  const response = await platform('/operations');
  assert.equal(response.status, 200);
  assert.equal(response.body.stale, false);
});
