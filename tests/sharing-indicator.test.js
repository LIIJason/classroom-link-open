import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {_electron} from 'playwright';
import {once} from 'node:events';
import WebSocket from 'ws';
import {bindStudent,setup} from './helpers.js';

test('同一托盘图标显示共享状态、详情及管理员入口，结束后恢复',{skip:process.platform!=='win32',timeout:20000},async t=>{
  const {origin,teacher}=await setup(t);
  const owner=await teacher('tray-test');
  const env={...process.env,CLASSROOM_SERVER:origin};delete env.ELECTRON_RUN_AS_NODE;
  const profile=resolve(process.env.CLASSROOM_TEST_PROFILE_ROOT ?? '.data/qa','sharing-tray-'+randomUUID());
  const app=await _electron.launch({args:[resolve('.'),'--background',`--classroom-data=${profile}`],env});
  t.after(()=>app.close());
  t.diagnostic('隔离学生端 PID '+app.process().pid);
  await app.firstWindow();
  let control;
  for(let i=0;i<60&&!control;i++){
    control=app.windows().find(window=>window.url().endsWith('/student/index.html'));
    if(!control)await new Promise(r=>setTimeout(r,50));
  }
  assert.ok(control,'学生端控制窗口未加载');
  await control.waitForFunction(()=>location.pathname.endsWith('/student/index.html')&&!!window.student);
  const watch=app.windows().find(window=>window.url().endsWith('/student/watch.html'));
  const {classroomId}=await bindStudent(control,owner,'托盘测试班');
  await control.waitForFunction(async()=>(await window.student.command('state')).connected);
  await app.evaluate(({ipcMain})=>{
    ipcMain.removeHandler('watch-command');
    ipcMain.handle('watch-command',()=>new Promise(()=>{}));
  });
  await watch.evaluate(()=>{
    window.watchStarted=false;
    window.student.onSignal(message=>{if(message.type==='watch-start')window.watchStarted=true;});
  });
  const viewer=new WebSocket(origin.replace('http:','ws:')+'/socket',{headers:{Cookie:owner.cookie,Origin:origin}});
  t.after(()=>viewer.terminate());
  await once(viewer,'open');
  viewer.send(JSON.stringify({type:'watch',classroomId}));
  await watch.waitForFunction(()=>window.watchStarted);
  await app.evaluate(({Tray})=>{
    globalThis.trayUpdates={images:[],tips:[],menus:[],instances:new Set()};
    for(const [method,record] of [
      ['setImage',image=>trayUpdates.images.push(image.toPNG().toString('base64'))],
      ['setToolTip',value=>trayUpdates.tips.push(value)],
      ['setContextMenu',menu=>trayUpdates.menus.push(menu.items.filter(item=>item.type!=='separator').map(item=>[item.label,item.enabled]))]
    ]){
      const original=Tray.prototype[method];
      Tray.prototype[method]=function(value){trayUpdates.instances.add(this);record(value);return original.call(this,value);};
    }
  });
  const publish=async(state,label)=>{
    await watch.evaluate(state=>window.student.sharingState(state),state);
    for(let i=0;i<40;i++){
      if(await app.evaluate((_electron,label)=>globalThis.trayUpdates.tips.at(-1)?.endsWith(label),label))return;
      await new Promise(r=>setTimeout(r,50));
    }
    assert.fail('托盘提示未更新：'+label);
  };
  await publish({count:2,screen:true,camera:true},'共享中：屏幕、摄像头 · 2 人');
  await publish({count:1,microphone:true},'共享中：麦克风 · 1 人');
  assert.deepEqual(await app.evaluate(()=>globalThis.trayUpdates.menus.at(-1)),[['共享中：麦克风 · 1 人',false],['管理员管理',true]]);
  assert.equal(app.windows().some(w=>w.url().endsWith('/student/sharing.html')),false);
  await publish({count:0},'教室连接学生端 · '+await app.evaluate(({app})=>app.getVersion()));
  const result=await app.evaluate(()=>({images:globalThis.trayUpdates.images,instances:globalThis.trayUpdates.instances.size,menu:globalThis.trayUpdates.menus.at(-1)}));
  assert.equal(result.instances,1);
  assert.equal(result.images.length,2);
  assert.notEqual(result.images[0],result.images[1]);
  assert.deepEqual(result.menu,[['管理员管理',true]]);
});
