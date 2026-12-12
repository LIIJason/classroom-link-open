export const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const $=selector=>document.querySelector(selector);
const paths={
  '':'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  camera:'M2 6h14v12H2z M16 10l6-4v12l-6-4',
  image:'M3 4h18v16H3z M3 16l5-5 4 4 3-3 6 6 M16 8h1',
  text:'M3 4h18v13H10l-5 4v-4H3z',
  microphone:'M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0z M5 11a7 7 0 0 0 14 0 M12 18v4',
  schools:'M2 10l10-7 10 7 M4 10v10h16V10 M10 20v-6h4v6',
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
export function showClasses(shell,classes,user,deletedCount=0){
  const admin=user.role==='school_admin';
  const actions=admin?`<a href="#deleted" class="button secondary">已删除班级（${deletedCount}）</a><button id="new-class">＋ 添加班级</button>`:'';
  shell(admin?'班级管理':'我的班级',user.schoolName,`
    ${admin?'<form data-action="create-classroom" class="inline-form panel" hidden><label>班级名称<input name="name" required maxlength="60" placeholder="例如 七年级一班"></label><button>添加班级</button></form>':''}
    <section class="paper">
      <div class="list-tools"><input id="class-filter" type="search" aria-label="搜索班级" placeholder="搜索班级${admin?'或设备':''}"><div class="tabline"></div></div>
      <div id="classes"></div><div class="pager"></div>
    </section>`,actions);
  if(admin){
    const form=$('[data-action=create-classroom]');
    $('#new-class').onclick=()=>{form.hidden=!form.hidden;if(!form.hidden)form.elements.name.focus();};
    if(!classes.length)$('#new-class').click();
  }
  const states={online:'在线',offline:'离线',pending:'待绑定',paused:'已停用'};
  const state=c=>c.status==='paused'?'paused':c.online?'online':c.deviceId?'offline':'pending';
  let filter='all';
  function render(page=1){
    const query=$('#class-filter').value.trim().toLowerCase();
    const found=classes.filter(c=>[c.name,c.deviceName??''].some(v=>v.toLowerCase().includes(query)))
      .sort((a,b)=>a.name.localeCompare(b.name,'zh-CN',{numeric:true}));
    tabs($('.tabline'),[['all','全部 '+found.length],...Object.entries(states).filter(([s])=>admin||s!=='paused').map(([s,l])=>[s,l+' '+found.filter(c=>state(c)===s).length])],filter,s=>{filter=s;render();});
    const rows=paginate($('.pager'),found.filter(c=>filter==='all'||state(c)===filter),page,render,admin?10:12);
    $('#classes').className=admin?'':'class-tiles';
    $('#classes').innerHTML=(!rows.length?'<div class="empty">暂无匹配班级</div>':admin?'<div class="class-row row-head"><span>班级</span><span>绑定设备</span><span>连接状态</span><span>上报版本</span><span>已授权老师</span></div>':'')+
    rows.map(c=>{
      const paused=c.status==='paused', name=esc(c.name);
      const label=`<span class="status ${state(c)}">${states[state(c)]}</span>`;
      if(!admin)return `<a class="class-tile" href="#classroom/${c.id}">${label}<h3>${name}</h3><span>↗</span></a>`;
      const act=(key,t)=>`<button class="${key==='delete'?'danger':'secondary'} small" data-action="${key}-classroom" data-id="${c.id}" data-name="${name}">${t}</button>`;
      return `<article class="class-row"><h3>${paused?name:'<a href="#classroom/'+c.id+'">'+name+'</a>'}</h3>
      <span>${esc(c.deviceName??'—')}</span><span>${label}</span><span>${esc(c.version??'—')}</span><span>${c.teacherCount} 人</span>
      <details name="class-menu"><summary>更多 ⋯</summary><div class="pop"><button class="secondary small" data-action="classroom-media" data-id="${c.id}" data-name="${name}" data-camera="${c.shareCamera ?? ''}" data-microphone="${c.shareMicrophone ?? ''}" data-allow-calls="${c.allowCalls === 1}">媒体共享</button>${act('rename','重命名')}${paused?act('resume','恢复使用'):act('pause','停用')}${act('delete','删除班级')}</div></details></article>`;
    }).join('');
  }
  $('#class-filter').oninput=()=>render();render();
}
export function showViewer(root,brand,user,c,classes){
  const name=esc(c.name);
  const canCall=['school_admin','teacher'].includes(user.role);
  root.innerHTML=`<div class="watch-head">${brand}<span>${esc(user.schoolName)}</span><a href="#security">${esc(user.name)}</a></div>
  <main class="watch-main">
    <header class="between"><div><small>${esc(user.schoolName)}</small>
    <select id="switch-class" aria-label="切换班级">${classes.filter(x=>x.status==='active').map(x=>`<option value="${x.id}" ${c.id===x.id?'selected':''}>${esc(x.name)}</option>`).join('')}</select></div>
    <a class="button secondary" href="#">结束观看</a></header>
    <div class="watch-grid"><section class="viewer">
      <div class="watch-controls"><div class="segments" role="group" aria-label="画面来源"><button id="screen-mode" aria-pressed="true">${navIcon('devices')}屏幕</button><button id="camera-mode" aria-pressed="false" disabled>${navIcon('camera')}摄像头</button></div>
      ${canCall ? `<div id="call-dial" role="group" aria-label="发起通话"><button type="button" data-call-mode="voice">语音通话</button>
      <button type="button" data-call-mode="video">视频通话</button></div>` : ''}</div>
      ${canCall ? '<div id="call-bar" class="watch-controls" hidden><b id="call-route" class="route"></b></div>' : ''}
      <div class="video-surface">
        ${canCall ? '<video id="call-video" autoplay playsinline muted hidden></video>' : ''}
        <video id="screen-video" autoplay playsinline muted></video>
        <video id="extra-video" autoplay playsinline muted aria-hidden="true"></video>
        <canvas id="reconnecting-frame" aria-hidden="true" hidden></canvas>
        <span id="main-video-label" hidden></span>
        <button type="button" id="swap-video" title="轻点交换画面，拖动可移动小窗" hidden><span></span><span aria-hidden="true">⇄</span></button>
        <button type="button" id="fullscreen" aria-label="全屏">⛶</button>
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
      <div class="stream-state"><b id="route" class="route"></b><span id="watch-status" role="status"></span><button id="retry-watch" hidden>重新连接</button><span id="video-statistics"></span><button type="button" id="capture-frame" disabled>${navIcon('image')}保存观看截图</button></div>
      <button id="resume-audio" hidden>点此播放声音</button>
      <details id="watch-settings"><summary>观看设置</summary>
      <div class="watch-settings-selects"><select id="camera-source" aria-label="教室摄像头" hidden><option value="">默认摄像头</option></select>
      <select id="video-quality" aria-label="画质"><option value="auto">画质 · 自动</option><option value="smooth">流畅</option><option value="standard">标准</option><option value="high">高清</option></select></div>
      <div class="audio-row"><label>系统声音<input id="request-system-audio" type="checkbox" aria-label="接收系统声音"></label>
        <label>教室麦克风<input id="request-microphone" aria-label="接收教室麦克风" type="checkbox" disabled></label>
        <select id="microphone-source" aria-label="教室麦克风来源" hidden disabled></select>
        <label><input id="request-dual-view" type="checkbox">直连时显示双画面</label></div></details>
      <div id="media-permission-status" role="status"></div><div id="microphone-status" role="status"></div><div id="quality-status" role="status"></div>
      <audio id="remote-system-audio" hidden></audio><audio id="remote-microphone-audio" hidden></audio></section>
    <section class="composer paper">
      <h2>班级通知</h2>
      <div class="segments"><button id="text-tab" aria-pressed="true">${navIcon('text')}弹幕</button><button id="voice-tab" aria-pressed="false">${navIcon('microphone')}语音</button><button id="image-tab" aria-pressed="false">截图</button></div>
      <form id="text-message"><div class="write"><textarea aria-label="通知内容" name="text" maxlength="200" rows="4" required placeholder="输入通知内容"></textarea><small id="counter">0 / 200</small></div>
        <button aria-label="发送弹幕">发送弹幕给${name}</button></form>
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
    </section></div>
  </main>`;
  $('#switch-class').onchange=e=>location.hash='classroom/'+e.target.value;
  const count=()=>$('#counter').textContent=$('textarea').value.length+' / 200';
  // Keep the compact preview until the pointer click finishes (blur fires first).
  const grid=$('.watch-grid'), text=$('textarea');
  let expandTimer;
  text.onfocus=()=>{ clearTimeout(expandTimer); grid.classList.add('composing'); };
  text.onblur=()=>{ expandTimer=setTimeout(()=>grid.classList.remove('composing'),350); };
  text.oninput=count;
  $('#text-message').onreset=()=>$('#counter').textContent='0 / 200';
  const panes={text:$('#text-message'),voice:$('#voice-pane'),image:$('#image-pane')};
  for(const active of Object.keys(panes))$(`#${active}-tab`).onclick=()=>{
    for(const [kind,pane] of Object.entries(panes)){
      $(`#${kind}-tab`).setAttribute('aria-pressed',kind===active);
      pane.hidden=kind!==active;
    }
    if(active!=='voice')$('#voice-preview').pause();
  };
  $('#fullscreen').onclick=()=>{
    const surface=$('.video-surface');
    const video=$('.viewer[data-call-picture] .video-surface:not([data-call-screen-main]) #call-video') ??
      $('.video-surface[data-extra-main] #extra-video') ?? $('#screen-video');
    if(document.fullscreenElement===surface)document.exitFullscreen().catch(()=>{});
    else if(surface.requestFullscreen)surface.requestFullscreen().catch(()=>video.webkitEnterFullscreen?.());
    else video.webkitEnterFullscreen?.();
  };
}
