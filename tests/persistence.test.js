import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setup } from './helpers.js';

test('服务器重启后保留已开通学校、账号和班级，退出登录使会话失效', async (t) => {
  await mkdir('.data/test-databases', { recursive: true });
  const databasePath = resolve('.data/test-databases', `${randomUUID()}.sqlite`);
  const first = await setup(t, { databasePath });
  const administrator = await first.school('school-one', '第一学校');
  await administrator('/classrooms', { name: '七年级一班' });
  await first.application.close();
  const restarted = await setup(t, { databasePath });
  const account = restarted.client();
  assert.equal((await account('/login', { username: 'school-one', password: 'school-test-password' })).status, 200);
  assert.equal((await account('/classrooms')).body.classrooms[0].name, '七年级一班');
  assert.equal((await account('/logout', {})).status, 200);
  assert.equal((await account('/me')).status, 401);
});
