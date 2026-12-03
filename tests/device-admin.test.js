import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';

test('设备管理授权仅接受本校有效学校管理员，并限制密码尝试', async (t) => {
  const { school, client, origin } = await setup(t);
  const admin = await school('school-admin');
  const otherAdmin = await school('other-admin');
  const classroom = (await admin('/classrooms', { name: '管理授权测试班' })).body;
  const schoolId = (await admin('/me')).body.user.schoolId;
  const device = (await client()('/devices/apply', { schoolId, classroomId: classroom.id, name: '测试设备' })).body;
  async function authorize(username, password = 'school-test-password', token = device.token) {
    const response = await fetch(`${origin}/api/devices/admin-authorize`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Classroom-Request': '1', Authorization: `Bearer ${token}` }, body: JSON.stringify({ username, password }) });
    return response.status;
  }
  assert.equal(await authorize('school-admin'), 403);
  await admin('/devices/approval', { deviceIds: [device.id], replace: false });
  assert.equal(await authorize('other-admin'), 403);
  assert.equal(await authorize('platform', 'platform-test-password'), 403);
  assert.equal(await authorize('school-admin', 'incorrect-password'), 403);
  assert.equal(await authorize('school-admin'), 200);
  for (let index = 0; index < 3; index++) assert.equal(await authorize('other-admin'), 403);
  assert.equal(await authorize('other-admin'), 429);
  const otherClassroom = (await otherAdmin('/classrooms', { name: '另一校测试班' })).body;
  const otherSchoolId = (await otherAdmin('/me')).body.user.schoolId;
  const otherDevice = (await client()('/devices/apply', { schoolId: otherSchoolId, classroomId: otherClassroom.id, name: '测试设备' })).body;
  assert.equal((await otherAdmin('/devices/approval', { deviceIds: [otherDevice.id], replace: false })).status, 200);
  assert.equal(await authorize('other-admin', 'school-test-password', otherDevice.token), 200);
  const secondClassroom = (await admin('/classrooms', { name: '第二测试班' })).body;
  const secondDevice = (await client()('/devices/apply', { schoolId, classroomId: secondClassroom.id, name: '第二台测试设备' })).body;
  assert.equal((await admin('/devices/approval', { deviceIds: [secondDevice.id], replace: false })).status, 200);
  for (let index = 0; index < 5; index++) assert.equal(await authorize('school-admin', 'incorrect-password', secondDevice.token), 403);
  assert.equal(await authorize('school-admin'), 429);
});

test('学生端管理仅凭本校管理员密码取得限定设备的短期授权',async t=>{
  const {school,client,origin}=await setup(t),admin=await school('device-mfa');
  const schoolId=(await admin('/me')).body.user.schoolId,devices=[];
  for(const name of ['一班','二班']){
    const classroom=(await admin('/classrooms',{name})).body;
    const device=(await client()('/devices/apply',{schoolId,classroomId:classroom.id,name:'设备'})).body;
    await admin('/devices/approval',{deviceIds:[device.id],replace:false});devices.push(device);
  }
  const authorize=async(index,body)=>{const response=await fetch(origin+'/api/devices/admin-authorize',{method:'POST',headers:{Authorization:`Bearer ${devices[index].token}`,'Content-Type':'application/json','X-Classroom-Request':'1'},body:JSON.stringify(body)});return {status:response.status,body:await response.json()};};
  const password='school-test-password',base={username:'device-mfa',password};
  const grant=await authorize(0,base);assert.equal(grant.status,200);
  assert.equal((await authorize(0,{authorization:grant.body.authorization})).status,200);
  assert.equal((await authorize(1,{authorization:grant.body.authorization})).status,403);
});
