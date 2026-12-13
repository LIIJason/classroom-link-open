import { api } from './api.js';
import { formatTime } from './layout.js';

export async function mountClassroomMemberships({classroomId,section,shell,escape,notify,refresh,isCurrent}) {
  const base = '/classroom-memberships';
  const path = classroomId ? base+'/'+encodeURIComponent(classroomId) : base;
  const data = await api(path);
  if (!isCurrent()) return;
  const statuses = {pending:'待班主任审批',rejected:'未通过'};
  const actionForm = (action, fields, buttons) => `<form data-membership="${action}">${fields}<div class="actions">${buttons}</div></form>`;
  const hidden = (name,value) => `<input type="hidden" name="${name}" value="${escape(value)}">`;
  const actionButton = (value,label) => `<button${['approved','accept','generate'].includes(value)?'':' class="secondary"'} name="decision" value="${value}">${label}</button>`;
  const tabLinks = (base, tabs, current) => `<nav class="dashboard-tabs membership-tabs" aria-label="班级管理分区">${tabs.map(([key,label])=>
    `<a href="#${base}/${key}"${current===key?' aria-current="page"':''}>${label}</a>`).join('')}</nav>`;
  function approvals() {
    return data.requests.map(person => `<article class="classroom-card"><h3>${escape(person.name)}</h3><p>${formatTime(person.requestedAt)}</p>
      ${actionForm('join-decision',hidden('userId',person.id),actionButton('approved','批准加入')+actionButton('rejected','拒绝'))}</article>`).join('') || '<p>暂无待审批申请</p>';
  }
  function invitations() {
    return data.transfers.map(transfer => `<article class="classroom-card"><h3>${escape(transfer.name)}</h3>
      <p>${transfer.platformTakeover ? '发起人 平台管理员 · 原班主任 ' : '发起人 '}${escape(transfer.formerName)} · 一体机 ${escape(transfer.deviceName ?? '待绑定')}</p>
      <p>${transfer.platformTakeover ? `接受后成为班主任。现有科任老师授权（${transfer.memberCount} 人）会保留。`
        : `${transfer.keepMembers ? '保留' : '撤销'}当前科任老师授权（现有 ${transfer.memberCount} 人）。原班主任${transfer.keepFormer ? '保留' : '撤销'}本班任课权限。`}</p>
      ${actionForm('transfer-decision',hidden('id',transfer.id),actionButton('accept','接受移交')+actionButton('decline','拒绝移交'))}</article>`).join('') || '<p>暂无班级移交邀请</p>';
  }
  const back = '<a class="button secondary" href="#">返回我的班级</a>';
  if (classroomId) {
    const roomTabs = [['device','设备与共享'],['teachers','老师与邀请'],['settings','班级设置']];
    const current = roomTabs.some(([key])=>key===section) ? section : 'device';
    const roomRoute = 'class-manage/'+encodeURIComponent(classroomId);
    const mediaLabel = value => `<span class="status${value?' online':''}">${value?'开':'关'}</span>`;
    const memberOptions = data.members.map(member => `<option value="${escape(member.id)}">${escape(member.name)}</option>`).join('');
    const transferForm = data.transfer
      ? `<p>等待 ${escape(data.transfer.name)} 接受。你可以在接任人接受前撤回。</p>
        ${actionForm('transfer-decision',hidden('id',data.transfer.id),actionButton('cancel','撤回邀请'))}`
      : `<form data-membership="recipient" class="inline-form"><label>接任人的登录邮箱或用户名
          <input name="account" maxlength="254" required autocomplete="off"></label><button>核对账号</button></form>
        <form data-membership="transfer">
          <label>本班老师<select name="member"><option value="">请选择，或先按账号查找</option>${memberOptions}</select></label>
          <p id="transfer-recipient" role="status" hidden></p>
          <label>已授权科任老师（${data.members.length} 人）<select name="members">
            <option value="keep">保留现有授权</option><option value="revoke">撤销本班现有授权</option></select></label>
          <label class="checkbox-label"><input name="keepFormer" type="checkbox">保留我在本班的任课权限</label>
          <button>发出移交邀请</button></form>`;
    shell('班级管理',data.room.name,`<div id="membership-board">
      ${tabLinks(roomRoute,roomTabs,current)}
      <div class="dashboard-split"${current==='device'?'':' hidden'}><div>
      <section class="panel"><h2>教室一体机</h2>
        ${data.device ? `<div class="class-device-row"><strong>${escape(data.device.name)}</strong>
          <button class="secondary" data-action="unbind-classroom" data-id="${escape(data.room.id)}" data-name="${escape(data.room.name)}"
            data-device-id="${escape(data.device.id)}" data-device-name="${escape(data.device.name)}" aria-describedby="class-device-help">解除一体机绑定</button></div>
          <p id="class-device-help">保留班级和老师授权。解绑后可重新扫码绑定原设备或新设备。</p>`
          : '<div class="class-device-row"><strong>待绑定</strong></div><p>在一体机上生成绑定二维码，扫码后选择这个已有班级。</p>'}
      </section>
      <section class="panel"><div class="between"><h2>媒体共享</h2><button class="secondary" data-action="classroom-media"
        data-id="${escape(data.room.id)}" data-name="${escape(data.room.name)}" data-camera="${data.room.shareCamera??''}"
        data-microphone="${data.room.shareMicrophone??''}" data-allow-calls="${data.room.allowCalls===1}">媒体共享</button></div>
        <div class="settings-row"><strong>教室摄像头</strong>${mediaLabel(data.room.shareCamera!==0)}</div>
        <div class="settings-row"><strong>教室麦克风</strong>${mediaLabel(data.room.shareMicrophone!==0)}</div>
        <div class="settings-row"><strong>班级通话</strong>${mediaLabel(data.room.allowCalls===1)}</div>
      </section></div><div>
        <section class="panel"><h2>老师加入申请</h2><p>${data.requests.length ? '待审批 '+data.requests.length+' 条。' : '暂无待审批申请。'}</p>
          <a class="button secondary" href="#${roomRoute}/teachers">查看申请</a></section>
        <section class="panel"><h2>班级绑定</h2><p>换机时，可在新设备扫码并确认替换。也可先解除原设备绑定。</p></section>
      </div></div>
      <div class="dashboard-split"${current==='teachers'?'':' hidden'}><div>
      <section class="panel"><h2>老师加入申请</h2>${approvals()}</section>
      <section class="panel"><h2>已授权科任老师</h2>${data.members.length ? data.members.map(member => `<div class="settings-row"><strong>${escape(member.name)}</strong>
        ${actionForm('revoke-member',hidden('userId',member.id),actionButton('revoke','撤销本班授权'))}</div>`).join('') : '<p>暂无科任老师</p>'}</section>
      </div><section class="panel"><h2>邀请老师加入班级</h2>
        <p>请老师扫码、登录并提交申请，再由班主任审批。二维码有效期为 10 分钟。</p>
        <img id="classroom-invitation-qr" width="250" height="250" alt="班级邀请二维码" hidden>
        <p id="classroom-invitation-status" role="status"></p>
        ${actionForm('classroom-invitation','',actionButton('generate','生成邀请二维码')+actionButton('revoke','作废邀请二维码'))}
      </section></div>
      <div class="dashboard-split"${current==='settings'?'':' hidden'}><div>
      <section class="panel"><h2>班级名称</h2><div class="settings-row"><strong>${escape(data.room.name)}</strong>
        <button class="secondary" data-action="rename-classroom" data-id="${escape(data.room.id)}" data-name="${escape(data.room.name)}">重命名</button></div></section>
      <section class="panel danger-zone"><h2>删除与恢复</h2>
        <p id="class-delete-help">删除会撤销设备绑定和本班老师授权。30 天内可恢复班级，设备和老师授权需重新设置。</p>
        <button class="danger" data-action="delete-classroom" data-id="${escape(data.room.id)}" data-name="${escape(data.room.name)}"
          aria-describedby="class-delete-help">删除班级</button>
      </section></div><section class="panel"><h2>班级移交</h2>${transferForm}</section></div></div>`,back);
  } else {
    const current = section==='transfers' || (!section && data.transfers.length) ? 'transfers' : 'applications';
    shell('加入与移交','查看加入申请和收到的班级移交。',`<div id="membership-board">
      ${tabLinks('class-requests',[['applications','我的加入申请'],['transfers','收到的移交']],current)}
      <section class="panel"><h2>绑定或加入班级</h2><p>新班级请在一体机打开学生端，扫描绑定二维码。加入已有班级请扫描班主任生成的邀请二维码。</p></section>
      <section class="panel"${current==='applications'?'':' hidden'}><h2>我的加入申请</h2>${data.applications.map(item => `<p>${escape(item.name)} · ${statuses[item.status]}</p>`).join('') || '<p>暂无加入申请</p>'}</section>
      <section class="panel"${current==='transfers'?'':' hidden'}><h2>收到的移交邀请</h2>${invitations()}</section></div>`,back);
  }
  const board = document.querySelector('#membership-board');
  let invitation = data.invitation;
  let invitationTimer, invitationBusy;
  function showInvitation() {
    clearTimeout(invitationTimer);
    const expiresIn = (invitation?.expiresAt ?? 0) - Date.now();
    const active = expiresIn > 0;
    const qr = board.querySelector('#classroom-invitation-qr');
    if (active && invitation.qr) qr.src = invitation.qr;
    else qr.removeAttribute('src');
    qr.hidden = !active || !invitation.qr;
    const form = board.querySelector('[data-membership="classroom-invitation"]');
    form.querySelector('[value="revoke"]').hidden = !active;
    form.querySelector('[value="generate"]').textContent = active ? '重新生成邀请二维码' : '生成邀请二维码';
    board.querySelector('#classroom-invitation-status').textContent = active
      ? `北京时间 ${formatTime(invitation.expiresAt)} 到期。${invitation.qr ? '' : '如需再次显示二维码，请重新生成。'}`
      : invitation ? '邀请二维码已过期，请重新生成。' : '';
    if (active) invitationTimer = setTimeout(() => { if (isCurrent()) showInvitation(); }, expiresIn);
  }
  if (classroomId) showInvitation();
  let target;
  const recipient = board.querySelector('#transfer-recipient');
  const selection = board.querySelector('[name=member]');
  if (selection) selection.onchange = () => { target = undefined; recipient.hidden = true; };
  const accountInput = board.querySelector('[name=account]');
  if (accountInput) accountInput.oninput = () => { target = undefined; recipient.hidden = true; };
  board.onsubmit = async event => {
    event.preventDefault();
    event.stopPropagation();
    const form = event.target, submit = event.submitter ?? form.querySelector('button');
    if (submit.disabled) return;
    const formData = new FormData(form);
    const fields = Object.fromEntries(formData);
    const decision = submit.value;
    submit.disabled = true;
    try {
      switch (form.dataset.membership) {
        case 'classroom-invitation': {
          if (invitationBusy) return;
          invitationBusy = true;
          try {
            if (decision === 'revoke') {
              await api(path+'/invitation/revoke',{});
              invitation = undefined;
              if (isCurrent()) notify('已作废班级邀请二维码');
            } else {
              const {qr,expiresAt} = await api(path+'/invitation',{});
              invitation = {qr,expiresAt};
            }
            if (isCurrent()) showInvitation();
          } finally { invitationBusy = false; }
          break;
        }
        case 'revoke-member':
          if (!confirm('撤销该老师的本班授权，并结束该老师在本班的观看或通话？')) return;
          await api(path+'/revoke-member',{userId:fields.userId});
          if (isCurrent()) await refresh();
          notify('已撤销本班授权');
          break;
        case 'join-decision':
          await api(path+'/join-decision',{userId:fields.userId,decision});
          if (isCurrent()) await refresh();
          notify(decision === 'approved' ? '已批准加入' : '已拒绝申请');
          break;
        case 'recipient': {
          const result = await api(path+'/recipient',{account:fields.account});
          if (!isCurrent() || accountInput.value !== fields.account) return;
          target = result.target;
          selection.value = '';
          recipient.textContent = '接任人：'+target.name;
          recipient.hidden = false;
          form.nextElementSibling.elements.members.focus();
          break;
        }
        case 'transfer': {
          const member = data.members.find(person => person.id === fields.member);
          const successor = target ?? member;
          if (!successor) throw new Error('请先选择本班老师或核对对方账号');
          if (!confirm('向 '+successor.name+' 发出班级移交邀请？')) return;
          await api(path+'/transfer',{
            targetId:successor.id,keepMembers:fields.members === 'keep',keepFormer:formData.has('keepFormer'),
          });
          if (isCurrent()) await refresh();
          notify('已发出班级移交邀请');
          break;
        }
        case 'transfer-decision': {
          const result = await api('/classroom-transfers/'+encodeURIComponent(fields.id)+'/decision',{action:decision});
          if (!isCurrent()) return;
          if (decision === 'accept') {
            location.hash = 'class-manage/'+result.classroomId+'/settings';
            notify('班级已移交给你');
          } else {
            await refresh();
            notify(decision === 'cancel' ? '已撤回邀请' : '已拒绝移交');
          }
          break;
        }
      }
    } catch (error) { if (isCurrent()) notify(error.message,true); }
    finally { submit.disabled = false; }
  };
}
