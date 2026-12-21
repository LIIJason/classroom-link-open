import { updateRows } from './workspace-motion.js';

export const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const $=selector=>document.querySelector(selector);
const paths={
  settings:'M3 7h5m4 0h9M3 17h9m4 0h5M8 7a2 2 0 1 0 4 0a2 2 0 1 0-4 0M12 17a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
  chevron:'M9 5l7 7-7 7',
  check:'M4 12l5 5L20 6',
  rail:'M3 4h18v16H3z M9 4v16',
  sound:'M3 9h4l5-4v14l-5-4H3z M16 8q4 4 0 8 M19 5q7 7 0 14',
  expand:'M3 9V3h6 M15 3h6v6 M21 15v6h-6 M9 21H3v-6',
  phone:'M4 3H8L10 8L7 10Q9 15 14 17L16 14L21 16V20Q20 23 13 20Q4 16 2 6Z',
  '':'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  camera:'M2 6h14v12H2z M16 10l6-4v12l-6-4',
  image:'M3 4h18v16H3z M3 16l5-5 4 4 3-3 6 6 M16 8h1',
  text:'M3 4h18v13H10l-5 4v-4H3z',
  microphone:'M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0z M5 11a7 7 0 0 0 14 0 M12 18v4',
  releases:'M3 4v6h6 M3 10a9 9 0 1 1 1 7',
  diagnostics:'M2 4h20v14H2z M12 18v3 M8 21h8 M6 11h3l2-3 3 6 2-3h2',
  devices:'M2 4h20v14H2z M12 18v3 M8 21h8',
  teachers:'M14 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M3 21v-2a7 5 0 0 1 14 0v2 M17 5a4 4 0 0 1 0 7 M19 15q3 1 3 6',
  security:'M5 10h14v11H5z M8 10V7a4 4 0 1 1 8 0v3 M12 15v2',
  protection:'M2 12h5l3-8 4 16 3-8h5',
  audit:'M4 3h16v18H4z M8 8h8 M8 12h8 M8 16h5',
  announcements:'M3 9h6l11-5v16L9 15H3z M9 9v6 M6 15l1 5h3',
};
export function navIcon(route){
  return `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${paths[route]??'M4 5l8-3 8 3v7q-1 6-8 10-7-4-8-10z M9 12l2 2 5-5'}"/></svg>`;
}
export const formatTime=n=>new Date(n).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
export const recoveryPeriod = 30 * 86400000;
export function tabs(container,labels,current,choose){
  container.innerHTML=labels.map(([value,label])=>`<button type="button" data-key="${esc(value)}" aria-pressed="${current===value}">${esc(label)}</button>`).join('');
  container.onclick=e=>{if(e.target.dataset.key)choose(e.target.dataset.key);};
}
export function paginate(container,items,page,change,size=10){
  const last=Math.max(1,Math.ceil(items.length/size));
  page=Math.min(page,last);
  container.hidden=last<=1;
  container.innerHTML=`<button class="secondary" ${page===1?'disabled':''} aria-label="上一页">‹</button> ${page} / ${last} <button class="secondary" ${page===last?'disabled':''} aria-label="下一页">›</button>`;
  container.firstElementChild.onclick=()=>change(page-1);
  container.lastElementChild.onclick=()=>change(page+1);
  return items.slice((page-1)*size,page*size);
}
export function autoRefresh(current,action,ms=15000){
  async function tick(){
    if(!current())return;
    if(!document.hidden)await action();
    if(current())setTimeout(tick,ms);
  }
  setTimeout(tick,ms);
}
const roomRoles=[['all','全部'],['owner','我负责的'],['member','我加入的']];
const matchRole=(room,role)=>role==='all'||Boolean(room.isOwner)===(role==='owner');
const roomState=room=>room.online?'在线':room.deviceId?'离线':'待绑定';
function roomBadge(room){
  const state=roomState(room);
  return `<span class="rail-state" data-state="${state}">${state}</span>`;
}
export function showClasses(shell,classes,deletedCount=0){
  const actions=`<a href="#deleted" class="button secondary">已删除班级（${deletedCount}）</a>`;
  shell('我的班级','',`<section class="room-directory">
    <div class="room-tools"><input id="class-filter" type="search" aria-label="搜索班级" placeholder="搜索班级或设备">
      <select id="class-state" aria-label="设备状态"></select>
      <div class="segments" role="group" aria-label="班级分类"></div></div>
    <div id="classes"></div><div class="pager"></div>
    <nav class="room-dock" aria-label="常用操作"><a href="#" aria-current="page">${navIcon('')}班级</a>
      <a href="#class-requests">${navIcon('teachers')}加入与移交</a>
      <a href="#guide/start">${navIcon('devices')}接入指南</a></nav>
  </section>`,actions);
  let filter='all';
  function render(page=1){
    const query=$('#class-filter').value.trim().toLowerCase();
    const found=classes.filter(c=>[c.name,c.deviceName??''].some(v=>v.toLowerCase().includes(query)))
      .sort((a,b)=>a.name.localeCompare(b.name,'zh-CN',{numeric:true}));
    const rooms=found.filter(c=>matchRole(c,filter));
    const state=$('#class-state').value;
    $('#class-state').innerHTML='<option value="">全部状态</option>'+['在线','离线','待绑定'].map(label=>
      `<option value="${label}" ${state===label?'selected':''}>${label} (${rooms.filter(c=>roomState(c)===label).length})</option>`
    ).join('');
    const rows=paginate($('.pager'),rooms.filter(c=>!state||roomState(c)===state),page,render,12);
    updateRows($('#classes'),rows.map(c=>{
      const name=esc(c.name);
      return `<article class="room-row"><a href="#classroom/${c.id}" aria-label="进入班级：${name}">${navIcon('devices')}
        <div><h3>${name}</h3><small>${c.isOwner?'班主任':'科任老师'} · ${esc(c.deviceName ?? '等待设备扫码')}${c.pendingTakeover?' · 待接管':''}</small></div>
        ${roomBadge(c)}</a>
        ${c.isOwner?`<a class="room-manage" href="#class-manage/${c.id}" aria-label="管理班级">管理</a>`:''}</article>`;
    }).join('') || '<div class="empty">暂无匹配班级</div>',row=>row.querySelector('a')?.hash);
  }
  const roles=$('.room-tools .segments');
  tabs(roles,roomRoles,filter,role=>{
    filter=role;
    for(const button of roles.children)button.setAttribute('aria-pressed',button.dataset.key===role);
    render();
  });
  $('#class-filter').oninput=$('#class-state').onchange=()=>render();render();
}

const draftsByUser = new WeakMap();

function renderClassRail(root,brand,user,current,classes){
  if (!root.querySelector('.class-rail')) {
    root.innerHTML=`<aside class="class-rail" id="class-rail" hidden>
      <div class="between">${brand}<button class="dismiss" aria-label="收起班级列表">×</button></div>
      <h2><a href="#">我的班级</a></h2>
      <input type="search" placeholder="搜索班级或设备" aria-label="搜索班级或设备">
      <div class="segments" role="group" aria-label="班级分类">
        ${roomRoles.map(([key,label])=>`<button aria-pressed="${key==='all'}" data-role="${key}">${label}</button>`).join('')}
      </div>
      <nav aria-label="班级列表"></nav>
      <footer><a href="#class-requests">${navIcon('teachers')}加入与移交</a>
      <a href="#guide">${navIcon('audit')}使用指南</a>
      <a href="#security">${navIcon('security')}${esc(user.name)}</a></footer>
    </aside><main class="watch-main"></main>`;
  }
  const rail=root.querySelector('.class-rail');
  const search=rail.querySelector('input');
  const list=rail.querySelector('nav');
  const filters=rail.querySelector('.segments');
  const ordered=classes.filter(room=>room.status==='active')
    .sort((a,b)=>a.name.localeCompare(b.name,'zh-CN',{numeric:true}));
  function render(){
    const role=filters.querySelector('[aria-pressed=true]').dataset.role;
    const query=search.value.trim().toLowerCase();
    list.innerHTML=ordered.filter(room=>
      matchRole(room,role) &&
      [room.name,room.deviceName??''].some(value=>value.toLowerCase().includes(query))
    ).map(room=>{
      return `<a href="#classroom/${room.id}" ${room.id===current.id?'aria-current="page"':''}>
        ${navIcon('devices')}<span><strong>${esc(room.name)}</strong><small>${room.isOwner?'班主任':'科任老师'} · ${esc(room.deviceName??'暂无设备')}</small></span>
        ${roomBadge(room)}</a>`;
    }).join('')||'<p>暂无匹配班级</p>';
  }
  search.oninput=render;
  filters.onclick=event=>{
    const button=event.target.closest('button');
    if(!button)return;
    for(const item of filters.children)item.setAttribute('aria-pressed',item===button);
    render();
  };
  render();
}

export function showViewer(root,brand,user,c,classes){
  const name=esc(c.name);
  const rooms=classes.filter(room=>room.status==='active');
  const canCall=user.role==='teacher';
  renderClassRail(root,brand,user,c,classes);
  const main=root.querySelector('.watch-main');
  main.innerHTML=`
    <header class="between"><button id="toggle-rail" aria-label="班级列表" aria-expanded="false" aria-controls="class-rail">${navIcon('rail')}</button><div>
    <select id="switch-class" aria-label="切换班级">${rooms.map(x=>`<option value="${x.id}" ${c.id===x.id?'selected':''}>${esc(x.name)}</option>`).join('')}</select>
    <small>${esc(c.deviceName??'待绑定')} · ${c.isOwner?'班主任':'科任老师'}</small></div>
    ${c.isOwner?`<a class="manage-current" href="#class-manage/${c.id}">管理班级</a>`:''}
    <a class="button secondary" aria-label="结束观看" title="结束观看" href="#"><span>结束观看</span></a></header>
    <div class="watch-grid"><section class="viewer">
      <div class="watch-controls"><div class="segments" role="group" aria-label="画面来源"><button id="screen-mode" aria-pressed="true">${navIcon('devices')}屏幕</button><button id="camera-mode" aria-pressed="false" disabled>${navIcon('camera')}摄像头</button></div>
      ${canCall ? `<div id="call-dial" role="group" aria-label="发起通话"><button type="button" aria-label="语音通话" title="语音通话" data-call-mode="voice">${navIcon('phone')}</button>
      <button type="button" aria-label="视频通话" title="视频通话" data-call-mode="video">${navIcon('camera')}</button></div>` : ''}</div>
      ${canCall ? '<div id="call-bar" class="watch-controls" hidden><b id="call-route" class="route"></b></div>' : ''}
      <div class="video-surface">
        ${canCall ? '<video id="call-video" autoplay playsinline muted hidden></video>' : ''}
        <video id="screen-video" autoplay playsinline muted></video>
        <video id="extra-video" autoplay playsinline muted aria-hidden="true"></video>
        <canvas id="reconnecting-frame" aria-hidden="true" hidden></canvas>
        <span id="main-video-label" hidden></span>
        <button type="button" id="swap-video" title="轻点交换画面，拖动可移动小窗" hidden><span></span><span aria-hidden="true">⇄</span></button>
        <button type="button" id="fullscreen" aria-label="全屏">⛶</button>
        <button id="reset-zoom" type="button" hidden aria-label="恢复原始大小"></button>
      </div>
      ${canCall ? `<div id="classroom-call" aria-label="教室通话">
        <div id="call-feedback"><span id="call-status" role="status" hidden></span></div>
        <div id="call-actions" role="group" aria-label="通话控制" hidden>
          <button type="button" id="call-microphone" aria-label="我的麦克风" title="我的麦克风" aria-pressed="true">${navIcon('microphone')}</button>
          <button type="button" id="call-camera" aria-label="我的摄像头" title="我的摄像头" aria-pressed="true">${navIcon('camera')}</button>
          <button type="button" id="call-hangup" class="danger">挂断</button>
        </div>
        <button type="button" id="call-play-audio" class="secondary" hidden>播放通话声音</button>
        <audio id="call-audio" autoplay hidden></audio>
      </div>` : ''}
      <div class="stream-tools">
        <div class="stream-state"><b id="route" class="route"></b><span id="watch-status" role="status"></span><button id="retry-watch" hidden>重新连接</button>
          <select id="video-quality" aria-label="画质"><option value="auto">自动</option><option value="smooth">流畅</option><option value="standard">标准</option><option value="high">高清</option></select>
          <label class="sound-control" title="接收系统声音"><input id="request-system-audio" type="checkbox" aria-label="接收系统声音">${navIcon('sound')}</label>
          <label class="sound-control" title="接收教室麦克风"><input id="request-microphone" aria-label="接收教室麦克风" type="checkbox" disabled>${navIcon('microphone')}</label>
          <button type="button" id="capture-frame" disabled aria-label="保存观看截图" title="保存观看截图">${navIcon('image')}</button></div>
        <button id="expand-view" aria-label="全屏" title="全屏">${navIcon('expand')}</button>
        <button id="toggle-notes" aria-controls="class-notes" aria-expanded="false">${navIcon('announcements')}<span>班级通知</span></button>
      </div>
      <button id="resume-audio" hidden>点此播放声音</button>
      <details id="watch-settings" class="watch-card" name="watch-panels">
      <summary>${navIcon('settings')}观看设置<small id="settings-summary"></small>${navIcon('chevron')}</summary>
      <label class="source-row"><span>${navIcon('microphone')}麦克风来源</span><select id="microphone-source" aria-label="教室麦克风来源" hidden disabled></select></label>
      <label class="source-row"><span>摄像头来源</span><select id="camera-source" aria-label="教室摄像头" hidden><option value="">默认摄像头</option></select></label>
      <div class="audio-row"><label><input id="request-dual-view" type="checkbox">直连时显示双画面</label></div>
      <small id="video-statistics"></small>
      <div id="quality-status" role="status"></div></details>
      <div id="media-permission-status" role="status"></div><div id="microphone-status" role="status"></div>
      <audio id="remote-system-audio" hidden></audio><audio id="remote-microphone-audio" hidden></audio></section>
    <details class="quick-rooms watch-card" name="watch-panels" open>
      <summary>${navIcon('')}快捷切班<small>${rooms.length} 个班级</small>${navIcon('chevron')}</summary><nav aria-label="快捷切班">
      ${rooms.map(x=>`<a href="#classroom/${x.id}" ${c.id===x.id?'aria-current="page"':''}>
        ${navIcon('devices')}<strong>${esc(x.name)}</strong>${c.id===x.id
          ? `<small><span class="current-room">当前班级</span><span class="live-room">观看中</span>${navIcon('check')}</small>`
          : roomBadge(x)}</a>`).join('')}
    </nav></details>
    <section class="composer paper" id="class-notes" hidden>
      <div class="between"><h2>班级通知</h2><button class="dismiss" aria-label="收起班级通知">×</button></div>
      <div class="segments"><button id="text-tab" aria-pressed="true">${navIcon('text')}弹幕</button><button id="voice-tab" aria-pressed="false">${navIcon('microphone')}语音</button><button id="image-tab" aria-pressed="false">截图</button></div>
      <form id="text-message"><div class="write"><textarea aria-label="通知内容" name="text" maxlength="200" rows="4" required placeholder="输入通知内容"></textarea><small id="counter">0 / 200</small></div>
        <label class="checkbox-label"><input type="checkbox" name="playChime">播放提示音</label>
        <button aria-label="发送弹幕" title="发送弹幕给${name}">发送弹幕</button></form>
      <div id="voice-pane" hidden><p>录完可试听，最长 60 秒。</p><div class="between"><button id="record-voice" class="secondary">开始录音</button><span id="record-duration">00:00</span></div><audio id="voice-preview" controls hidden></audio>
        <button id="send-voice" aria-label="发送语音" disabled>发送语音给${name}</button></div>
      <div id="image-pane" hidden>
        <input id="image-file" type="file" accept="image/png,image/jpeg" hidden>
        <button type="button" id="choose-image" aria-describedby="image-file-status">${navIcon('image')}<span>选择截图</span></button>
        <p id="image-file-status" role="status">PNG 或 JPG</p>
        <div id="image-selection" hidden>
          <img id="image-preview" alt="待发送截图预览">
          <button type="button" id="cancel-image" class="secondary small">取消选择</button>
          <div class="image-duration">
            <label for="image-duration">显示时长</label>
            <select id="image-duration">
              <option value="">手动关闭</option>
              <option value="10">10 秒</option>
              <option value="30">30 秒</option>
              <option value="60">1 分钟</option>
              <option value="300">5 分钟</option>
              <option value="custom">自定义</option>
            </select>
            <label id="image-duration-custom" hidden>自定义时长（秒）
              <input id="image-duration-seconds" type="number" min="1" max="3600" step="1" inputmode="numeric" placeholder="1–3600">
            </label>
          </div>
        </div>
        <button type="button" id="send-image" aria-label="发送截图" disabled>发送截图给${name}</button></div>
      <section id="results-pane" hidden><h3>本次发送</h3><div id="message-results" role="status"></div></section>
    </section></div>`;
  $('#switch-class').onchange=e=>location.hash='classroom/'+e.target.value;
  const count=()=>$('#counter').textContent=$('textarea').value.length+' / 200';
  // Keep the compact preview until the pointer click finishes (blur fires first).
  const grid=$('.watch-grid'), text=$('textarea');
  if(!draftsByUser.has(user))draftsByUser.set(user,new Map());
  const drafts=draftsByUser.get(user);
  const draft=drafts.get(c.id)??{text:'',playChime:false};
  const chime=$('#text-message').elements.playChime;
  text.value=draft.text;
  chime.checked=draft.playChime;
  count();
  let expandTimer;
  text.onfocus=()=>{ clearTimeout(expandTimer); grid.classList.add('composing'); };
  text.onblur=()=>{ expandTimer=setTimeout(()=>grid.classList.remove('composing'),350); };
  text.oninput=chime.onchange=()=>{
    count();
    draft.text=text.value;
    draft.playChime=chime.checked;
    if(text.value)drafts.set(c.id,draft);
    else drafts.delete(c.id);
  };
  $('#text-message').onreset=()=>{
    draft.text='';
    draft.playChime=false;
    draft.pending=null;
    drafts.delete(c.id);
    $('#counter').textContent='0 / 200';
  };
  const panes={text:$('#text-message'),voice:$('#voice-pane'),image:$('#image-pane')};
  for(const active of Object.keys(panes))$(`#${active}-tab`).onclick=()=>{
    for(const [kind,pane] of Object.entries(panes)){
      $(`#${kind}-tab`).setAttribute('aria-pressed',kind===active);
      pane.hidden=kind!==active;
    }
    if(active!=='voice')$('#voice-preview').pause();
  };
  $('#expand-view').onclick=$('#fullscreen').onclick=()=>{
    const surface=$('.video-surface');
    const video=$('.viewer[data-call-picture] .video-surface:not([data-call-screen-main]) #call-video') ??
      $('.video-surface[data-extra-main] #extra-video') ?? $('#screen-video');
    if(document.fullscreenElement===surface)document.exitFullscreen().catch(()=>{});
    else if(surface.requestFullscreen)surface.requestFullscreen().catch(()=>video.webkitEnterFullscreen?.());
    else video.webkitEnterFullscreen?.();
  };
  return draft;
}
