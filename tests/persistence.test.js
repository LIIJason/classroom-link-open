import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setup } from './helpers.js';

test('服务器重启后保留班主任账号、班级和绑定，退出登录使会话失效', async (t) => {
  await mkdir('.data/test-databases', { recursive: true });
  const databasePath = resolve('.data/test-databases', `${randomUUID()}.sqlite`);
  const first = await setup(t, { databasePath });
  const administrator = await first.teacher('test-owner');
  const binding=await first.pairDevice(administrator,{name:'七年级一班'});
  await first.application.close();
  const restarted = await setup(t, { databasePath });
  const account = restarted.client();
  assert.equal((await account('/login', { username: 'test-owner', password: 'teacher-test-password' })).status, 200);
  assert.equal((await account('/classrooms')).body.classrooms[0].name, '七年级一班');
  assert.equal((await account('/classrooms')).body.classrooms[0].deviceId,binding.id);
  assert.equal((await account('/logout', {})).status, 200);
  assert.equal((await account('/me')).status, 401);
});
