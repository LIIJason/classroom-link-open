import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { createContext, runInContext } from 'node:vm';

const require=createRequire(new URL('../student/main.cjs',import.meta.url));
const source=readFileSync(new URL('../student/main.cjs',import.meta.url),'utf8');

function client(files) {
  let socket;
  const app=new EventEmitter();
  app.commandLine={appendSwitch(){}};
  app.requestSingleInstanceLock=()=>false;
  app.quit=()=>{};
  class Socket extends EventEmitter {
    static OPEN=1;
    readyState=1;
    send(){}
    constructor(){super();socket=this;}
    close(){setImmediate(()=>this.emit('close'));}
  }
  const messages=[];
  const contents={destroyed:false,isDestroyed(){return this.destroyed;},send(channel){
    if(this.destroyed)throw new TypeError('Object has been destroyed');
    messages.push(channel);
  }};
  const context=createContext({
    require:name=>name==='electron'?{app}:name==='ws'?Socket:name==='node:fs'&&files?files:require(name),
    process:{argv:[]},Buffer,URL,setTimeout,clearTimeout,clearInterval,setImmediate,contents,
  });
  runInContext(source,context);
  runInContext("settings={serverUrl:'https://classroom.example'}; control={webContents:contents,isDestroyed:()=>false}; controlReady=true; overlay=control; overlayReady=true; watchWindow=control; watchReady=true; connectDevice()",context);
  return {app,contents,socket,messages,context};
}

test('绑定设备启动时收件记录被锁，不覆盖队列，轮询解锁后只恢复一次',async()=>{
  const queued=randomUUID(),interrupted=randomUUID();
  const saved=[],removed=[];
  let locked=true;
  const {app,context,messages}=client({
    readFileSync(file){
      if(basename(file)!=='inbox.json')return Buffer.from('audio');
      if(locked)throw Object.assign(Error('locked'),{code:'EBUSY'});
      return JSON.stringify({deviceId:'bound',entries:[
        {id:interrupted,kind:'voice',status:'playing'},
        {id:queued,kind:'voice',status:'received'},
      ]});
    },
    writeFileSync(_file,data){saved.push(JSON.parse(data));},renameSync(){},
    lstatSync:()=>({isDirectory:()=>true}),
    readdirSync:()=>[queued,interrupted].map(id=>({name:id+'.audio',isFile:()=>true})),
    unlinkSync(file){removed.push(basename(file));},
  });
  app.getPath=()=>'.';
  context.setTimeout=()=>1;
  runInContext(`
    settings.encryptedToken='test';
    connection=null;
    control.hide=()=>{};
    requestApi=async()=>({protocol,device:{id:'bound',status:'approved'}});
    restoreInbox();
  `,context);
  await context.poll();
  const state=context.studentState();
  assert.equal(state.hasBinding,true);
  assert.equal(state.device?.status,'approved','锁定期间仍可打开班主任验证面板');
  assert.equal(state.connected,false);
  context.playNext(); // The control renderer may reload while the journal is locked.
  assert.equal(messages.includes('play-voice'),false);
  assert.deepEqual(saved,[]);
  assert.deepEqual(removed,[]);
  locked=false;
  await context.poll();
  await context.poll();
  assert.deepEqual(removed,[interrupted+'.audio']);
  assert.deepEqual(saved.at(-1).entries.map(e=>e.status),['failed','playing']);
  assert.equal(messages.filter(m=>m==='play-voice').length,1);
});

test('绑定后收件记录重置失败，恢复时只隐藏一次且保留主动打开的管理窗口',async()=>{
  for (const openManagement of [false,true]) {
    let locked=true,hidden=0;
    const {app,context}=client({
      writeFileSync(){},
      renameSync(){if(locked)throw Object.assign(Error('locked'),{code:'EPERM'});},
    });
    app.getPath=()=>'.';
    context.hide=()=>hidden++;
    runInContext(`
      connection=null;
      settings.encryptedToken='test';
      inbox={entries:[]};
      control.hide=hide;
      control.show=control.focus=()=>{};
      requestApi=async()=>({protocol,device:{id:'bound',status:'approved'}});
    `,context);
    await context.poll();
    assert.equal(hidden,0);
    assert.equal(context.studentState().device.status,'approved');
    if(openManagement) context.openManagement();
    locked=false;
    runInContext('nextPollAt=0',context);
    await context.poll();
    assert.equal(runInContext('inbox.deviceId',context),'bound');
    assert.equal(hidden,openManagement?0:1);
    await context.poll();
    assert.equal(hidden,openManagement?0:1);
  }
});

test('未绑定时忽略锁定的旧记录，保留格式损坏的错误诊断',()=>{
  let locked=true;
  const saved=[],removed=[];
  const id=randomUUID();
  const {app,context}=client({
    readFileSync(){
      if(locked)throw Object.assign(Error('locked'),{code:'EACCES'});
      return 'not valid JSON';
    },
    writeFileSync(_file,data){saved.push(JSON.parse(data));},renameSync(){},
    lstatSync:()=>({isDirectory:()=>true}),
    readdirSync:()=>[{name:id+'.audio',isFile:()=>true}],
    unlinkSync(file){removed.push(basename(file));},
  });
  app.getPath=()=>'.';
  context.restoreInbox();
  assert.deepEqual(saved,[{entries:[]}]);
  assert.deepEqual(removed,[id+'.audio']);
  locked=false;
  assert.throws(()=>context.restoreInbox(),{name:'SyntaxError'});
  assert.equal(saved.length,1);
});

test('解绑时收件记录被锁仍清理缓存，换绑后旧重试不能覆盖新记录',()=>{
  const saved=[],removed=[],timers=[];
  let locked=true;
  const {app,context}=client({
    writeFileSync(file,data){
      if(basename(file)==='inbox.json.tmp'){
        if(locked)throw Object.assign(Error('locked'),{code:'EPERM'});
        saved.push(JSON.parse(data));
      }
    },
    renameSync(){},unlinkSync(file){removed.push(basename(file));},
  });
  app.getPath=()=>'.';
  context.setTimeout=(fn,ms)=>{const timer={fn,ms};timers.push(timer);return timer;};
  context.clearTimeout=timer=>{if(timer)timer.cancelled=true;};
  const id=randomUUID();
  context.entries=[{id,kind:'voice',status:'received'}];
  runInContext("inbox={deviceId:'old',entries};clearBinding('unbound')",context);
  assert.deepEqual(removed,[id+'.audio']);
  assert.equal(timers[0].ms,5000);
  timers[0].fn();
  assert.equal(timers.length,2);
  locked=false;
  runInContext("inbox=resetInbox(inbox,'new')",context);
  assert.ok(timers[1].cancelled);
  timers[1].fn();
  assert.deepEqual(saved,[{deviceId:'new',entries:[]}]);
});

test('重启后采用服务端已保存的最终回执，迟到的接收确认不能覆盖播放结果',()=>{
  let saved;
  const {app,context,socket}=client({
    writeFileSync(_file,data){saved=JSON.parse(data);},renameSync(){},
  });
  app.getPath=()=>'.';
  const entries=context.entries=['failed','played','playing','received'].map(status=>({
    id:randomUUID(),kind:'voice',status,needsAck:true,receivedAt:Date.now(),
  }));
  runInContext('inbox={entries}',context);
  const confirm=(index,status)=>socket.emit('message',JSON.stringify({
    type:'ack-saved',messageId:entries[index].id,status,
  }));
  confirm(0,'received');
  confirm(1,'received');
  confirm(2,'played');
  confirm(3,'failed');
  assert.ok(entries.every(entry=>entry.needsAck));
  confirm(0,'played');
  confirm(1,'failed');
  confirm(2,'received');
  confirm(3,'received');
  assert.deepEqual(saved.entries.map(entry=>entry.status),['played','failed','playing','received']);
  assert.ok(saved.entries.every(entry=>!entry.needsAck));
  socket.emit('close',1006);
  const next=runInContext('connectDevice();connection',context);
  const sent=[];
  next.send=raw=>sent.push(raw);
  next.emit('message',JSON.stringify({type:'ready'}));
  assert.deepEqual(sent,[]);
});

test('新语音写入收件记录失败后清理缓存，恢复时不误播',async()=>{
  const removed=[];
  const {app,context}=client({
    writeFileSync(){},
    renameSync(){throw Object.assign(Error('locked'),{code:'EPERM'});},
    unlinkSync(file){removed.push(basename(file));},
  });
  app.getPath=()=>'.';
  runInContext('inbox={entries:[]}',context);
  const id=randomUUID();
  await assert.rejects(context.notification({id,kind:'voice',mime:'audio/wav',audioBase64:'YQ=='}),/locked/);
  assert.deepEqual(removed,[id+'.audio']);
  assert.equal(runInContext('inbox.entries.length',context),0);
});

test('播放前连续写入失败不提前出声，恢复后只播放一次，换绑取消旧日志重试',()=>{
  let writable=false;
  const saved=[],timers=[];
  const {app,context,messages}=client({
    writeFileSync(file,data){
      if(!writable)throw Object.assign(Error('full'),{code:'ENOSPC'});
      saved.push(JSON.parse(data));
    },
    renameSync(){},readFileSync:()=>Buffer.from('audio'),unlinkSync(){},
  });
  app.getPath=()=>'.';
  context.setTimeout=(fn,ms)=>{const timer={fn,ms};timers.push(timer);return timer;};
  context.clearTimeout=timer=>{if(timer)timer.cancelled=true;};
  context.entry={kind:'voice',status:'received',id:randomUUID()};
  runInContext("currentDevice={id:'a'};inbox={deviceId:'a',entries:[entry]};playNext();playNext()",context);
  assert.equal(context.entry.status,'received');
  assert.equal(timers.length,1);
  assert.equal(timers[0].ms,5000);
  timers.shift().fn();
  assert.deepEqual(messages,[]);
  writable=true;
  timers.shift().fn();
  assert.deepEqual(messages,['play-voice']);
  assert.equal(saved.at(-1).entries[0].status,'playing');
  writable=false;
  context.finishVoice(context.entry.id,false);
  assert.equal(context.entry.status,'failed');
  assert.equal(runInContext('activeVoice',context),null);
  const retry=timers.at(-1);
  writable=true;
  runInContext("inbox=resetInbox(inbox,'b')",context);
  assert.ok(retry.cancelled);
  const count=saved.length;
  retry.fn();
  assert.equal(saved.length,count);
  assert.deepEqual(saved.at(-1),{deviceId:'b',entries:[]});
});

test('连续短连接都能首批补发有效回执，过期语音仍保留播放状态',()=>{
  const {context}=client();
  const now=Date.now();
  context.Date={now:()=>now};
  const expired=Array.from({length:50},(_,i)=>({
    id:String(i),kind:'voice',status:i===0?'received':i===1?'playing':'played',
    needsAck:true,receivedAt:now-25*3600000,
  }));
  const valid={id:'recent',kind:'voice',status:'played',needsAck:true,receivedAt:now-2*3600000};
  context.entries=[...expired,valid];
  runInContext('inbox={entries}',context);
  for(let attempt=0;attempt<3;attempt++){
    const socket=runInContext('connectDevice();connection',context);
    const sent=[];
    socket.send=raw=>sent.push(JSON.parse(raw));
    socket.emit('message',JSON.stringify({type:'ready'}));
    socket.emit('close',1006);
    assert.deepEqual(sent,[{type:'ack',messageId:'recent',status:'played'}]);
  }
  assert.deepEqual(runInContext('inbox.entries',context),[...expired,valid]);
  assert.equal(expired[0].status,'received');
  assert.equal(expired[1].status,'playing');
});

test('未收到确认就断线时轮换首批，补发一轮后继续重试，换绑重置进度',()=>{
  const {context}=client();
  const entries=Array.from({length:51},(_,i)=>({id:String(i),needsAck:true,status:'played',receivedAt:Date.now()}));
  context.entries=entries;
  runInContext('inbox={entries}',context);
  function shortConnection(){
    const socket=runInContext('connectDevice();connection',context);
    const sent=[];
    socket.send=raw=>sent.push(JSON.parse(raw).messageId);
    socket.emit('message',JSON.stringify({type:'ready'}));
    socket.emit('close',1006);
    return sent;
  }
  const ids=entries.map(e=>e.id);
  assert.deepEqual(shortConnection(),ids.slice(0,50));
  assert.deepEqual(shortConnection(),[ids[50],...ids.slice(0,49)]);
  assert.ok(entries.every(e=>e.needsAck));
  entries[48].needsAck=false;
  entries[49].receivedAt=0;
  assert.deepEqual(shortConnection(),[ids[50],...ids.slice(0,48)]);
  runInContext('inbox={entries:[...entries]}',context);
  assert.deepEqual(shortConnection(),[...ids.slice(0,48),ids[50]]);
});

test('多次短连接后恢复长连接，轮换补发覆盖整轮且不重复',()=>{
  const {context}=client();
  const entries=Array.from({length:211},(_,i)=>({id:String(i),needsAck:true,status:'played',receivedAt:Date.now()}));
  context.entries=entries;
  runInContext('inbox={entries}',context);
  const ids=entries.map(e=>e.id);
  for(let attempt=0;attempt<5;attempt++){
    const socket=runInContext('connectDevice();connection',context);
    const sent=[],timers=[];
    context.setTimeout=fn=>timers.push(fn);
    socket.send=raw=>sent.push(JSON.parse(raw).messageId);
    socket.emit('message',JSON.stringify({type:'ready'}));
    if(attempt<4){
      assert.deepEqual(sent,ids.slice(attempt*50,attempt*50+50));
    }else{
      while(timers.length)timers.shift()();
      assert.deepEqual(sent,[...ids.slice(200),...ids.slice(0,200)]);
    }
    socket.emit('close',1006);
  }
});

test('重连分批补发超过 200 条回执，跳过已确认记录，切换连接后停止旧任务',()=>{
  const {socket,context}=client();
  const sent=[],timers=[];
  let now=Date.now();
  context.Date={now:()=>now};
  context.setTimeout=(fn,ms)=>timers.push({fn,ms});
  socket.send=raw=>sent.push(JSON.parse(raw));
  const entries=Array.from({length:1001},(_,i)=>({id:String(i),needsAck:true,status:'played',receivedAt:now}));
  for(const entry of entries.slice(0,51))entry.receivedAt=now-24*3600000+4000;
  context.entries=entries;
  runInContext('inbox={entries}',context);
  socket.emit('message',JSON.stringify({type:'ready'}));
  assert.equal(sent.length,50);
  entries[52].needsAck=false;
  entries[53].status='failed';
  while(timers.length){
    const {fn,ms}=timers.shift();
    assert.equal(ms,8000);
    now+=ms;
    fn();
  }
  // The first 50 were sent before expiry. Entry 50 expired while waiting for batch two.
  assert.deepEqual(sent,entries.filter((e,i)=>i!==50 && e.needsAck).map(e=>({type:'ack',messageId:e.id,status:e.status})));
  socket.emit('message',JSON.stringify({type:'ready'}));
  runInContext('connection=null;connectDevice()',context);
  runInContext('connection.send=()=>{throw Error("old receipt")}',context);
  timers.shift().fn();
  assert.equal(timers.length,0);
});

test('语音缓存失败后定时重试，重启清理过期孤立文件，保留排队、播放中及无关文件',()=>{
  const [interrupted,finished,orphan,queued,playing]=Array.from({length:5},()=>randomUUID());
  const names=new Set([interrupted,finished,orphan,queued,playing].map(id=>id+'.audio'));
  names.add('notes.audio');
  let locked=true;
  const files={
    lstatSync:()=>({isDirectory:()=>true}),
    readdirSync:()=>Array.from(names,name=>({name,isFile:()=>true})),
    unlinkSync(file){
      if(locked)throw Object.assign(Error('locked'),{code:'EBUSY'});
      names.delete(basename(file));
    },
  };
  const {app,context}=client(files);
  app.getPath=()=>'.';
  const timers=[];
  context.setTimeout=(fn,ms)=>timers.push({fn,ms});
  context.entries=[{id:queued,kind:'voice',status:'received'},{id:playing,kind:'voice',status:'playing'}];
  runInContext('inbox={entries}',context);
  context.removeVoiceCache(interrupted);
  context.removeVoiceCache(finished);
  assert.equal(timers.length,1);
  assert.equal(timers[0].ms,60000);
  locked=false;
  timers.shift().fn();
  assert.deepEqual([...names],[queued+'.audio',playing+'.audio','notes.audio']);
  assert.equal(timers.length,0);
  names.add(orphan+'.audio');
  const restarted=client(files);
  restarted.app.getPath=app.getPath;
  restarted.context.entries=context.entries;
  runInContext('inbox={entries};cleanVoiceCache()',restarted.context);
  assert.deepEqual([...names],[queued+'.audio',playing+'.audio','notes.audio']);
});

test('策略就绪后只采用本机部署授权，诊断忽略旧班级关值并保留本机撤回',async()=>{
  const {context,socket}=client();
  const reports=context.reports=[];
  runInContext(`
    settings={encryptedToken:'bound',allowCamera:true,allowMicrophone:true};
    diagnostics=createDiagnostics('0.4.0',diagnosticPermissions);
    requestApi=async(_,snapshot)=>{reports.push(snapshot);return {ok:true};};
    reportDiagnostics('bound');
  `,context);
  assert.equal(runInContext('mediaPermissions().camera || mediaPermissions().microphone',context),false);
  assert.equal(reports[0].cameraAllowed,null);
  assert.equal(reports[0].microphoneAllowed,null);
  socket.emit('message',JSON.stringify({type:'ready',mediaSharing:{camera:true,microphone:false}}));
  runInContext("reportDiagnostics('bound')",context);
  assert.equal(reports.length,1);
  runInContext("lastReport-=6000;reportDiagnostics('bound')",context);
  assert.equal(reports[1].cameraAllowed,true);
  assert.equal(reports[1].microphoneAllowed,true);
  runInContext('settings={encryptedToken:"bound",allowMicrophone:false}',context);
  assert.equal(runInContext('JSON.stringify(mediaPermissions())',context),'{"microphone":false,"camera":false}');
  await new Promise(resolve=>setImmediate(resolve));
  runInContext("lastReport-=6000;reportDiagnostics('bound')",context);
  assert.equal(reports.length,2);
});

test('旧平台只有明确的替换原因才算解绑，断网和通用权限错误保留绑定',()=>{
  for (const [code,reason,expected] of [[1006,'',false],[4003,'访问权限已失效',false],[4003,'设备绑定已替换',true]]) {
    const {socket,context}=client();
    runInContext('let revoked=false; clearBinding=()=>{revoked=true;}',context);
    socket.emit('close',code,Buffer.from(reason));
    assert.equal(runInContext('revoked',context),expected);
  }
});

test('WebSocket关闭回调在网页已销毁后不会抛出 Object has been destroyed',()=>{
  const {contents,socket,messages}=client();
  contents.destroyed=true;
  assert.doesNotThrow(()=>socket.emit('close'));
  assert.deepEqual(messages,[]);
});

test('自动更新退出时延迟的断线回调不访问已销毁网页，普通断线仍通知网页',async()=>{
  const ordinary=client();
  ordinary.socket.emit('close');
  assert.ok(ordinary.messages.includes('connection-lost'));
  const exiting=client();
  exiting.app.emit('before-quit');
  exiting.contents.destroyed=true;
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(exiting.messages,[]);
});
