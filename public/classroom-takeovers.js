import { api } from './api.js';
import { esc } from './layout.js';

export async function mountClassroomTakeovers(shell,notify,isCurrent) {
  const path='/platform/classroom-takeovers';
  const {classrooms}=await api(path);
  if (!isCurrent()) return;
  shell('待接管','为失去班主任管理的班级指定接任老师。接任人接受后生效。',`<section id="classroom-takeovers">
    ${classrooms.map(room=>`<article class="panel"><div class="between"><h2>${esc(room.name)}</h2>
      <span class="status ${room.targetAccount?'pending':''}">${room.targetAccount?'待接任人接受':'待指定接任人'}</span></div>
      <p>原班主任 ${esc(room.formerAccount ?? '—')} · 一体机 ${esc(room.deviceName ?? '待绑定')}</p>
      <p>${room.reclaimed?'已回收。接管后需要重新扫码绑定设备、重新授权老师。':'原有设备绑定和科任老师授权继续有效。'}</p>
      ${room.targetAccount?`<p>已邀请 ${esc(room.targetAccount)}。发出新的邀请会作废上一份。</p>`:''}
      <form class="inline-form" data-classroom="${esc(room.id)}">
        <label>接任老师的用户名或邮箱<input required maxlength="254" name="account" autocomplete="off"></label>
        <button>${room.targetAccount?'更换接任邀请':'发出接管邀请'}</button>
      </form>
    </article>`).join('') || '<div class="panel empty">暂无待接管班级</div>'}
  </section>`,'<a class="button secondary" href="#teachers">返回老师账号</a>');
  document.querySelector('#classroom-takeovers').onsubmit=async event=>{
    event.preventDefault();
    event.stopPropagation();
    const form=event.target;
    const button=form.querySelector('button');
    if (button.disabled) return;
    button.disabled=true;
    try {
      await api(path+'/'+encodeURIComponent(form.dataset.classroom)+'/assign',{account:form.elements.account.value});
      if (!isCurrent()) return;
      await mountClassroomTakeovers(shell,notify,isCurrent);
      if (isCurrent()) notify('已发出接管邀请');
    } catch (error) {
      if (isCurrent()) notify(error.message,true);
    } finally { button.disabled=false; }
  };
}
