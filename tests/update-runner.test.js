import protocol from '../student/protocol.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,writeFile,readFile,copyFile,rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {resolve,join,sep} from 'node:path';
import {createHash,randomUUID,generateKeyPairSync,sign} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
const run=promisify(execFile),compiler='C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe';

test('Windows更新助手用隔离模拟安装器验证成功启动和启动失败回退，不操作真实学生端', {skip:process.platform!=='win32'||!existsSync(compiler),timeout:120000},async t=>{
  const base=resolve('.data/qa'),root=join(base,'update-runner-'+randomUUID());assert.ok(root.startsWith(base+sep));
  await mkdir(root,{recursive:true});
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:20,retryDelay:100}));
  async function compile(name,source){const code=join(root,name+'.cs'),exe=join(root,name+'.exe');await writeFile(code,source);await run(compiler,['/nologo','/target:winexe','/out:'+exe,code],{windowsHide:true});return exe;}
  const appSource=(version,ms=7600)=>String.raw`using System;using System.IO;class App{static void Main(string[] args){foreach(var arg in args){if(arg.StartsWith("--update-health=")){var nonce=arg.Substring(16);File.WriteAllText(Path.Combine(Environment.GetEnvironmentVariable("CLASSROOM_TEST_CACHE"),"health-"+nonce+".json"),"{\"nonce\":\""+nonce+"\",\"version\":\"${version}\"}");System.Threading.Thread.Sleep(${ms});}}}}`;
  const oldApp=await compile('old-app',appSource('0.4.0')),newApp=await compile('new-app',appSource('0.4.1'));
  const brokenApp=await compile('broken-app',appSource('0.4.1',1200));
  const installer=await compile('installer','using System;using System.IO;class Installer{static void Main(){var line=Environment.CommandLine;var at=line.IndexOf("/D=");if(at<0)Environment.Exit(1);var target=line.Substring(at+3).Trim();Directory.CreateDirectory(target);File.Copy(Environment.GetCommandLineArgs()[0]+".payload",Path.Combine(target,"ClassroomStudent.exe"),true);}}');
  const hash=async file=>createHash('sha256').update(await readFile(file)).digest('hex');
  const rejectedInstaller=await compile('rejected-installer','class Installer{static int Main(){return 5;}}');
  for(const [scenario,payload,expected] of [['disk',newApp,'requesting'],['locked',newApp,'failed'],['lost',newApp,'requesting'],['defer',newApp,'deferred'],['success',newApp,'updated'],['failure',brokenApp,'rolled-back'],['rejected',newApp,'rolled-back']]){
    const directory=join(root,scenario),cache=join(directory,'updates'),installed=join(directory,'更新 安装目录');
    for(const folder of [cache,installed])await mkdir(folder,{recursive:true});
    const executable=join(installed,'ClassroomStudent.exe');
    await copyFile(oldApp,executable);
    const keys=generateKeyPairSync('ed25519'),publicKey=keys.publicKey.export({type:'spki',format:'der'}).toString('base64');
    async function pack(version,app){
      const filename='ClassroomStudent-Setup-'+version+'-x64.exe',file=join(cache,filename);
      await copyFile(scenario==='rejected'&&version==='0.4.1'?rejectedInstaller:installer,file);await copyFile(app,file+'.payload');
      const payload=JSON.stringify({protocol,version,filename,sha256:await hash(file),bytes:(await readFile(file)).length,platform:'win32',arch:'x64',notes:'test',publishedAt:Date.now(),publisher:{verified:false}});
      return {payload,signature:sign(null,Buffer.from(payload),keys.privateKey).toString('base64')};
    }
    const hour=new Date(Date.now()+8*3600000).getUTCHours();
    const policy={target:await pack('0.4.1',payload),current:await pack('0.4.0',oldApp),settings:{automatic:true,startHour:hour,endHour:(hour+2)%24}};
    const source=[
      'const {createUpdater}=require('+JSON.stringify(resolve('student/updater.cjs'))+');',
      'const {directory,executable,policy,publicKey}='+JSON.stringify({directory,executable,policy,publicKey})+';',
      'process.execPath=executable;',
      'const defer='+JSON.stringify(scenario==='defer')+',lost='+JSON.stringify(scenario==='lost')+';let busy=false,notice,id;',
      'const options={app:{isPackaged:true,getVersion:()=>"0.4.0",quit:()=>process.exit(defer?1:0)},userData:directory,origin:()=>"https://invalid.example",publicKey,report:value=>{if(value.deferredInstall)notice=value.deferredInstall;},reportInstalling:async()=>{busy=defer;return {installingAt:12345};},busy:()=>busy,request:async()=>policy};',
      'if(lost)options.reportInstalling=async(version,attemptId)=>{id=attemptId;throw Error("lost response");};',
      'const disk='+JSON.stringify(scenario==='disk')+',fs=require("node:fs/promises"),rename=fs.rename;let writes=0;',
      'if(disk)options.reportInstalling=async(version,attemptId)=>{',
      ' id=attemptId;fs.rename=async()=>{writes++;throw Object.assign(Error("ENOSPC: no space left on device"),{code:"ENOSPC",syscall:"rename"});};return {installingAt:12345};};',
      'const locked='+JSON.stringify(scenario==='locked')+';',
      'if(locked)options.reportInstalling=async()=>{fs.rename=async()=>{fs.rename=rename;throw Object.assign(Error("EPERM: operation not permitted"),{code:"EPERM",syscall:"rename"});};return {installingAt:12345};};',
      'const updater=createUpdater(options);updater.check().then(async result=>{',
      ' if(locked){if(result.error!=="disk")throw Error("file lock misclassified");return;}',
      ' if(disk){fs.rename=rename;',
      '   if(writes!==2||result.error!=="disk"||notice?.attemptId!==id)throw Error("missing cancellation after write failure");',
      '   if(!(await updater.check(true)).waiting)throw Error("pending cancellation overwritten");',
      '   updater.acknowledgeHeartbeat(notice);policy.target=null;',
      '   if((await updater.check(true)).available!==false)throw Error("update still blocked");return;}',
      ' if(lost){if(!id||result.error!=="network"||notice?.attemptId!==id)throw Error("missing reconciliation");',
      '   const first=notice;notice=null;let second;',
      '   options.reportInstalling=async(version,attemptId)=>{second=attemptId;throw Object.assign(Error("denied"),{status:409});};',
      '   const restarted=createUpdater(options);if(notice?.attemptId!==id)throw Error("lost attempt after restart");',
      '   restarted.acknowledgeHeartbeat({version:first.version,attemptId:"stale"});',
      '   if(!(await restarted.check(true)).waiting||second)throw Error("overwrote pending attempt");',
      '   notice=null;const retry=createUpdater(options);if(notice?.attemptId!==id)throw Error("pending proof overwritten");',
      '   retry.acknowledgeHeartbeat(first);',
      '   if(!(await retry.check()).waiting||!second||second===id||notice.attemptId!==second)throw Error("retry after acknowledgement failed");',
      '   const rejected=second;retry.acknowledgeHeartbeat(first);',
      '   if(!(await retry.check(true)).waiting||second!==rejected)throw Error("late acknowledgement released another attempt");',
      '   return;}',
      ' if(!defer||!result.waiting||notice?.installingAt!==12345)throw Error(JSON.stringify(result));',
      ' options.request=async()=>{throw Error("must wait for heartbeat");};',
      ' notice=null;const restarted=createUpdater(options);if(notice?.version!=="0.4.1")throw Error("missing deferred attempt on restart");',
      ' if(!(await restarted.check(true)).waiting)throw Error("deferred attempt not protected");',
      '});'
    ].join('\n');
    await run(process.execPath,['-e',source],{cwd:installed,env:{...process.env,CLASSROOM_TEST_CACHE:cache},windowsHide:true,timeout:50000});
    let result;
    for(let n=0;n<200;n++){
      result=JSON.parse(await readFile(join(cache,'result.json'),'utf8'));
      if(result.status===expected||result.error==='rollback')break;
      await delay(100);
    }
    assert.equal(result.status,expected,JSON.stringify(result));
    if(scenario==='locked')assert.equal(result.error,'disk');
    if(scenario==='failure')assert.equal(result.error,'startup');
    if(scenario==='rejected'){assert.equal(result.error,'installer');assert.equal(result.installerExit,5);}
    assert.equal(await hash(executable),await hash(expected==='updated'?newApp:oldApp));
  }
});
