import assert from 'node:assert/strict';
import { createApplication } from '../server/app.js';

export async function setup(t, options = {}) {
  const application = await createApplication({ databasePath: ':memory:', adminUsername: 'platform', adminPassword: 'platform-test-password', ...options });
  await new Promise((resolve) => application.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    // Edge may leave a speculative socket open without sending an HTTP request.
    const closing = application.close();
    application.server.closeAllConnections();
    await closing;
  });
  const origin = `http://127.0.0.1:${application.server.address().port}`;
  function client() {
    let cookie;
    const request = async (path, body, method) => {
      const response = await fetch(`${origin}/api${path}`, {
        method: method ?? (body ? 'POST' : 'GET'),
        headers: { 'Content-Type': 'application/json', 'X-Classroom-Request': '1', ...(cookie ? { Cookie: cookie } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';')[0];
      request.cookie = cookie;
      return { status: response.status, body: await response.json() };
    };
    return request;
  }
  const platform = client();
  assert.equal((await platform('/login', { username: 'platform', password: 'platform-test-password' })).status, 200);
  async function school(username, schoolName = username) {
    const account = client();
    const result = await account('/school-applications', { username, password: 'school-test-password', schoolName, region: '四川省成都市', contact: '王老师', phone: '13800138000' });
    assert.equal(result.status, 201);
    assert.equal((await platform(`/school-applications/${result.body.schoolId}/decision`, { decision: 'approved' })).status, 200);
    assert.equal((await account('/login', { username, password: 'school-test-password' })).status, 200);
    return account;
  }
  return { application, client, platform, school, origin };
}
