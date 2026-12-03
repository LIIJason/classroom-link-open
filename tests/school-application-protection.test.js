import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, transaction } from '../server/database.js';
import { createSchoolApplications } from '../server/school-applications.js';
import { setup } from './helpers.js';

test('学校申请并发去重、同校归组和电话及来源限流', async t => {
  const { client, platform } = await setup(t);
  const apply = (number, fields = {}) => client()('/school-applications', {
    schoolName: '示例学校', region: '四川成都', contact: '王老师', phone: '13800138000',
    username: 'applicant-' + number, password: 'school-test-password', ...fields,
  });
  const duplicate = await Promise.all([apply(1), apply(2, { schoolName: '示例 学校', phone: '+86 138-0013-8000' })]);
  assert.deepEqual(duplicate.map(row => row.status).sort(), [200, 201]);
  assert.equal(duplicate.find(row => row.status === 200).body.schoolId, undefined);
  assert.equal((await apply(3, { phone: '13800138001' })).status, 201);
  const pending = (await platform('/school-applications')).body.schools;
  assert.equal(pending.length, 2);
  assert.equal(pending[0].applicationGroup, pending[1].applicationGroup);
  assert.equal((await apply(4, { schoolName: '学校四' })).status, 201);
  assert.equal((await apply(5, { schoolName: '学校五' })).status, 201);
  assert.equal((await apply(6, { schoolName: '学校六' })).status, 429);
  for (let index = 7; index <= 12; index++) {
    assert.equal((await apply(index, { schoolName: '学校 ' + index, phone: String(13900000000 + index) })).status, 201);
  }
  assert.equal((await apply(13, { schoolName: '学校十三', phone: '13900000013' })).status, 429);
  assert.equal((await platform('/school-applications')).body.schools.length, 10);
  assert.equal((await platform('/school-applications/' + pending[0].id + '/decision', {decision:'approved'})).status, 200);
  assert.equal((await platform('/school-applications/' + pending[1].id + '/decision', {decision:'approved'})).status, 409);
  assert.equal((await platform('/school-applications/' + pending[1].id + '/decision', {decision:'rejected'})).status, 200);
});

test('已有学校和班级迁移后仍然关联，完全同名的待审申请均可保存', async () => {
  const db = openDatabase(':memory:');
  try {
    db.exec(`INSERT INTO schools(id,name,region,contact,phone,status,invite_token,created_at,max_devices)
      VALUES ('school-one','迁移学校','四川成都','联系人','13800138000','pending','invite-one',1,42);
      INSERT INTO classrooms(id,school_id,name,created_at) VALUES ('class-one','school-one','一班',1);`);
    const workflow = createSchoolApplications(db, {enabled:false});
    await workflow.close();
    db.exec(`INSERT INTO schools(id,name,region,contact,phone,status,invite_token,created_at)
      VALUES ('school-two','迁移学校','四川成都','另一个人','13800138001','pending','invite-two',2);`);
    assert.equal(db.prepare("SELECT max_devices FROM schools WHERE id='school-one'").get().max_devices, 42);
    assert.equal(db.prepare("SELECT school_id FROM classrooms WHERE id='class-one'").get().school_id, 'school-one');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  } finally {
    db.close();
  }
});

test('首封立即通知，摘要合并，失败重试跨数据库重启保留', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'classroom-school-notices-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, 'school.sqlite');
  const minute = 60_000;
  let time = 100 * minute;
  let fail = true;
  const subjects = [];
  const mail = { enabled: true, async send(to, subject) {
    assert.equal(to, 'admin@example.com');
    subjects.push(subject);
    if (fail) throw new Error('temporary SMTP failure');
  } };
  const origin = 'https://classroom.example';
  let db = openDatabase(file);
  const admin = randomUUID();
  db.prepare("INSERT INTO users VALUES (?, 'admin', '管理员', 'hash', 'platform_admin', NULL, 1, ?)").run(admin, time);
  db.prepare("INSERT INTO administrator_emails VALUES (?, 'admin@example.com', ?)").run(admin, time);
  let workflow = createSchoolApplications(db, mail, origin, () => time);
  const add = name => transaction(db, () => {
    const id = randomUUID();
    db.prepare("INSERT INTO schools (id,name,region,contact,phone,status,invite_token,created_at) VALUES (?,?,'四川成都','联系人','13800138000','pending',?,?)").run(id, name, randomUUID(), time);
    workflow.record(id, workflow.keys(name, '四川成都', '13800138000', '127.0.0.1'), time);
  });
  add('演示学校一');
  // The startup sweep has already completed by the next event-loop turn.
  await new Promise(resolve => setImmediate(resolve));
  workflow.wake();
  await workflow.close();
  assert.equal(subjects.length, 1);
  time += minute;
  workflow = createSchoolApplications(db, mail, origin, () => time);
  add('演示学校二');
  add('演示学校三');
  await workflow.close();
  db.close();

  fail = false;
  time += 4 * minute;
  db = openDatabase(file);
  workflow = createSchoolApplications(db, mail, origin, () => time);
  await workflow.close();
  assert.equal(subjects.length, 2);
  assert.equal(subjects[0], subjects[1]);
  time += 10 * minute;
  workflow = createSchoolApplications(db, mail, origin, () => time);
  await workflow.close();
  assert.equal(subjects.length, 3);
  assert.match(subjects[2], /新增 2 份学校申请/);
  workflow = createSchoolApplications(db, mail, origin, () => time);
  await workflow.close();
  db.close();
  assert.equal(subjects.length, 3);
});
