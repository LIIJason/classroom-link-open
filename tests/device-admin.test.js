import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';

test('学校停用后，本校管理员仍可验证和退出已绑定学生端', async t => {
  const {school,platform,client,origin}=await setup(t);
  const admin=await school('paused-device-admin');
  const other=await school('other-device-admin');
  const schoolId=(await admin('/me')).body.user.schoolId;
  const classroomId=(await admin('/classrooms',{name:'退出测试班'})).body.id;
  const device=(await client()('/devices/apply',{schoolId,classroomId,name:'测试设备'})).body;
  assert.equal((await admin('/devices/approval',{deviceIds:[device.id],replace:false})).status,200);
  async function authorize(body) {
    const response=await fetch(origin+'/api/devices/admin-authorize',{
      method:'POST',headers:{Authorization:`Bearer ${device.token}`,'Content-Type':'application/json','X-Classroom-Request':'1'},
      body:JSON.stringify(body),
    });
    return {status:response.status,body:await response.json()};
  }
  const credentials={username:'paused-device-admin',password:'school-test-password'};
  assert.equal((await platform(`/platform/schools/${schoolId}/manage`,{action:'pause',reason:'本地验证停用后的退出流程'})).status,200);
  const grant=await authorize({...credentials,action:'verify'});
  assert.equal(grant.status,200);
  assert.equal(grant.body.exitOnly,true);
  assert.equal((await authorize({authorization:grant.body.authorization,action:'exit'})).status,200);
  assert.equal((await authorize({authorization:grant.body.authorization,action:'permissions'})).status,403);
  assert.equal((await authorize({...credentials,action:'permissions'})).status,403);
  assert.equal((await authorize({...credentials,username:'other-device-admin',action:'verify'})).status,403);
  assert.equal((await other('/me')).status,200);
});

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

test('注销时的管理员授权只能用于本机解绑，恢复时过期',async t=>{
  const {school,platform,client,origin}=await setup(t);
  const admin=await school('closed-device-admin');
  await school('foreign-closed-admin');
  const schoolId=(await admin('/me')).body.user.schoolId;
  const devices=[];
  for(const name of ['注销一班','注销二班']){
    const classroomId=(await admin('/classrooms',{name})).body.id;
    devices.push((await client()('/devices/apply',{schoolId,classroomId,name:'测试设备'})).body);
  }
  await admin('/devices/approval',{deviceIds:devices.map(device=>device.id),replace:false});
  async function send(index,path,body){
    const response=await fetch(origin+'/api/devices/'+path,{method:body?'POST':'GET',headers:{Authorization:`Bearer ${devices[index].token}`,'Content-Type':'application/json','X-Classroom-Request':'1'},body:body&&JSON.stringify(body)});
    return {status:response.status,body:await response.json()};
  }
  const manage=`/platform/schools/${schoolId}/manage`, reason='测试注销设备解绑授权范围';
  const password='school-test-password';
  const credentials={username:'closed-device-admin',password};
  await platform(manage,{action:'pause',reason});
  assert.equal((await platform(manage,{action:'close',reason,confirmName:'closed-device-admin',adminPassword:'platform-test-password'})).status,200);
  assert.equal((await send(0,'admin-authorize',{action:'verify',...credentials,password:'incorrect-password'})).status,403);
  assert.equal((await send(0,'admin-authorize',{action:'verify',...credentials,username:'foreign-closed-admin'})).status,403);
  assert.equal((await send(0,'admin-authorize',{action:'unbind',...credentials})).status,403);
  const verified=await send(0,'admin-authorize',{action:'verify',...credentials});
  assert.equal(verified.status,200);
  assert.equal(verified.body.unbindOnly,true);
  const authorization=verified.body.authorization;
  for(const action of ['exit','permissions']) assert.equal((await send(0,'admin-authorize',{action,authorization})).status,403);
  assert.equal((await send(0,'heartbeat',{})).status,403);
  assert.equal((await send(0,'update')).status,403);
  assert.equal((await send(1,'admin-authorize',{action:'unbind',authorization})).status,403);
  const otherGrant=(await send(1,'admin-authorize',{action:'verify',...credentials})).body.authorization;
  assert.ok(otherGrant);
  assert.equal((await send(0,'admin-authorize',{action:'unbind',authorization})).status,200);
  assert.equal((await send(0,'me')).body.code,'device-binding-invalid');
  assert.equal((await send(1,'me')).body.device.status,'approved');
  assert.equal((await platform(manage,{action:'restore',reason})).status,200);
  assert.equal((await platform(manage,{action:'resume',reason})).status,200);
  assert.equal((await send(1,'admin-authorize',{action:'permissions',authorization:otherGrant})).status,403);
  assert.equal((await send(0,'me')).status,401);
});
