import {$,formatTime,tabs,paginate,autoRefresh} from './layout.js';
import {routeNames} from './watch-route.js';
import {api} from './api.js';
const escape=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const errors={'none':'无已记录错误','permission-denied':'采集权限被拒绝','device-missing':'未找到采集设备','device-busy':'设备忙或无法打开','constraints':'设备不支持所选参数','device-ended':'采集设备已断开','media-connection':'媒体连接失败','capture-failed':'采集失败','renderer-crashed':'界面进程异常退出','voice-cleanup':'语音缓存清理失败','journal-write':'消息记录写入失败，请检查磁盘空间和写入权限','network':'网络连接失败','server-unavailable':'平台暂不可用'};
const startupLabels={ready:'启动完成',starting:'启动未完成',failed:'启动失败'};
const startupStages={data:'读取本地数据',windows:'加载窗口',tray:'初始化系统托盘',ready:'程序就绪'};
const updateResults={updated:'升级成功','rolled-back':'已回退',failed:'升级失败'};
const updateErrors={network:'网络错误',signature:'签名校验失败',hash:'文件校验失败',disk:'磁盘空间不足或文件读写失败',busy:'设备忙或暂不允许安装',installer:'安装器失败',startup:'新版启动失败',rollback:'回退失败',unsupported:'当前环境不支持'};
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
const warning=d=>d.issue?'<span class="warning">'+d.issue+'</span>':'';
function detail(d){
  const u=d.update,r=d.diagnostics;
  const kv=(a,b)=>`<div class="between kv"><span>${a}</span><b>${b}</b></div>`;
  const rights=(ok,n)=>(ok==null?'等待班级共享设置':ok?'已授权':'未授权')+' · '+(n==null?'数量未知':n+' 台');
  return `<div class="between"><h2>${escape(d.classroomName)}</h2>${status(d)}</div>
    <p>一体机：${escape(d.name)}<br>班主任：${escape(d.ownerAccount ?? '—')}</p>${warning(d)}
    ${u?.status==='unconfirmed'?'<p>请求安装已超过 10 分钟，请核对网络和实际版本。</p>':''}
    <div class="routebox"><div class="between"><h3>当前观看线路</h3>共 ${d.routes.length} 路</div>
      <div class="route-share" aria-hidden="true">${d.routes.slice().sort().map(r=>`<i data-route="${r}"></i>`).join('')}</div>${routes(d)}</div>
    ${d.routes.map((type,n)=>kv('观看连接 '+(n+1),badge(type))).join('')}
    ${kv('最近直连探测',directProbeLabels[d.directProbe?.result]??'暂无结果')}
    ${d.directProbe?`<small>${formatTime(d.directProbe.at)}</small>`:''}
    <h3>网络自检</h3>
    ${kv('系统公网 IPv6 地址',r?.network?.ipv6==='no-global-address'?'未发现':
      ['reachable','unreachable','default-route-ignored'].includes(r?.network?.ipv6)?'已获取':'未知')}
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
const filters={all:['全部',()=>true],online:['在线',d=>d.online],offline:['离线',d=>!d.online&&d.status==='approved'],issue:['待排查',d=>!!d.issue]};
function routeSummary(data) {
  if (!data.routeStats) return '';
  const rate = (n,d) => d ? Math.round(100*n/d)+'%（'+n+'/'+d+'）' : '—（0/0）';
  const modes = {watch:'普通观看',voice:'语音通话',video:'视频通话'};
  const summary = Object.entries(data.routeStats.modes).map(([key,m])=>{
    const known = m.firstDirect + m.firstRelay;
    return '<p><b>'+modes[key]+' · '+m.total+' 次</b><br>首次直连 '+rate(m.firstDirect,known)+
      ' · 首次线路未知 '+(m.total-known)+' · 中继转直连 '+rate(m.converted,m.firstRelay)+
      '<br>直连 IPv4 '+rate(m.v4,m.direct)+' · IPv6 '+rate(m.v6,m.direct)+' · 地址族未知 '+(m.direct-m.v4-m.v6)+
      '<br>未直连的最近失败原因　候选不足 '+m.address+' · 连通失败 '+m.connect+' · 其他 '+m.other+
      ' · 无结果 '+(m.total-m.direct-m.address-m.connect-m.other)+'</p>';
  }).join('');
  const candidates = ['未知','仅见 IPv4','已见 IPv6','IPv4 和 IPv6'];
  const routes = {4:'IPv4 直连',6:'IPv6 直连',direct:'直连（地址族未知）',relay:'中继',unknown:'未知'};
  const rooms = data.routeStats.rooms.map(r=>
    '<p><b>'+escape(r.name)+'</b> · 累计中继 '+Math.floor(r.relayMs/1000)+' 秒 · '+routes[r.route]+
    '<br>最近会话候选　老师端 '+candidates[r.teacher]+' · 一体机 '+candidates[r.student]+'</p>').join('');
  return '<small>服务启动以来，含进行中和最近 2000 次已结束会话。首次按首个已知线路，转换按首次中继，地址族按曾直连会话的最近已知结果。每次会话只计一次。</small>'+
    summary+'<b>各班累计中继时长与最近会话</b>'+(rooms || '<p>暂无记录</p>');
}

export async function mountDeviceHealth(shell,isCurrent){
  let data=await api('/diagnostics');if(!isCurrent())return;
  shell('设备诊断','',`
    <details class="paper"><summary>直连成功率与中继时长</summary><div id="route-summary"></div></details>
    <section class="paper">

      <div class="list-tools"><div class="filter-pair"><input id="diagnostics-filter" type="search" aria-label="搜索设备" placeholder="班级、设备、班主任账号或版本">
      <select id="route-filter" aria-label="筛选观看线路"><option value="">全部线路</option><option value="relay">有中继</option><option value="direct">有直连</option></select></div><div class="tabline"></div></div>
      <div id="diagnostics-list"></div><div class="pager"></div>
      <div class="hint">单纯离线不计入待排查。线路按当前观看连接统计。</div>
    </section>
    <dialog class="drawer" id="diagnostic-detail"><div class="between"><strong>设备详情</strong><button aria-label="关闭">×</button></div><div id="detail-content"></div></dialog>`,'<small id="refreshed"></small>');
  let filter='all',page=1,detailId;
  const drawer=$('#diagnostic-detail');
  drawer.querySelector('button').onclick=()=>drawer.close();
  function updateDetail(){
    const d=data.devices.find(x=>x.id===detailId);
    if(!d){drawer.close();return;}
    const open=$('#detail-content details')?.open;
    $('#detail-content').innerHTML=detail(d);
    if(open&&$('#detail-content details'))$('#detail-content details').open=true;
  }
  function reset(){page=1;render();}
  function render(){
    const term=$('#diagnostics-filter').value.trim().toLowerCase(),route=$('#route-filter').value;
    const found=data.devices.filter(d=>(!route||d.routes.includes(route))&&
      [d.classroomName,d.name,d.ownerAccount,d.ownerEmail,d.diagnostics?.version].some(v=>v?.toLowerCase().includes(term)));
    tabs($('.tabline'),Object.entries(filters).map(([k,[label,test]])=>[k,label+' '+found.filter(test).length]),filter,k=>{filter=k;reset();});
    const selected=found.filter(filters[filter][1]);
    const rows=paginate($('.pager'),selected,page,n=>{page=n;render();});
    const list=$('#diagnostics-list');
    list.innerHTML=rows.length?`<div class="device-row row-head"><span>班级 / 一体机 / 班主任</span><span>连接</span><span>观看线路</span><span>最近问题</span><span>版本 / 最后上报</span></div>`+
      rows.map(d=>`<button class="device-row" data-device="${d.id}"><span><b>${escape(d.classroomName)}</b><small>${escape(d.name)}</small><small>班主任：${escape(d.ownerAccount ?? '—')}</small></span>
        <span>${status(d)}</span><span>${routes(d)}</span><span>${warning(d)||'—'}</span>
        <span>${d.diagnostics?escape(d.diagnostics.version)+'<small>'+formatTime(d.diagnostics.receivedAt)+(d.diagnostics.stale?' · 已过期':'')+'</small>':'<small>从未上报</small>'}</span><span>›</span></button>`).join(''):'<div class="empty">暂无匹配设备</div>';
  }
  $('#diagnostics-list').onclick=e=>{
    const row=e.target.closest('button');if(!row)return;
    detailId=row.dataset.device;updateDetail();drawer.showModal();drawer.scrollTop=0;
  };
  $('#diagnostics-filter').oninput=()=>{if(filter==='issue')filter='all';reset();};
  $('#route-filter').onchange=()=>{filter='all';reset();};
  function refresh(){
    $('#route-summary').innerHTML=routeSummary(data);
    for (const device of data.devices) device.issue=issueFor(device);
    render();
    if(drawer.open)updateDetail();
    $('#refreshed').textContent='自动刷新 · '+formatTime(Date.now()).split(' ').pop();
  }
  refresh();
  autoRefresh(isCurrent,async()=>{
    try{const latest=await api('/diagnostics');if(isCurrent()){data=latest;refresh();}}
    catch{if(isCurrent())$('#refreshed').textContent='刷新失败 · 数据可能过期';}
  });
}
