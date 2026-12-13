import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setup } from './helpers.js';
import { hashToken } from '../server/auth.js';

test('无班主任的历史班级和凭据保留在数据库，旧授权不会重新开放班级',async t=>{
  const {application,teacher,origin}=await setup(t);
  const oldTeacher=await teacher('old-test-teacher');
  const db=application.database, id='old-test-record', token=randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO classrooms (id,name,created_at) VALUES (?,?,?)').run(id,'历史测试班级',Date.now());
  db.prepare("INSERT INTO devices VALUES (?,?,?,?,'approved',?)").run(id,id,'历史测试设备',hashToken(token),Date.now());
  db.prepare('INSERT INTO grants (user_id,classroom_id) VALUES (?,?)').run(oldTeacher.userId,id);
  assert.equal(db.prepare('SELECT count(*) AS total FROM classrooms').get().total,1);
  assert.deepEqual((await oldTeacher('/classrooms')).body.classrooms,[]);
  assert.equal((await oldTeacher('/classroom-memberships/'+id+'/invite')).status,404);
  assert.equal((await oldTeacher('/classroom-memberships/'+id+'/join',{})).status,404);
  assert.equal((await fetch(origin+'/api/devices/me',{headers:{Authorization:'Bearer '+token}})).status,401);
});
