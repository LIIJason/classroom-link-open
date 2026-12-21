import {Router} from 'express';
import {readFile,readdir,stat} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {authenticatedDevice} from './devices.js';
import {HttpError,requireRole} from './auth.js';
import {recordAudit} from './platform.js';
import {transaction} from './database.js';
import {reportFor} from './diagnostics.js';
import {readyForPilot,releaseProgress,validAttemptId} from './release-progress.js';

const defaultWindow={startHour:20,endHour:6};

const {verifyRelease,compareVersions,validVersion}=createRequire(import.meta.url)('../student/release-trust.cjs');

export async function releaseList(directory,publicKey){
  if(!directory)return [];
  let names;try{names=await readdir(directory);}catch(e){if(e.code==='ENOENT')return [];throw e;}
  const releases=[];
  for(const name of names.filter(n=>/^\d{1,3}\.\d{1,3}\.\d{1,3}\.json$/.test(n)).slice(0,100)) {
    try {
      const text=await readFile(join(directory,name),'utf8');if(text.length>24000)continue;
      const envelope=JSON.parse(text),release=verifyRelease(envelope,publicKey);
      if(name!==release.version+'.json')continue;
      const file=await stat(join(directory,release.filename));if(!file.isFile()||file.size!==release.bytes)continue;
      releases.push({release,envelope});
    }catch { /* Invalid or incomplete publication is never offered. */ }
  }
  return releases.sort((a,b)=>compareVersions(b.release.version,a.release.version));
}
function matchesRollout(rollout,deviceId){
  if(rollout.device_ids!=null)return JSON.parse(rollout.device_ids).includes(deviceId);
  return createHash('sha256').update(deviceId).digest().readUInt32BE(0)%100<rollout.percentage;
}

export function releasesRoutes(db,options,hub){
  const router=Router(),directory=options.releaseDirectory?resolve(options.releaseDirectory):null;
  const list=()=>releaseList(directory,options.releasePublicKey);
  const findRollout=db.prepare(`SELECT r.enabled,r.percentage,t.device_ids,
    COALESCE(w.start_hour,20) AS startHour,COALESCE(w.end_hour,6) AS endHour
    FROM release_rollouts r LEFT JOIN release_rollout_targets t USING(version)
    LEFT JOIN release_rollout_windows w USING(version) WHERE r.version=?`);
  let downloads=0;const sources=new Set();
  router.get('/releases',async(_request,response)=>response.json({releases:(await list()).map(x=>x.release).filter(r=>!r.pilotFromVersion)}));
  router.get('/downloads/:version',async(request,response)=>{
    if(!validVersion(request.params.version))throw new HttpError(404,'版本不存在');
    const item=(await list()).find(r=>r.release.version===request.params.version);
    if(!item)throw new HttpError(404,'安装包尚未发布');
    if(downloads>=2||sources.has(request.ip)){response.set('Retry-After','60');throw new HttpError(429,'安装包下载繁忙，请一分钟后重试');}
    response.set({'X-Content-SHA256':item.release.sha256,'Cache-Control':'public, max-age=3600','Content-Length':String(item.release.bytes),'Content-Type':'application/octet-stream','Content-Disposition':`attachment; filename="${item.release.filename}"`});
    downloads++;sources.add(request.ip);
    const source=createReadStream(join(directory,item.release.filename),{highWaterMark:64*1024});
    // Two concurrent 1MiB/s streams at most; preserve bandwidth for classroom media.
    const throttle=new Transform({transform(chunk,_encoding,callback){setTimeout(()=>callback(null,chunk),Math.ceil(chunk.length/1024**2*1000));}});
    const closed=()=>{if(!response.writableEnded)source.destroy();};response.on('close',closed);
    try{await pipeline(source,throttle,response);}catch(error){if(!response.destroyed&&!response.headersSent)throw error;}finally{response.off('close',closed);downloads--;sources.delete(request.ip);}
  });
  router.get('/releases/:version/manifest',async(request,response)=>{
    if(!validVersion(request.params.version))throw new HttpError(404,'版本不存在');
    const item=(await list()).find(r=>r.release.version===request.params.version);
    if(!item)throw new HttpError(404,'版本未发布');response.json(item.envelope);
  });
  router.get('/platform/releases',async(request,response)=>{
    requireRole(request,'platform_admin');
    const devices=db.prepare(`SELECT d.id,d.name,c.name AS classroomName,c.id AS classroomId
      FROM devices d JOIN classrooms c ON c.id=d.classroom_id
      WHERE d.status='approved' AND c.status!='deleted' AND c.owner_id IS NOT NULL
      ORDER BY c.name,d.name`).all();
    const releases=(await list()).map(({release})=>{
      const saved=findRollout.get(release.version);
      const {startHour,endHour}=saved??defaultWindow;
      const rollout={enabled:saved?.enabled??0,percentage:saved?.percentage??0,startHour,endHour};
      if(saved?.device_ids!==null&&saved?.device_ids!==undefined)rollout.deviceIds=JSON.parse(saved.device_ids);
      return {...release,rollout};
    });
    response.json({releases,devices});
  });
  router.post('/platform/releases/:version/rollout',async(request,response)=>{
    const user=requireRole(request,'platform_admin'),{enabled,percentage}=request.body;
    if(typeof enabled!=='boolean'||!Number.isInteger(percentage)||percentage<0||percentage>100)throw new HttpError(400,'请输入0至100的发布比例');
    const item=(await list()).find(r=>r.release.version===request.params.version);
    if(!item)throw new HttpError(404,'版本未发布');
    const previous=findRollout.get(item.release.version)??defaultWindow;
    const {startHour=previous.startHour,endHour=previous.endHour}=request.body;
    if(![startHour,endHour].every(hour=>Number.isInteger(hour)&&hour>=0&&hour<=23)||startHour===endHour)throw new HttpError(400,'请输入有效且不同的安装开始和结束小时');
    const deviceIds=Object.hasOwn(request.body,'deviceIds')?request.body.deviceIds:JSON.parse(previous?.device_ids??'null');
    if(deviceIds!==null&&(!Array.isArray(deviceIds)||deviceIds.length>1000||deviceIds.some(id=>typeof id!=='string'||!/^[-\da-f]{36}$/i.test(id))))throw new HttpError(400,'设备名单无效或超过1000台');
    const selected=deviceIds===null?null:[...new Set(deviceIds)];
    if(enabled&&selected?.length===0)throw new HttpError(400,'请选择至少一台学生端');
    if(enabled&&item.release.pilotFromVersion&&selected?.length!==1)throw new HttpError(400,'试点版本仅可指定一台设备');
    if(enabled&&selected){
      const eligible=db.prepare(`SELECT d.id FROM devices d JOIN classrooms c ON c.id=d.classroom_id WHERE d.id=? AND d.status='approved' AND c.status!='deleted' AND c.owner_id IS NOT NULL`);
      if(selected.some(id=>!eligible.get(id)))throw new HttpError(409,'部分学生端已不可用，请刷新后重新选择');
    }
    transaction(db,()=>{
      const effectivePercentage=selected===null?percentage:0;
      db.prepare('INSERT INTO release_rollouts(version,enabled,percentage) VALUES (?,?,?) ON CONFLICT(version) DO UPDATE SET enabled=excluded.enabled,percentage=excluded.percentage').run(item.release.version,enabled?1:0,effectivePercentage);
      db.prepare(`INSERT INTO release_rollout_windows VALUES (?,?,?) ON CONFLICT(version)
        DO UPDATE SET start_hour=excluded.start_hour,end_hour=excluded.end_hour`).run(item.release.version,startHour,endHour);
      if(selected===null)db.prepare('DELETE FROM release_rollout_targets WHERE version=?').run(item.release.version);
      else db.prepare('INSERT INTO release_rollout_targets VALUES (?,?) ON CONFLICT(version) DO UPDATE SET device_ids=excluded.device_ids').run(item.release.version,JSON.stringify(selected));
      recordAudit(db,user,'release-rollout',{version:item.release.version,enabled,percentage:effectivePercentage,deviceIds:selected,startHour,endHour});
    });
    response.json({ok:true});
  });
  router.post('/platform/releases/:version/pause',(request,response)=>{
    const user=requireRole(request,'platform_admin');
    transaction(db,()=>{
      const changed=db.prepare('UPDATE release_rollouts SET enabled=0 WHERE version=?').run(request.params.version);
      if(!changed.changes)throw new HttpError(404,'此版本尚未设定推送');
      recordAudit(db,user,'release-rollout-pause',{version:request.params.version});
    });
    response.json({ok:true});
  });
  router.get('/platform/releases/:version/progress',async(request,response)=>{
    requireRole(request,'platform_admin');
    const version=request.params.version;
    const release=(await list()).find(item=>item.release.version===version)?.release;
    if(!release)throw new HttpError(404,'版本未发布');
    const rollout=db.prepare('SELECT r.enabled,r.percentage,t.device_ids FROM release_rollouts r LEFT JOIN release_rollout_targets t USING(version) WHERE version=?').get(version);
    const devices=db.prepare(`SELECT d.id,d.name,c.name AS classroomName,c.id AS classroomId,o.offered_at AS offeredAt,r.status AS resultStatus,r.error AS resultError,r.reported_at AS resultAt,
      p.downloaded_at AS downloadedAt,p.installing_at AS installingAt,p.confirmed_at AS confirmedAt,
      p.prior_microphone AS priorMicrophone,p.prior_camera AS priorCamera,
      (d.status='approved' AND c.status!='deleted' AND c.owner_id IS NOT NULL) AS eligible
      FROM devices d JOIN classrooms c ON c.id=d.classroom_id
      LEFT JOIN release_device_offers o ON o.device_id=d.id AND o.version=?
      LEFT JOIN release_device_results r ON r.device_id=d.id AND r.version=o.version
      LEFT JOIN release_device_steps p ON p.device_id=d.id AND p.version=o.version
      WHERE d.status='approved' OR o.device_id IS NOT NULL ORDER BY c.name,d.name`).all(version);
    const rows=devices.flatMap(device=>{
      const selected=!!rollout&&matchesRollout(rollout,device.id);
      if(!selected&&!device.offeredAt)return [];
      const report=reportFor(db,device.id),online=hub.isOnline(device.id);
      const {status,error}=releaseProgress(release,device,report,online);
      const permissionsMatch=device.priorCamera!=null&&device.priorMicrophone!=null&&report?.version===version &&
        report.cameraAllowed!=null && report.microphoneAllowed!=null
        ? Number(report.cameraAllowed)===device.priorCamera&&Number(report.microphoneAllowed)===device.priorMicrophone : null;
      return [{...device,selected,online,status,error,permissionsMatch,currentVersion:report?.version??null,lastReport:report?.receivedAt??null}];
    });
    response.json({enabled:!!rollout?.enabled,devices:rows});
  });
  router.post('/devices/update-downloaded',(request,response)=>{
    const device=authenticatedDevice(db,request),version=request.body.version;
    if(!validVersion(version))throw new HttpError(400,'更新版本无效');
    if(device.status!=='approved'||!db.prepare('SELECT 1 FROM release_device_offers WHERE version=? AND device_id=?').get(version,device.id))throw new HttpError(409,'此设备未收到该更新');
    db.prepare('INSERT OR IGNORE INTO release_device_steps(version,device_id,downloaded_at) VALUES (?,?,?)').run(version,device.id,Date.now());
    response.json({ok:true});
  });
  router.post('/devices/update-installing',async(request,response)=>{
    const {attemptId}=request.body;
    if(attemptId!==undefined && !validAttemptId(attemptId))throw new HttpError(400,'安装尝试标识无效');
    const releases=await list();
    const device=authenticatedDevice(db,request),version=request.body.version;
    if(!validVersion(version))throw new HttpError(400,'更新版本无效');
    const rollout=findRollout.get(version);
    const offered=db.prepare('SELECT 1 FROM release_device_offers WHERE version=? AND device_id=?').get(version,device.id);
    const {startHour,endHour}=rollout??defaultWindow;
    const hour=new Date(Date.now()+8*3600000).getUTCHours();
    const inWindow=startHour<endHour?hour>=startHour&&hour<endHour:hour>=startHour||hour<endHour;
    if(device.status!=='approved'||!offered||!rollout?.enabled||!matchesRollout(rollout,device.id)||!inWindow)throw new HttpError(409,'此设备当前不能开始安装');
    const release=releases.find(item=>item.release.version===version)?.release;
    const report=reportFor(db,device.id);
    if(!release||!readyForPilot(release,report))throw new HttpError(409,'设备尚不满足安装条件');
    const hasPermissions=report && !report.stale && report.microphoneAllowed!=null && report.cameraAllowed!=null;
    const now=Date.now();
    transaction(db,()=>{
      if(attemptId && db.prepare(`SELECT 1 FROM release_cancelled_attempts
        WHERE version=? AND device_id=? AND attempt_id=?`).get(version,device.id,attemptId)){
        throw new HttpError(409,'本次安装已取消，请重新检查更新');
      }
      db.prepare(`INSERT INTO release_device_steps(version,device_id,downloaded_at,installing_at,attempt_id,prior_microphone,prior_camera)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(version,device_id) DO UPDATE SET installing_at=excluded.installing_at,confirmed_at=NULL,attempt_id=excluded.attempt_id,
        prior_microphone=excluded.prior_microphone,prior_camera=excluded.prior_camera`)
        .run(version,device.id,now,now,attemptId??null,hasPermissions?Number(report.microphoneAllowed):null,hasPermissions?Number(report.cameraAllowed):null);
      db.prepare(`INSERT OR REPLACE INTO release_device_results VALUES (?,?,'installing','none',0)`).run(version,device.id);
    });
    response.json({ok:true,installingAt:now});
  });
  router.get('/devices/update',(request,response,next)=>{
    Promise.resolve().then(async()=>{
      const device=authenticatedDevice(db,request);
      const releases=await list();
      const current=validVersion(request.query.version)?releases.find(r=>r.release.version===request.query.version):null;
      let selectedRollout;
      const target=current?releases.find(item=>{
        const rollout=findRollout.get(item.release.version);
        if(!rollout?.enabled||compareVersions(item.release.version,current.release.version)<=0)return false;
        if(item.release.pilotFromVersion&&(request.query.version!==item.release.pilotFromVersion||!readyForPilot(item.release,reportFor(db,device.id))))return false;
        if(!matchesRollout(rollout,device.id))return false;
        selectedRollout=rollout;
        return true;
      }):null;
      const {startHour,endHour}=selectedRollout??defaultWindow;
      const settings={automatic:Number(Boolean(target)),startHour,endHour};
      if(target)db.prepare('INSERT OR IGNORE INTO release_device_offers VALUES (?,?,?)').run(target.release.version,device.id,Date.now());
      response.json({settings,target:target?.envelope??null,current:current?.envelope??null});
    }).catch(next);
  });
  return router;
}
