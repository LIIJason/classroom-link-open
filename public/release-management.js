import {$,autoRefresh} from './layout.js';
import {api} from './api.js';

const escape=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const progressLabels={waiting:'待设备检查',offline:'待上线',offered:'已提供更新',available:'设备已收到',downloading:'下载中',ready:'已下载，等待安装',installing:'安装中',confirming:'新版已启动，等待确认',updated:'新版已上线',reported:'曾上报目标版本',unconfirmed:'超时未确认','unknown-install':'安装结果未知','pilot-wait':'等待满足试点条件',failed:'更新失败','rolled-back':'已恢复旧版',newer:'已使用更高版本',unsupported:'不支持自动安装',unavailable:'设备已不可用'};
const updateErrors={network:'网络错误',signature:'签名校验失败',hash:'文件校验失败',disk:'磁盘空间不足或文件读写失败',busy:'设备忙或暂不允许安装',installer:'安装器失败',startup:'新版启动失败',rollback:'回退失败',unsupported:'当前环境不支持'};
const time=n=>new Date(n).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
function progressCell(d){
  const warning=['failed','unconfirmed','unknown-install','rolled-back'].includes(d.status);
  const state=progressLabels[d.status]??'等待状态上报';
  const lines=[warning?`<strong>${state}</strong>`:state];
  if(updateErrors[d.error])lines.push(updateErrors[d.error]);
  if(d.status==='unconfirmed')lines.push('请先核对设备是否在线和运行版本');
  if(d.permissionsMatch!=null)lines.push(d.permissionsMatch?'麦克风、摄像头授权未变':'请核对媒体授权，当前设置与更新前不同');
  const events=[[d.downloadedAt,'确认下载'],[d.installingAt,'请求安装'],[d.confirmedAt,'确认运行']]
    .filter(([at])=>at).map(([at,label])=>`${label} ${time(at)}`);
  if(events.length)lines.push(`<small>${events.join('<br>')}</small>`);
  return lines.join('<br>');
}

export async function mountReleases(shell,notify,isCurrent){
  const {releases,devices=[]}=await api('/platform/releases');
  if(!isCurrent())return;
  const stable=releases.find(r=>!r.pilotFromVersion);
  shell('版本发布','按版本配置学生端更新，集中查看安装进度。',releases.length?`<div class="releases">
    <div class="paper versions"><h3>学生端版本</h3>${releases.map(r=>`<button data-version="${r.version}" class="version-row between"><b>${r.version}</b><small>${r.pilotFromVersion?'单台试点':r===stable?'正式版':'历史版本'}</small></button>`).join('')}</div>
    <section id="release"></section></div>`:'<div class="panel">暂无版本</div>','<a href="/downloads.html" target="_blank" rel="noopener">统一下载页 ↗</a>');
  if(!releases.length)return;
  let refreshActive;
  function select(release){
    for(const button of $('.versions').querySelectorAll('button'))button.setAttribute('aria-pressed',button.dataset.version===release.version);
    $('#release').innerHTML=`<section class="release-layout">
      <div class="release-hero">
        <div class="between"><h2>${release.version}</h2><strong data-rollout-state></strong></div>
        ${release.pilotFromVersion?`<p>单台试点 · 需先运行 ${release.pilotFromVersion} 满 5 分钟</p>`:''}
        <p data-install-window></p>
        <div class="between"><span id="targets"></span><div class="actions"><button type="button" id="edit-policy">发布设置</button><button type="button" class="secondary" data-pause>暂停推送</button></div></div>
      </div>
      <form class="panel" hidden data-release-version="${release.version}">
        <label class="rollout-checkbox"><input name="enabled" type="checkbox" ${release.rollout.enabled?'checked':''}>启用分批推送</label>
        <div class="form-grid">
          <label>安装开始小时（北京时间）<input name="startHour" type="number" min="0" max="23" value="${release.rollout.startHour}" required></label>
          <label>安装结束小时（北京时间）<input name="endHour" type="number" min="0" max="23" value="${release.rollout.endHour}" required></label>
        </div>
        <label>推送对象<select name="scope"><option value="devices" ${release.rollout.deviceIds||!release.rollout.enabled?'selected':''}>指定学生端</option>${release.pilotFromVersion?'':`<option value="percentage" ${release.rollout.enabled&&!release.rollout.deviceIds?'selected':''}>按比例覆盖</option>`}</select></label>
        <label data-percentage>设备覆盖比例（0—100%）<input name="percentage" type="number" min="0" max="100" value="${release.rollout.percentage}"></label>
        <div data-picker>
          <div class="form-grid">
          <label>班级或设备名称<input name="search" type="search" placeholder="搜索班级或设备"></label></div>
          <p class="actions"><button type="button" class="secondary" data-select>选中当前列表</button><button type="button" class="secondary" data-clear>清空选择</button></p>
          <p data-count aria-live="polite"></p><div data-choices class="rollout-devices"></div>
        </div>
        <div class="actions"><button type="submit">保存发布策略</button>
          <button type="button" class="secondary" data-pilot>推送给所选试点</button></div>
      </form>
      <div class="panel release-progress"><div class="between"><h2>升级进度</h2><small data-progress>自动刷新</small></div>
        <div data-progress-list></div><small>安装请求 10 分钟后仍无结果，将显示“超时未确认”。</small></div>
      <details class="panel"><summary>版本说明、安装包与 SHA-256 校验值</summary>
      <p>${escape(release.notes)}</p><p>${release.publisher.verified?'Windows 发布者签名有效':'内置公钥验证更新来源，Windows 可能提醒未知发布者。'}</p>
      <label>SHA-256<input readonly value="${release.sha256}"></label><p><a href="/api/downloads/${release.version}">下载此版本</a></p></details>
    </section>`;
    const form=$('[data-release-version]');
    $('#edit-policy').onclick=()=>{form.hidden=!form.hidden;};
    const selected=new Set(release.rollout.deviceIds??[]);
    const fields=form.elements;
    const choices=form.querySelector('[data-choices]');
    const card=form.closest('section'),pause=card.querySelector('[data-pause]'),pilot=form.querySelector('[data-pilot]');
    const progress=card.querySelector('[data-progress]'),progressList=card.querySelector('[data-progress-list]');
    function setEnabled(enabled){
      fields.enabled.checked=enabled;
      pause.disabled=!enabled;pause.hidden=!enabled;
      release.rollout.enabled=enabled;
      const {deviceIds,percentage,startHour,endHour}=release.rollout;
      const clock=hour=>String(hour).padStart(2,'0')+':00';
      card.querySelector('[data-install-window]').textContent=`安装时段（北京时间）${clock(startHour)}–${clock(endHour)}${startHour>endHour?'（跨午夜）':''}，设备空闲时安装。`;
      const one=deviceIds?.length===1?devices.find(d=>d.id===deviceIds[0]):null;
      card.querySelector('#targets').textContent=one?one.classroomName+' / '+one.name:deviceIds?'已指定 '+deviceIds.length+' 台':percentage?'覆盖 '+percentage+'%':'尚未指定设备';
      card.querySelector('[data-rollout-state]').textContent=enabled?'推送已开启':'推送已关闭';
    }
    let requestId=0;
    async function refreshProgress(){
      const id=++requestId;
      progress.disabled=true;
      try{
        const data=await api(`/platform/releases/${release.version}/progress`);
        if(id!==requestId||!card.isConnected)return;
        progress.textContent='自动刷新 · '+time(Date.now()).split(' ').pop();
        const counts=new Map();
        for(const d of data.devices){const label=progressLabels[d.status]??'等待状态上报';counts.set(label,(counts.get(label)??0)+1);}
        progressList.innerHTML=data.devices.length?`<p>${[...counts].map(([label,count])=>`${label} ${count} 台`).join(' · ')}</p><div class="table-scroll"><table><thead><tr><th>学生端</th><th>连接</th><th>最后上报版本</th><th>更新状态</th><th>最后上报</th></tr></thead><tbody>${data.devices.map(d=>`<tr><td>${escape(d.classroomName)} · ${escape(d.name)}${d.selected?'':'（历史对象）'}</td><td>${d.online?'在线':'离线'}</td><td>${escape(d.currentVersion??'未知')}</td><td>${progressCell(d)}</td><td>${d.lastReport?time(d.lastReport):'尚未上报'}</td></tr>`).join('')}</tbody></table></div>`:'<p>此版本暂无推送对象。</p>';
        if(data.devices.length===1){
          const d=data.devices[0];
          const events=[[d.offeredAt,'提供更新'],[d.downloadedAt,'确认下载'],[d.installingAt,'请求安装'],[d.confirmedAt,'确认运行']];
          progressList.insertAdjacentHTML('afterbegin','<div class="timeline">'+events.map(([at,l])=>`<div class="${at?'done':''}"><b>${at?'✓':'·'}</b>${l}<small>${at?time(at):'待确认'}</small></div>`).join('')+'</div>');
        }
      }catch{if(id===requestId)progress.textContent='刷新失败 · 数据可能过期';}
      finally{progress.disabled=false;}
    }
    setEnabled(!!release.rollout.enabled);
    refreshActive=refreshProgress;
    refreshProgress();
    async function savePolicy(policy){
      policy={...policy,startHour:fields.startHour.valueAsNumber,endHour:fields.endHour.valueAsNumber};
      await api(`/platform/releases/${release.version}/rollout`,policy);
      release.rollout=policy;
      setEnabled(policy.enabled);
      notify('发布策略已保存');
      await refreshProgress();
    }
    pause.onclick=async()=>{
      pause.disabled=true;
      try{await api(`/platform/releases/${release.version}/pause`,{});setEnabled(false);notify('已暂停，设备名单保留');await refreshProgress();}
      catch(error){pause.disabled=false;notify(error.message,true);}
    };
    pilot.onclick=async()=>{
      if(fields.scope.value!=='devices'||selected.size<1||selected.size>2){notify('请在指定学生端中选择 1 至 2 台试点设备',true);return;}
      if(!fields.startHour.reportValidity()||!fields.endHour.reportValidity())return;
      pilot.disabled=true;
      try{await savePolicy({enabled:true,percentage:0,deviceIds:[...selected]});}
      catch(error){notify(error.message,true);}finally{pilot.disabled=false;}
    };
    function filtered(){
      const query=fields.search.value.trim().toLowerCase();
      return devices.filter(d=>
        `${d.classroomName} ${d.name}`.toLowerCase().includes(query));
    }
    function updateCount(){
      const unavailable=[...selected].filter(id=>!devices.some(d=>d.id===id)).length;
      form.querySelector('[data-count]').textContent='已选 '+selected.size+' 台'+(unavailable?'，其中 '+unavailable+' 台已不可用，请清空后重新选择':'');
    }
    function render(){
      const useDevices=fields.scope.value==='devices';
      form.querySelector('[data-picker]').hidden=!useDevices;
      form.querySelector('[data-percentage]').hidden=useDevices;
      fields.percentage.disabled=useDevices;
      fields.percentage.required=!useDevices;
      if(!useDevices)return;
      choices.innerHTML=filtered().map(d=>`<label class="rollout-checkbox"><input type="checkbox" data-device="${escape(d.id)}" ${selected.has(d.id)?'checked':''}>${escape(d.classroomName)} · ${escape(d.name)}</label>`).join('')||'<p>没有符合条件的设备</p>';
      updateCount();
    }
    fields.scope.onchange=render;
    fields.search.oninput=render;
    choices.onchange=event=>{
      const id=event.target.dataset.device;
      if(!id)return;
      if(event.target.checked)selected.add(id);else selected.delete(id);
      updateCount();
    };
    form.querySelector('[data-select]').onclick=()=>{for(const d of filtered())selected.add(d.id);render();};
    form.querySelector('[data-clear]').onclick=()=>{selected.clear();render();};
    render();
    form.onsubmit=async event=>{
      event.preventDefault();event.stopPropagation();
      const button=form.querySelector('[type=submit]'),useDevices=fields.scope.value==='devices';
      button.disabled=true;
      try{
        await savePolicy({enabled:fields.enabled.checked,percentage:useDevices?0:Number(fields.percentage.value),deviceIds:useDevices?[...selected]:null});
      }catch(error){notify(error.message,true);}
      finally{button.disabled=false;}
    };
  }
  $('.versions').onclick=e=>{
    const button=e.target.closest('[data-version]');
    if(button)select(releases.find(r=>r.version===button.dataset.version));
  };
  select(releases[0]);
  autoRefresh(isCurrent,()=>refreshActive());
}
