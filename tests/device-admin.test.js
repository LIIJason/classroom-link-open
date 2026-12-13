import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';

test('设备管理授权仅接受本班班主任，并限制密码尝试', async (t) => {
  const {teacher,pairDevice,origin}=await setup(t);
  const admin=await teacher('school-admin'),otherAdmin=await teacher('other-admin');
  const device=await pairDevice(admin,{name:'管理授权测试班'});
  async function authorize(username, password = 'teacher-test-password', token = device.token) {
    const response = await fetch(`${origin}/api/devices/admin-authorize`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Classroom-Request': '1', Authorization: `Bearer ${token}` }, body: JSON.stringify({ action:'verify', username, password }) });
    return response.status;
  }
  assert.equal(await authorize('other-admin'), 403);
  assert.equal(await authorize('platform', 'platform-test-password'), 403);
  assert.equal(await authorize('school-admin', 'incorrect-password'), 403);
  assert.equal(await authorize('school-admin'), 200);
  for (let index = 0; index < 3; index++) assert.equal(await authorize('other-admin'), 403);
  assert.equal(await authorize('other-admin'), 429);
  const otherDevice=await pairDevice(otherAdmin,{name:'另一测试班'});
  assert.ok(otherDevice.id);
  assert.equal(await authorize('other-admin','teacher-test-password',otherDevice.token),200);
  const secondDevice=await pairDevice(admin,{name:'第二测试班'});
  for (let index = 0; index < 5; index++) assert.equal(await authorize('school-admin', 'incorrect-password', secondDevice.token), 403);
  assert.equal(await authorize('school-admin'), 429);
});

test('学生端管理仅凭班主任密码取得限定设备的短期授权',async t=>{
  const {teacher,pairDevice,origin}=await setup(t),admin=await teacher('device-owner');
  const devices=[await pairDevice(admin,{name:'一班'}),await pairDevice(admin,{name:'二班'})];
  const authorize=async(index,body)=>{const response=await fetch(origin+'/api/devices/admin-authorize',{method:'POST',headers:{Authorization:`Bearer ${devices[index].token}`,'Content-Type':'application/json','X-Classroom-Request':'1'},body:JSON.stringify(body)});return {status:response.status,body:await response.json()};};
  const password='teacher-test-password',base={action:'verify',username:'device-owner',password};
  const grant=await authorize(0,base);assert.equal(grant.status,200);
  assert.equal((await authorize(0,{action:'exit',authorization:grant.body.authorization})).status,200);
  assert.equal((await authorize(1,{action:'exit',authorization:grant.body.authorization})).status,403);
});
