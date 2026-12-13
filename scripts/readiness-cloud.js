import protocol from '../student/protocol.cjs';
// Owned-platform acceptance. Uses a labelled disposable classroom, no physical media.
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {parseEnv} from 'node:util';
import {createHash,randomUUID,randomBytes} from 'node:crypto';
import {createRequire} from 'node:module';
import {chromium} from 'playwright';
const {verifyRelease}=createRequire(import.meta.url)('../student/release-trust.cjs');
const env=parseEnv(await readFile('.data/deploy/server.env','utf8'));
const fixture=JSON.parse(await readFile('.data/deploy/cloud-fixture.json','utf8'));
const origin='https://'+env.DOMAIN;
const version=process.argv[2]??JSON.parse(await readFile('package.json','utf8')).version;
const expected=verifyRelease(JSON.parse(await readFile('.data/releases/'+version+'.json','utf8')));
const report={at:new Date().toISOString(),scope:'Owned live platform; synthetic diagnostic data, no physical media',checks:[]};
function passed(name){report.checks.push(name);console.log('PASS '+name);}
function client(){
  const api=async(path,body,expected=200,extra={})=>{
    const response=await fetch(origin+'/api'+path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json','X-Classroom-Request':'1',...(api.cookie?{Cookie:api.cookie}:{}),...extra},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(20000)});
    const cookie=response.headers.get('set-cookie');if(cookie)api.cookie=cookie.split(';')[0];
    const data=await response.json();assert.equal(response.status,expected,path+' status');return data;
  };return api;
}
const platform=client(),teacher=client(),anonymous=client();
let classroom,browser;
try{
  await anonymous('/health');
  const releases=(await anonymous('/releases')).releases;
  assert.equal(releases[0].version,version);assert.equal(releases[0].publisher.verified,false);
  assert.equal(releases.some(r=>r.version==='0.4.0'),false);
  const envelope=await anonymous('/releases/'+version+'/manifest'),release=verifyRelease(envelope);
  assert.equal(release.sha256,expected.sha256);passed('public health and signed release manifest');
  await anonymous('/diagnostics',undefined,401);await anonymous('/platform/releases',undefined,401);passed('anonymous access rejected');
  await platform('/login',{username:env.ADMIN_USERNAME,password:env.ADMIN_PASSWORD});
  const {user}=await teacher('/login',{username:fixture.teacherUsername,password:fixture.teacherPassword});
  await platform('/platform/releases');await teacher('/platform/releases',undefined,403);
  await teacher('/diagnostics',undefined,403);
  const liveRelease=(await platform('/platform/releases')).releases.find(r=>r.version===version);assert.ok(liveRelease);
  assert.equal(liveRelease.rollout.enabled,0);
  await platform('/platform/releases/'+version+'/rollout',{enabled:true,percentage:0});
  assert.equal((await platform('/platform/releases')).releases.find(r=>r.version===version).rollout.enabled,1);
  await platform('/platform/releases/'+version+'/rollout',{enabled:false,percentage:0});
  passed('account roles and manifest-authorized release availability');
  const name='新版合成诊断验收 '+randomUUID().slice(0,8);
  const proof=randomBytes(32).toString('base64url'),code=randomBytes(32).toString('base64url');
  await anonymous('/device-pairings/start',{protocol,proof,code,name:'合成诊断设备（无媒体）'});
  await teacher('/device-pairings/scan',{code,name});
  const {classroomId}=await anonymous('/device-pairings/confirm',{proof,teacherId:user.id});
  classroom={id:classroomId,name};
  const policy=(await teacher('/classroom-memberships/'+classroomId)).updateSettings;
  assert.equal(policy.automatic,0);
  const headers={Authorization:'Bearer '+proof};
  const {device}=await anonymous('/devices/me',undefined,200,headers);
  await anonymous('/devices/heartbeat',{version:version,os:'Windows 10',arch:'x64',microphoneAllowed:false,cameraAllowed:false,lastError:'none',cameraCount:0,microphoneCount:0,cpuPercent:5,memoryFreeMB:2048,uptimeSeconds:60,updateStatus:'idle',password:'synthetic-never-store',cameraNames:['synthetic-never-store']},200,headers);
  const diagnostic=(await platform('/diagnostics')).devices.find(d=>d.id===device.id);
  assert.equal(diagnostic.diagnostics.version,version);assert.equal(JSON.stringify(diagnostic).includes('synthetic-never-store'),false);
  await platform('/diagnostics/'+device.id+'/export');
  const update=await anonymous('/devices/update?version='+version,undefined,200,headers);
  assert.equal(update.target,null);assert.equal(verifyRelease(update.current).version,version);
  passed('live synthetic heartbeat, export whitelist and update policy');
  browser=await chromium.launch({channel:'msedge',headless:true});
  const context=await browser.newContext(),page=await context.newPage();
  await page.goto(origin+'/downloads.html');await page.getByRole('heading',{name:'版本 '+version,exact:true}).waitFor();
  for(const [api,route] of [[platform,'releases'],[platform,'diagnostics']]){
    const c=await browser.newContext();await c.addCookies([{name:'classroom_session',value:api.cookie.slice('classroom_session='.length),url:origin,httpOnly:true,secure:true,sameSite:'Strict'}]);
    const p=await c.newPage();await p.goto(origin+'/#'+route);
    if(route==='releases'){await p.getByRole('heading',{name:version,exact:true}).waitFor();assert.equal(await p.locator('[data-release-version="'+version+'"]').getByLabel('启用分批推送',{exact:true}).isDisabled(),false);}
    else{await p.getByRole('heading',{name:'设备诊断',exact:true}).waitFor();await p.getByText('版本 '+version,{exact:false}).first().waitFor();await p.setViewportSize({width:390,height:844});assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);}
    await c.close();
  }
  passed('live download page, administrator pages and mobile diagnostic layout');
  const response=await fetch(origin+'/api/downloads/'+version,{signal:AbortSignal.timeout(240000)});
  assert.equal(response.status,200);assert.equal(response.headers.get('x-content-sha256'),release.sha256);
  const hash=createHash('sha256');let bytes=0;
  for await(const chunk of response.body){bytes+=chunk.length;hash.update(chunk);}
  assert.equal(bytes,release.bytes);assert.equal(hash.digest('hex'),release.sha256);
  passed('full public installer download size and SHA256');report.passed=true;
}finally{
  await browser?.close();
  if(classroom){await teacher('/classrooms/'+classroom.id+'/manage',{action:'delete',confirmName:classroom.name});report.syntheticClassroomDeleted=true;}
  for(const api of [platform,teacher])if(api.cookie)await api('/logout',{}).catch(()=>{});
  await writeFile('.data/qa/readiness-cloud-'+version+'.json',JSON.stringify(report,null,2));
}
