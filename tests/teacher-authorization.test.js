import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';

test('学校专属入口注册的老师经审批后只能访问获授权班级，撤销授权立即生效', async (t) => {
  const { client, school } = await setup(t);
  const administrator = await school('school-one', '第一学校');
  const firstClass = (await administrator('/classrooms', { name: '七年级一班' })).body;
  await administrator('/classrooms', { name: '七年级二班' });
  const invite = await administrator('/school/invite');
  assert.equal(invite.status, 200);
  const teacher = client();
  const registration = await teacher('/teachers/register', { inviteToken: invite.body.token, username: 'teacher-one', name: '李老师', password: 'teacher-test-password' });
  assert.equal(registration.status, 201);
  assert.equal((await teacher('/login', { username: 'teacher-one', password: 'teacher-test-password' })).status, 403);
  const teacherId = registration.body.userId;
  assert.equal((await administrator(`/teachers/${teacherId}/authorization`, { active: true, classroomIds: [firstClass.id] })).status, 200);
  assert.equal((await teacher('/login', { username: 'teacher-one', password: 'teacher-test-password' })).status, 200);
  assert.deepEqual((await teacher('/classrooms')).body.classrooms.map((item) => item.name), ['七年级一班']);

  const otherSchool = await school('school-two', '第二学校');
  assert.equal((await otherSchool(`/teachers/${teacherId}/authorization`, { active: true, classroomIds: [] })).status, 404);
  const foreignClass = (await otherSchool('/classrooms', { name: '外校班级' })).body;
  assert.equal((await administrator(`/teachers/${teacherId}/authorization`, { active: true, classroomIds: [foreignClass.id] })).status, 400);
  assert.equal((await administrator(`/teachers/${teacherId}/authorization`, { active: true, classroomIds: [] })).status, 200);
  assert.deepEqual((await teacher('/classrooms')).body.classrooms, []);
  assert.equal((await administrator(`/teachers/${teacherId}/authorization`, { active: false, classroomIds: [] })).status, 200);
  assert.equal((await teacher('/me')).status, 401);
});
