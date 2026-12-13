import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { backupDatabase } from '../server/backup.js';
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
