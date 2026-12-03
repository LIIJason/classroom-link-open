import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplication } from '../server/app.js';

test('学校申请获批后，申请人才能登录并创建本校班级', async (t) => {
  const application = await createApplication({
    databasePath: ':memory:',
    adminUsername: 'platform',
    adminPassword: 'platform-test-password',
  });
  await new Promise((resolve) => application.server.listen(0, '127.0.0.1', resolve));
  t.after(() => application.close());
  const origin = `http://127.0.0.1:${application.server.address().port}`;
  async function request(path, body, cookie) {
    const response = await fetch(`${origin}/api${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', 'X-Classroom-Request': '1', ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }

  const applicationResult = await request('/school-applications', {
    schoolName: '成都市示范学校', region: '四川省成都市', contact: '王老师', phone: '13800138000',
    username: 'school-admin', password: 'school-test-password',
  });
  assert.equal(applicationResult.status, 201);
  const pendingLogin = await request('/login', { username: 'school-admin', password: 'school-test-password' });
  assert.equal(pendingLogin.status, 403);
  const platformLogin = await request('/login', { username: 'platform', password: 'platform-test-password' });
  assert.equal(platformLogin.status, 200);
  const applications = await request('/school-applications', null, platformLogin.cookie);
  assert.equal(applications.body.schools[0].name, '成都市示范学校');
  const approval = await request(`/school-applications/${applicationResult.body.schoolId}/decision`, { decision: 'approved' }, platformLogin.cookie);
  assert.equal(approval.status, 200);
  const schoolLogin = await request('/login', { username: 'school-admin', password: 'school-test-password' });
  assert.equal(schoolLogin.body.user.role, 'school_admin');
  const classroom = await request('/classrooms', { name: '七年级一班' }, schoolLogin.cookie);
  assert.equal(classroom.status, 201);
  const classrooms = await request('/classrooms', null, schoolLogin.cookie);
  assert.equal(classrooms.body.classrooms[0].name, '七年级一班');
  assert.equal((await request('/classrooms', null, platformLogin.cookie)).status, 403);
});
