import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { _electron } from 'playwright';
import { bindStudent, setup, createClassroomInvitation, joinClassroom } from './helpers.js';

test('实际学生端由班主任验证后解除本机绑定，账号和班级保留', {
  skip:process.platform!=='win32'||process.env.RUN_STUDENT_TEST!=='1',timeout:60_000,
},async t=>{
  const {teacher,origin}=await setup(t);
  const owner=await teacher('unbind-owner'), other=await teacher('unbind-other');
  const profile=resolve('.data/qa','unbind-'+randomUUID());
  const env={...process.env,CLASSROOM_SERVER:origin};
  delete env.ELECTRON_RUN_AS_NODE;
  const app=await _electron.launch({args:[resolve('.'),`--classroom-data=${profile}`,'--background'],env});
  t.after(()=>app.close());
  t.diagnostic(`学生端 PID ${app.process().pid}，回环服务 ${origin}，独立配置 ${profile}`);
  let control;
  for(let attempt=0;attempt<150&&!control;attempt++){
    control=app.windows().find(window=>window.url().endsWith('/student/index.html'));
    if(!control)await new Promise(done=>setTimeout(done,100));
  }
  assert.ok(control);
  const device=await bindStudent(control,owner,'解除绑定测试班');
  const membership='/classroom-memberships/'+device.classroomId;
  assert.equal((await joinClassroom(other,await createClassroomInvitation(owner,membership))).status,200);
  assert.equal((await owner(membership+'/join-decision',{userId:other.userId,decision:'approved'})).status,200);
  const verify=async username=>{
    await control.getByLabel('班主任邮箱或用户名').fill(username);
    await control.getByLabel('班主任密码').fill('teacher-test-password');
    await control.getByRole('button',{name:'验证班主任身份'}).click();
  };
  await verify('unbind-other');
  await control.getByText(/请使用班主任账号授权/).waitFor();
  await verify('unbind-owner');
  await control.getByRole('button',{name:'确认解除本机绑定'}).waitFor();
  control.once('dialog',dialog=>dialog.accept());
  await control.getByRole('button',{name:'确认解除本机绑定'}).click();
  await control.getByRole('button',{name:'生成绑定二维码'}).waitFor();
  assert.equal((await owner('/classrooms')).body.classrooms[0].deviceId,null);
  assert.equal((await other('/classrooms')).body.classrooms[0].id,device.classroomId);
});
