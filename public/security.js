import { api } from './api.js';

export async function mountSecurity(shell,notify,isCurrent) {
  const email=await api('/security/email');
  if(!isCurrent())return;
  shell('账号安全','管理登录和找回密码邮箱。','<div id="security-anchor" hidden></div>');
  mountEmailSettings(document.querySelector('#security-anchor'),email,notify,isCurrent);
}

function mountEmailSettings(anchor,status,notify,isCurrent) {
  document.querySelector('#account-email-panel')?.remove();
  const panel=document.createElement('section');
  panel.id='account-email-panel';
  panel.className='panel';
  panel.innerHTML='<h2>登录与找回密码邮箱</h2><p id="account-email-status"></p>';
  anchor.after(panel);
  const description=panel.querySelector('p');
  description.textContent=status.email?`已验证 ${status.email}`:'尚未绑定邮箱';
  if(!status.available) {
    description.textContent+='。邮箱服务暂未配置。';
    return;
  }
  panel.insertAdjacentHTML('beforeend',`<form id="email-send-form"><label>邮箱地址<input name="email" type="email" maxlength="254" autocomplete="email" required></label><label>当前账号密码<input type="password" name="password" autocomplete="current-password" maxlength="128" required></label><button>发送邮箱验证码</button></form><form id="email-confirm-form" hidden><label>邮件里的 8 位验证码<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{8}" maxlength="8" required></label><button>验证并保存邮箱</button></form><p id="account-email-error" role="alert"></p>`);
  const sendForm=panel.querySelector('#email-send-form'), confirmForm=panel.querySelector('#email-confirm-form');
  const error=panel.querySelector('#account-email-error');
  sendForm.onsubmit=bind('/security/email/send',sendForm,()=>{
    sendForm.reset();
    confirmForm.reset();
    confirmForm.hidden=false;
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
      const button=form.querySelector('button');button.disabled=true;error.textContent='';
      try {
        const result=await api(path,Object.fromEntries(new FormData(form)));
        if(isCurrent())done(result);
      } catch(e) {if(isCurrent())error.textContent=e.message;}
      finally {button.disabled=false;}
    };
  }
}
