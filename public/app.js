import {showClasses,showViewer,navIcon,formatTime,recoveryPeriod} from './layout.js';
import { api } from './api.js';
import { mountClassroom } from './classroom.js';
import { mountPlatform, watchLimitField, bindWatchLimit } from './platform.js';
import { mountSecurity } from './security.js';
import { mountDeviceHealth } from './device-health.js';
import { mountReleases } from './release-management.js';
import { mountSchoolAdministrators, mountAdministratorInvitation } from './school-administrators.js';

const root = document.querySelector('#app');
const feedback = document.querySelector('#feedback');
let user = null;
let feedbackTimer;
let renderSequence = 0;
let disposePage = () => {};

const escapeHTML = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const statusLabel = { pending: '待审核', approved: '已通过', rejected: '已拒绝' };
const roleLabel = { platform_admin: '平台管理员', school_admin: '学校管理员', teacher: '老师' };

function notify(message, error = false) {
  clearTimeout(feedbackTimer);
  feedback.textContent = message;
  feedback.className = error ? 'error' : '';
  feedback.hidden = false;
  feedbackTimer = setTimeout(() => { feedback.hidden = true; }, 6000);
}

function field(name, label, type = 'text', attributes = '') {
  return `<label>${label}<input name="${name}" type="${type}" required ${attributes}></label>`;
}

function accountFields(registration) {
  const identity=registration.emailRequired
    ?`${field('email','邮箱','email','maxlength="254" autocomplete="email"')}<button type="button" class="secondary small" data-action="registration-code" ${registration.emailAvailable?'':'disabled'}>发送注册验证码</button>
      ${registration.emailAvailable?'':'<p>邮箱注册暂不可用，请联系平台管理员。</p>'}<input type="hidden" name="emailChallenge">
      ${field('emailCode','邮件里的 8 位验证码','text','maxlength="8" inputmode="numeric" pattern="[0-9]{8}" autocomplete="one-time-code"')}`
    :field('username','用户名','text','minlength="3" maxlength="64" pattern="[A-Za-z0-9_.\\-]+" autocomplete="username" placeholder="字母、数字或下划线"');
  return `${identity}
    ${field('password', '密码', 'password', 'minlength="8" maxlength="128" autocomplete="new-password" placeholder="至少 8 个字符"')}`;
}

function brand() { return '<a class="brand" href="#"><span class="brand-mark" aria-hidden="true"></span>教室连接</a>'; }

function authenticationPage(content, below = '') {
  root.innerHTML = `<main><div class="auth-layout${below ? ' auth-home' : ''}"><aside class="auth-story">${brand()}<div><h1>远程查看课堂，<br>把通知送到<em>班级</em>。</h1></div></aside><section class="auth-panel"><div class="auth-card">${content}</div></section></div>${below}</main>`;
}

const homeSupport = `
  <section class="home-support" aria-labelledby="home-support-title">
    <h2 id="home-support-title">支持与交流</h2>
    <p>安装、使用和问题反馈请参阅<a href="/support.html">项目支持说明</a>。</p>
  </section>`;

function shell(title, description, content, actions='') {
  const platform = user.role === 'platform_admin';
  const page = location.hash.slice(1);
  const navigation = platform ? [['', '学校申请'], ['schools', '学校管理'], ['releases', '版本发布'], ['diagnostics', '设备诊断'], ['protection', '服务器保护'], ['audit', '操作记录'], ['watch-audit', '观看审计'], ['announcements', '平台公告'], ['security', '账号安全']] : [['', user.role === 'teacher' ? '我的班级' : '班级管理'], ...(user.role === 'school_admin' ? [['teachers', '老师与权限'], ['watch-audit', '观看审计'], ['administrators','学校管理员'], ['devices', '学生端接入'], ['security', '账号安全'], ['diagnostics', '设备诊断']] : [['administrator-invitation','管理员邀请'],['security','账号安全']]), ['announcements', '平台公告']];
  root.innerHTML = `<div class="shell"><aside class="sidebar">${brand()}<span class="scope">${escapeHTML(user.schoolName??"平台管理")}</span><button id="menu" aria-expanded="false">菜单 ☰</button>
    <nav>${navigation.map(([route, label]) => `<a href="#${route}" ${page === route ? 'class="active" aria-current="page"' : ''}>${navIcon(route)}${label}</a>`).join('')}
      ${platform ? '' : `<a href="#guide" ${page === 'guide' || page.startsWith('guide/') ? 'class="active" aria-current="page"' : ''}>${navIcon('audit')}使用指南</a>`}
      <a href="#support" ${page === 'support' ? 'class="active" aria-current="page"' : ''}>${navIcon('text')}支持与交流</a></nav>
    <div class="account"><span>${escapeHTML(user.name)}<br><small>${roleLabel[user.role]}</small></span><button data-action="logout">退出登录</button></div></aside>
    <main class="workspace"><header><div><h1>${title}</h1><p>${escapeHTML(description)}</p></div><div class="actions">${actions}</div></header>${content}</main></div>`;
  document.querySelector('#menu').onclick=event=>{
    event.currentTarget.setAttribute('aria-expanded',document.querySelector('.sidebar').classList.toggle('expanded'));
  };
}

async function showGuide(route, isCurrent) {
  const sections = [['start', '快速开始'], ['teacher', '老师指南'], ['school', '学校管理员指南'], ['troubleshooting', '常见问题']];
  const requested = route.split('/')[1];
  const defaultSection = { teacher: 'teacher', school_admin: 'school' }[user.role] ?? 'start';
  const active = requested === 'school-access' ? 'school' : sections.find(([id]) => id === requested)?.[0] ?? defaultSection;
  let guide = root.querySelector('.workspace-guide');
  if (!guide) {
    shell('使用指南', '', `<section class="workspace-guide" aria-label="图解使用指南">
      <nav class="guide-roles" aria-label="指南目录">${sections.map(([id, label]) => `<a href="#guide/${id}"><strong>${label}</strong></a>`).join('')}</nav>
      <div class="guide-chapters" aria-busy="true"><p role="status">正在加载使用指南…</p></div>
    </section>`, '<a class="button secondary" href="/guide.html" target="_blank" rel="noopener">打开公开指南</a>');
    guide = root.querySelector('.workspace-guide');
  }
  for (const link of guide.querySelectorAll('.guide-roles a')) {
    if (link.hash === '#guide/' + active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  const container = guide.querySelector('.guide-chapters');
  if (!container.querySelector('.guide-chapter')) {
    try {
      const response = await fetch('/guide.html');
      if (!response.ok) throw new Error('加载指南失败');
      const documentHtml = new DOMParser().parseFromString(await response.text(), 'text/html');
      if (!isCurrent()) return;
      const chapters = documentHtml.querySelectorAll('.guide-content > .guide-chapter');
      if (!chapters.length) throw new Error('加载指南失败');
      for (const chapter of chapters) {
        for (const link of chapter.querySelectorAll('a[href]')) {
          const href = link.getAttribute('href');
          if (href.startsWith('#')) link.setAttribute('href', '#guide/' + href.slice(1));
          else { link.target = '_blank'; link.rel = 'noopener'; }
        }
      }
      container.replaceChildren(...chapters);
    } catch {
      if (!isCurrent()) return;
      container.innerHTML = '<p role="status">暂时无法加载指南，可以通过右上方的「打开公开指南」查看。</p>';
    }
    container.removeAttribute('aria-busy');
  }
  for (const chapter of container.querySelectorAll('.guide-chapter')) {
    chapter.hidden = chapter.id !== active && !(active === 'school' && chapter.id === 'school-access');
  }
  if (requested === 'school-access') container.querySelector('#school-access')?.scrollIntoView();
  else if (requested) guide.scrollIntoView({ block: 'nearest' });
}

function leaveSession(message) {
  user=null;
  if(location.hash)location.hash='';
  else render().catch(e=>notify(e.message,true));
  notify(message);
}

async function render() {
  disposePage();
  disposePage = () => {};
  const sequence = ++renderSequence;
  const route = location.hash.slice(1);
  if(route.startsWith('mfa-recover/')){location.replace('#forgot-password');return;}
  if(route==='forgot-password') {
    authenticationPage(`<h1>找回密码</h1><p>重置链接会发送到该账号已验证的邮箱。</p><form data-action="forgot-password">${field('username','邮箱或用户名','text','autocomplete="username" minlength="3" maxlength="254"')}<button>发送重置链接</button><p id="reset-request-result" role="status"></p></form><a href="#">返回登录</a>`);
    return;
  }
  if(route.startsWith('email-reset/')) {
    authenticationPage(`<h1>重置密码</h1><p>密码至少 8 个字符。</p><form data-action="email-reset"><input name="token" type="hidden" value="${escapeHTML(route.slice('email-reset/'.length))}">${field('password','新密码','password','minlength="8" maxlength="128" autocomplete="new-password"')}${field('confirmPassword','再次输入新密码','password','minlength="8" maxlength="128" autocomplete="new-password"')}<button>保存新密码</button></form><a href="#">返回登录</a>`);
    return;
  }
  if (route.startsWith('account-reset/')) {
    authenticationPage(`<h1>设置学校管理员密码</h1><p>链接仅能使用一次。完成后请使用学校管理员账号重新登录。</p><form data-action="redeem-account-link"><input name="token" type="hidden" value="${escapeHTML(route.slice(14))}">${field('password','新密码','password','minlength="8" maxlength="128" autocomplete="new-password"')}${field('confirmPassword','再次输入新密码','password','minlength="8" maxlength="128" autocomplete="new-password"')}<button>保存新密码</button></form><a href="#">返回登录</a>`);
    return;
  }
  if (route.startsWith('join/')) {
    const token = route.slice(5);
    const [{school},registration]=await Promise.all([api(`/invites/${encodeURIComponent(token)}`),api('/account-registration')]);
    if (sequence !== renderSequence) return;
    authenticationPage(`<h1>加入${escapeHTML(school.name)}</h1><p>${escapeHTML(school.region)} · 注册后等待学校管理员审批。</p><form data-action="register-teacher">
      <input type="hidden" name="inviteToken" value="${escapeHTML(token)}">
      ${field('name', '姓名', 'text', 'minlength="2" maxlength="40" autocomplete="name"')}
      ${accountFields(registration)}<button>注册并申请加入</button></form><a class="back" href="#">已有账号，返回登录</a>`);
    return;
  }
  if (route === 'apply') {
    const registration=await api('/account-registration');
    if(sequence!==renderSequence)return;
    authenticationPage(`<h1>申请开通学校</h1><p>审核通过后，你将成为本校管理员。</p><form data-action="apply">
      ${field('schoolName', '学校完整名称', 'text', 'minlength="2" maxlength="100" autocomplete="organization"')}
      ${field('region', '所在地区', 'text', 'minlength="2" maxlength="100" placeholder="省 / 市 / 区县"')}
      <div class="form-grid">${field('contact', '联系人', 'text', 'minlength="2" maxlength="40" autocomplete="name"')}${field('phone', '联系电话', 'tel', 'minlength="7" maxlength="32" autocomplete="tel"')}</div>
      ${accountFields(registration)}<button>提交学校申请</button></form><a class="back" href="#">返回登录</a>`);
    return;
  }
  if (!user) {
    authenticationPage(`<h1>登录教室连接</h1><form data-action="login">
      ${field('username', '邮箱或用户名', 'text', 'autocomplete="username" maxlength="254"')}
      ${field('password', '密码', 'password', 'autocomplete="current-password" minlength="8" maxlength="128"')}
      <a class="recover" href="#forgot-password">忘记密码？</a><button>登录</button></form>
      <div class="between auth-links"><button class="text-btn" type="button" data-action="teacher-link">老师注册</button><a href="#apply">申请开通学校</a></div>
      <p id="invite-help" hidden>请向学校管理员索取本校注册链接或二维码。</p>
      <nav class="public-links" aria-label="平台资源">
        <a href="/downloads.html">↓ 下载 Windows 学生端</a>
        <a class="guide-entry" href="/guide.html">使用指南</a>
      </nav>`, homeSupport);
    return;
  }
  if (route === 'guide' || route.startsWith('guide/')) {
    await showGuide(route, () => sequence === renderSequence);
    return;
  }
  if (route === 'support') {
    shell('支持与交流', '', `<section class="workspace-support" aria-label="项目支持">
      <section class="support-welcome paper" aria-labelledby="support-welcome-title">
        <div>
          <h2 id="support-welcome-title">项目反馈</h2>
          <p>请在获取源码的 GitHub 仓库中打开 Issues，提交问题或改进建议。</p>
        </div>
        <a class="button secondary" href="#guide">查看图解使用指南</a>
      </section>
      <section class="paper support-report" aria-labelledby="support-report-title">
        <h2 id="support-report-title">反馈故障时，建议附上</h2>
        <dl>
          <div><dt>学生端版本</dt><dd>例如 0.4.12，可在安装包名称或设备诊断里查看。</dd></div>
          <div><dt>遇到问题的步骤</dt><dd>说明点了什么、出现了什么，以及大概时间。</dd></div>
          <div><dt>报错截图</dt><dd>发出前请遮住学生姓名、画面和账号信息。</dd></div>
        </dl>
      </section>
    </section>`);
    return;
  }
  if (route==='security') {
    await mountSecurity(shell,notify,()=>sequence===renderSequence);
    return;
  }
  if(route==='administrators' && user.role==='school_admin') {
    await mountSchoolAdministrators(shell,notify,()=>sequence===renderSequence,leaveSession);
    return;
  }
  if(route==='administrator-invitation' && user.role==='teacher') {
    await mountAdministratorInvitation(shell,notify,()=>sequence===renderSequence,leaveSession);
    return;
  }
  if(route==='diagnostics' && ['platform_admin','school_admin'].includes(user.role)) {
    await mountDeviceHealth(shell,notify,()=>sequence===renderSequence,user.role==='platform_admin');return;
  }
  if(route==='releases' && user.role==='platform_admin'){await mountReleases(shell,notify,()=>sequence===renderSequence);return;}
  if (route === 'watch-audit' && ['platform_admin','school_admin'].includes(user.role)) {
    await mountPlatform(route,shell,notify,()=>sequence===renderSequence,user.role==='platform_admin');
    return;
  }
  if (user.role === 'platform_admin') {
    if (['schools','schools-closed','audit','announcements'].includes(route)) {
      await mountPlatform(route,shell,notify,()=>sequence===renderSequence,true);
      return;
    }
    if (route === 'protection') {
      shell('服务器保护', '自动检测负载，优先维持现有观看与通知。', '<a href="#">← 返回学校申请</a><section class="panel"><h2>实时状态</h2><p id="protection-state" role="status">正在读取…</p><p id="protection-metrics"></p><p>持续高负载时临时使用流畅画质；严重过载或监测异常时暂停新增观看。恢复后分批恢复画质。</p></section>');
      let stopped = false;
      const limitPanel = document.createElement('section');
      limitPanel.className = 'panel';
      document.querySelector('.workspace').append(limitPanel);
      let limitInitialized = false;
      const operations = document.createElement('section');
      operations.className = 'panel';
      operations.innerHTML = '<h2>备份与故障告警</h2><p id="operations-status" role="status">正在读取…</p><p id="backup-status"></p><p id="mail-status"></p><p>每天凌晨3点备份，保留最近14份。当前副本在本服务器；整机断网或关机需要外部监测才能通知。</p>';
      document.querySelector('.workspace').append(operations);
      const update = async () => {
        try {
          const state = await api('/server-protection');
          if (stopped || sequence !== renderSequence) return;
          document.querySelector('#protection-state').textContent = ({ normal: '正常', degraded: '保护中：流畅画质', critical: '保护中：暂停新增观看', disabled: '自动保护未启用' })[state.level] + (state.telemetryHealthy ? '' : ' · 负载监测尚未就绪或异常');
          if (!limitInitialized) {
            limitInitialized = true;
            limitPanel.innerHTML = `<form><h2>观看上限</h2>${watchLimitField('全平台同时观看上限',state.maxWatches)}
              <p>降低上限后，现有观看可以继续，新观看需等名额空出。</p><button>保存观看上限</button></form>`;
            const form = limitPanel.querySelector('form');
            const readLimit = bindWatchLimit(form);
            form.onsubmit = async event => {
              event.preventDefault();
              const button = form.querySelector('button');
              button.disabled = true;
              try {
                await api('/server-protection/watch-limit', { maxWatches: readLimit() });
                if (!stopped) { notify('已保存全平台观看上限'); await update(); }
              } catch (error) {
                if (!stopped) notify(error.message,true);
              } finally { button.disabled = false; }
            };
          }
          const sample = state.sample;
          document.querySelector('#protection-metrics').textContent = `当前观看 ${state.watches} 路 / 保护上限 ${state.maxWatches === null ? '不限' : state.maxWatches + ' 路'}` + (sample ? `；CPU ${(sample.cpu * 100).toFixed(1)}%；可用内存 ${(sample.memoryAvailable / 1024 ** 2).toFixed(0)} MB；出站 ${sample.outboundMbps.toFixed(1)} Mbps` : '');
          const status = await api('/operations');
          if (stopped || sequence !== renderSequence) return;
          document.querySelector('#operations-status').textContent = !status.enabled ? '运维监测未启用' : status.stale ? '运维监测中断或尚未启动' : status.alerts?.length ? status.alerts.join('；') : '监测正常，暂无故障';
          document.querySelector('#backup-status').textContent = status.backup?.createdAt ? `最近备份：${new Date(status.backup.createdAt).toLocaleString('zh-CN')} · ${status.backup.verified ? '完整性检查通过' : '未验证'}${status.backup.failed ? ' · 最近一次备份失败' : ''}` : '尚无已验证备份';
          document.querySelector('#mail-status').textContent = status.mail?.configured ? `邮件提醒已配置${status.mail.failed ? '，最近发送失败' : ''}${status.mail.lastSuccessAt ? ' · 最近发送：' + new Date(status.mail.lastSuccessAt).toLocaleString('zh-CN') : ''}` : '邮件提醒尚未配置';
        } catch { if (!stopped && sequence === renderSequence) document.querySelector('#protection-state').textContent = '状态读取失败，请检查连接'; }
      };
      const timer = setInterval(update, 5000);
      disposePage = () => { stopped = true; clearInterval(timer); };
      await update();
      return;
    }
    const { schools } = await api('/school-applications');
    if (sequence !== renderSequence) return;
    const rejectedPage = route === 'applications-rejected';
    const rejectedCount = schools.filter(school => school.status === 'rejected').length;
    const visibleSchools = schools.filter(school => (school.status === 'rejected') === rejectedPage);
    const pendingGroups = new Map();
    for (const school of visibleSchools) {
      if (school.status !== 'pending') continue;
      const key = school.applicationGroup ?? school.id;
      if (!pendingGroups.has(key)) pendingGroups.set(key, []);
      pendingGroups.get(key).push(school);
    }
    const orderedSchools = visibleSchools.flatMap(school => {
      if (school.status !== 'pending') return [school];
      const group = pendingGroups.get(school.applicationGroup ?? school.id);
      return group[0] === school ? group : [];
    });
    const rows = orderedSchools.map((school) => {
      const group = school.status === 'pending' && pendingGroups.get(school.applicationGroup ?? school.id);
      const label = group && group.length > 1 && group[0] === school ? `<br><small>同校 ${group.length} 份待审申请</small>` : '';
      const operations = school.status === 'pending' ? `<div class="actions"><button class="small" data-action="approve-school" data-id="${school.id}">批准开通</button><button class="small danger" data-action="reject-school" data-id="${school.id}">拒绝</button></div>` : '—';
      return `<tr><td><strong>${escapeHTML(school.name)}</strong><br><small>${escapeHTML(school.region)}</small>${label}</td><td>${escapeHTML(school.contact)}<br><small>${escapeHTML(school.phone)}</small></td><td><span class="status ${school.status}">${statusLabel[school.status]}</span></td><td>${new Date(school.createdAt).toLocaleDateString('zh-CN')}</td>${rejectedPage ? '' : `<td>${operations}</td>`}</tr>`;
    }).join('');
    shell(rejectedPage?'已拒绝申请':'学校申请',
      rejectedPage?'查看未通过审核的学校接入申请。':'审核学校接入申请，开通各校独立管理空间。',
      `<section class="panel"><h2>共 ${visibleSchools.length} 份申请</h2>${rows ? `<div class="table-scroll"><table><thead><tr><th>学校</th><th>联系人</th><th>状态</th><th>申请日期</th>${rejectedPage ? '' : '<th>操作</th>'}</tr></thead><tbody>${rows}</tbody></table></div>` : `<div class="empty">${rejectedPage?'暂无已拒绝申请':'暂无学校申请'}</div>`}</section>`,
      rejectedPage?'<a class="button secondary" href="#">← 返回学校申请</a>':`<a class="button secondary" href="#applications-rejected">已拒绝申请（${rejectedCount}）</a>`);
    return;
  }
  if (route === 'announcements') {
    await mountPlatform(route,shell,notify,()=>sequence===renderSequence,false);
    return;
  }
  if (route === 'deleted' && user.role === 'school_admin') {
    const { classrooms: deleted } = await api('/classrooms/deleted');
    if (sequence !== renderSequence) return;
    shell('已删除班级', '共 '+deleted.length+' 个可恢复班级。恢复后需重新确认设备绑定和老师授权。', `<section class="panel">${deleted.map((entry) => `<article class="classroom-card"><h3>${escapeHTML(entry.name)}</h3><p>删除时间 ${formatTime(entry.deletedAt)}<br>可恢复至 ${formatTime(entry.deletedAt+recoveryPeriod)}</p><button data-action="restore-classroom" data-id="${entry.id}" data-name="${escapeHTML(entry.name)}">恢复班级</button></article>`).join('') || '<div class="empty">暂无可恢复的班级</div>'}</section>`, '<a class="button secondary" href="#">← 返回班级管理</a>');
    return;
  }
  const [{ classrooms }, deleted] = await Promise.all([
    api('/classrooms'),
    route === '' && user.role === 'school_admin' ? api('/classrooms/deleted') : null,
  ]);
  if (sequence !== renderSequence) return;
  if (route === 'teachers' && user.role === 'school_admin') {
    const [{ teachers }, invite] = await Promise.all([api('/teachers'), api('/school/invite')]);
    if (sequence !== renderSequence) return;
    shell('老师与权限', user.schoolName, `<section class="panel invite-panel"><div><h2>邀请本校老师</h2><p>分享链接或二维码，老师注册后由你审批授权。</p><label>本校注册链接<input readonly value="${escapeHTML(invite.url)}" aria-label="本校注册链接"></label></div><img width="160" height="160" src="${escapeHTML(invite.qrCode)}" alt="本校老师注册二维码"></section>
      ${teachers.map((teacher) => `<section class="panel"><h2>${escapeHTML(teacher.name)} <small>· ${escapeHTML(teacher.username)}</small></h2><form data-action="authorize-teacher" data-id="${teacher.id}"><label class="checkbox-label"><input type="checkbox" name="active" ${teacher.active ? 'checked' : ''}>启用账号，允许登录</label><div class="check-list">${classrooms.map((classroom) => `<label><input type="checkbox" name="classroomIds" value="${classroom.id}" ${teacher.classroomIds.includes(classroom.id) ? 'checked' : ''}>${escapeHTML(classroom.name)}</label>`).join('') || '<p>请先创建班级，再分配访问权限。</p>'}</div><button class="small">保存审批与权限</button></form></section>`).join('') || '<div class="panel empty">暂无老师注册申请</div>'}`);
    return;
  }
  if (route === 'devices' && user.role === 'school_admin') {
    const { devices } = await api('/devices');
    if (sequence !== renderSequence) return;
    const names = { pending: '待批准', approved: '已绑定', replaced: '已替换', rejected: '已拒绝' };
    shell('学生端接入', '确认教室中的设备，再批准绑定。替换设备会立即结束旧设备的观看连接。', `<section class="panel"><form data-action="approve-devices"><div class="actions"><h2>本校设备申请</h2><button class="secondary small">批量批准所选申请</button></div><div class="table-scroll"><table><thead><tr><th>选择</th><th>班级与设备</th><th>绑定状态</th><th>连接</th><th>操作</th></tr></thead><tbody>${devices.map((device) => {
      const replace = devices.some((other) => other.classroomId === device.classroomId && other.status === 'approved');
      return `<tr><td>${device.status === 'pending' ? `<input type="checkbox" name="deviceIds" value="${device.id}" aria-label="选择${escapeHTML(device.name)}">` : ''}</td><td>${escapeHTML(device.classroomName)}<br><small>${escapeHTML(device.name)}</small></td><td>${names[device.status]}</td><td>${device.online ? '在线' : '离线'}</td><td>${device.status === 'pending' ? `<button type="button" class="small ${replace ? 'danger' : ''}" data-action="approve-device" data-id="${device.id}" data-replace="${replace}">${replace ? '确认替换旧设备' : '批准绑定'}</button>` : '—'}</td></tr>`;
    }).join('')}</tbody></table></div>${devices.length ? '' : '<div class="empty">暂无设备申请，请在教室一体机安装学生端并选择学校和班级。</div>'}</form></section>`);
    return;
  }
  if (route.startsWith('classroom/')) {
    const classroom = classrooms.find((entry) => entry.id === route.slice(10));
    if (!classroom) throw new Error('班级不存在或尚未获得授权');
    if (classroom.status!=='active') throw new Error('班级已停用');
    showViewer(root,brand(),user,classroom,classrooms);
    disposePage=mountClassroom(classroom,notify);
    return;
  }
  showClasses(shell,classrooms,user,deleted?.classrooms.length);
}

function classroomMediaDialog(button) {
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'classroom-media-title');
  const setting = (name, label) => `<label><span id="share-${name}-label">${label}</span><select name="${name}" aria-labelledby="share-${name}-label">
    <option value="1">开</option><option value="0">关</option>
  </select></label>`;
  dialog.innerHTML = `<form><h2 id="classroom-media-title">${escapeHTML(button.dataset.name)} · 媒体共享</h2>
    <p>关闭共享会停止该来源正在进行的采集。设备仍需获得 Windows 的访问许可。</p>
    ${setting('camera', '教室摄像头')}${setting('microphone', '教室麦克风')}
    <label class="checkbox-label"><input type="checkbox" name="allowCalls">允许本校管理员和获授权老师发起通话，由教室自动接通</label>
    <p>语音通话需要开启麦克风共享，视频通话还需要开启摄像头共享。请在启用前告知教室现场人员。</p>
    <p role="alert"></p><div class="actions"><button>保存共享设置</button><button type="button" class="secondary">取消</button></div></form>`;
  const form = dialog.querySelector('form');
  const sources = ['camera', 'microphone'];
  // For existing classrooms, an inherited setting leaves the source allowed at the classroom level.
  const initial = Object.fromEntries(sources.map(name => [name, button.dataset[name] === '0' ? '0' : '1']));
  for (const name of sources) form.elements[name].value = initial[name];
  form.elements.allowCalls.checked = button.dataset.allowCalls === 'true';
  dialog.querySelector('button[type="button"]').onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  form.onsubmit = async (event) => {
    event.preventDefault();
    event.stopPropagation();
    const changes = {};
    if (form.elements.allowCalls.checked !== (button.dataset.allowCalls === 'true')) changes.allowCalls = form.elements.allowCalls.checked;
    for (const name of sources) {
      const value = form.elements[name].value;
      if (value !== initial[name]) changes[name] = value === '1';
    }
    const submit = form.querySelector('button');
    submit.disabled = true;
    try {
      if (Object.keys(changes).length) await api(`/classrooms/${button.dataset.id}/media-sharing`, changes);
      dialog.close();
      await render();
      notify('媒体共享设置已保存');
    } catch (error) { dialog.querySelector('[role="alert"]').textContent = error.message; }
    finally { submit.disabled = false; }
  };
  document.body.append(dialog);
  dialog.showModal();
}

async function classroomDialog(button, action) {
  const id = button.dataset.id;
  const affected = action === 'delete' ? await api(`/classrooms/${id}/impact`) : null;
  const name = affected?.name ?? button.dataset.name;
  const complex = affected && (affected.devices.length > 0 || affected.teacherCount > 0);
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'classroom-dialog-title');
  const title = { rename: '重命名班级', restore: '恢复班级', delete: '删除班级' }[action];
  dialog.innerHTML = `<form><h2 id="classroom-dialog-title">${title}：${escapeHTML(name)}</h2>${action === 'delete' ? `<p>该班有 ${affected.devices.length} 台已绑定或待审批设备、${affected.teacherCount} 位获授权老师。</p><p>删除会使设备绑定和班级授权失效，终止观看、收音和通知。老师账号及其他班级不受影响。30天内可恢复班级，但设备和授权需重新确认。</p>${affected.devices.length ? `<p>设备：${affected.devices.map((device) => escapeHTML(device.name)).join('、')}</p>` : ''}${complex ? field('confirmName', '输入班级名称确认删除', 'text', 'autocomplete="off"') : '<label class="checkbox-label"><input type="checkbox" required>确认删除这个未绑定、未授权的班级</label>'}` : `${action === 'restore' ? '<p>设备和老师授权不会自动恢复。如已有同名班级，请填写其他名称。</p>' : ''}${field('name', '班级名称', 'text', `maxlength="60" value="${escapeHTML(name)}"`)}`}<p role="alert"></p><div class="actions"><button>${title}</button><button type="button" class="secondary">取消</button></div></form>`;
  dialog.querySelector('button[type="button"]').onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  dialog.querySelector('form').onsubmit = async (event) => {
    event.preventDefault();
    event.stopPropagation();
    const submit = dialog.querySelector('button');
    submit.disabled = true;
    try {
      await api(`/classrooms/${id}/manage`, { action, ...Object.fromEntries(new FormData(event.target)) });
      dialog.close();
      await render();
      notify(`${title}成功`);
    } catch (error) { dialog.querySelector('[role="alert"]').textContent = error.message; }
    finally { submit.disabled = false; }
  };
  document.body.append(dialog);
  dialog.showModal();
}

async function perform(element, operation) {
  const button = element instanceof HTMLFormElement ? [...element.querySelectorAll('button')].find(control=>control.type==='submit') : element;
  button.disabled = true;
  try { await operation(); }
  catch (error) { notify(error.message, true); }
  finally { button.disabled = false; }
}

root.addEventListener('submit', (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  event.preventDefault();
  const body = Object.fromEntries(new FormData(form));
  perform(form, async () => {
    switch (form.dataset.action) {
      case 'forgot-password': {
        const result=await api('/password-reset/request',{username:body.username});
        if(form.isConnected)form.querySelector('#reset-request-result').textContent=result.message;
        break;
      }
      case 'email-reset':
        if(body.password!==body.confirmPassword)throw new Error('两次输入的密码不一致');
        await api('/password-reset/complete',{token:body.token,password:body.password});
        form.reset();
        leaveSession('密码已重置，请使用新密码登录');
        break;
      case 'redeem-account-link':
        if (body.password !== body.confirmPassword) throw new Error('两次输入的密码不一致');
        await api('/account-links/redeem', { token: body.token, password: body.password });
        form.reset();
        user=null;
        location.hash='';
        notify('密码已设置，请重新登录');
        break;
      case 'login':
        await api('/login', body);
        user = (await api('/me')).user;
        await render();
        break;
      case 'apply': {
        const result = await api('/school-applications', body);
        location.hash = '';
        notify(result.message);
        break;
      }
      case 'create-classroom':
        await api('/classrooms', body);
        await render();
        notify('班级已添加');
        break;
      case 'register-teacher':
        await api('/teachers/register', body);
        location.hash = '';
        notify('注册已提交，请等待学校管理员审批。');
        break;
      case 'authorize-teacher':
        await api(`/teachers/${form.dataset.id}/authorization`, { active: new FormData(form).has('active'), classroomIds: new FormData(form).getAll('classroomIds') });
        notify('账号状态与班级权限已保存');
        break;
      case 'approve-devices': {
        const deviceIds = new FormData(form).getAll('deviceIds');
        if (!deviceIds.length) throw new Error('请先选择待批准的设备');
        await api('/devices/approval', { deviceIds, replace: false });
        await render();
        notify('设备已批准绑定');
        break;
      }
    }
  });
});

root.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  perform(button, async () => {
    switch (button.dataset.action) {
      case 'registration-code': {
        const form=button.form;
        if(!form.elements.email.reportValidity())return;
        const email=form.elements.email.value;
        const result=await api('/account-registration/email',{email,purpose:form.dataset.action==='apply'?'school':'teacher',inviteToken:form.elements.inviteToken?.value});
        if(!form.isConnected || form.elements.email.value!==email)return;
        form.elements.emailChallenge.value=result.challenge;
        form.elements.emailCode.value='';
        form.elements.emailCode.focus();
        notify('注册验证码已发送，请查收邮件');
        break;
      }
      case 'rename-classroom': await classroomDialog(button, 'rename'); break;
      case 'classroom-media': classroomMediaDialog(button); break;
      case 'restore-classroom': await classroomDialog(button, 'restore'); break;
      case 'delete-classroom': await classroomDialog(button, 'delete'); break;
      case 'pause-classroom':
      case 'resume-classroom': {
        const action = button.dataset.action.startsWith('pause') ? 'pause' : 'resume';
        if (!confirm(action === 'pause' ? `停用“${button.dataset.name}”将立即停止观看、收音和通知，保留设备与老师授权。确认停用？` : `恢复“${button.dataset.name}”后原设备和老师授权将重新可用，确认恢复？`)) return;
        await api(`/classrooms/${button.dataset.id}/manage`, { action });
        await render();
        break;
      }
      case 'logout':
        await api('/logout', {});
        user = null;
        location.hash = '';
        await render();
        break;
      case 'teacher-link': document.querySelector('#invite-help').hidden=false;break;
      case 'refresh': await render(); break;
      case 'approve-device': {
        const replace = button.dataset.replace === 'true';
        if (replace && !confirm('确认替换这个班级的原设备？原绑定与已有观看连接会立即失效。')) return;
        await api('/devices/approval', { deviceIds: [button.dataset.id], replace });
        await render();
        notify('设备绑定已更新');
        break;
      }
      case 'approve-school':
      case 'reject-school':
        if (button.dataset.action === 'reject-school' && !confirm('确认拒绝这所学校的申请？')) return;
        await api(`/school-applications/${button.dataset.id}/decision`, { decision: button.dataset.action === 'approve-school' ? 'approved' : 'rejected' });
        await render();
        notify('审核结果已保存');
        break;
    }
  });
});
window.addEventListener('hashchange', () => render().catch((error) => notify(error.message, true)));
try { user = (await api('/me')).user; } catch { /* 登录前正常显示登录入口。 */ }
render().catch((error) => notify(error.message, true));
