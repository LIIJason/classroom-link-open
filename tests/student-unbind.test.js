import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron } from 'playwright';
import { setup } from './helpers.js';

async function waitFor(check) {
  for (let attempt=0; attempt<150; attempt++) {
    const result=await check();
    if (result) return result;
    await delay(100);
  }
  throw new Error('等待实际学生端状态超时');
}

test('实际学生端注销解绑可在断线后重试，普通停用仍可授权退出', {
  skip: process.env.RUN_STUDENT_TEST !== '1', timeout: 90_000,
}, async t=>{
  const {application,school,platform,origin,client}=await setup(t);
  const admin=await school('student-closed-admin','注销学生端验收学校');
  await school('student-foreign-admin','外校学生端验收学校');
  const schoolId=(await admin('/me')).body.user.schoolId;
  const room=(await admin('/classrooms',{name:'注销学生端验收班'})).body;
  const profile=resolve('.data',`student-closed-qa-${randomUUID()}`);
  const env={...process.env,CLASSROOM_SERVER:origin};
  delete env.ELECTRON_RUN_AS_NODE;
  async function launch(){
    const app=await _electron.launch({args:[resolve('.'),`--classroom-data=${profile}`,'--background'],env,timeout:20_000});
    let closed=false;
    app.once('close',()=>{closed=true;});
    t.after(async()=>{if(!closed) await app.close();});
    t.diagnostic(`学生端测试进程 ${await app.evaluate(()=>process.pid)}，回环服务 ${origin}`);
    const control=await waitFor(()=>app.windows().find(window=>window.url().endsWith('/student/index.html')));
    control.setDefaultTimeout(15_000);
    return {app,control};
  }
  const settings=async()=>JSON.parse(await readFile(resolve(profile,'settings.json'),'utf8'));
  const apply=async control=>{
    await control.getByLabel('学校完整名称或关键词').fill('注销学生端验收学校');
    await control.getByRole('button',{name:'搜索学校'}).click();
    await control.getByLabel('学校',{exact:true}).selectOption({label:'注销学生端验收学校 · 四川省成都市'});
    await control.getByLabel('班级',{exact:true}).selectOption({label:room.name});
    await control.getByRole('button',{name:'提交接入申请'}).click();
    await control.getByText('等待学校管理员批准接入',{exact:true}).waitFor();
    return (await admin('/devices')).body.devices.find(device=>device.status==='pending' && device.name==='教室一体机').id;
  };
  const approve=async id=>{
    assert.equal((await admin('/devices/approval',{deviceIds:[id],replace:false})).status,200);
    await waitFor(async ()=>(await admin('/devices')).body.devices.some(device=>device.id===id&&device.online));
  };
  const password='school-test-password';
  const verify=async (control,username='student-closed-admin',secret=password)=>{
    await control.getByLabel('学校管理员邮箱或用户名').fill(username);
    await control.getByLabel('学校管理员密码').fill(secret);
    await control.getByRole('button',{name:'验证管理员身份'}).click();
  };
  let {app,control}=await launch();
  const original=await apply(control);
  await approve(original);
  await verify(control);
  await control.getByRole('button',{name:'授权退出学生端'}).waitFor();
  assert.equal((await admin(`/classrooms/${room.id}/media-sharing`,{microphone:true})).status,200);
  await waitFor(()=>control.evaluate(async()=>(await window.student.command('media-permissions')).microphone));
  assert.equal((await settings()).allowMicrophone,false);
  const oldToken=(await settings()).encryptedToken;
  const pending=(await client()('/devices/apply',{schoolId,classroomId:room.id,name:'保留的待审批设备'})).body;
  const endpoint=`/platform/schools/${schoolId}/manage`,reason='隔离环境验收注销解绑';
  assert.equal((await platform(endpoint,{action:'pause',reason})).status,200);
  await control.locator('#state').getByText(/学校已停用/).waitFor();
  await verify(control);
  const exited=app.waitForEvent('close');
  await control.getByRole('button',{name:'授权退出学生端'}).click();
  await exited;
  assert.equal((await settings()).encryptedToken,oldToken);
  assert.equal((await settings()).allowMicrophone,false);

  ({app,control}=await launch());
  assert.equal((await platform(endpoint,{action:'close',reason,confirmName:'注销学生端验收学校',adminPassword:'platform-test-password'})).status,200);
  await control.getByRole('heading',{name:'解除本机绑定',exact:true}).waitFor();
  for(const [username,secret] of [['student-closed-admin','incorrect-password'],['student-foreign-admin',password]]){
    await verify(control,username,secret);
    await control.getByRole('alert').getByText(/请使用本校学校管理员账号授权/).waitFor();
    assert.equal((await settings()).encryptedToken,oldToken);
  }
  await verify(control);
  const confirm=control.getByRole('button',{name:'确认解除本机绑定',exact:true});
  await confirm.waitFor();
  assert.equal(await control.getByRole('button',{name:'保存媒体权限'}).isVisible(),false);
  assert.equal(await control.getByRole('button',{name:'授权退出学生端'}).isVisible(),false);

  const {server}=application;
  const port=Number(new URL(origin).port);
  const stopped=new Promise(resolve=>server.close(resolve));
  server.closeAllConnections();
  await stopped;
  try {
    await confirm.click();
    await control.getByRole('alert').getByText(/无法确认解绑结果/).waitFor();
    assert.equal((await settings()).encryptedToken,oldToken);
    assert.equal(await control.locator('#setup').isVisible(),false);
  } finally {
    await new Promise((resolve,reject)=>{
      server.once('error',reject);
      server.listen(port,'127.0.0.1',()=>{
        server.off('error',reject);
        resolve();
      });
    });
  }
  await verify(control);
  await confirm.click();
  await control.getByRole('heading',{name:'连接这个教室'}).waitFor();
  assert.equal((await settings()).encryptedToken,null);
  assert.equal((await settings()).allowMicrophone,false);

  assert.equal((await platform(endpoint,{action:'restore',reason})).status,200);
  assert.equal((await platform(endpoint,{action:'resume',reason})).status,200);
  assert.equal((await admin('/login',{username:'student-closed-admin',password})).status,200);
  const devices=(await admin('/devices')).body.devices;
  assert.equal(devices.find(device=>device.id===original).status,'replaced');
  assert.equal(devices.find(device=>device.id===original).online,false);
  assert.equal(devices.find(device=>device.id===pending.id).status,'pending');
  const fresh=await apply(control);
  assert.notEqual(fresh,original);
  await approve(fresh);
  assert.equal((await platform(endpoint,{action:'pause',reason})).status,200);
  assert.equal((await platform(endpoint,{action:'close',reason,confirmName:'注销学生端验收学校',adminPassword:'platform-test-password'})).status,200);
  await control.getByRole('heading',{name:'解除本机绑定',exact:true}).waitFor();
  assert.equal((await platform(endpoint,{action:'unbind',reason,confirmedCounts:{boundDevices:1,pendingApplications:1}})).status,200);
  await control.getByRole('heading',{name:'连接这个教室'}).waitFor();
  assert.equal((await settings()).encryptedToken,null);
});
