import { api } from './api.js';
import { esc } from './layout.js';
import { removeClosedDialog, updateRows } from './workspace-motion.js';

export async function mountTeacherAccounts(shell, notify, isCurrent) {
  shell('老师账号', '查询老师账号，封禁或恢复登录。', `<section class="paper account-list">
    <form class="list-tools" id="teacher-search">
      <label>用户名或邮箱<input name="query" type="search" maxlength="254" placeholder="搜索老师账号"></label>
      <label>账号状态<select name="status"><option value="all">全部</option><option value="active">正常</option><option value="banned">已封禁</option></select></label>
      <button>搜索</button>
    </form>
    <p id="teacher-list-status" role="status" hidden></p>
    <div id="teacher-list"></div>
    <div class="pager" id="teacher-pages" hidden>
      <button type="button" class="secondary">上一页</button><span></span><button type="button" class="secondary">下一页</button>
    </div>
  </section>`);
  const form = document.querySelector('#teacher-search');
  const status = document.querySelector('#teacher-list-status');
  const list = document.querySelector('#teacher-list');
  const pager = document.querySelector('#teacher-pages');
  const [previous, number, next] = pager.children;
  let page = 1, search = {}, teachers = [], sequence = 0;
  async function load() {
    const request = ++sequence;
    status.textContent = '正在读取老师账号…';
    list.setAttribute('aria-busy','true');
    status.hidden = false;
    try {
      const result = await api('/platform/teachers/search',{...search,page});
      if (!isCurrent() || request !== sequence) return;
      teachers = result.teachers;
      status.hidden = true;
      previous.disabled = page===1;
      next.disabled = !result.hasNext;
      number.textContent = `第 ${page} 页`;
      pager.hidden = !result.hasNext && page===1;
      updateRows(list,teachers.map(teacher => `<article class="account-row">
        <div><strong>${esc(teacher.username ?? teacher.email ?? '邮箱账号')}</strong>
          ${teacher.username && teacher.email ? `<small>${esc(teacher.email)}</small>` : ''}</div>
        <span class="status ${teacher.active ? 'online' : 'blocked'}">${teacher.active ? '正常' : '已封禁'}</span>
        <button type="button" class="${teacher.active ? 'danger' : 'secondary'}" data-teacher="${esc(teacher.id)}">${teacher.active ? '封禁账号' : '解除封禁'}</button>
      </article>`).join('') || '<div class="empty">暂无匹配账号</div>',row=>row.querySelector('button')?.dataset.teacher);
    } catch (error) {
      if (isCurrent() && request===sequence) status.textContent = error.message;
    } finally {
      if (request===sequence) list.removeAttribute('aria-busy');
    }
  }
  form.onsubmit = event => {
    event.preventDefault();
    event.stopPropagation();
    search = Object.fromEntries(new FormData(form));
    page = 1;
    return load();
  };
  previous.onclick = () => { page--; return load(); };
  next.onclick = () => { page++; return load(); };
  list.onclick = async event => {
    const button = event.target.closest('[data-teacher]');
    if (!button) return;
    const teacher = teachers.find(row=>row.id===button.dataset.teacher);
    if (!teacher) return;
    const active = !teacher.active;
    const title = active ? '解除封禁' : '封禁账号';
    const endpoint = '/platform/teachers/'+encodeURIComponent(teacher.id);
    let impact;
    if (!active) {
      button.disabled=true;
      try {
        impact=await api(endpoint+'/ban-impact');
      } catch (error) {
        if (isCurrent()) notify(error.message,true);
        return;
      } finally { button.disabled=false; }
      if (!isCurrent()) return;
    }
    const dialog = document.createElement('dialog');
    dialog.className = 'dashboard-dialog';
    dialog.setAttribute('aria-labelledby','teacher-status-title');
    dialog.innerHTML = `<form><h2 id="teacher-status-title">${title} · ${esc(teacher.username ?? teacher.email ?? '邮箱账号')}</h2>
      <p>${active ? '解除后可以重新登录。尚未完成移交且保留运行的班级会恢复管理，正在等待接受的接管邀请会作废。已移交的班级、已回收的班级和已撤销的授权不会自动恢复。'
        : '封禁后立即退出该账号的登录会话，结束正在进行的观看和通话，并作废其负责班级的邀请二维码。'}</p>
      ${impact ? `<label class="checkbox-label"><input type="checkbox" name="revokePersonalGrants">撤销个人班级授权并取消其待审批申请（当前获授权 ${impact.personalGrantCount} 个班级）</label>
        ${impact.classrooms.length ? '<h3>该老师负责的班级</h3>' : ''}
        ${impact.classrooms.map(room=>`<fieldset class="ban-classroom"><legend>${esc(room.name)}</legend>
          <p>${room.devices.length ? '一体机 '+room.devices.map(device=>esc(device.name)).join('、') : '暂无绑定一体机'} · 科任老师 ${room.teacherCount} 人 · 待审批 ${room.pendingCount} 项</p>
          ${room.reclaimed ? '<p>已回收，等待接管。</p>' : `<label>处理方式<select name="classroom-${esc(room.id)}">
            <option value="keep">保留一体机和老师授权</option><option value="reclaim">回收班级</option>
          </select></label><label hidden>输入班级名称确认回收<input autocomplete="off" maxlength="60" name="confirm-${esc(room.id)}" disabled></label>
          <p class="reclaim-warning" hidden>回收会解绑一体机、撤销科任老师授权和取消待审批申请，需要由新班主任重新设置。</p>`}
        </fieldset>`).join('')}` : ''}
      <p role="alert"></p><div class="actions"><button type="button" class="secondary" autofocus>取消</button>
      <button type="submit"${active ? '' : ' class="danger"'}>确认${title}</button></div></form>`;
    const editor=dialog.querySelector('form');
    const submit=editor.querySelector('button[type="submit"]');
    const selected=()=>{
      if (!impact) return [];
      return impact.classrooms.filter(room=>editor.elements['classroom-'+room.id]?.value==='reclaim');
    };
    const confirmed=rooms=>rooms.every(room=>editor.elements['confirm-'+room.id].value===room.name);
    let submitting=false;
    for (const room of impact?.classrooms ?? []) {
      const choice=editor.elements['classroom-'+room.id];
      if (!choice) continue;
      const input=editor.elements['confirm-'+room.id];
      choice.onchange=()=>{
        const reclaim=choice.value==='reclaim';
        input.closest('label').hidden=!reclaim;
        choice.closest('fieldset').querySelector('.reclaim-warning').hidden=!reclaim;
        input.disabled=!reclaim;
        input.required=reclaim;
        input.value='';
        submit.disabled=submitting || !confirmed(selected());
        if (reclaim) input.focus();
      };
      input.oninput=()=>{submit.disabled=submitting || !confirmed(selected());};
    }
    dialog.onclose = removeClosedDialog;
    dialog.querySelector('button[type="button"]').onclick = () => dialog.close();
    editor.onsubmit = async event => {
      event.preventDefault();
      const rooms=selected();
      if (submitting || !confirmed(rooms)) return;
      submitting=true;
      submit.disabled = true;
      try {
        await api(endpoint+'/status',{active,
          revokePersonalGrants:editor.elements.revokePersonalGrants?.checked ?? false,
          reclaim:rooms.map(room=>({id:room.id,revision:room.revision,confirmName:editor.elements['confirm-'+room.id].value})),
        });
        dialog.close();
        if (isCurrent()) {
          notify(active ? '已解除封禁' : '已封禁账号');
          await load();
        }
      } catch (error) {
        dialog.querySelector('[role="alert"]').textContent = error.message;
      } finally { submitting=false;submit.disabled=!confirmed(selected()); }
    };
    document.body.append(dialog);
    dialog.showModal();
  };
  await load();
}
