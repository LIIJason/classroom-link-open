import {$,formatTime,tabs,paginate,autoRefresh} from './layout.js';
import {routeNames} from './watch-route.js';
import {api} from './api.js';
const escape=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const errors={'none':'无已记录错误','permission-denied':'采集权限被拒绝','device-missing':'未找到采集设备','device-busy':'设备忙或无法打开','constraints':'设备不支持所选参数','device-ended':'采集设备已断开','media-connection':'媒体连接失败','capture-failed':'采集失败','renderer-crashed':'界面进程异常退出','network':'网络连接失败','server-unavailable':'平台暂不可用'};
const startupLabels={ready:'启动完成',starting:'启动未完成',failed:'启动失败'};
const startupStages={data:'读取本地数据',windows:'加载窗口',tray:'初始化系统托盘',ready:'程序就绪'};
const updateResults={updated:'升级成功','rolled-back':'已回退',failed:'升级失败'};
const updateErrors={network:'网络错误',signature:'签名校验失败',hash:'文件校验失败',disk:'磁盘空间不足',busy:'设备忙或暂不允许安装',installer:'安装器失败',startup:'新版启动失败',rollback:'回退失败',unsupported:'当前环境不支持'};
const dateText=value=>escape(new Date(value).toLocaleString('zh-CN'));
const ipv6Labels={
  reachable:'IPv6 公网测试通过',
  'no-global-address':'未发现公网 IPv6 地址',
  'default-route-ignored':'Windows 忽略 IPv6 默认路由',
  unreachable:'未能连接公网 IPv6 测试地址',
  unknown:'暂未能完成检查',
};
const directProbeLabels={
  'signaling-incomplete':'探测信令未完成',
  'candidates-missing':'探测期间未收齐直连候选地址',
  'connectivity-failed':'直连检查未建立连接',
  'route-unconfirmed':'无法确认连接已走直连',
  'video-not-ready':'直连已建立，尚未收到可播放画面',
  'switch-unconfirmed':'未能确认画面切换',
  'probe-error':'直连探测出错',
  'student-cancelled':'学生端结束了本次探测',
  'server-protection':'服务器保护期间暂缓探测',
  'unsupported-student':'当前学生端未报告支持后台重试',
  switched:'已切换到直连',
};
function recentSoftwareEvents(report){
  if(!report)return '';
  const lines=[];
  for(const [name,record] of [['最近启动',report.startup],['上次启动异常',report.lastStartupFailure]]){
    if(record&&startupLabels[record.status])lines.push(`${name}：${startupLabels[record.status]} · ${startupStages[record.stage]??'未知阶段'} · ${escape(record.version)} · ${dateText(record.at)}`);
  }
  const result=report.updateResult;
  if(result&&updateResults[result.status])lines.push(`最近安装结果：${updateResults[result.status]} · ${escape(result.previousVersion)} → ${escape(result.version)} · ${dateText(result.at)}${updateErrors[result.error]?' · '+updateErrors[result.error]:''}`);
  if(!lines.length)return '';
  return `<details><summary>启动与升级记录</summary>${lines.map(line=>'<p>'+line+'</p>').join('')}<p>若学生端无法启动，可在设备上查看应用数据目录中 updates 下的 startup.json 和 result.json。</p></details>`;
}
function settingsPanel(settings){return '<section class="panel"><h2>本校更新策略</h2><p>默认仅检查和提示。开启自动更新后，仅在指定北京时间段且无观看、无语音播放时安装。0.4.3及更早版本需先手动安装0.4.4确认功能及媒体授权，之后继续自动更新。</p><form id="update-settings"><label><input name="automatic" type="checkbox" '+(settings.automatic?'checked':'')+'>允许本校学生端自动更新</label><div class="form-grid"><label>开始小时<input name="startHour" type="number" min="0" max="23" value="'+settings.startHour+'" required></label><label>结束小时<input name="endHour" type="number" min="0" max="23" value="'+settings.endHour+'" required></label></div><button>保存更新策略</button></form></section>';}
const labels={'unknown-install':'安装结果未知',unsupported:'不支持自动安装',installing:'安装中',unconfirmed:'安装超时未确认',updated:'新版已上线',reported:'曾上报新版',confirming:'等待确认',newer:'已使用更高版本',ready:'已下载','rolled-back':'已恢复旧版',failed:'更新失败'};
export function issueFor({diagnostics:r,update:u}){
  if(r?.startup?.status==='failed'||(r?.lastStartupFailure&&(!r.startup||r.lastStartupFailure.at>r.startup.at)))return '启动异常';
  if(u?.status==='unconfirmed')return labels.unconfirmed;
  if(u?.status==='unknown-install')return '安装结果未知';
  for(const event of [u,r?.updateResult,r&&{status:r.updateStatus,error:r.updateError,version:r.updateVersion}]){
    if(!event||(event.version&&r&&r.version.localeCompare(event.version,'en',{numeric:true})>=0))continue;
    if(event.status==='rolled-back')return labels[event.status];
    if(event.status==='failed')return updateErrors[event.error]??'更新失败';
  }
  if (!r?.stale && r?.network?.ipv6 === 'default-route-ignored') return ipv6Labels['default-route-ignored'];
  return '';
}
const badge=(type,n='')=>`<b class="route" data-route="${type}">${routeNames[type]} ${n}</b>`;
function routes(d){
  if(!d.online)return '—';
  if(!d.routes.length)return '无人观看';
  return Object.keys(routeNames).map(k=>{
    const count=d.routes.filter(x=>x===k).length;
    return count?badge(k,count):'';
  }).join(' ');
}
const status=d=>d.status==='pending'?'<span class="status pending">待批准</span>':d.online?'<span class="status online">在线</span>':'<span class="status">离线</span>';
const place=d=>escape(d.schoolName)+' · '+escape(d.region);
const warning=d=>d.issue?'<span class="warning">'+d.issue+'</span>':'';
function detail(d){
  const u=d.update,r=d.diagnostics;
  const kv=(a,b)=>`<div class="between kv"><span>${a}</span><b>${b}</b></div>`;
  const rights=(ok,n)=>(ok?'已授权':'未授权')+' · '+(n==null?'数量未知':n+' 台');
  return `<div class="between"><h2>${escape(d.classroomName)}</h2>${status(d)}</div>
    <p>${place(d)} / ${escape(d.name)}</p>${warning(d)}
    ${u?.status==='unconfirmed'?'<p>请求安装已超过 10 分钟，请核对网络和实际版本。</p>':''}
    <div class="routebox"><div class="between"><h3>当前观看线路</h3>共 ${d.routes.length} 路</div>
      <div class="route-share" aria-hidden="true">${d.routes.slice().sort().map(r=>`<i data-route="${r}"></i>`).join('')}</div>${routes(d)}</div>
    ${d.routes.map((type,n)=>kv('观看连接 '+(n+1),badge(type))).join('')}
    ${kv('最近直连探测',directProbeLabels[d.directProbe?.result]??'暂无结果')}
    ${d.directProbe?`<small>${formatTime(d.directProbe.at)}</small>`:''}
    <h3>网络自检</h3>
    ${kv('公网 IPv6',ipv6Labels[r?.network?.ipv6]??'尚未上报')}
    ${r?.network?`<small>${formatTime(r.network.checkedAt)}${r.stale?' · 上报已过期':''}</small>`:''}
    ${u?`<h3>最近升级 · ${escape(u.version)}</h3>${kv('进度',labels[u.status]??'待确认')}
      ${[['确认下载',u.downloadedAt],['请求安装',u.installingAt],['确认运行',u.confirmedAt]].filter(x=>x[1]).map(([l,at])=>kv(l,formatTime(at))).join('')}`:''}
    <h3>最后上报</h3>${r?`<small>${formatTime(r.receivedAt)}${r.stale?' · 已过期':''}</small>
      ${kv('运行版本',escape(r.version))}${kv('系统',escape(r.os+' / '+r.arch))}
      ${kv('CPU',r.cpuPercent==null?'未知':r.cpuPercent.toFixed(1)+'%')}${kv('可用内存',r.memoryFreeMB==null?'未知':r.memoryFreeMB+' MB')}
      ${kv('麦克风',rights(r.microphoneAllowed,r.microphoneCount))}${kv('摄像头',rights(r.cameraAllowed,r.cameraCount))}
      ${kv('最近错误',errors[r.lastError]??'未知')}${kv('更新状态',({idle:'待命',checking:'检查中',available:'发现新版',downloading:'下载中',unsupported:'无法自动安装',...labels})[r.updateStatus]??'未知')}
      ${recentSoftwareEvents(r)}`:'<p>从未上报</p>'}
    <a class="button export" href="/api/diagnostics/${d.id}/export" download>导出诊断</a>`;
}
const filters={all:['全部',()=>true],online:['在线',d=>d.online],offline:['离线',d=>!d.online&&d.status==='approved'],issue:['待排查',d=>!!d.issue],pending:['待批准',d=>d.status==='pending']};
export async function mountDeviceHealth(shell,notify,isCurrent,platform){
  let data=await api('/diagnostics');if(!isCurrent())return;
  const settings=platform?null:await api('/school/update-settings');if(!isCurrent())return;
  shell('设备诊断','',`
    <div class="health-layout ${platform?'multi':''}">
    ${platform?`<aside class="paper schools"><div id="school-picker">
      <input type="search" id="school-query" placeholder="搜索学校名或地区" aria-label="搜索学校名或地区">
      <select id="region" aria-label="筛选地区"></select><div id="school-list"></div>
    </div></aside>
    <dialog class="sheet" id="schools-sheet"><div class="between"><h2>选择学校</h2><button aria-label="关闭">×</button></div></dialog>`:''}
    <section class="paper">
      <div class="health-top between"><h2 id="area"></h2>${platform?'<button id="choose-school" class="text-btn">切换学校 ⌄</button>':''}</div>
      <div class="list-tools"><div class="filter-pair"><input id="diagnostics-filter" type="search" aria-label="搜索设备" placeholder="班级、设备或版本">
      <select id="route-filter" aria-label="筛选观看线路"><option value="">全部线路</option><option value="relay">有中继</option><option value="direct">有直连</option></select></div><div class="tabline"></div></div>
      <div id="diagnostics-list"></div><div class="pager"></div>
      <div class="hint">单纯离线不计入待排查。线路按当前观看连接统计。</div>
    </section></div>${settings?settingsPanel(settings):''}
    <dialog class="drawer" id="diagnostic-detail"><div class="between"><strong>设备详情</strong><button aria-label="关闭">×</button></div><div id="detail-content"></div></dialog>`,'<small id="refreshed"></small>');
  let schoolId='',filter=platform?'issue':'all',page=1,detailId,schools;
  const drawer=$('#diagnostic-detail'),sheet=$('#schools-sheet');
  drawer.querySelector('button').onclick=()=>drawer.close();
  function updateDetail(){
    const d=data.devices.find(x=>x.id===detailId);
    if(!d){drawer.close();return;}
    const open=$('#detail-content details')?.open;
    $('#detail-content').innerHTML=detail(d);
    if(open&&$('#detail-content details'))$('#detail-content details').open=true;
  }
  function selectSchool(id){
    schoolId=id;filter=id?'all':'issue';
    $('#route-filter').value='';$('#diagnostics-filter').value='';
    if(sheet.open)sheet.close();
    renderSchools();reset();
  }
  function schoolRows(list){
    return list.map(s=>`<button class="school-row" aria-pressed="${s.id===schoolId}" data-school="${s.id}">
      <span class="between"><b>${escape(s.name)}</b>${s.issues?`<span class="warning">${s.issues} 台待排查</span>`:''}</span>
      <small class="between"><span>${escape(s.region)}${s.lifecycle==='paused'?' · 已停用':''}</span><span>${s.online} / ${s.total} 在线</span></small>
      <progress max="${s.total||1}" value="${s.online}"></progress></button>`).join('');
  }
  function renderSchools(){
    const term=$('#school-query').value.trim().toLowerCase(), region=$('#region').value;
    const list=[...schools.values()].filter(s=>(!region||region===s.region)&&(s.name+s.region).toLowerCase().includes(term));
    $('#school-list').innerHTML=`<button class="school-row between" data-school="" aria-pressed="${!schoolId}">全部学校 <b>${schools.size} 所</b></button>${schoolRows(list)||'<div class="empty">无匹配学校</div>'}`;
  }
  function reset(){page=1;render();}
  function render(){
    const scope=schools.get(schoolId),cross=platform&&!scope;
    $('#area').textContent=scope?scope.name+' · '+scope.region+(scope.lifecycle==='paused'?' · 已停用':''):platform?'全部学校':'本校设备';
    const term=$('#diagnostics-filter').value.trim().toLowerCase(),route=$('#route-filter').value;
    const found=data.devices.filter(d=>(!scope||d.schoolId===schoolId)&&(!route||d.routes.includes(route))&&
      [d.schoolName,d.region,d.classroomName,d.name,d.diagnostics?.version].some(v=>v?.toLowerCase().includes(term)));
    tabs($('.tabline'),Object.entries(filters).map(([k,[label,test]])=>[k,label+' '+found.filter(test).length]),filter,k=>{filter=k;reset();});
    const selected=found.filter(filters[filter][1]);
    const overview=cross&&filter==='issue'&&!selected.length&&!term&&!route;
    const rows=paginate($('.pager'),overview?[...schools.values()]:selected,page,n=>{page=n;render();});
    const list=$('#diagnostics-list');
    if(overview){list.innerHTML='<div class="hint">暂无待排查设备 · 各校在线概况</div><div class="overview">'+schoolRows(rows)+'</div>';return;}
    list.innerHTML=rows.length?`<div class="device-row row-head"><span>${cross?'学校 / 班级':'班级 / 设备'}</span><span>连接</span><span>观看线路</span><span>最近问题</span><span>版本 / 最后上报</span></div>`+
      rows.map(d=>`<button class="device-row" data-device="${d.id}"><span>${cross?'<small>'+place(d)+'</small>':''}<b>${escape(d.classroomName)}</b><small>${escape(d.name)}</small></span>
        <span>${status(d)}</span><span>${routes(d)}</span><span>${warning(d)||'—'}</span>
        <span>${d.diagnostics?escape(d.diagnostics.version)+'<small>'+formatTime(d.diagnostics.receivedAt)+(d.diagnostics.stale?' · 已过期':'')+'</small>':'<small>从未上报</small>'}</span><span>›</span></button>`).join(''):'<div class="empty">暂无匹配设备</div>';
  }
  $('#diagnostics-list').onclick=e=>{
    const row=e.target.closest('button');if(!row)return;
    if(row.dataset.school){selectSchool(row.dataset.school);return;}
    detailId=row.dataset.device;updateDetail();drawer.showModal();drawer.scrollTop=0;
  };
  if(platform){
    sheet.querySelector('button').onclick=()=>sheet.close();
    $('#choose-school').onclick=()=>{sheet.append($('#school-picker'));sheet.showModal();};
    sheet.onclose=()=>{if(isCurrent())$('.schools').append($('#school-picker'));};
    $('#school-query').oninput=$('#region').onchange=renderSchools;
    $('#school-list').onclick=e=>{const row=e.target.closest('button');if(row)selectSchool(row.dataset.school);};
  }
  $('#diagnostics-filter').oninput=()=>{if(filter==='issue'&&!schoolId)filter='all';reset();};
  $('#route-filter').onchange=()=>{filter='all';reset();};
  function refresh(){
    schools=new Map(data.schools.map(s=>[s.id,{...s,issues:0,total:0,online:0}]));
    for(const d of data.devices){
      d.issue=issueFor(d);
      const s=schools.get(d.schoolId);
      if(s){if(d.status==='approved')s.total++;if(d.online)s.online++;if(d.issue)s.issues++;}
    }
    if(platform){
      if(schoolId&&!schools.has(schoolId)){schoolId='';filter='issue';page=1;}
      const region=$('#region'),previous=region.value;
      const regions=[...new Set(data.schools.map(s=>s.region))].sort();
      region.replaceChildren(new Option('全部地区',''),...regions.map(s=>new Option(s,s)));
      if(regions.includes(previous))region.value=previous;
      renderSchools();
    }
    render();
    if(drawer.open)updateDetail();
    $('#refreshed').textContent='自动刷新 · '+formatTime(Date.now()).split(' ').pop();
  }
  refresh();
  autoRefresh(isCurrent,async()=>{
    try{const latest=await api('/diagnostics');if(isCurrent()){data=latest;refresh();}}
    catch{if(isCurrent())$('#refreshed').textContent='刷新失败 · 数据可能过期';}
  });
  const form=document.querySelector('#update-settings');
  if(form)form.onsubmit=async event=>{
    event.preventDefault();event.stopPropagation();const button=form.querySelector('button');button.disabled=true;
    try {await api('/school/update-settings',{automatic:form.elements.automatic.checked,startHour:Number(form.elements.startHour.value),endHour:Number(form.elements.endHour.value)});notify('更新策略已保存');}catch(e){notify(e.message,true);}finally{button.disabled=false;}
  };
}
