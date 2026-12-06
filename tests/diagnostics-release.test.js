import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign,createHash} from 'node:crypto';
import {mkdtemp,writeFile,rm,readFile,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {setup} from './helpers.js';
import {releaseProgress,readyForPilot} from '../server/release-progress.js';
import {sanitizeReport} from '../server/diagnostics.js';
const {verifyRelease}=createRequire(import.meta.url)('../student/release-trust.cjs');
const {downloadRelease,updateWindow,verifyUpdatePlan,createUpdater}=createRequire(import.meta.url)('../student/updater.cjs');
const report={version:'0.4.0',os:'Windows 10',arch:'x64',microphoneAllowed:true,cameraAllowed:false,lastError:'device-busy',cameraCount:2,microphoneCount:1,cpuPercent:12.3,memoryFreeMB:2048,uptimeSeconds:50,updateStatus:'idle'};

test('网络自检只保留状态和检查时间，兼容旧版及无法识别的新状态', () => {
  const checkedAt = Date.now();
  const network = { ipv6: 'default-route-ignored', checkedAt };
  assert.deepEqual(sanitizeReport({...report, network: {...network, ip: '2001:db8::1', routes: ['::/0'], interface: 'Wi-Fi'}}).network, network);
  assert.equal(sanitizeReport(report).network, undefined);
  assert.equal(sanitizeReport({...report, network: {...network, ipv6: 'arbitrary'}}).network, undefined);
});

test('诊断只存白名单、跨校隔离、旧版未知，上报与学校更新策略按权限校验',async t=>{
  const {school,client,platform,origin}=await setup(t);
  const admin=await school('diagnostic-admin','诊断学校'),foreign=await school('diagnostic-other','其他学校');
  const id=(await admin('/me')).body.user.schoolId,classroom=(await admin('/classrooms',{name:'一班'})).body;
  const device=(await client()('/devices/apply',{schoolId:id,classroomId:classroom.id,name:'一体机'})).body;
  await admin('/devices/approval',{deviceIds:[device.id],replace:false});
  assert.equal((await admin('/diagnostics')).body.devices[0].diagnostics,null);
  const post=body=>fetch(origin+'/api/devices/heartbeat',{method:'POST',headers:{Authorization:`Bearer ${device.token}`,'Content-Type':'application/json','X-Classroom-Request':'1'},body:JSON.stringify(body)});
  assert.equal((await post({...report,cameraCount:100})).status,400);
  const network = {ipv6:'default-route-ignored',checkedAt:Date.now()};
  assert.equal((await post({...report,password:'never-store',cameraNames:['private-camera'],ip:'10.0.0.1',network:{...network,ip:'10.0.0.1'}})).status,200);
  assert.equal((await post(report)).status,429);
  const data=(await admin('/diagnostics')).body.devices[0];assert.equal(data.diagnostics.version,'0.4.0');
  assert.deepEqual(data.diagnostics.network,network);
  assert.equal(JSON.stringify(data).includes('never-store'),false);assert.equal(JSON.stringify(data).includes('private-camera'),false);
  assert.equal((await foreign('/diagnostics')).body.devices.length,0);
  assert.equal((await foreign(`/diagnostics/${device.id}/export`)).status,404);
  assert.equal((await platform('/diagnostics')).body.devices.length,1);
  const exported=await admin(`/diagnostics/${device.id}/export`);
  assert.equal(exported.status,200);
  assert.deepEqual(exported.body.diagnostics.network,network);
  assert.equal((await platform('/school/update-settings',{automatic:true,startHour:20,endHour:6})).status,403);
  assert.equal((await admin('/school/update-settings')).body.automatic,0);
  assert.equal((await admin('/school/update-settings',{automatic:true,startHour:20,endHour:6})).status,200);
  assert.equal((await admin('/school/update-settings',{automatic:true,startHour:8,endHour:8})).status,400);
  const endpoint=`/platform/schools/${id}/manage`;
  assert.equal((await platform(endpoint,{action:'pause',reason:'验证诊断中的学校分类'})).status,200);
  const paused=(await platform('/diagnostics')).body;
  assert.equal(paused.schools.find(s=>s.id===id).lifecycle,'paused');
  assert.equal(paused.devices.some(d=>d.id===device.id),true);
  assert.equal((await platform(endpoint,{action:'close',reason:'验证诊断中的历史学校',confirmName:'诊断学校',adminPassword:'platform-test-password',verified:true})).status,200);
  const closed=(await platform('/diagnostics')).body;
  assert.equal(closed.schools.some(s=>s.id===id),false);
  assert.equal(closed.devices.some(d=>d.id===device.id),false);
});

test('更新助手启动即退出时，已缓存安装包的学生端再次打开也不能闪退',{skip:process.platform!=='win32'},async t=>{
  const directory=await mkdtemp(join(tmpdir(),'classroom-handoff-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const cache=join(directory,'updates');await mkdir(cache);
  const keys=generateKeyPairSync('ed25519'),publicKey=keys.publicKey.export({type:'spki',format:'der'}).toString('base64');
  const current=await fixture(cache,'0.4.8',keys),next=await fixture(cache,'0.4.9',keys);
  const hour=new Date(Date.now()+8*3600000).getUTCHours();
  const policy={target:next.envelope,current:current.envelope,settings:{automatic:1,startHour:hour,endHour:(hour+2)%24}};
  const require=createRequire(import.meta.url),child=require('node:child_process');
  const realSpawn=child.spawn,id=require.resolve('../student/updater.cjs'),original=require.cache[id];
  let quits=0,attempts=0;
  // Use a real child that exits before reading its configuration. Never launch an installer.
  const mock=t.mock.method(child,'spawn',()=>{attempts++;return realSpawn(process.execPath,['-e','process.exit(1)'],{windowsHide:true,stdio:'ignore'});});
  let factory;
  try{delete require.cache[id];factory=require(id).createUpdater;}
  finally{require.cache[id]=original;mock.mock.restore();}
  const boot=()=>factory({app:{isPackaged:true,getVersion:()=> '0.4.8',quit:()=>quits++},origin:()=> 'https://invalid.example',userData:directory,request:async()=>policy,busy:()=>false,report:()=>{},publicKey}).check();
  const first=await boot();await boot();
  assert.equal(quits,0,'failed helper repeatedly closed the student');
  assert.equal(first.error,'installer');assert.equal(attempts,1);
});

test('超时从请求安装计时，迟到、离线和重新启动的报告与恢复旧版分开',()=>{
  const v='0.4.11',release={version:v,pilotFromVersion:'0.4.10'},now=1e7;
  const device={eligible:1,offeredAt:1,downloadedAt:100};
  const old={...report,version:'0.4.10',uptimeSeconds:300,receivedAt:now-620000,updateStatus:'downloading',updateVersion:v,startup:{status:'ready',version:'0.4.10'}};
  assert.equal(readyForPilot(release,old),true);
  for(const change of [{version:'0.4.8'},{stale:true},{uptimeSeconds:299},{startup:null}])assert.equal(readyForPilot(release,{...old,...change}),false);
  const check=(r=old,online=true)=>releaseProgress(release,device,r,online,now).status;
  assert.equal(check(),'ready');
  device.installingAt=now-599999;assert.equal(check(),'installing');
  device.installingAt--;assert.equal(check(old,false),'unconfirmed');
  const fresh={...old,receivedAt:now,version:v,startup:{status:'ready',version:v}};
  assert.equal(check(fresh),'updated');assert.equal(check(fresh,false),'reported');
  assert.equal(check({...fresh,stale:true}),'reported');
  assert.equal(check({...old,receivedAt:now,updateResult:{version:v,status:'rolled-back'}}),'rolled-back');
  device.confirmedAt=now-2000;assert.equal(check({...fresh,uptimeSeconds:2}),'confirming');
});

test('试点仅单台、仅稳定的指定旧版，下载与安装按设备确认并记录原授权',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'classroom-pilot-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const keys=generateKeyPairSync('ed25519'),publicKey=keys.publicKey.export({type:'spki',format:'der'}).toString('base64');
  const base='0.4.10',v='0.4.11';
  await fixture(directory,base,keys);await fixture(directory,v,keys,false,{pilotFromVersion:base});
  const {platform,school,client,origin}=await setup(t,{releaseDirectory:directory,releasePublicKey:publicKey});
  const admin=await school('pilot-school'),schoolId=(await admin('/me')).body.user.schoolId;
  const classroom=(await admin('/classrooms',{name:'试点班'})).body;
  const device=(await client()('/devices/apply',{schoolId,classroomId:classroom.id,name:'测试'})).body;
  await admin('/devices/approval',{deviceIds:[device.id],replace:false});
  const route='/platform/releases/'+v,policy=async version=>(await fetch(origin+'/api/devices/update?version='+version,{headers:{Authorization:'Bearer '+device.token}})).json();
  const post=(name,body)=>fetch(origin+'/api/devices/'+name,{method:'POST',headers:{Authorization:'Bearer '+device.token,'Content-Type':'application/json','X-Classroom-Request':'1'},body:JSON.stringify(body)});
  const progress=async()=>(await platform(route+'/progress')).body.devices[0];
  assert.deepEqual((await client()('/releases')).body.releases.map(r=>r.version),[base]);
  assert.equal((await platform(route+'/rollout',{enabled:true,percentage:100})).status,400);
  assert.equal((await platform(route+'/rollout',{enabled:true,percentage:0,deviceIds:[device.id]})).status,200);
  assert.equal((await policy(base)).target,null);
  assert.equal((await post('update-downloaded',{version:v})).status,409);
  assert.equal((await progress()).status,'pilot-wait');
  const hour=new Date(Date.now()+8*3600000).getUTCHours();
  await admin('/school/update-settings',{automatic:true,startHour:hour,endHour:(hour+2)%24});
  const ready=version=>({...report,version,uptimeSeconds:300,startup:{status:'ready',stage:'ready',version,at:Date.now()}});
  assert.equal((await post('heartbeat',ready(base))).status,200);
  assert.equal((await policy('0.4.8')).target,null);
  assert.equal(verifyRelease((await policy(base)).target,publicKey).version,v);
  assert.equal((await post('update-downloaded',{version:v})).status,200);
  assert.equal((await progress()).status,'ready');
  assert.equal((await post('update-installing',{version:v})).status,200);
  const row=await progress();
  assert.ok(row.installingAt>=row.downloadedAt);assert.equal(row.status,'installing');
  await new Promise(resolve=>setTimeout(resolve,5100));
  assert.equal((await post('heartbeat',ready(v))).status,200);
  const final=await progress();
  assert.ok(final.confirmedAt>=row.installingAt);assert.equal(final.permissionsMatch,true);
  assert.equal(final.status,'reported'); // No WebSocket in this test.
});

async function fixture(directory,version,keys,verified=false,extra={}){
  const bytes=Buffer.alloc(2048,1);bytes.write('MZ');
  const release={version,filename:`ClassroomStudent-Setup-${version}-x64.exe`,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),platform:'win32',arch:'x64',publishedAt:Date.now(),notes:'测试发布',publisher:{verified,thumbprint:verified?'A'.repeat(40):null,subject:verified?'Test Publisher':null}};
  Object.assign(release,extra);
  const payload=JSON.stringify(release),envelope={payload,signature:sign(null,Buffer.from(payload),keys.privateKey).toString('base64')};
  await writeFile(join(directory,release.filename),bytes);await writeFile(join(directory,version+'.json'),JSON.stringify(envelope));
  return {release,envelope,bytes};
}
test('发布清单签名拒绝篡改，下载验证同源/大小/SHA，未签名禁止自动发布，分批策略鉴权',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'classroom-releases-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const keys=generateKeyPairSync('ed25519'),publicKey=keys.publicKey.export({type:'spki',format:'der'}).toString('base64');
  const current=await fixture(directory,'0.4.0',keys),next=await fixture(directory,'0.4.1',keys,true);
  assert.equal(verifyRelease(current.envelope,publicKey).version,'0.4.0');
  assert.throws(()=>verifyRelease({...current.envelope,payload:current.envelope.payload.replace('0.4.0','9.9.9')},publicKey));
  const {platform,school,client,origin}=await setup(t,{releaseDirectory:directory,releasePublicKey:publicKey});
  const list=(await client()('/releases')).body.releases;assert.equal(list.length,2);
  assert.equal((await platform('/platform/releases/0.4.0/rollout',{enabled:true,percentage:100})).status,409);
  assert.equal((await platform('/platform/releases/0.4.1/rollout',{enabled:true,percentage:100})).status,200);
  const admin=await school('release-admin','发布学校'),id=(await admin('/me')).body.user.schoolId;
  assert.equal((await admin('/platform/releases/0.4.1/rollout',{enabled:true,percentage:100})).status,403);
  const classroom=(await admin('/classrooms',{name:'一班'})).body,device=(await client()('/devices/apply',{schoolId:id,classroomId:classroom.id,name:'设备'})).body;
  await admin('/devices/approval',{deviceIds:[device.id],replace:false});
  const policy=await (await fetch(origin+'/api/devices/update?version=0.4.0',{headers:{Authorization:`Bearer ${device.token}`}})).json();
  assert.equal(JSON.parse(policy.target.payload).version,'0.4.1');assert.equal(JSON.parse(policy.current.payload).version,'0.4.0');assert.equal(policy.settings.automatic,0);
  const cache=join(directory,'cache');const downloaded=await downloadRelease(origin,next.envelope,cache,{publicKey,allowLocal:true});assert.deepEqual(await readFile(downloaded),next.bytes);
  await assert.rejects(downloadRelease('http://example.test',next.envelope,cache,{publicKey}),/network/);
  await assert.rejects(downloadRelease(origin,{...next.envelope,signature:'AAAA'},cache,{publicKey,allowLocal:true}));
  await rm(downloaded);
  await assert.rejects(downloadRelease(origin,next.envelope,cache,{publicKey,allowLocal:true,fetch:async()=>new Response(Buffer.alloc(2048,2))}),/hash/);
  await platform('/platform/releases/0.4.1/rollout',{enabled:false,percentage:0});
  const paused=await (await fetch(origin+'/api/devices/update?version=0.4.0',{headers:{Authorization:`Bearer ${device.token}`}})).json();assert.equal(paused.target,null);
});

test('更新时段按北京时间跨午夜计算',()=>{
  const settings={startHour:20,endHour:6};
  assert.equal(updateWindow(settings,Date.parse('2026-12-01T13:00:00Z')),true);
  assert.equal(updateWindow(settings,Date.parse('2026-12-01T19:00:00Z')),true);
  assert.equal(updateWindow(settings,Date.parse('2026-12-01T04:00:00Z')),false);
});

test('无Windows证书的发布清单授权更新，旧客户端隔离、回退包和暂停仍受保护',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'classroom-manifest-updates-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const keys=generateKeyPairSync('ed25519'),publicKey=keys.publicKey.export({type:'spki',format:'der'}).toString('base64');
  const current=await fixture(directory,'0.4.2',keys),next=await fixture(directory,'0.4.3',keys);
  const {platform,school,client,origin}=await setup(t,{releaseDirectory:directory,releasePublicKey:publicKey});
  const admin=await school('manifest-admin'),id=(await admin('/me')).body.user.schoolId;
  const classroom=(await admin('/classrooms',{name:'无证书更新测试班'})).body;
  const device=(await client()('/devices/apply',{schoolId:id,classroomId:classroom.id,name:'测试设备'})).body;
  await admin('/devices/approval',{deviceIds:[device.id],replace:false});
  const policy=async version=>(await fetch(origin+'/api/devices/update?version='+version,{headers:{Authorization:'Bearer '+device.token}})).json();
  assert.equal((await platform('/platform/releases/0.4.3/rollout',{enabled:true,percentage:0})).status,200);
  assert.equal((await policy('0.4.2')).target,null);
  await platform('/platform/releases/0.4.3/rollout',{enabled:true,percentage:100});
  const offered=await policy('0.4.2');assert.equal(verifyRelease(offered.target,publicKey).version,'0.4.3');
  assert.equal((await policy('0.4.1')).target,null);assert.equal((await policy('garbage')).target,null);assert.equal((await policy('0.4.3')).target,null);
  const plan=verifyUpdatePlan(offered,'0.4.2',publicKey);assert.equal(plan.nextThumbprint,null);assert.equal(plan.oldThumbprint,null);
  assert.throws(()=>verifyUpdatePlan({...offered,target:{...next.envelope,signature:'AAAA'}},'0.4.2',publicKey),/signature/);
  assert.throws(()=>verifyUpdatePlan({...offered,current:next.envelope},'0.4.2',publicKey),/rollback/);
  assert.throws(()=>verifyUpdatePlan({...offered,target:current.envelope},'0.4.2',publicKey),/rollback/);
  await platform('/platform/releases/0.4.3/rollout',{enabled:false,percentage:100});assert.equal((await policy('0.4.2')).target,null);
  await admin('/school/update-settings',{automatic:false,startHour:20,endHour:6});assert.equal((await policy('0.4.2')).settings.automatic,0);
});

test('客户端无证书更新仍等待学校授权、空闲和时段，拒绝篡改与缺失回退包',{skip:process.platform!=='win32'},async t=>{
  const directory=await mkdtemp(join(tmpdir(),'classroom-update-gates-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const keys=generateKeyPairSync('ed25519'),publicKey=keys.publicKey.export({type:'spki',format:'der'}).toString('base64');
  const current=await fixture(directory,'0.4.2',keys),next=await fixture(directory,'0.4.3',keys);
  const hour=new Date(Date.now()+8*3600000).getUTCHours();
  const settings={automatic:1,startHour:hour,endHour:(hour+1)%24};
  const policy={target:next.envelope,current:current.envelope,settings};
  let busy=true,activePolicy=policy,quits=0;
  const notices=[];
  const updater=createUpdater({app:{isPackaged:true,getVersion:()=> '0.4.2',quit:()=>quits++},origin:()=> 'https://invalid.example',userData:directory,request:async()=>activePolicy,busy:()=>busy,report:()=>{},publicKey,notifyAvailable:version=>notices.push(version)});
  assert.equal((await updater.check(true)).waiting,true);
  assert.deepEqual(notices,[]);
  busy=false;activePolicy={...policy,settings:{...settings,automatic:0}};assert.equal((await updater.check(true)).waiting,true);
  activePolicy={...policy,settings:{...settings,startHour:(hour+1)%24,endHour:(hour+2)%24}};assert.equal((await updater.check(true)).waiting,true);
  activePolicy={...policy,target:{...next.envelope,signature:'AAAA'}};assert.equal((await updater.check(true)).error,'signature');
  activePolicy={...policy,current:null};assert.equal((await updater.check(true)).error,'rollback');
  activePolicy={...policy,target:null};assert.equal((await updater.check(true)).available,false);
  await mkdir(join(directory,'updates'),{recursive:true});await writeFile(join(directory,'updates','result.json'),JSON.stringify({status:'rolled-back',version:'0.4.3',error:'startup'}));
  activePolicy=policy;assert.equal((await updater.check(true)).available,false);assert.equal(quits,0);
  assert.deepEqual(notices,['0.4.3']);
});

test('新安装授权版本不向未手动确认的旧客户端自动推送',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'classroom-agreement-rollout-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const keys=generateKeyPairSync('ed25519'),publicKey=keys.publicKey.export({type:'spki',format:'der'}).toString('base64');
  await fixture(directory,'0.4.4',keys,false,{installationAgreementVersion:1});await fixture(directory,'0.4.5',keys,false,{installationAgreementVersion:1});
  const {platform,school,client,origin}=await setup(t,{releaseDirectory:directory,releasePublicKey:publicKey});const admin=await school('agreement-rollout'),schoolId=(await admin('/me')).body.user.schoolId;
  const classroom=(await admin('/classrooms',{name:'协议更新测试'})).body,device=(await client()('/devices/apply',{schoolId,classroomId:classroom.id,name:'合成设备'})).body;await admin('/devices/approval',{deviceIds:[device.id],replace:false});
  await platform('/platform/releases/0.4.5/rollout',{enabled:true,percentage:100});
  const policy=async version=>(await fetch(origin+'/api/devices/update?version='+version,{headers:{Authorization:'Bearer '+device.token}})).json();
  assert.equal((await policy('0.4.3')).target,null);assert.equal(verifyRelease((await policy('0.4.4')).target,publicKey).version,'0.4.5');
  const otherClass=(await admin('/classrooms',{name:'未入选班'})).body;
  const other=(await client()('/devices/apply',{schoolId,classroomId:otherClass.id,name:'未入选设备'})).body;
  await admin('/devices/approval',{deviceIds:[other.id],replace:false});
  const save=(deviceIds)=>platform('/platform/releases/0.4.5/rollout',{enabled:true,percentage:100,deviceIds});
  assert.equal((await save([])).status,400);
  assert.equal((await save([device.id])).status,200);
  assert.equal(verifyRelease((await policy('0.4.4')).target,publicKey).version,'0.4.5');
  const unselected=await fetch(origin+'/api/devices/update?version=0.4.4',{headers:{Authorization:'Bearer '+other.token}});
  assert.equal((await unselected.json()).target,null);
  const progress=()=>platform('/platform/releases/0.4.5/progress');
  assert.equal((await admin('/platform/releases/0.4.5/progress')).status,403);
  assert.equal((await progress()).body.devices[0].status,'offered');
  const hour=new Date(Date.now()+8*3600000).getUTCHours();
  await admin('/school/update-settings',{automatic:true,startHour:hour,endHour:(hour+1)%24});
  const post=(route,body)=>fetch(origin+'/api/devices/'+route,{method:'POST',headers:{Authorization:'Bearer '+device.token,'Content-Type':'application/json','X-Classroom-Request':'1'},body:JSON.stringify(body)});
  assert.equal((await post('update-installing',{version:'0.4.5'})).status,200);
  assert.equal((await progress()).body.devices[0].status,'installing');
  const result={status:'rolled-back',version:'0.4.5',previousVersion:'0.4.4',error:'startup',at:Date.now()};
  assert.equal((await post('heartbeat',{...report,version:'0.4.4',updateResult:{...result,path:'private'},lastStartupFailure:{status:'failed',stage:'windows',version:'0.4.5',at:Date.now(),stack:'private'}})).status,200);
  const diag=(await admin('/diagnostics')).body.devices.find(d=>d.id===device.id).diagnostics;
  assert.deepEqual(diag.updateResult,result);
  assert.equal(diag.lastStartupFailure.stage,'windows');
  assert.equal(JSON.stringify(diag).includes('private'),false);
  assert.equal((await progress()).body.devices[0].status,'rolled-back');
  assert.equal((await platform('/platform/releases/0.4.5/pause',{})).status,200);
  assert.equal((await post('update-installing',{version:'0.4.5'})).status,409);
  assert.equal((await policy('0.4.4')).target,null);
  const paused=(await progress()).body;
  assert.equal(paused.enabled,false);assert.equal(paused.devices[0].selected,true);assert.equal(paused.devices[0].status,'rolled-back');
});
