import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { backupDatabase } from '../server/backup.js';
import { restoreDatabase } from '../scripts/restore-database.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../server/database.js';
import { setup } from './helpers.js';

test('新库直接保存班级和观看上限，不创建学校与学校更新策略表', async t => {
  const { application, teacher, pairDevice } = await setup(t);
  const owner = await teacher('storage-owner');
  const device = await pairDevice(owner, { name: '测试班级' });
  const db = application.database;
  const storage = db.prepare('SELECT max_watches,status FROM classrooms WHERE id=?').get(device.classroomId);
  assert.deepEqual({ ...storage }, { max_watches: 10, status: 'active' });
  assert.deepEqual(db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
    AND name IN ('schools','school_update_settings','legacy_classroom_schools','legacy_user_schools')`).all(), []);
});

test('首版 v1 原库和备份均能补表，保留绑定和关闭的权限，拒绝未来版本', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'first-upgrade-'));
  t.after(() => rm(directory, { recursive:true, force:true }));
  const source = join(directory,'first.sqlite');
  const db = openDatabase(source);
  db.exec(`
    DROP TABLE classroom_invitations;
    DROP TABLE classroom_takeovers;
    DROP TABLE platform_relay_watch_limit;
    DROP TABLE release_rollout_windows;
    ALTER TABLE release_device_steps DROP COLUMN attempt_id;
    PRAGMA user_version=1;
    INSERT INTO users VALUES ('u','teacher','teacher','test','teacher',1,1);
    INSERT INTO classrooms(id,name,created_at,owner_id,allow_calls) VALUES('c','测试班',1,'u',0);
    INSERT INTO devices(id,classroom_id,name,token_hash,status,created_at) VALUES('d','c','一体机','test','approved',1);
  `);
  db.close();
  const backups=join(directory,'backups'), restored=join(directory,'restored');
  await backupDatabase(source,backups);
  await restoreDatabase(backups,restored);
  for (const file of [join(restored,'classroom.sqlite'),source]) {
    const upgraded=openDatabase(file);
    try {
      assert.equal(upgraded.prepare('PRAGMA user_version').get().user_version,4);
      upgraded.prepare('SELECT attempt_id FROM release_device_steps');
      for (const table of ['classroom_invitations','classroom_takeovers','platform_relay_watch_limit','release_rollout_windows']) {
        assert.equal(upgraded.prepare('SELECT COUNT(*) AS n FROM '+table).get().n,0);
      }
      assert.equal(upgraded.prepare("SELECT allow_calls FROM classrooms c JOIN devices d ON c.id=d.classroom_id WHERE d.id='d' AND c.owner_id='u'").get().allow_calls,0);
      upgraded.exec('PRAGMA user_version=99');
    } finally { upgraded.close(); }
    assert.throws(()=>openDatabase(file),/不属于教室连接首版/);
  }
});

for (const version of [2,3]) test(`首版 v${version} 升级支持撤销安装尝试，原有记录仍然可查`, async t=>{
  const directory=await mkdtemp(join(tmpdir(),'v2-upgrade-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const source=join(directory,'v2.sqlite');
  const db=openDatabase(source);
  if(version===2) db.exec('ALTER TABLE release_device_steps DROP COLUMN attempt_id');
  db.exec(`DROP TABLE release_cancelled_attempts;
    INSERT INTO classrooms(id,name,created_at) VALUES ('a','升级测试班',1);
    PRAGMA user_version=${version};`);
  db.close();
  const upgraded=openDatabase(source);
  try {
    assert.equal(upgraded.prepare('PRAGMA user_version').get().user_version,4);
    upgraded.prepare('SELECT attempt_id FROM release_cancelled_attempts');
    upgraded.prepare('SELECT attempt_id FROM release_device_steps');
    assert.equal(upgraded.prepare('SELECT name FROM classrooms').get().name,'升级测试班');
  } finally { upgraded.close(); }
});

test('旧库拒绝打开，保留原文件字节', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'classroom-storage-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'legacy.sqlite');
  const legacy = new DatabaseSync(path);
  legacy.exec("CREATE TABLE schools (name TEXT); INSERT INTO schools VALUES ('旧测试学校')");
  legacy.close();
  const original = await readFile(path);
  assert.throws(() => openDatabase(path), /请让 DATABASE_PATH 指向新的数据库文件/);
  await assert.rejects(backupDatabase(path, join(directory, 'backups')), /不属于教室连接首版/);
  assert.deepEqual(await readFile(path), original);
});
