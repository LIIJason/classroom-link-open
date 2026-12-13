import { api } from './api.js';

export async function mountSecurity(shell,notify,isCurrent) {
  const email=await api('/security/email');
  if(!isCurrent())return;
  shell('账号安全','管理登录邮箱和找回密码方式。',`<div class="dashboard-split">
    <div><div id="security-anchor" hidden></div>
      <section class="panel"><h2>如何找回密码</h2><ol class="guide-steps">
        <li>在登录页点「忘记密码」。</li><li>填写邮箱或用户名。</li>
        <li>打开已验证邮箱收到的邮件，按提示重置密码。</li>
      </ol></section>
    </div>
    <section class="panel"><h2>绑定邮箱有什么用？</h2>
      <div class="email-benefit"><h3>找回密码</h3><p>忘记密码时，可通过已验证的邮箱接收重置密码的链接。</p></div>
      <div class="email-benefit"><h3>使用邮箱登录</h3><p>可用已验证的邮箱和账号密码登录。用户名注册的老师仍可使用原用户名。</p></div>
      <div class="email-benefit"><h3>接收账号安全提醒</h3><p>邮箱验证后会收到确认邮件。换绑时，系统也会向原邮箱发送变更提醒。</p></div>
    </section>
  </div>`);
  mountEmailSettings(document.querySelector('#security-anchor'),email,notify,isCurrent);
}

function mountEmailSettings(anchor,status,notify,isCurrent) {
  document.querySelector('#account-email-panel')?.remove();
  const panel=document.createElement('section');
  panel.id='account-email-panel';
  panel.className='panel';
  panel.innerHTML='<h2>登录与找回密码邮箱</h2><div class="settings-row"><div><strong>邮箱地址</strong><p id="account-email-status"></p></div><span class="status"></span></div>';
  anchor.after(panel);
  const description=panel.querySelector('p');
  description.textContent=status.email ?? '尚未绑定邮箱';
  const badge=panel.querySelector('.status');
  badge.classList.toggle('online',Boolean(status.email));
  badge.textContent=status.email?'已验证':'未绑定';
  if(!status.available) {
    description.textContent+='。邮箱服务暂未配置。';
    return;
  }
  panel.insertAdjacentHTML('beforeend',`<button type="button" id="email-edit">${status.email ? '更换邮箱' : '绑定邮箱'}</button>
    <form id="email-send-form" hidden><label>邮箱地址<input name="email" type="email" maxlength="254" autocomplete="email" required></label>
      <label>当前账号密码<input type="password" name="password" autocomplete="current-password" maxlength="128" required></label>
      <div class="actions"><button type="submit">发送邮箱验证码</button><button type="button" class="secondary">取消</button></div></form>
    <form id="email-confirm-form" hidden><p class="dashboard-callout" role="status"></p>
      <label>邮件里的 6 位验证码<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label>
      <div class="actions"><button type="submit">验证并保存邮箱</button><button type="button" class="secondary">修改邮箱地址</button></div></form>
    <p id="account-email-error" role="alert" hidden></p>`);
  const sendForm=panel.querySelector('#email-send-form'), confirmForm=panel.querySelector('#email-confirm-form');
  const error=panel.querySelector('#account-email-error');
  const edit=panel.querySelector('#email-edit');
  edit.onclick=()=>{
    edit.hidden=true;
    sendForm.hidden=false;
    sendForm.elements.email.focus();
  };
  sendForm.querySelector('button[type="button"]').onclick=()=>{
    sendForm.reset();
    sendForm.hidden=true;
    error.hidden=true;
    edit.hidden=false;
    edit.focus();
  };
  confirmForm.querySelector('button[type="button"]').onclick=()=>{
    confirmForm.hidden=true;
    error.hidden=true;
    edit.click();
  };
  sendForm.onsubmit=bind('/security/email/send',sendForm,(_result,fields)=>{
    sendForm.elements.password.value='';
    sendForm.hidden=true;
    confirmForm.reset();
    confirmForm.hidden=false;
    confirmForm.querySelector('[role="status"]').textContent=`验证码已发送到 ${fields.email}`;
    confirmForm.elements.code.focus();
    notify('验证码已发送，请查收邮件');
  });
  confirmForm.onsubmit=bind('/security/email/confirm',confirmForm,result=>{
    mountEmailSettings(anchor,{available:true,email:result.email},notify,isCurrent);
    notify('邮箱已验证并保存');
  });
  function bind(path,form,done) {
    return async event=>{
      event.preventDefault();event.stopPropagation();
      const button=form.querySelector('button[type="submit"]');button.disabled=true;error.hidden=true;
      try {
        const fields=Object.fromEntries(new FormData(form));
        const result=await api(path,fields);
        if(isCurrent())done(result,fields);
      } catch(e) {if(isCurrent()){error.textContent=e.message;error.hidden=false;}}
      finally {button.disabled=false;}
    };
  }
}
