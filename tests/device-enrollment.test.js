import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';

test('学生端搜索学校并申请，经本校批准绑定；替换后原设备凭据失效', async (t) => {
  const { client, school, origin } = await setup(t);
  const administrator = await school('school-one', '成都市第一学校');
  const other = await school('school-two', '成都市第二学校');
  const classroom = (await administrator('/classrooms', { name: '七年级一班' })).body;
  const publicClient = client();
  const schools = await publicClient('/schools/search?q=' + encodeURIComponent('第一学校'));
  assert.equal(schools.status, 200);
  const schoolId = schools.body.schools[0].id;
  assert.equal(schools.body.schools[0].region, '四川省成都市');
  assert.equal((await publicClient(`/schools/${schoolId}/classrooms`)).body.classrooms[0].id, classroom.id);
  const device = (await publicClient('/devices/apply', { schoolId, classroomId: classroom.id, name: '一体机 A' })).body;
  async function deviceStatus(token) {
    const response = await fetch(`${origin}/api/devices/me`, { headers: { Authorization: `Bearer ${token}` } });
    return { status: response.status, body: await response.json() };
  }
  assert.equal((await deviceStatus(device.token)).body.device.status, 'pending');
  assert.equal((await other('/devices/approval', { deviceIds: [device.id], replace: false })).status, 404);
  assert.equal((await administrator('/devices/approval', { deviceIds: [device.id], replace: false })).status, 200);
  assert.equal((await deviceStatus(device.token)).body.device.status, 'approved');
  const replacement = (await publicClient('/devices/apply', { schoolId, classroomId: classroom.id, name: '一体机 B' })).body;
  assert.equal((await administrator('/devices/approval', { deviceIds: [replacement.id], replace: false })).status, 409);
  assert.equal((await administrator('/devices/approval', { deviceIds: [replacement.id], replace: true })).status, 200);
  assert.equal((await deviceStatus(device.token)).status, 401);
  assert.equal((await deviceStatus(replacement.token)).body.device.status, 'approved');
  const mistaken = (await publicClient('/devices/apply', { schoolId, classroomId: classroom.id, name: '误选班级的设备' })).body;
  const cancelled = await fetch(`${origin}/api/devices/cancel`, { method: 'POST', headers: { Authorization: `Bearer ${mistaken.token}`, 'Content-Type': 'application/json', 'X-Classroom-Request': '1' }, body: '{}' });
  assert.equal(cancelled.status, 200);
  assert.equal((await deviceStatus(mistaken.token)).status, 401);
  assert.equal((await administrator('/devices/approval', { deviceIds: [mistaken.id], replace: false })).status, 409);
});
