import { api } from './api.js';
import { formatTime, recoveryPeriod } from './layout.js';
const escape = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const labels = { edit:'修改学校资料', pause:'停用学校', 'pause-unbind':'停用学校并解绑全部设备', unbind:'解绑全部设备', resume:'恢复学校', limits:'资源限额', close:'注销学校', restore:'恢复已注销学校', purge:'永久删除学校', reset:'重置管理员密码', handover:'更换学校管理员' };
export function watchLimitField(label, value) {
  return `<label>${label}<input name="maxWatches" type="number" min="1" step="1" max="${Number.MAX_SAFE_INTEGER}" value="${value ?? ''}" ${value === null ? 'disabled' : 'required'}></label>
    <label class="checkbox-label"><input name="unlimited" type="checkbox" ${value === null ? 'checked' : ''}>不限</label>`;
}
export function bindWatchLimit(form) {
  const { unlimited, maxWatches } = form.elements;
  unlimited.onchange = () => {
    maxWatches.disabled = unlimited.checked;
    maxWatches.required = !unlimited.checked;
    if (!unlimited.checked) maxWatches.focus();
  };
  return () => unlimited.checked ? null : maxWatches.valueAsNumber;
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
  if(['schools','schools-closed'].includes(route) && platform) {
    const history=route==='schools-closed';
    const result=await api('/platform/schools');
    if(!isCurrent()) return;
    shell(history?'已注销学校':'学校管理',
      history?'注销后 30 天内可恢复，期满后可选择永久删除。':'管理已开通的学校及资源限额。',
      '<section class="panel"><label>搜索学校或地区<input id="school-filter" type="search"></label><p id="school-count"></p></section><section id="school-list"></section>',
      history?'<a class="button secondary" href="#schools">← 返回学校管理</a>':'<a class="button secondary" id="closed-schools-link" href="#schools-closed">已注销学校</a>');
    const list=document.querySelector('#school-list');
    const render=()=>{
      const query=document.querySelector('#school-filter').value.trim();
      const closed=result.schools.filter(s=>s.lifecycle==='closed');
      const historyLink=document.querySelector('#closed-schools-link');
      if(historyLink)historyLink.textContent=`已注销学校（${closed.length}）`;
      const entries=history?closed:result.schools.filter(s=>s.status==='approved'&&s.lifecycle!=='closed');
      const schools=entries.filter(s=>s.name.includes(query)||s.region.includes(query));
      document.querySelector('#school-count').textContent=`共 ${schools.length} 所学校`;
      list.innerHTML=schools.map(s=>{
        const actionButton=(action)=>`<button class="${['purge','pause-unbind','unbind'].includes(action)?'danger':'secondary'} small" data-school="${s.id}" data-operation="${action}">${labels[action]}</button>`;
        if(history) {
          const deadline=s.closedAt+recoveryPeriod;
          const canRestore=Date.now()<deadline;
          return `<article class="panel"><h2>${escape(s.name)}</h2><p>${escape(s.region)}</p><p>注销时间 ${formatTime(s.closedAt)}<br>${canRestore?'可恢复至':'恢复期已满于'} ${formatTime(deadline)}</p>
            <div class="actions">${actionButton('unbind')}${actionButton(canRestore?'restore':'purge')}</div></article>`;
        }
        const paused=s.lifecycle==='paused';
        const actions=['edit','limits',...(paused?['resume']:['pause','pause-unbind']),'reset','handover',...(paused?['close']:[])];
        return `<article class="panel"><h2>${escape(s.name)}</h2><p>${escape(s.region)} · ${escape(s.contact)} · ${escape(s.phone)}</p><p>${paused?'已停用':'正常'}</p>
          <p>班级 ${s.classroomCount}/${s.maxClasses} · 在线设备 ${s.onlineDevices}/${s.maxDevices} · 观看 ${s.watches}/${s.maxWatches ?? '不限'}</p>
          <p>学校管理员：${s.administrators.map(a=>escape(`${a.name}（${a.username}）`)).join('、')||'暂无'}</p>
          <div class="actions">${actions.map(actionButton).join('')}</div></article>`;
      }).join('')||`<div class="panel">${history&&!query?'暂无已注销学校':'没有匹配学校'}</div>`;
    };
    document.querySelector('#school-filter').oninput=render; render();
    list.onclick=event=>{
      const button=event.target.closest('[data-operation]'); if(!button)return;
      const school=result.schools.find(s=>s.id===button.dataset.school);
      schoolDialog(school,button.dataset.operation,async()=>{
        const fresh=await api('/platform/schools');
        if(!isCurrent())return;
        result.schools=fresh.schools; render();
      },notify);
    };
  } else if((route==='audit' && platform) || route==='watch-audit') {
    const watching = route === 'watch-audit';
    let page=1;
    const load=async()=>{
      const result=await api(`${watching ? '/watch-audit' : '/platform/audit'}?page=${page}`);
      if(!isCurrent())return;
      shell(watching ? '观看审计' : '操作记录', watching ? '' : '记录学校审批、资料修改、账号交接和公告操作。',`<section class="panel"><p>共 ${result.total} 条 · 第 ${page} 页</p><div class="actions"><button id="audit-previous" ${page===1?'disabled':''}>上一页</button><button id="audit-next" ${page*50>=result.total?'disabled':''}>下一页</button></div><div class="table-scroll"><table><thead><tr><th>时间</th><th>操作人</th><th>学校</th><th>操作与详情</th></tr></thead><tbody>${result.records.map(r=>`<tr><td>${new Date(r.createdAt).toLocaleString('zh-CN')}</td><td>${escape(r.actor)}</td><td>${escape(r.school||'平台')}</td><td>${escape(labels[r.action]||({'school-approved':'批准学校','school-rejected':'拒绝学校','password-reset-link':'生成密码重置链接','handover-link':'生成管理员交接链接','password-reset-complete':'密码重置完成','handover-complete':'管理员交接完成','announcement-save':'保存公告','announcement-delete':'删除公告','watch-requested':'请求观看','watch-connected':'教师端报告已连接','watch-ended':'结束观看','platform-watch-limit':'调整全平台观看上限'})[r.action]||r.action)}<br><small>${escape(watching ? watchDetail(r) : r.detail)}</small></td></tr>`).join('')}</tbody></table></div></section>`);
      document.querySelector('#audit-previous').onclick=()=>{page--;load().catch(e=>notify(e.message,true));};
      document.querySelector('#audit-next').onclick=()=>{page++;load().catch(e=>notify(e.message,true));};
    }; await load();
  } else if(route==='announcements') {
    const result=await api('/announcements'); if(!isCurrent())return;
    shell(platform?'平台公告管理':'平台公告','公告仅在网页展示，不向教室弹幕或扬声器推送。',`${platform?'<section class="panel"><h2>编辑公告</h2><form id="announcement-form"><input name="id" type="hidden">'+input('title','标题','','text','maxlength="100"')+'<label>内容<textarea name="body" required maxlength="4000" rows="5"></textarea></label><label><input name="published" type="checkbox">发布给所有学校</label><div class="actions"><button>保存公告</button><button id="announcement-clear" type="button" class="secondary">清空新建</button></div></form></section>':''}<section id="announcement-list">${result.announcements.map(a=>`<article class="panel"><h2>${escape(a.title)}</h2><p class="announcement-body">${escape(a.body).replace(/\n/g,'<br>')}</p><p>${new Date(a.updatedAt).toLocaleString('zh-CN')}${platform?(a.published?' · 已发布':' · 草稿'):''}</p>${platform?`<div class="actions"><button data-edit="${a.id}" class="secondary">编辑／撤下</button><button data-delete="${a.id}" class="danger">删除公告</button></div>`:''}</article>`).join('')||'<section class="panel">暂无公告</section>'}</section>`);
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

function schoolDialog(school,action,onSaved,notify) {
  const dialog=document.createElement('dialog');
  const unbinding = action === 'pause-unbind' || action === 'unbind';
  let fields='';
  if(action==='edit') fields=input('name','学校名称',school.name)+input('region','所在地区',school.region)+input('contact','联系人',school.contact)+input('phone','联系电话',school.phone,'tel');
  if(action==='limits') fields='<p>降低限额将立即结束超额观看或断开超额在线设备；设备绑定保留。班级超限时限制新增，不删除已有班级。</p>'+input('maxClasses','班级数量上限',school.maxClasses,'number','min="1" max="5000"')+input('maxDevices','在线设备上限',school.maxDevices,'number','min="1" max="5000"')+watchLimitField('同时观看上限',school.maxWatches);
  if(action==='reset') fields='<label>学校管理员<select name="userId" required>'+school.administrators.filter(a=>a.active).map(a=>`<option value="${a.id}">${escape(a.name+'（'+a.username+'）')}</option>`).join('')+'</select></label><p>生成30分钟内有效、仅可使用一次的链接，由你交给核实过身份的学校管理员。</p>';
  if(action==='handover') fields=input('username','新管理员账号（邮箱或用户名）','','text','minlength="3" maxlength="254"')+input('name','新管理员姓名','','text','minlength="2" maxlength="40"')+'<p>交接链接24小时有效。新管理员设置密码后，原管理员立即失去管理权限并退出登录。</p>';
  if(action==='close') fields='<p>注销将暂停学校服务，保留30天。期满后仍需再次确认，才会永久删除数据。</p>';
  if(action==='purge') fields='<p>将永久删除该校账号、班级、设备绑定和消息。此操作无法在网页中撤销。</p>';
  if(action==='pause') fields='<p>停用期间会断开在线设备，设备绑定和待审批申请会保留。</p>';
  if(unbinding) fields=`<p data-unbind-counts role="status"></p><p>确认后将断开在线设备，作废全部旧绑定并取消待审批的设备申请。${action==='unbind'?'学校仍处于注销状态。':''}恢复学校后，设备须重新申请接入。班级、老师账号和班级授权会保留。</p>`;
  const sensitive=['reset','handover','close','purge'].includes(action);
  if(sensitive) fields+=input('confirmName','输入完整学校名称确认','','text','autocomplete="off"')+input('adminPassword','你的平台管理员密码','','password','autocomplete="current-password" maxlength="128"');
  if(['reset','handover'].includes(action))fields+='<label><input name="verified" type="checkbox" required>已通过学校联系人核实身份与交接授权</label>';
  dialog.innerHTML=`<form><h2>${labels[action]}：${escape(school.name)}</h2>${fields}<label>操作原因${['reset','handover'].includes(action)?'及身份核实依据':''}<textarea name="reason" required minlength="5" maxlength="500"></textarea></label><p role="alert"></p><div class="actions"><button ${unbinding?'class="danger" disabled':''}>确认${labels[action]}</button><button type="button" class="secondary" data-cancel>取消</button></div></form>`;
  const form=dialog.querySelector('form');
  const button=form.querySelector('button');
  const alert=form.querySelector('[role=alert]');
  const counts=form.querySelector('[data-unbind-counts]');
  let confirmedCounts;
  async function loadCounts() {
    confirmedCounts=undefined;
    button.disabled=true;
    counts.textContent='正在读取受影响数量…';
    try {
      confirmedCounts=await api(`/platform/schools/${school.id}/unbind-preview${action==='unbind'?'?action=unbind':''}`);
      counts.textContent=`已绑定设备 ${confirmedCounts.boundDevices} 台 · 待审批设备申请 ${confirmedCounts.pendingApplications} 条`;
    } catch(e) {
      counts.textContent='暂时无法获取受影响数量，请关闭后重新打开。';
      alert.textContent=e.message;
    } finally {
      button.disabled=!confirmedCounts;
    }
  }
  const close=()=>{dialog.querySelector('form')?.reset();dialog.close();dialog.remove();};
  const watchLimit = action==='limits' ? bindWatchLimit(form) : null;
  dialog.oncancel=event=>{event.preventDefault();close();};
  dialog.querySelector('[data-cancel]').onclick=close;
  form.onsubmit=async event=>{
    event.preventDefault();
    if(button.disabled) return;
    button.disabled=true;
    alert.textContent='';
    try {
      const values=Object.fromEntries(new FormData(form));
      if (watchLimit) {
        values.maxClasses = Number(values.maxClasses);
        values.maxDevices = Number(values.maxDevices);
        values.maxWatches = watchLimit();
        delete values.unlimited;
      }
      const account=['reset','handover'].includes(action);
      const result=await api(`/platform/schools/${school.id}/${account?'account-link':'manage'}`,{...values,action,purpose:action,verified:form.elements.verified?.checked,confirmedCounts});
      form.reset(); await onSaved();
      if(account){dialog.innerHTML='<h2>一次性链接已生成</h2><p>仅交给已核实身份的学校管理员，不要公开分享。</p><label>链接<input id="account-link-result" readonly></label><p id="account-link-expiry"></p><button id="account-link-close">关闭</button>';dialog.querySelector('input').value=result.url;dialog.querySelector('#account-link-expiry').textContent='有效期至 '+new Date(result.expiresAt).toLocaleString('zh-CN');dialog.querySelector('button').onclick=close;}
      else {close();notify('操作已保存');}
    }catch(e){
      alert.textContent=e.message;
      if(unbinding && e.status===409) await loadCounts();
      if(form.elements.adminPassword)form.elements.adminPassword.value='';
    }finally{button.disabled=unbinding && !confirmedCounts;}
  };
  document.body.append(dialog);dialog.showModal();
  if(unbinding) void loadCounts();
}
