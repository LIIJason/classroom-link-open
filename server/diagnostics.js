import { Router } from 'express';
import { authenticatedDevice } from './devices.js';
import { HttpError, requireRole } from './auth.js';
import { recordAudit } from './platform.js';
import {releaseProgress,stableReport} from './release-progress.js';

const errors=['none','permission-denied','device-missing','device-busy','constraints','device-ended','media-connection','capture-failed','network','server-unavailable','renderer-crashed'];
const updateErrors=['none','network','signature','hash','disk','busy','installer','startup','rollback','unsupported'];
const versionPattern=/^\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const ipv6Statuses = ['reachable', 'no-global-address', 'default-route-ignored', 'unreachable', 'unknown'];
const validTime=value=>Number.isSafeInteger(value)&&value>0&&value<=Date.now()+86400000;
function sanitizeStartup(value){
  if(!value||!['ready','failed','starting'].includes(value.status)||!['data','windows','tray','ready'].includes(value.stage)||typeof value.version!=='string'||!versionPattern.test(value.version)||!validTime(value.at))return null;
  return {status:value.status,stage:value.stage,version:value.version,at:value.at};
}
export function sanitizeReport(body) {
  if(!body || typeof body!=='object' || Array.isArray(body))throw new HttpError(400,'无效设备报告');
  if(typeof body.version!=='string' || !/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(body.version))throw new HttpError(400,'无效版本');
  if(!['Windows 10','Windows 11','Windows','Linux','macOS','unknown'].includes(body.os) || !['x64','arm64','ia32','unknown'].includes(body.arch))throw new HttpError(400,'无效设备系统');
  if(typeof body.microphoneAllowed!=='boolean' || typeof body.cameraAllowed!=='boolean' || !errors.includes(body.lastError))throw new HttpError(400,'无效设备状态');
  const result={version:body.version,os:body.os,arch:body.arch,microphoneAllowed:body.microphoneAllowed,cameraAllowed:body.cameraAllowed,lastError:body.lastError};
  if (ipv6Statuses.includes(body.network?.ipv6) && validTime(body.network?.checkedAt)) {
    result.network = { ipv6: body.network.ipv6, checkedAt: body.network.checkedAt };
  }
  for(const [name,max] of Object.entries({cameraCount:32,microphoneCount:32,cpuPercent:100,memoryFreeMB:1048576,uptimeSeconds:315360000})) {
    const value=body[name];
    if(value!==null && (!Number.isFinite(value)||value<0||value>max))throw new HttpError(400,'设备指标超出范围');
    result[name]=value;
  }
  const statuses=['idle','checking','available','downloading','ready','installing','updated','rolled-back','failed','unsupported'];
  if(!statuses.includes(body.updateStatus))throw new HttpError(400,'无效更新状态');
  result.updateStatus=body.updateStatus;
  if(body.updateError!==undefined && !updateErrors.includes(body.updateError))throw new HttpError(400,'无效更新诊断');
  result.updateError=body.updateError??'none';
  if(typeof body.updateVersion==='string'&&versionPattern.test(body.updateVersion))result.updateVersion=body.updateVersion;
  const update=body.updateResult;
  if(update&&['updated','rolled-back','failed'].includes(update.status)&&updateErrors.includes(update.error)&&typeof update.version==='string'&&versionPattern.test(update.version)&&typeof update.previousVersion==='string'&&versionPattern.test(update.previousVersion)&&validTime(update.at)){
    result.updateResult={status:update.status,error:update.error,version:update.version,previousVersion:update.previousVersion,at:update.at};
  }
  for(const key of ['startup','lastStartupFailure']){
    const startup=sanitizeStartup(body[key]);
    if(startup)result[key]=startup;
  }
  return result;
}
export function reportFor(db,id) {
  const row=db.prepare('SELECT received_at,report_json FROM device_reports WHERE device_id=?').get(id);
  return row?{...JSON.parse(row.report_json),receivedAt:row.received_at,stale:Date.now()-row.received_at>120000}:null;
}
export function diagnosticsRoutes(db,hub) {
  const router=Router();
  router.post('/devices/heartbeat',(request,response)=>{
    const device=authenticatedDevice(db,request);
    const old=db.prepare('SELECT received_at FROM device_reports WHERE device_id=?').get(device.id);
    if(old && Date.now()-old.received_at<5000)throw new HttpError(429,'诊断上报过于频繁');
    const report=sanitizeReport(request.body);
    db.prepare('INSERT INTO device_reports VALUES (?,?,?) ON CONFLICT(device_id) DO UPDATE SET received_at=excluded.received_at,report_json=excluded.report_json').run(device.id,Date.now(),JSON.stringify(report));
    if(stableReport(report))db.prepare('UPDATE release_device_steps SET confirmed_at=? WHERE device_id=? AND version=? AND confirmed_at IS NULL').run(Date.now(),device.id,report.version);
    const result=report.updateResult;
    if(result){
      db.prepare(`INSERT INTO release_device_results SELECT version,device_id,?,?,? FROM release_device_offers WHERE version=? AND device_id=?
        ON CONFLICT(version,device_id) DO UPDATE SET status=excluded.status,error=excluded.error,reported_at=excluded.reported_at
        WHERE excluded.reported_at>=release_device_results.reported_at`).run(result.status,result.error,result.at,result.version,device.id);
    }
    response.json({ok:true});
  });
  router.get('/diagnostics',(request,response)=>{
    const user=requireRole(request,'school_admin','platform_admin');
    const local=user.role==='school_admin', args=local?[user.schoolId]:[];
    const visibleSchool = "s.status='approved' AND s.lifecycle IN ('active','paused')";
    const schools=db.prepare(`SELECT s.id,s.name,s.region,s.lifecycle FROM schools s WHERE ${visibleSchool} ${local?'AND s.id=?':''} ORDER BY s.name,s.region`).all(...args);
    const rows=db.prepare(`SELECT d.id,d.name,d.status,COALESCE(c.deleted_name,c.name) AS classroomName,c.school_id AS schoolId,s.name AS schoolName,s.region,
      r.received_at,r.report_json FROM devices d JOIN classrooms c ON c.id=d.classroom_id
      JOIN schools s ON s.id=c.school_id LEFT JOIN device_reports r ON r.device_id=d.id
      WHERE d.status IN ('approved','pending') AND c.status!='deleted' AND ${visibleSchool} ${local?'AND c.school_id=?':''} ORDER BY s.name,c.name`).all(...args);
    const steps=db.prepare(`SELECT p.device_id,p.version,p.downloaded_at AS downloadedAt,p.installing_at AS installingAt,
      p.confirmed_at AS confirmedAt,r.status AS resultStatus,r.error AS resultError FROM release_device_steps p
      LEFT JOIN release_device_results r USING(version,device_id) JOIN devices d ON d.id=p.device_id
      JOIN classrooms c ON c.id=d.classroom_id WHERE d.status='approved' ${local?'AND c.school_id=?':''}
      ORDER BY COALESCE(p.installing_at,p.downloaded_at)`).all(...args);
    const latest=new Map(steps.map(step=>[step.device_id,step]));
    const routes=hub.viewingRoutes();
    response.json({schools,devices:rows.map(({received_at,report_json,...row})=>{
      const diagnostics=report_json?{...JSON.parse(report_json),receivedAt:received_at,stale:Date.now()-received_at>120000}:null;
      const online=hub.isOnline(row.id), step=latest.get(row.id);
      const update=step?{...step,...releaseProgress({version:step.version},{...step,eligible:true},diagnostics,online)}:null;
      return {...row,online,diagnostics,update,routes:routes.get(row.id)??[],directProbe:hub.recentDirectProbe(row.id)};
    })});
  });
  router.get('/diagnostics/:id/export',(request,response)=>{
    const user=requireRole(request,'school_admin','platform_admin');
    const device=db.prepare('SELECT d.id,c.school_id AS schoolId,c.name AS classroomName,s.name AS schoolName FROM devices d JOIN classrooms c ON c.id=d.classroom_id JOIN schools s ON s.id=c.school_id WHERE d.id=?').get(request.params.id);
    if(!device || user.role==='school_admin' && device.schoolId!==user.schoolId)throw new HttpError(404,'设备不存在');
    recordAudit(db,user,{id:device.schoolId,name:device.schoolName},'diagnostics-export',{deviceId:device.id});
    response.set('Content-Disposition','attachment; filename="device-diagnostics.json"').json({exportedAt:Date.now(),device,online:hub.isOnline(device.id),diagnostics:reportFor(db,device.id),directProbe:hub.recentDirectProbe(device.id),scope:'Software and device health only; no audio, video, credentials, addresses, user names or process lists.'});
  });
  router.get('/school/update-settings',(request,response)=>{
    const user=requireRole(request,'school_admin');
    response.json(db.prepare('SELECT automatic,start_hour AS startHour,end_hour AS endHour FROM school_update_settings WHERE school_id=?').get(user.schoolId)??{automatic:0,startHour:20,endHour:6});
  });
  router.post('/school/update-settings',(request,response)=>{
    const user=requireRole(request,'school_admin'),{automatic,startHour,endHour}=request.body;
    if(typeof automatic!=='boolean' || ![startHour,endHour].every(n=>Number.isInteger(n)&&n>=0&&n<=23) || startHour===endHour)throw new HttpError(400,'请选择有效的更新策略和时间段');
    db.prepare('INSERT INTO school_update_settings VALUES (?,?,?,?) ON CONFLICT(school_id) DO UPDATE SET automatic=excluded.automatic,start_hour=excluded.start_hour,end_hour=excluded.end_hour').run(user.schoolId,automatic?1:0,startHour,endHour);
    recordAudit(db,user,db.prepare('SELECT id,name FROM schools WHERE id=?').get(user.schoolId),'update-settings',{automatic,startHour,endHour});
    response.json({ok:true});
  });
  return router;
}
