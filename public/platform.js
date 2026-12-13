import { api } from './api.js';
import { formatTime } from './layout.js';
const escape = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export function watchLimitField(label, name, value, min=1) {
  return `<div class="watch-limit-field"><label>${label}（路）<input name="${name}" type="number" min="${min}" step="1" max="${Number.MAX_SAFE_INTEGER}" value="${value ?? ''}" ${value === null ? 'disabled' : 'required'}></label>
    <label class="checkbox-label"><input name="${name}Unlimited" type="checkbox" aria-label="${label}不限" ${value === null ? 'checked' : ''}>不限</label></div>`;
}
export function bindWatchLimit(form,name) {
  const limit = form.elements[name], unlimited = form.elements[name+'Unlimited'];
  unlimited.onchange = () => {
    limit.disabled = unlimited.checked;
    limit.required = !unlimited.checked;
    if (!unlimited.checked) limit.focus();
  };
  return () => unlimited.checked ? null : limit.valueAsNumber;
}
function watchDetail(record) {
  const detail = JSON.parse(record.detail);
  const sources = [detail.source === 'camera' ? '教室摄像头' : '学生端屏幕'];
  if (detail.systemAudio) sources.push('系统声音');
  if (detail.microphone) sources.push('教室麦克风');
  const result = record.action === 'watch-ended' ? ' · ' + detail.reason : '';
  return detail.classroom + ' · 请求来源 ' + sources.join('、') + result;
}
const input=(name,label,value='',type='text',extra='')=>`<label>${label}<input name="${name}" type="${type}" value="${escape(value)}" required ${extra}></label>`;

export async function mountPlatform(route,shell,notify,isCurrent,platform) {
  if((route==='audit' && platform) || route==='watch-audit') {
    const watching = route === 'watch-audit';
    let page=1;
    const load=async()=>{
      const result=await api(`${watching ? '/watch-audit' : '/platform/audit'}?page=${page}`);
      if(!isCurrent())return;
      shell(watching ? '观看审计' : '操作记录','查看平台、班级操作和观看记录。',`<nav class="dashboard-tabs" aria-label="审计记录分类">
        <a href="#"${watching?'':' aria-current="page"'}>操作记录</a><a href="#watch-audit"${watching?' aria-current="page"':''}>观看审计</a></nav>
        <section class="panel"><div class="table-scroll"><table><thead><tr><th>时间</th><th>操作人</th><th>操作与详情</th></tr></thead><tbody>${result.records.map(r=>`<tr><td>${formatTime(r.createdAt)}</td><td>${escape(r.actor)}</td><td>${escape(({'announcement-save':'保存公告','announcement-delete':'删除公告','watch-requested':'请求观看','watch-connected':'教师端报告已连接','watch-ended':'结束观看','platform-watch-limit':'调整全平台观看上限','teacher-banned':'封禁老师账号','teacher-unbanned':'解除账号封禁'})[r.action]||r.action)}<br><small>${escape(watching ? watchDetail(r) : r.detail)}</small></td></tr>`).join('')}</tbody></table></div>
        <div class="pager"><span>共 ${result.total} 条 · 第 ${page} 页</span><button class="secondary" id="audit-previous" ${page===1?'disabled':''}>上一页</button><button class="secondary" id="audit-next" ${page*50>=result.total?'disabled':''}>下一页</button></div></section>`);
      document.querySelector('#audit-previous').onclick=()=>{page--;load().catch(e=>notify(e.message,true));};
      document.querySelector('#audit-next').onclick=()=>{page++;load().catch(e=>notify(e.message,true));};
    }; await load();
  } else if(route==='announcements') {
    const result=await api('/announcements'); if(!isCurrent())return;
    const list = `<section id="announcement-list">${result.announcements.map(a=>`<article class="panel">
      <div class="between"><h2>${escape(a.title)}</h2>${platform?`<span class="status${a.published?' online':''}">${a.published?'已发布':'草稿'}</span>`:''}</div>
      <p class="announcement-body">${escape(a.body).replace(/\n/g,'<br>')}</p><p>${formatTime(a.updatedAt)}</p>
      ${platform?`<div class="actions"><button data-edit="${a.id}" class="secondary">编辑／撤下</button><button data-delete="${a.id}" class="danger">删除公告</button></div>`:''}</article>`).join('')||'<section class="panel">暂无公告</section>'}</section>`;
    const editor = `<section class="panel"><h2>编辑公告</h2><form id="announcement-form" class="dashboard-form">
      <input name="id" type="hidden">${input('title','标题','','text','maxlength="100"')}
      <label>内容<textarea name="body" required maxlength="4000" rows="5"></textarea></label>
      <label class="checkbox-label"><input name="published" type="checkbox">发布给所有老师</label>
      <div class="actions"><button>保存公告</button><button id="announcement-clear" type="button" class="secondary">清空新建</button></div>
    </form></section>`;
    shell(platform?'平台公告管理':'平台公告','公告仅在网页展示，不向教室弹幕或扬声器推送。',platform?`<div class="dashboard-split">${list}${editor}</div>`:list);
    if(!platform)return;
    const form=document.querySelector('#announcement-form');
    document.querySelector('#announcement-clear').onclick=()=>form.reset();
    form.onsubmit=async event=>{
      event.preventDefault();event.stopPropagation(); const button=form.querySelector('button');button.disabled=true;
      try {const values=Object.fromEntries(new FormData(form));await api('/platform/announcements',{...values,action:'save',published:form.elements.published.checked});await mountPlatform(route,shell,notify,isCurrent,platform);notify('公告已保存');}catch(e){notify(e.message,true);}finally{button.disabled=false;}
    };
    document.querySelector('#announcement-list').onclick=async event=>{
      const edit=event.target.closest('[data-edit]'), remove=event.target.closest('[data-delete]');
      if(edit){const a=result.announcements.find(a=>a.id===edit.dataset.edit);form.elements.id.value=a.id;form.elements.title.value=a.title;form.elements.body.value=a.body;form.elements.published.checked=!!a.published;form.scrollIntoView();}
      if(remove && confirm('确认删除这条公告？')){try{await api('/platform/announcements',{action:'delete',id:remove.dataset.delete});await mountPlatform(route,shell,notify,isCurrent,platform);}catch(e){notify(e.message,true);}}
    };
  }
}
