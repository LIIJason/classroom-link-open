import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {_electron} from 'playwright';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createRequire} from 'node:module';
import {setup} from './helpers.js';

test('学生端启动异常在退出前写入本地诊断文件',{skip:process.platform!=='win32',timeout:20000},async()=>{
  const data=resolve('.data/qa','startup-failure-'+randomUUID());
  await mkdir(data,{recursive:true});
  await writeFile(join(data,'inbox.json'),'not valid JSON');
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
  const electron=createRequire(import.meta.url)('electron');
  await promisify(execFile)(electron,[resolve('.'),`--classroom-data=${data}`,'--background'],{env,windowsHide:true,timeout:12000});
  const result=JSON.parse(await readFile(join(data,'updates','startup.json'),'utf8'));
  assert.equal(result.startup.status,'failed');
  assert.deepEqual(result.lastStartupFailure,result.startup);
  assert.deepEqual(Object.keys(result.startup).sort(),['at','stage','status','version']);
});

test('实际学生端上报版本和诊断，合成休眠恢复后重连，不启动屏幕或硬件采集',{skip:process.platform!=='win32',timeout:45000},async t=>{
  const {school,origin,application}=await setup(t),admin=await school('health-client','健康测试学校');
  let connections=0;application.server.on('upgrade',()=>{connections++;});
  const classroom=(await admin('/classrooms',{name:'测试班'})).body;
  assert.equal((await admin(`/classrooms/${classroom.id}/media-sharing`,{camera:false,microphone:false})).status,200);
  const env={...process.env,CLASSROOM_SERVER:origin};delete env.ELECTRON_RUN_AS_NODE;
  const app=await _electron.launch({args:[resolve('.'),`--classroom-data=${resolve('.data/qa','health-client-'+randomUUID())}`,'--background','--use-fake-device-for-media-stream'],env});t.after(()=>app.close());
  await app.firstWindow();
  let control;
  for(let n=0;n<100;n++){control=app.windows().find(page=>page.url().endsWith('/student/index.html'));if(control)break;await new Promise(r=>setTimeout(r,100));}
  await control.getByLabel('学校完整名称或关键词').fill('健康测试学校');await control.getByRole('button',{name:'搜索学校',exact:true}).click();
  await control.getByLabel('学校',{exact:true}).selectOption({label:'健康测试学校 · 四川省成都市'});await control.getByLabel('班级',{exact:true}).selectOption(classroom.id);
  await control.getByRole('button',{name:'提交接入申请',exact:true}).click();await control.getByText('等待学校管理员批准接入',{exact:true}).waitFor();
  const device=(await admin('/devices')).body.devices[0];await admin('/devices/approval',{deviceIds:[device.id],replace:false});
  async function waitHealthy(){for(let n=0;n<100;n++){const row=(await admin('/diagnostics')).body.devices.find(row=>row.id===device.id);if(row?.online&&row.diagnostics)return row;await new Promise(r=>setTimeout(r,200));}throw new Error('Health report did not arrive');}
  const first=await waitHealthy();assert.equal(first.diagnostics.version,createRequire(import.meta.url)('../package.json').version);assert.equal(first.diagnostics.microphoneAllowed,false);assert.equal(first.diagnostics.cameraAllowed,false);
  assert.deepEqual({status:first.diagnostics.startup?.status,stage:first.diagnostics.startup?.stage},{status:'ready',stage:'ready'});
  await app.evaluate(({powerMonitor})=>powerMonitor.emit('resume'));
  for(let n=0;n<100&&connections<2;n++)await new Promise(r=>setTimeout(r,100));assert.ok(connections>=2);
  const next=await waitHealthy();assert.equal(next.id,device.id);
  const state=await control.evaluate(()=>window.student.command('state'));assert.equal(state.hasBinding,true);
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().endsWith('/student/index.html')).webContents.forcefullyCrashRenderer());
  let restored;
  for(let n=0;n<100;n++){
    await new Promise(r=>setTimeout(r,100));
    restored=await app.evaluate(async({BrowserWindow})=>{
      const window=BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().endsWith('/student/index.html'));
      try{return await window.webContents.executeJavaScript('window.student.command("state")');}catch{return null;}
    });
    if(restored?.hasBinding)break;
  }
  assert.equal(restored?.hasBinding,true);
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().endsWith('/student/overlay.html')).webContents.forcefullyCrashRenderer());
  let overlayRestored=false;
  for(let n=0;n<100;n++){
    await new Promise(r=>setTimeout(r,100));
    overlayRestored=await app.evaluate(async({BrowserWindow})=>{try{return await BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().endsWith('/student/overlay.html')).webContents.executeJavaScript('!!window.student');}catch{return false;}});
    if(overlayRestored)break;
  }
  assert.equal(overlayRestored,true);
});
