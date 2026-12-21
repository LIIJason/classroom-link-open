import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { _electron } from 'playwright';
import { bindStudent, setup, createClassroomInvitation, joinClassroom, seedMediaConsent } from './helpers.js';

test('解绑后在重试前退出，重启清理原设备的待播语音与收件记录',{
  skip:process.platform!=='win32'||process.env.RUN_STUDENT_TEST!=='1',timeout:30000,
},async t=>{
  const profile=resolve('.data/qa','unbound-restart-'+randomUUID());
  const voice=resolve(profile,'voice'),id=randomUUID();
  await mkdir(voice,{recursive:true});
  await writeFile(resolve(profile,'settings.json'),JSON.stringify({encryptedToken:null,serverUrl:'http://127.0.0.1:1'}));
  await writeFile(resolve(voice,id+'.audio'),'test');
  await writeFile(resolve(profile,'inbox.json'),JSON.stringify({
    deviceId:randomUUID(),entries:[{id,kind:'voice',status:'received',needsAck:true}],
  }));
  const env={...process.env,CLASSROOM_SERVER:'http://127.0.0.1:1'};
  delete env.ELECTRON_RUN_AS_NODE;
  const app=await _electron.launch({args:[resolve('.'),`--classroom-data=${profile}`,'--background'],env});
  t.after(()=>app.close());
  t.diagnostic('隔离学生端 PID '+app.process().pid);
  await app.firstWindow();
  assert.deepEqual(JSON.parse(readFileSync(resolve(profile,'inbox.json'),'utf8')),{entries:[]});
  assert.deepEqual(readdirSync(voice),[]);
});

test('实际学生端由班主任验证后解除本机绑定，账号和班级保留', {
  skip:process.platform!=='win32'||process.env.RUN_STUDENT_TEST!=='1',timeout:90_000,
},async t=>{
  const {teacher,origin,pairDevice}=await setup(t);
  const owner=await teacher('unbind-owner'), other=await teacher('unbind-other');
  const profile=resolve('.data/qa','unbind-'+randomUUID());
  await seedMediaConsent(profile,{camera:false});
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
  await control.evaluate(()=>window.student.command('configure',{serverUrl:'http://127.0.0.1:1'}));
  await control.locator('#pairing-start button').click();
  await control.locator('#configure').waitFor();
  await control.locator('[name=serverUrl]').fill(origin);
  await control.locator('#configure button').click();
  await control.getByText('平台地址已保存，可以生成绑定二维码').waitFor();
  // Simulate startup with a saved pairing and a failed first status check.
  await control.evaluate(()=>window.student.command('pairing-start',{name:'重试测试'}));
  await app.evaluate(()=>{
    const original=globalThis.fetch;
    globalThis.fetch=async(url,...rest)=>{
      if (String(url).endsWith('/device-pairings/status')) {
        globalThis.fetch=original;
        throw new Error('offline');
      }
      return original(url,...rest);
    };
  });
  await control.reload();
  await control.locator('#error').filter({hasText:'offline'}).waitFor({timeout:5000});
  await control.locator('#pairing-panel').waitFor({timeout:8000});
  const {url}=await control.evaluate(()=>window.student.command('pairing-status'));
  const manager=await teacher('rename-owner');
  const {classroomId}=await pairDevice(manager,{name:'原班级'});
  assert.equal((await manager('/device-pairings/scan',{code:new URL(url).hash.slice(6),classroomId,replace:true})).status,200);
  await control.locator('#pairing-confirm').waitFor();
  assert.equal((await manager('/classrooms/'+classroomId+'/manage',{action:'rename',name:'变更后'})).status,200);
  await control.locator('#pairing-confirm').click();
  const rejection=control.getByText('该班级或设备绑定已变化，请取消二维码后重新核对',{exact:true});
  await rejection.waitFor();
  await control.waitForTimeout(3500);
  assert.ok(await rejection.isVisible());
  assert.ok(await control.locator('#pairing-confirm').isHidden());
  await control.locator('#pairing-cancel').click();
  await control.locator('#pairing-start').waitFor();
  const device=await bindStudent(control,owner,'解除绑定测试班');
  const checkLocalConsent=async()=>{
    await control.waitForFunction(async()=> (await window.student.command('media-permissions')).microphone);
    assert.deepEqual(await control.evaluate(()=>window.student.command('media-permissions')),{microphone:true,camera:false});
  };
  await checkLocalConsent();
  await control.getByRole('heading',{name:'班主任管理'}).waitFor();
  assert.doesNotMatch(await control.locator('main').innerText(),/解除绑定测试班|当前共享|人观看|已连接/);
  assert.ok(await control.getByLabel('班主任邮箱或用户名').isVisible());
  assert.ok(await control.getByRole('button',{name:'生成绑定二维码'}).isHidden());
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
  const overlay=app.windows().find(win=>win.url().endsWith('/student/overlay.html'));
  const route='/classrooms/'+device.classroomId+'/messages';
  await overlay.evaluate(()=>{
    window.players=[];
    window.Audio=class {
      constructor(){window.players.push(this);}
      play(){this.paused=false;}
      pause(){this.paused=true;}
    };
  });
  for(let i=0;i<4;i++) {
    assert.equal((await owner(route,{text:'旧班级通知'+i,clientMessageId:randomUUID()})).status,202);
  }
  await overlay.locator('.bulletin').first().waitFor();
  for(let i=0;i<2;i++) {
    const response=await fetch(origin+'/api'+route+'/voice',{
      method:'POST',headers:{Cookie:owner.cookie,'X-Classroom-Request':'1','X-Message-Id':randomUUID(),'Content-Type':'audio/wav'},
      body:Buffer.from('RIFF0000WAVEfmt '+'0'.repeat(100)),
    });
    assert.equal(response.status,202);
  }
  await overlay.waitForFunction(()=>window.players.length===1);
  const journal=()=>JSON.parse(readFileSync(resolve(profile,'inbox.json'),'utf8'));
  for(let i=0;i<50 && journal().entries.length<6;i++) await new Promise(done=>setTimeout(done,100));
  assert.equal(journal().entries.length,6);
  const blocked=resolve(profile,'inbox.json.tmp');
  assert.equal(readdirSync(resolve(profile,'voice')).length,2);
  await mkdir(blocked);
  control.once('dialog',dialog=>dialog.accept());
  await control.getByRole('button',{name:'确认解除本机绑定'}).click();
  await control.getByRole('button',{name:'生成绑定二维码'}).waitFor();
  assert.ok(await control.getByRole('heading',{name:'班主任管理'}).isHidden());
  assert.equal((await owner('/classrooms')).body.classrooms[0].deviceId,null);
  assert.equal((await other('/classrooms')).body.classrooms[0].id,device.classroomId);
  await overlay.locator('.bulletin').first().waitFor({state:'detached'});
  assert.deepEqual(readdirSync(resolve(profile,'voice')),[]);
  assert.equal(journal().deviceId,device.id);
  await rename(blocked,blocked+'.released');
  for(let i=0;i<100 && journal().entries.length;i++)await new Promise(done=>setTimeout(done,100));
  assert.deepEqual(journal(),{entries:[]});
  const replacement=await bindStudent(control,owner,'新班级');
  await checkLocalConsent();
  assert.equal(journal().deviceId,replacement.id);
  assert.deepEqual(await overlay.evaluate(()=>window.players.map(player=>player.paused)),[true]);
  assert.equal(await overlay.locator('.bulletin').count(),0);
  const nextRoute='/classrooms/'+replacement.classroomId;
  await control.waitForFunction(async()=> (await window.student.command('state')).connected);
  assert.equal((await owner(nextRoute+'/messages',{text:'远程解绑',clientMessageId:randomUUID()})).status,202);
  await overlay.locator('.bulletin').first().waitFor();
  assert.equal((await fetch(origin+'/api'+nextRoute+'/messages/voice',{
    method:'POST',headers:{Cookie:owner.cookie,'X-Classroom-Request':'1','X-Message-Id':randomUUID(),'Content-Type':'audio/wav'},
    body:Buffer.from('RIFF0000WAVEfmt '+'0'.repeat(100)),
  })).status,202);
  await overlay.waitForFunction(()=>window.players.length===2);
  assert.equal((await owner(nextRoute+'/unbind-device',{deviceId:replacement.id})).status,200);
  await overlay.waitForFunction(()=>window.players[1].paused,null,{timeout:1500});
  await overlay.locator('.bulletin').first().waitFor({state:'detached',timeout:1500});
  assert.deepEqual(journal().entries,[]);
});
