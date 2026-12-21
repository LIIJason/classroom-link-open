import trust from '../student/release-trust.cjs';

export const confirmationTimeoutMs=10*60*1000;
export const validAttemptId=value=>typeof value==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
export function stableReport(report){
  return report.uptimeSeconds>=60&&(!report.startup||
    (report.startup.version===report.version&&report.startup.status==='ready'));
}
export function readyForPilot(release,report){
  return !release.pilotFromVersion || (report?.version===release.pilotFromVersion &&
    !report.stale && report.os.startsWith('Windows') && report.arch==='x64' &&
    report.startup?.status==='ready' && report.startup.version===report.version &&
    report.uptimeSeconds>=300);
}

// Timestamps for progress come from the server. An offer or a download
// alone must never start the installation timeout.
export function releaseProgress(release,device,report,online,now=Date.now()){
  const {version}=release;
  const installingAt=device.installingAt;
  const timedOut=installingAt!=null&&!device.confirmedAt&&now-installingAt>=confirmationTimeoutMs;
  const matching=report?.updateVersion===version;
  const afterStart=!installingAt||report?.receivedAt>=installingAt;
  const status=(status,error=null)=>({status,error});
  if(!device.eligible&&!device.offeredAt)return status('unavailable');
  if(report&&trust.compareVersions(report.version,version)>0)return status('newer');
  if(report?.version===version && afterStart){
    if(report.startup?.status==='failed')return status('failed','startup');
    if(stableReport(report)){
      return status(online&&!report.stale?'updated':'reported');
    }
    if(timedOut)return status('unconfirmed');
    return status(online&&!report.stale?'confirming':'reported');
  }
  const result=report?.updateResult?.version===version&&afterStart?report.updateResult:
    {status:device.resultStatus,error:device.resultError};
  if(['failed','rolled-back'].includes(result.status))return status(result.status,result.error);
  if(result.status==='updated')return status('reported');
  if(device.confirmedAt)return status('reported');
  if(matching&&afterStart&&['failed','unsupported','rolled-back','ready'].includes(report.updateStatus)){
    return status(report.updateStatus,report.updateError);
  }
  if(installingAt)return status(timedOut?'unconfirmed':'installing');
  if(device.resultStatus==='installing')return status('unknown-install');
  if(matching&&report.updateStatus==='installing')return status(report.stale?'unknown-install':'installing');
  if(device.downloadedAt)return status('ready');
  if(matching&&['downloading','available'].includes(report.updateStatus))return status(report.updateStatus);
  if(release.pilotFromVersion&&!readyForPilot(release,report))return status('pilot-wait');
  if(device.offeredAt)return status('offered');
  return status(online?'waiting':'offline');
}
