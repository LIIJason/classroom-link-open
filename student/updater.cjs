const {verifyRelease,compareVersions}=require('./release-trust.cjs');
const {createHash,randomUUID}=require('node:crypto');
const fs=require('node:fs/promises');
const {createReadStream}=require('node:fs');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {setTimeout:delay}=require('node:timers/promises');
function isStorageError(error) {
  return ['ENOSPC','EDQUOT','EROFS','EIO','EFBIG'].includes(error.code) ||
    (['EACCES','EPERM','EBUSY','ENOENT','ENOTDIR'].includes(error.code) &&
      ['mkdir','open','write','rename','statfs','unlink','read','close'].includes(error.syscall));
}
async function saveAttempt(config,status,error,installingAt) {
  const {nonce,version,previousVersion,resultPath}=config;
  const result={nonce,status,error,version,previousVersion,at:Date.now()};
  if (installingAt) result.installingAt=installingAt;
  const temp=resultPath+'.'+nonce;
  await fs.writeFile(temp,JSON.stringify(result),{mode:0o600});
  await fs.rename(temp,resultPath);
  return result;
}
async function waitForRunner(helper,config) {
  await new Promise((resolve,reject)=>{helper.once('spawn',resolve);helper.once('error',reject);});
  const deadline=performance.now()+45000;
  while(performance.now()<deadline){
    if(helper.exitCode!==null||helper.signalCode!==null)break;
    try{if(await fs.readFile(config.ready,'utf8')===config.nonce)return;}
    catch(error){if(error.code!=='ENOENT')throw error;}
    await delay(100);
  }
  throw new Error('installer');
}
function updateWindow(settings,now=Date.now()) {
  const hour=new Date(now+8*3600000).getUTCHours();
  return settings.startHour<settings.endHour?hour>=settings.startHour&&hour<settings.endHour:hour>=settings.startHour||hour<settings.endHour;
}
async function fileHash(file){const hash=createHash('sha256');for await(const chunk of createReadStream(file))hash.update(chunk);return hash.digest('hex');}
// The server caps each stream at 1 MiB/s. Budget for 256 KiB/s plus connection time.
function downloadTimeoutMs(bytes) {
  return Math.max(180000,60000+Math.ceil(bytes/(256*1024))*1000);
}
async function downloadRelease(origin,envelope,directory,options={}) {
  const release=verifyRelease(envelope,options.publicKey),base=new URL(origin);
  if(base.protocol!=='https:'&&!(options.allowLocal&&base.protocol==='http:'&&['127.0.0.1','localhost'].includes(base.hostname)))throw new Error('network');
  await fs.mkdir(directory,{recursive:true});
  const target=path.join(directory,release.filename);
  try {const stored=await fs.stat(target);if(stored.size===release.bytes&&await fileHash(target)===release.sha256)return target;}catch{}
  const space=await fs.statfs(directory);if(space.bavail*space.bsize<release.bytes*3+500*1024**2)throw new Error('disk');
  const partial=target+'.pending';
  const controller=new AbortController();
  const abort=()=>controller.abort();
  const deadline=setTimeout(abort,downloadTimeoutMs(release.bytes));
  const idleMs=45000;
  let idle=setTimeout(abort,idleMs);
  try {
    const response=await (options.fetch??fetch)(new URL(`/api/downloads/${release.version}`,base),{redirect:'error',signal:controller.signal});
    if(!response.ok||!response.body)throw new Error('network');
    const length=response.headers.get('content-length');if(length&&Number(length)!==release.bytes)throw new Error('hash');
    const handle=await fs.open(partial,'w',0o600),digest=createHash('sha256');let bytes=0;
    try {
      for await(const raw of response.body){
        controller.signal.throwIfAborted();
        if (!raw.length) continue;
        clearTimeout(idle);
        idle=setTimeout(abort,idleMs);
        const chunk=Buffer.from(raw);
        bytes+=chunk.length;
        if(bytes>release.bytes)throw new Error('hash');
        digest.update(chunk);
        await handle.writeFile(chunk);
      }
    } finally {await handle.close();}
    controller.signal.throwIfAborted();
    if(bytes!==release.bytes||digest.digest('hex')!==release.sha256)throw new Error('hash');
    await fs.rename(partial,target);return target;
  }catch(error){
    controller.abort();
    await fs.rm(partial,{force:true});
    throw error;
  }finally{
    clearTimeout(idle);
    clearTimeout(deadline);
  }
}
function verifyUpdatePlan(policy,currentVersion,publicKey){
  let release,previous;
  try{release=verifyRelease(policy.target,publicKey);}catch{throw new Error('signature');}
  if(compareVersions(release.version,currentVersion)<=0)throw new Error('rollback');
  if(release.pilotFromVersion&&release.pilotFromVersion!==currentVersion)throw new Error('unsupported');
  try{previous=verifyRelease(policy.current,publicKey);}catch{throw new Error('rollback');}
  if(previous.version!==currentVersion)throw new Error('rollback');
  return {release,previous,nextThumbprint:release.publisher.verified?release.publisher.thumbprint:null,oldThumbprint:previous.publisher.verified?previous.publisher.thumbprint:null};
}
function createUpdater({app,origin,userData,request,busy,report,publicKey,reportInstalling,reportDownloaded}) {
  let running=false,lastCheck=0,available=null;
  const directory=path.join(userData,'updates'),resultPath=path.join(directory,'result.json');
  let result,acknowledgedAttempt;
  try{result=JSON.parse(require('node:fs').readFileSync(resultPath,'utf8'));}catch{}
  const status=(updateStatus,updateError='none',updateVersion=available?.version??null)=>report({updateStatus,updateError,updateVersion});
  // Keep the on-disk proof until a heartbeat carrying this exact attempt succeeds.
  // After a restart, replaying an already processed heartbeat is safe.
  const needsReconciliation=()=>['requesting','deferred'].includes(result?.status) &&
    result.nonce!==acknowledgedAttempt;
  function acknowledgeHeartbeat(attempt){
    if(!attempt || !needsReconciliation() || attempt.version!==result.version || attempt.attemptId!==result.nonce)return;
    acknowledgedAttempt=result.nonce;
    report({deferredInstall:null});
  }
  const publishResult=()=>{
    if(needsReconciliation()){
      report({deferredInstall:{version:result.version,attemptId:result.nonce,installingAt:result.installingAt}});
      return;
    }
    if(!['updated','rolled-back','failed'].includes(result?.status))return;
    const {status,error,version,previousVersion,at}=result;
    report({updateResult:{status,error,version,previousVersion,at}});
  };
  publishResult();
  if(['updated','rolled-back','failed'].includes(result?.status))status(result.status,result.error??'none');
  async function check(manual=false) {
    if(needsReconciliation())return {waiting:true};
    const interval=result?.status==='installing'?15000:10*60000;
    if(running||!manual&&Date.now()-lastCheck<interval)return;
    running=true;lastCheck=Date.now();
    try {
      try {result=JSON.parse(await fs.readFile(resultPath,'utf8'));}
      catch(error){
        if(error.code!=='ENOENT')throw isStorageError(error)?error:new Error('installer');
      }
      // A restart or rollback may race the helper. Never launch another update
      // while it is working, or retry an interrupted target after a power loss.
      if(result?.status==='installing'){
        if(Date.now()-result.at<10*60000){status('installing','none',result.version);return {waiting:true};}
        result={...result,status:'failed',error:'installer'};
      }
      publishResult();
      if(needsReconciliation())return {waiting:true};
      status('checking');
      const policy=await request(`/devices/update?version=${encodeURIComponent(app.getVersion())}`);
      if(!policy.target){available=null;status('idle');return {available:false};}
      let release;try{release=verifyRelease(policy.target,publicKey);}catch{throw new Error('signature');}
      if(release.version===result?.version&&['failed','rolled-back'].includes(result.status)){status(result.status,result.error??'startup',release.version);return {available:false};}
      if(compareVersions(release.version,app.getVersion())<=0){status(result?.status==='updated'&&result.version===app.getVersion()?'updated':'idle');return {available:false};}
      available=release;status('available');
      if(!app.isPackaged||process.platform!=='win32'){return {available:true,version:release.version,installSupported:false};}
      if(!policy.settings.automatic||!updateWindow(policy.settings)||busy())return {available:true,version:release.version,waiting:true};
      // The pinned offline release key authenticates both installers, including those without Authenticode.
      const {previous,nextThumbprint,oldThumbprint}=verifyUpdatePlan(policy,app.getVersion(),publicKey);
      status('downloading');
      const nextFile=await downloadRelease(origin(),policy.target,directory,{publicKey});
      const oldFile=await downloadRelease(origin(),policy.current,directory,{publicKey});
      status('ready');
      if(reportDownloaded){
        try{await reportDownloaded(release.version);}catch{/* Installation still requires a fresh policy check. */}
      }
      const latestPolicy=await request(`/devices/update?version=${encodeURIComponent(app.getVersion())}`);
      if(latestPolicy.target?.payload!==policy.target.payload||latestPolicy.target?.signature!==policy.target.signature){available=null;status('idle');return {available:false};}
      if(busy()||!latestPolicy.settings.automatic||!updateWindow(latestPolicy.settings)){status('ready','busy');return {available:true,waiting:true};}
      const installSpace=await fs.statfs(directory);if(installSpace.bavail*installSpace.bsize<release.bytes*2+500*1024**2)throw new Error('disk');
      const id=randomUUID(),configPath=path.join(directory,`install-${id}.json`);
      const runnerPath=path.join(directory,`runner-${id}.ps1`);
      await fs.writeFile(runnerPath,await fs.readFile(path.join(__dirname,'update-runner.ps1')),{mode:0o600});
      const installDirectory=path.dirname(process.execPath);
      const config={parentPid:process.pid,installDirectory,executable:process.execPath,nextFile,oldFile,nextHash:release.sha256,oldHash:previous.sha256,nextThumbprint,oldThumbprint,health:path.join(directory,`health-${id}.json`),nonce:id,resultPath,version:release.version,previousVersion:previous.version};
      config.ready=path.join(directory,`ready-${id}`);
      await fs.writeFile(configPath,JSON.stringify(config),{mode:0o600});
      let helper,committed=false;
      try{
        const powershell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
        helper=spawn(powershell,['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',runnerPath,'-Configuration',configPath,'-Launch'],{cwd:directory,stdio:'ignore',windowsHide:true});
        await waitForRunner(helper,config);
        let attempt;
        // Only an 'installing' file authorizes the runner. If the response is
        // lost or the app exits here, reconcile this exact request on heartbeat.
        result=await saveAttempt(config,'requesting','none');
        try{attempt=await reportInstalling(release.version,id);}catch(error){
          publishResult();
          if(error.status===409){status('ready','busy');return {available:true,waiting:true};}
          status('ready','network');return {error:'network'};
        }
        if(busy()||!updateWindow(latestPolicy.settings)){
          // Persist the server attempt so a later heartbeat can undo only this start, even after restart.
          result=await saveAttempt(config,'deferred','busy',attempt?.installingAt);
          publishResult();
          status('ready','busy');
          return {available:true,waiting:true};
        }
        result=await saveAttempt(config,'installing','none');
        if(helper.exitCode!==null||helper.signalCode!==null)throw new Error('installer');
        committed=true;
        status('installing');
        helper.unref();app.quit();
        return {installing:true};
      }catch(error){
        const failure=isStorageError(error)?'disk':'installer';
        try {
          result=await saveAttempt(config,'failed',failure);
        } finally {
          // If both writes failed, the last durable state is still requesting.
          publishResult();
        }
        throw new Error(failure);
      }finally{
        if(!committed){
          helper?.kill();
          for(const file of [config.ready,configPath,runnerPath])await fs.rm(file,{force:true}).catch(()=>{});
        }
      }
    }catch(error){
      const known=['network','signature','hash','disk','busy','installer','startup','rollback','unsupported'];
      const code=isStorageError(error)?'disk':known.includes(error.message)?error.message:'network';
      status('failed',code);
      return {error:code};
    }
    finally{running=false;}
  }
  return {check,acknowledgeHeartbeat,state:()=>({available:available?.version??null})};
}
module.exports={downloadRelease,downloadTimeoutMs,updateWindow,createUpdater,fileHash,verifyUpdatePlan};
