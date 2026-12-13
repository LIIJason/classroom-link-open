import {showClasses,showViewer,navIcon,formatTime,recoveryPeriod} from './layout.js';
import { api } from './api.js';
import { disposeRegistrationVerification, registrationVerificationToken, showRegistrationVerification } from './registration-verification.js';
import { mountClassroom } from './classroom.js';
import { mountPlatform, watchLimitField, bindWatchLimit } from './platform.js';
import { mountSecurity } from './security.js';
import { mountDeviceHealth } from './device-health.js';
import { mountReleases } from './release-management.js';
import { mountClassroomMemberships } from './classroom-memberships.js';
import { mountTeacherAccounts } from './teacher-accounts.js';
import { mountClassroomTakeovers } from './classroom-takeovers.js';

const root = document.querySelector('#app');
const feedback = document.querySelector('#feedback');
let user = null;
let feedbackTimer;
let renderSequence = 0;
let disposePage = () => {};

const escapeHTML = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const roleLabel = { platform_admin: '平台管理员', teacher: '老师' };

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

function accountFields(emailSignUp) {
  const identity=emailSignUp
    ?`${field('email','邮箱','email','maxlength="254" autocomplete="email"')}<button type="button" class="secondary small" data-action="registration-code">发送注册验证码</button>
      <input type="hidden" name="emailChallenge">
      ${field('emailCode','邮件里的 6 位验证码','text','maxlength="6" inputmode="numeric" pattern="[0-9]{6}" autocomplete="one-time-code"')}`
    :field('username','用户名','text','minlength="3" maxlength="64" pattern="[A-Za-z0-9_.\\-]+" autocomplete="username" placeholder="字母、数字或下划线"');
  return `${identity}
    ${field('password', '密码', 'password', 'minlength="8" maxlength="128" autocomplete="new-password" placeholder="至少 8 个字符"')}
    ${field('confirmPassword', '确认密码', 'password', 'minlength="8" maxlength="128" autocomplete="new-password"')}`;
}

function brand() { return '<a class="brand" href="#"><span class="brand-mark" aria-hidden="true"></span>教室连接</a>'; }

function authenticationPage(content, below = '') {
  root.innerHTML = `<main class="redesign-auth"><header class="public-bar">${brand()}<nav class="public-links" aria-label="平台资源">
    <a href="/guide.html">使用指南</a><a href="/downloads.html">下载学生端</a></nav></header>
    <div class="auth-layout"><aside class="auth-story"><div><h2>老师工作台</h2><p>查看教室画面、发送通知，或发起通话。</p></div></aside>
    <section class="auth-panel"><div class="auth-card">${content}</div></section></div>${below}</main>`;
}

const homeSupport = `
  <section class="home-support" aria-labelledby="home-support-title">
    <h2 id="home-support-title">支持与交流</h2>
    <p>安装、使用和问题反馈请参阅<a href="/support.html">项目支持说明</a>。</p>
  </section>`;

function shell(title, description, content, actions='') {
  const platform = user.role === 'platform_admin';
  const page = location.hash.slice(1);
  const scope = platform ? '平台管理' : '老师工作台';
  const navigation = platform
    ? [['diagnostics','设备诊断'],['releases','版本发布'],['protection','服务器保护'],['','审计记录','audit'],['teachers','老师账号'],['classroom-takeovers','待接管','teachers'],['announcements','平台公告'],['security','账号安全']]
    : [['','我的班级'],['class-requests','加入与移交'],['announcements','平台公告'],['security','账号安全']];
  const selected = route => page === route || (route==='class-requests' && page.startsWith('class-requests/')) || (!route && (platform
    ? ['watch-audit','audit'].includes(page)
    : page==='deleted' || page.startsWith('class-manage/')));
  root.innerHTML = `<div class="shell redesign-shell"><aside class="sidebar" id="workspace-navigation">${brand()}<span class="scope">${scope}</span>
    <nav aria-label="${scope}">${navigation.map(([route,label,icon]) => `<a href="#${route}" ${selected(route) ? 'class="active" aria-current="page"' : ''}>${navIcon(icon ?? route)}${label}</a>`).join('')}
      <a href="#guide" ${page === 'guide' || page.startsWith('guide/') ? 'class="active" aria-current="page"' : ''}>${navIcon('audit')}${platform ? '平台管理指南' : '使用指南'}</a>
      <a href="#support" ${page === 'support' ? 'class="active" aria-current="page"' : ''}>${navIcon('text')}支持与交流</a></nav>
    <div class="account"><span>${escapeHTML(user.name)}<br><small>${roleLabel[user.role]}</small></span><button data-action="logout">退出登录</button></div></aside>
    <main class="workspace"><div class="workspace-bar"><span>${scope} / ${title}</span><div class="mobile-brand">${brand()}</div>
    <button type="button" id="menu" aria-expanded="false" aria-controls="workspace-navigation">菜单 ☰</button></div>
    <div class="workspace-body"><header class="page-heading"><div><h1>${title}</h1><p>${escapeHTML(description)}</p></div><div class="actions">${actions}</div></header>${content}</div></main></div>`;
  document.querySelector('#menu').onclick=event=>{
    event.currentTarget.setAttribute('aria-expanded',document.querySelector('.redesign-shell').classList.toggle('menu-open'));
  };
}

async function showGuide(route, isCurrent) {
  const platform = user.role === 'platform_admin';
  const title = platform ? '平台管理指南' : '使用指南';
  const sections = platform
    ? [['accounts', '老师账号与班级接管'], ['diagnostics', '设备诊断'], ['platform-updates', '版本发布'], ['protection', '服务器保护'], ['audit', '审计记录']]
    : [['start', '快速开始'], ['teacher', '老师指南'], ['owner', '班主任指南'], ['troubleshooting', '常见问题']];
  const requested = route.split('/')[1];
  const defaultSection = platform ? 'accounts' : 'teacher';
  const active = sections.find(([id]) => id === requested)?.[0] ?? defaultSection;
  let guide = root.querySelector('.workspace-guide');
  if (!guide) {
    shell(title, '', `<section class="workspace-guide" aria-label="${title}">
      <nav class="guide-roles" aria-label="指南目录">${sections.map(([id, label]) => `<a href="#guide/${id}"><strong>${label}</strong></a>`).join('')}</nav>
      <div class="guide-chapters" aria-busy="true"><p role="status">正在加载使用指南…</p></div>
    </section>`, platform ? '' : '<a class="button secondary" href="/guide.html" target="_blank" rel="noopener">打开公开指南</a>');
    guide = root.querySelector('.workspace-guide');
  }
  for (const link of guide.querySelectorAll('.guide-roles a')) {
    if (link.hash === '#guide/' + active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  const container = guide.querySelector('.guide-chapters');
  if (!container.querySelector('.guide-chapter')) {
    try {
      const response = await fetch(platform ? '/api/platform/guide' : '/guide.html');
      if (platform && response.status === 404) {
        if (!isCurrent()) return;
        container.innerHTML = '<p role="status">当前部署尚未配置平台管理指南。</p>';
        container.removeAttribute('aria-busy');
        return;
      }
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
      container.innerHTML = platform
        ? '<p role="status">暂时无法加载平台管理指南，请确认登录状态后刷新重试。</p>'
        : '<p role="status">暂时无法加载指南，可以通过右上方的「打开公开指南」查看。</p>';
    }
    container.removeAttribute('aria-busy');
  }
  for (const chapter of container.querySelectorAll('.guide-chapter')) {
    chapter.hidden = chapter.id !== active;
  }
  if (requested) guide.scrollIntoView({ block: 'nearest' });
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
  const pairing = route.startsWith('pair/') ? route.slice(5) : null;
  const joinClass = route.startsWith('join-class/') ? route.slice(11) : null;
  const registrationRoute=/^(register(?:-email)?)(?:\/(.*))?$/.exec(route);
  if (registrationRoute) {
    const registration=await api('/account-registration');
    if (sequence!==renderSequence) return;
    const emailSignUp=registrationRoute[1]==='register-email' && registration.emailAvailable;
    const returnRoute=registrationRoute[2] ?? '';
    const next=/^(?:pair|join-class)\/[A-Za-z0-9_-]{43}$/.test(returnRoute) ? returnRoute : '';
    const suffix=next ? '/'+escapeHTML(next) : '';
    const modes=registration.emailAvailable?`<nav class="dashboard-tabs" aria-label="注册方式">
      <a href="#register${suffix}"${emailSignUp?'':' aria-current="page"'}>用户名注册</a>
      <a href="#register-email${suffix}"${emailSignUp?' aria-current="page"':''}>使用邮箱注册</a></nav>`:'';
    authenticationPage(`<h1>老师注册</h1><p>注册后可扫码绑定一体机，或申请加入已有班级。</p>${modes}
      <form data-action="register-account" data-next="${escapeHTML(next)}">
      ${accountFields(emailSignUp)}
      <section data-registration-verification hidden><p role="status"></p><div data-widget></div><button type="button" class="secondary" hidden>重试人机验证</button></section>
      <button>注册账号</button></form><div class="between auth-links"><a href="#${escapeHTML(next)}">返回登录</a></div>`);
    const registrationForm=root.querySelector('form[data-action=register-account]');
    registrationForm.verification=registration.verification;
    disposePage=()=>disposeRegistrationVerification(registrationForm);
    return;
  }
  if(route.startsWith('mfa-recover/')){location.replace('#forgot-password');return;}
  if(route==='forgot-password') {
    authenticationPage(`<h1>找回密码</h1><p>重置链接会发送到该账号已验证的邮箱。</p><form data-action="forgot-password">${field('username','邮箱或用户名','text','autocomplete="username" minlength="3" maxlength="254"')}<button>发送重置链接</button><p id="reset-request-result" role="status"></p></form><a href="#">返回登录</a>`);
    return;
  }
  if(route.startsWith('email-reset/')) {
    authenticationPage(`<h1>重置密码</h1><p>密码至少 8 个字符。</p><form data-action="email-reset"><input name="token" type="hidden" value="${escapeHTML(route.slice('email-reset/'.length))}">${field('password','新密码','password','minlength="8" maxlength="128" autocomplete="new-password"')}${field('confirmPassword','再次输入新密码','password','minlength="8" maxlength="128" autocomplete="new-password"')}<button>保存新密码</button></form><a href="#">返回登录</a>`);
    return;
  }
  if (!user) {
    authenticationPage(`<h1>登录教室连接</h1><form data-action="login">
      ${field('username', '邮箱或用户名', 'text', 'autocomplete="username" maxlength="254"')}
      ${field('password', '密码', 'password', 'autocomplete="current-password" minlength="8" maxlength="128"')}
      <a class="recover" href="#forgot-password">忘记密码？</a><button>登录</button></form>
      <div class="between auth-links"><a href="#register${pairing || joinClass ? '/'+escapeHTML(route) : ''}">老师注册</a></div>
      `, homeSupport);
    return;
  }
  if (pairing && user.role==='teacher') {
    if (!/^[A-Za-z0-9_-]{43}$/.test(pairing)) throw new Error('请求无效，请重新扫描一体机二维码');
    let showingReview=false;
    let timer;
    disposePage=()=>clearTimeout(timer);
    const poll=async()=>{
      let result;
      try {
        result=await api('/device-pairings/progress',{code:pairing});
      } catch (error) {
        if (sequence!==renderSequence) return;
        notify(error.message,true);
        if (showingReview) timer=setTimeout(poll,3000);
        return;
      }
      if (sequence!==renderSequence) return;
      if (result.status==='bound') {
        location.hash='class-manage/'+result.classroomId;
        notify('一体机已绑定，班级已创建');
      } else if (result.status==='review') {
        if (!showingReview) shell('请在一体机确认绑定','待绑定班级 · '+result.name,'<section class="panel"><p>请核对一体机上显示的账号和班级，再点击「确认绑定」。</p></section>');
        showingReview=true;
        timer=setTimeout(poll,2000);
      } else if (result.status==='waiting') {
        const {classrooms}=await api('/classrooms');
        if (sequence!==renderSequence) return;
        const options=classrooms.filter(room=>room.isOwner && room.status==='active').map(room=>
          `<option value="${escapeHTML(room.id)}" data-bound="${!!room.deviceId}">${escapeHTML(room.name)}${room.deviceId?'（已绑定）':''}</option>`).join('');
        shell('绑定一体机','',`<form class="panel" data-action="scan-pairing" data-code="${escapeHTML(pairing)}">
          ${options?`<label>绑定到<select name="classroomId"><option value="">创建新班级</option>${options}</select></label>`:''}
          ${field('name','班级名称','text','maxlength="60"')}
          <label class="checkbox-label" id="replace-device" hidden><input type="checkbox" name="replace">确认替换原设备，旧设备将立即解绑</label>
          <button>提交给一体机确认</button></form>`);
        const form=root.querySelector('[data-action=scan-pairing]');
        const select=form.elements.classroomId;
        if (select) select.onchange=()=>{
          form.elements.name.disabled=!!select.value;
          form.elements.name.closest('label').hidden=!!select.value;
          const replacing=select.selectedOptions[0]?.dataset.bound==='true';
          form.elements.replace.closest('label').hidden=!replacing;
          form.elements.replace.required=replacing;
          form.elements.replace.checked=false;
        };
      } else {
        shell('绑定一体机','','<section class="panel"><p>这个二维码已失效或已被使用。请在一体机重新生成二维码。</p></section>');
      }
    };
    await poll();
    return;
  }
  if (joinClass !== null && user.role==='teacher') {
    try {
      const room=await api('/classroom-invitations/preview',{code:joinClass});
      if (sequence!==renderSequence) return;
      shell('申请加入班级', room.name,
        `<form class="panel" data-action="join-by-invitation" data-code="${escapeHTML(joinClass)}"><p>申请提交后，由班主任审批。</p><button>申请加入</button></form>`);
    } catch (error) {
      if (sequence!==renderSequence) return;
      shell('申请加入班级','',`<p class="panel" role="alert">${escapeHTML(error.message)}</p>`);
    }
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
  if(route==='diagnostics' && user.role==='platform_admin') {
    await mountDeviceHealth(shell,()=>sequence===renderSequence);return;
  }
  if(route==='releases' && user.role==='platform_admin'){await mountReleases(shell,notify,()=>sequence===renderSequence);return;}
  if(route==='teachers' && user.role==='platform_admin'){await mountTeacherAccounts(shell,notify,()=>sequence===renderSequence);return;}
  if(route==='classroom-takeovers' && user.role==='platform_admin'){await mountClassroomTakeovers(shell,notify,()=>sequence===renderSequence);return;}
  if (route === 'watch-audit' && user.role==='platform_admin') {
    await mountPlatform(route,shell,notify,()=>sequence===renderSequence,user.role==='platform_admin');
    return;
  }
  if (user.role === 'platform_admin') {
    if (['audit','announcements'].includes(route)) {
      await mountPlatform(route,shell,notify,()=>sequence===renderSequence,true);
      return;
    }
    if (route === 'protection') {
      shell('服务器保护', '查看实时负载、观看上限、备份和告警。', '<div class="dashboard-split" id="protection-layout"><div><section class="panel"><h2>实时状态</h2><p id="protection-state" role="status">正在读取…</p><p id="protection-metrics"></p><p>持续高负载时临时使用流畅画质；严重过载或监测异常时暂停新增观看。恢复后分批恢复画质。</p></section><section class="panel" id="operations-panel"></section></div><section class="panel" id="watch-limit-panel"></section></div>');
      let stopped = false;
      const limitPanel = document.querySelector('#watch-limit-panel');
      let limitInitialized = false;
      const operations = document.querySelector('#operations-panel');
      operations.innerHTML = '<h2>备份与故障告警</h2><p id="operations-status" role="status">正在读取…</p><p id="backup-status"></p><p id="mail-status"></p><p>每天凌晨3点备份，保留最近14份。当前副本在本服务器；整机断网或关机需要外部监测才能通知。</p>';
      const update = async () => {
        try {
          const state = await api('/server-protection');
          if (stopped || sequence !== renderSequence) return;
          document.querySelector('#protection-state').textContent = ({ normal: '正常', degraded: '保护中：流畅画质', critical: '保护中：暂停新增观看', disabled: '自动保护未启用' })[state.level] + (state.telemetryHealthy ? '' : ' · 负载监测尚未就绪或异常');
          if (!limitInitialized) {
            limitInitialized = true;
            limitPanel.innerHTML = `<form class="dashboard-form"><h2>观看上限</h2>
              ${watchLimitField('总观看上限','maxWatches',state.maxWatches)}
              ${watchLimitField('中继观看上限','maxRelayWatches',state.maxRelayWatches,0)}
              <p>总上限包含直连和中继。中继满额时，新观看仍可尝试直连。设为 0 时，新增观看只尝试直连。</p>
              <p>调低上限后，现有观看可继续。新观看或切换到中继需要有空余名额。</p>
              <div class="actions"><button>保存观看上限</button></div></form>`;
            const form = limitPanel.querySelector('form');
            const readTotal = bindWatchLimit(form,'maxWatches');
            const readRelay = bindWatchLimit(form,'maxRelayWatches');
            form.onsubmit = async event => {
              event.preventDefault();
              const button = form.querySelector('button');
              button.disabled = true;
              try {
                await api('/server-protection/watch-limit', {maxWatches:readTotal(),maxRelayWatches:readRelay()});
                if (!stopped) { notify('已保存观看上限'); await update(); }
              } catch (error) {
                if (!stopped) notify(error.message,true);
              } finally { button.disabled = false; }
            };
          }
          const sample = state.sample;
          const limitText = value => value === null ? '不限' : value+' 路';
          document.querySelector('#protection-metrics').textContent = `当前观看 ${state.watches} 路 / 总上限 ${limitText(state.maxWatches)}；当前中继 ${state.relayWatches} 路 / 中继上限 ${limitText(state.maxRelayWatches)}` + (sample ? `；CPU ${(sample.cpu * 100).toFixed(1)}%；可用内存 ${(sample.memoryAvailable / 1024 ** 2).toFixed(0)} MB；出站 ${sample.outboundMbps.toFixed(1)} Mbps` : '');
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
    await mountPlatform('audit',shell,notify,()=>sequence===renderSequence,true);
    return;
  }
  if (route === 'announcements') {
    await mountPlatform(route,shell,notify,()=>sequence===renderSequence,false);
    return;
  }
  if (route === 'deleted') {
    const { classrooms: deleted } = await api('/classrooms/deleted');
    if (sequence !== renderSequence) return;
    shell('已删除班级', '共 '+deleted.length+' 个可恢复班级。恢复后需重新确认设备绑定和老师授权。', `<section class="panel">${deleted.map((entry) => `<article class="classroom-card"><h3>${escapeHTML(entry.name)}</h3><p>删除时间 ${formatTime(entry.deletedAt)}<br>可恢复至 ${formatTime(entry.deletedAt+recoveryPeriod)}</p><button data-action="restore-classroom" data-id="${entry.id}" data-name="${escapeHTML(entry.name)}">恢复班级</button></article>`).join('') || '<div class="empty">暂无可恢复的班级</div>'}</section>`, '<a class="button secondary" href="#">← 返回我的班级</a>');
    return;
  }
  if (user.role === 'teacher' && (route === 'class-requests' || route.startsWith('class-requests/') || route.startsWith('class-manage/'))) {
    const [,first,second] = route.split('/');
    const classroomId = route.startsWith('class-manage/') ? first : null;
    await mountClassroomMemberships({classroomId,section:classroomId ? second : first,
      shell,escape:escapeHTML,notify,refresh:render,isCurrent:()=>sequence===renderSequence});
    return;
  }
  const [{ classrooms }, deleted] = await Promise.all([
    api('/classrooms'),
    route === '' ? api('/classrooms/deleted') : null,
  ]);
  if (sequence !== renderSequence) return;
  if (route.startsWith('classroom/')) {
    const classroom = classrooms.find((entry) => entry.id === route.slice(10));
    if (!classroom) throw new Error('班级不存在或尚未获得授权');
    if (classroom.status!=='active') throw new Error('班级当前不可用');
    showViewer(root,brand(),user,classroom,classrooms);
    disposePage=mountClassroom(classroom,notify);
    return;
  }
  showClasses(shell,classrooms,deleted?.classrooms.length);
}

function classroomMediaDialog(button) {
  const dialog = document.createElement('dialog');
  dialog.className = 'dashboard-dialog';
  dialog.setAttribute('aria-labelledby', 'classroom-media-title');
  const setting = (name, label) => `<label><span id="share-${name}-label">${label}</span><select name="${name}" aria-labelledby="share-${name}-label">
    <option value="1">开</option><option value="0">关</option>
  </select></label>`;
  dialog.innerHTML = `<form><h2 id="classroom-media-title">${escapeHTML(button.dataset.name)} · 媒体共享</h2>
    <p>关闭共享会停止该来源正在进行的采集。设备仍需获得 Windows 的访问许可。</p>
    ${setting('camera', '教室摄像头')}${setting('microphone', '教室麦克风')}
    <label class="checkbox-label"><input type="checkbox" name="allowCalls">允许获授权的老师发起通话，由教室自动接通</label>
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
  const id = encodeURIComponent(button.dataset.id);
  const affected = action === 'delete' ? await api(`/classrooms/${id}/impact`) : null;
  if (!button.isConnected) return;
  const name = affected?.name ?? button.dataset.name;
  const dialog = document.createElement('dialog');
  dialog.className = 'dashboard-dialog';
  dialog.setAttribute('aria-labelledby', 'classroom-dialog-title');
  const title = { rename: '重命名班级', restore: '恢复班级', delete: '删除班级', unbind: '解除一体机绑定' }[action];
  const confirmLabel = { delete: '确认删除班级', unbind: '确认解绑' }[action] ?? title;
  let details;
  if (affected) {
    details = `<p>受影响的一体机 ${affected.devices.length} 台，已授权老师 ${affected.teacherCount} 人。</p>
      <p>删除会撤销设备绑定和本班老师授权。30 天内可恢复班级，设备和老师授权需重新设置。</p>
      ${field('confirmName', '输入班级名称确认删除', 'text', 'maxlength="60" autocomplete="off"')}`;
  } else if (action === 'unbind') {
    details = `<p>一体机：${escapeHTML(button.dataset.deviceName)}</p>
      <p>解绑会结束当前观看和通话，旧设备也无法再接收本班的新通知。班级和老师授权会保留。</p>`;
  } else {
    details = `${action === 'restore' ? '<p>设备和老师授权不会自动恢复。如已有同名班级，请填写其他名称。</p>' : ''}
      ${field('name', '班级名称', 'text', `maxlength="60" value="${escapeHTML(name)}"`)}`;
  }
  dialog.innerHTML = `<form><h2 id="classroom-dialog-title">${title}：${escapeHTML(name)}</h2>${details}
    <p role="alert"></p><div class="actions"><button type="submit"${affected ? ' class="danger" disabled' : ''}>${confirmLabel}</button>
    <button type="button" class="secondary"${action === 'unbind' ? ' autofocus' : ''}>取消</button></div></form>`;
  const form = dialog.querySelector('form');
  const submit = form.querySelector('[type="submit"]');
  const nameMatches = () => !affected || form.elements.confirmName.value === name;
  let submitting = false;
  if (affected) form.oninput = () => { submit.disabled = submitting || !nameMatches(); };
  dialog.querySelector('button[type="button"]').onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  form.onsubmit = async (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (submitting || !nameMatches()) return;
    submitting = true;
    submit.disabled = true;
    try {
      if (action === 'unbind') {
        await api(`/classrooms/${id}/unbind-device`, {deviceId:button.dataset.deviceId});
      } else {
        await api(`/classrooms/${id}/manage`, { action, ...Object.fromEntries(new FormData(form)) });
      }
      dialog.close();
      if (action==='delete') location.hash='deleted';
      else await render();
      notify(action === 'unbind' ? '已解除一体机绑定' : `${title}成功`);
    } catch (error) { dialog.querySelector('[role="alert"]').textContent = error.message; }
    finally { submitting = false; submit.disabled = !nameMatches(); }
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
      case 'login':
        await api('/login', body);
        user = (await api('/me')).user;
        await render();
        break;
      case 'register-account': {
        if(body.password!==body.confirmPassword)throw new Error('两次输入的密码不一致');
        const token=registrationVerificationToken(form);
        try {
          await api('/teachers/register',{...body,verificationToken:token});
        } catch (error) {
          if (form.verification && (token || error.code==='registration-verification-required')) {
            await showRegistrationVerification(form,form.verification);
            if (error.status===503) throw new Error('人机验证暂不可用，请稍后重试');
          }
          throw error;
        }
        if (location.hash.slice(1)===form.dataset.next) await render();
        else location.hash=form.dataset.next;
        notify('注册成功，请登录');
        break;
      }
      case 'scan-pairing':
        await api('/device-pairings/scan',{code:form.dataset.code,name:body.name,classroomId:body.classroomId,replace:body.replace==='on'});
        await render();
        break;
      case 'join-by-invitation':
        await api('/classroom-invitations/join',{code:form.dataset.code});
        location.hash='class-requests';
        notify('已提交加入申请');
        break;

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
        const result=await api('/account-registration/email',{email});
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
      case 'unbind-classroom': await classroomDialog(button, 'unbind'); break;
      case 'logout':
        await api('/logout', {});
        user = null;
        location.hash = '';
        await render();
        break;
      case 'refresh': await render(); break;

    }
  });
});
window.addEventListener('hashchange', () => render().catch((error) => notify(error.message, true)));
try { user = (await api('/me')).user; } catch { /* 登录前正常显示登录入口。 */ }
render().catch((error) => notify(error.message, true));
