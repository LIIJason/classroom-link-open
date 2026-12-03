import { api } from './api.js';

export const accountAuditLabels = {
  'school-admin-invite':'邀请管理员',
  'school-admin-cancel':'撤销邀请',
  'school-admin-accepted':'接受管理员邀请',
  'school-admin-recover':'发送重置邮件',
  'school-admin-revoke':'撤销管理员权限',
  'account-email-bound':'绑定邮箱',
  'account-email-changed':'更换邮箱',
  'email-password-reset-requested':'申请邮箱重置密码',
  'email-password-reset-complete':'通过邮箱重置密码',
  'mfa-recovery-complete':'完成验证器恢复',
  'mfa-recovery-request':'发起验证器恢复',
};

const escape = value => String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const actionLabels={invite:'发送邀请',cancel:'撤销邀请',recover:'发送重置邮件',revoke:'撤销管理员权限'};
const factors='<label>当前账号密码<input name="password" type="password" maxlength="128" autocomplete="current-password" required></label>';

export async function mountSchoolAdministrators(shell, notify, isCurrent, leaveSession) {
  const {administrators,teachers,invitations,records,actorId,emailAvailable}=await api('/school/administrators');
  if(!isCurrent())return;
  const identity=user=>escape(`${user.name}（${user.username}）`);
  const button=(action,id)=>`<button type="button" class="small secondary" data-admin-operation="${action}" data-target="${escape(id)}">${actionLabels[action]}</button>`;
  shell('学校管理员','管理本校管理员、办理交接和协助恢复账号。',`
    <section class="panel"><h2>在职管理员</h2><p>建议至少设置两名管理员。接任者接受邀请后，离任者可以退出交接。</p>
      <ul>${administrators.map(admin=>`<li><strong>${identity(admin)}</strong> ${admin.id===actorId?' · 你':''}
        <div class="actions">${admin.id!==actorId&&admin.hasEmail&&emailAvailable?button('recover',admin.id):''}
        ${administrators.some(other=>other.id!==admin.id)?button('revoke',admin.id):''}</div></li>`).join('')}</ul></section>
    <section class="panel"><h2>邀请接任者或备用管理员</h2><p>从已获批的本校老师中选择。邀请有效期为 24 小时，受邀老师登录后可在「管理员邀请」中接受。</p>
      ${teachers.length?`<form id="school-invite-admin"><label>本校老师<select name="target" required><option value="">请选择</option>${teachers.map(teacher=>`<option value="${escape(teacher.id)}">${identity(teacher)}</option>`).join('')}</select></label><button>邀请管理员</button></form>`:''}
      ${invitations.length?`<ul>${invitations.map(invite=>`<li>${identity(invite)} · ${new Date(invite.expiresAt).toLocaleString('zh-CN')} 到期 ${button('cancel',invite.id)}</li>`).join('')}</ul>`:'<p>没有待接受的邀请。</p>'}</section>
    <section class="panel"><h2>最近账号操作</h2>${records.length?`<ul>${records.map(row=>{
      const detail=JSON.parse(row.detail);
      return `<li>${new Date(row.createdAt).toLocaleString('zh-CN')} · ${escape(row.actor)} · ${escape(accountAuditLabels[row.action]??row.action)}${detail.username?' · '+escape(detail.username):''}${detail.reason?' · '+escape(detail.reason):''}</li>`;
    }).join('')}</ul>`:'<p>暂无操作记录。</p>'}</section>`);
  const refresh=()=>mountSchoolAdministrators(shell,notify,isCurrent,leaveSession);
  const inviteForm=document.querySelector('#school-invite-admin');
  if(inviteForm)inviteForm.onsubmit=event=>{
    event.preventDefault();event.stopPropagation();
    const target=teachers.find(teacher=>teacher.id===inviteForm.elements.target.value);
    if(target)openOperation('invite',target);
  };
  for(const control of document.querySelectorAll('[data-admin-operation]')) {
    control.onclick=()=>openOperation(control.dataset.adminOperation,[...administrators,...invitations].find(target=>target.id===control.dataset.target));
  }
  function openOperation(action,target) {
    const dialog=document.createElement('dialog');
    const recovery=action==='recover';
    dialog.innerHTML=`<h2>${actionLabels[action]} · ${identity(target)}</h2>
      ${action==='revoke'?'<p>该账号会退出当前会话并停用。若仍需使用老师功能，可在「老师与权限」中重新审批并分配班级。</p>':''}
      <form>${factors}<label>操作原因或身份核实依据<textarea name="reason" minlength="5" maxlength="500" required></textarea></label>
      ${recovery?'<label><input type="checkbox" name="verified" required>已核实对方身份及恢复请求</label>':''}
      <div class="actions"><button>确认${actionLabels[action]}</button><button type="button" class="secondary" data-close>取消</button></div><p role="alert"></p></form>`;
    document.body.append(dialog);
    dialog.onclose=()=>dialog.remove();
    dialog.querySelector('[data-close]').onclick=()=>dialog.close();
    const form=dialog.querySelector('form');
    form.onsubmit=async event=>{
      event.preventDefault();
      const submit=form.querySelector('button');submit.disabled=true;
      try{
        const body=Object.fromEntries(new FormData(form));
        await api(`/school/administrators/${encodeURIComponent(target.id)}/${action}`,{...body,verified:form.elements.verified?.checked});
        dialog.close();
        if(action==='revoke' && target.id===actorId){leaveSession('交接已完成，你的管理员账号已退出');return;}
        notify(actionLabels[action]+'成功');
        if(isCurrent())await refresh();
      }catch(e){const error=form.querySelector('[role=alert]');if(form.isConnected)error.textContent=e.message;else notify(e.message,true);}
      finally{submit.disabled=false;}
    };
    dialog.showModal();
  }
}

export async function mountAdministratorInvitation(shell, notify, isCurrent, leaveSession) {
  const {invitation}=await api('/school/administrator-invitation');
  if(!isCurrent())return;
  shell('管理员邀请','查看本校给你的管理员邀请。',`<section class="panel">${invitation
    ?`<p>${escape(invitation.inviter)}邀请你担任本校管理员。</p><form id="accept-administrator">${factors}<button>接受管理员邀请</button><p role="alert"></p></form>`
    :'<p>当前没有待接受的邀请。</p>'}</section>`);
  const form=document.querySelector('#accept-administrator');
  if(!form)return;
  form.onsubmit=async event=>{
    event.preventDefault();event.stopPropagation();
    const submit=form.querySelector('button');submit.disabled=true;
    try{
      await api('/school/administrator-invitation/accept',Object.fromEntries(new FormData(form)));
      leaveSession('已成为本校管理员，请重新登录');
    }catch(e){if(isCurrent())form.querySelector('[role=alert]').textContent=e.message;else notify(e.message,true);}
    finally{submit.disabled=false;}
  };
}
