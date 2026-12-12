import { createMediaSharing } from './media.js';

const bridge = window.student;
const errorLabel = document.querySelector('#error');
const schoolSelect = document.querySelector('#schools');
const classroomSelect = document.querySelector('#classrooms');
let voicePlayer;
let voiceUrl;
let adminTimer;
let adminGeneration = 0;
let adminAuthorization;
let adminSchoolState;
const adminForm = document.querySelector('#admin-settings');

function lockManagement() {
  adminAuthorization=undefined;
  adminGeneration++;
  clearTimeout(adminTimer);
  document.querySelector('#admin-actions').hidden = true;
  document.querySelector('#verify-admin').hidden = false;
  adminForm.elements.username.disabled = false;
  adminForm.elements.password.disabled = false;
  adminForm.elements.password.value = '';
  document.querySelector('#admin-status').textContent = '';
}

function error(message) { errorLabel.textContent = message; }
async function run(form, operation) {
  const button = form.querySelector('button');
  button.disabled = true;
  error('');
  try { await operation(); } catch (failure) { error(failure.message); }
  finally { button.disabled = false; }
}
function applyState(state) {
  const callPanel = document.querySelector('#call-state');
  const call = state.call;
  callPanel.hidden = !call;
  if (call) {
    const mode = call.mode === 'video' ? '视频通话' : '语音通话';
    callPanel.querySelector('h2').textContent = call.connected ? `正在与 ${call.teacherName} ${mode}` : `正在接通与 ${call.teacherName} 的${mode}`;
    callPanel.querySelector('p').textContent = `教室麦克风${call.microphone ? '使用中' : '未启用'} · 教室摄像头${call.camera ? '使用中' : '未启用'}`;
  }
  const address = document.querySelector('[name="serverUrl"]');
  if (document.activeElement !== address) address.value = state.serverUrl ?? '';
  const setup = document.querySelector('#setup');
  const hasBinding = state.hasBinding ?? !!state.device;
  if (!hasBinding && !state.serverUrl) address.closest('details').open = true;
  const schoolState = state.device?.schoolState;
  const paused = schoolState === 'paused';
  const closed = schoolState === 'closed';
  document.querySelector('#state').textContent = state.message ?? (closed ? '学校已注销' : paused ? '学校已停用，请由本校管理员验证后退出学生端' : state.connected ? '已连接，等待获授权的老师访问' : state.serverUrl ? '请选择学校与班级' : '请先填写学校提供的平台地址');
  setup.hidden = hasBinding;
  document.querySelector('#control-title').textContent = hasBinding ? '管理员管理' : '连接这个教室';
  document.querySelector('#admin-panel').hidden = state.device?.status !== 'approved';
  if (state.device?.status !== 'approved' || adminSchoolState !== schoolState) lockManagement();
  adminSchoolState = schoolState;
  document.querySelector('#admin-title').textContent = closed ? '解除本机绑定' : '学校管理员设置';
  document.querySelector('#admin-instructions').textContent = closed
    ? '学校已注销。请由本校管理员验证身份后确认解除这台设备的绑定。'
    : paused ? '请由本校管理员验证身份后授权退出学生端。'
      : '请由本校学校管理员验证身份后授权退出。媒体共享由学校网页后台的班级管理设置。';
  document.querySelector('#unbound-exit').hidden = hasBinding;
  const details = document.querySelector('#binding-details');
  details.hidden = !state.device;
  if (state.device) {
    details.replaceChildren();
    const title = document.createElement('strong');
    title.textContent = `${state.device.schoolName} · ${state.device.classroomName}`;
    const paragraph = document.createElement('p');
    paragraph.textContent = state.device.status === 'pending'
      ? (closed ? '学校已注销，申请暂不可处理。' : '等待学校管理员批准接入')
      : (closed ? '设备仍保留旧绑定。' : '设备已绑定，可以关闭窗口，软件继续运行。');
    details.append(title, paragraph);
    if (state.device.status === 'pending' && !closed) {
      const cancel = document.createElement('button');
      cancel.className = 'secondary small';
      cancel.textContent = '取消申请，重新选择';
      cancel.onclick = async () => {
        cancel.disabled = true;
        try { await bridge.command('cancel'); } catch (failure) { error(failure.message); cancel.disabled = false; }
      };
      details.append(cancel);
    }
  }
}
bridge.onState(applyState);
bridge.command('state').then(applyState).catch((failure) => error(failure.message));
bridge.onAdminRequired(() => document.querySelector('#admin-panel').scrollIntoView());
bridge.onManagementClosed(lockManagement);
document.querySelector('#unbound-exit').onclick = () => bridge.command('request-exit').catch((failure) => error(failure.message));
adminForm.onsubmit = async (event) => {
  event.preventDefault();
  const form = event.target;
  const action = event.submitter?.value;
  const values = new FormData(form);
  const generation = adminGeneration;
  error('');
  for (const button of form.querySelectorAll('button')) button.disabled = true;
  try {
    const result = await bridge.command('admin', { action, username: values.get('username'), password: values.get('password'),authorization:adminAuthorization });
    if (generation !== adminGeneration) return;
    if (result.unbound) {
      lockManagement();
      return;
    }
    if (action === 'verify') {
      adminAuthorization=result.authorization;
      form.querySelector('button[value="exit"]').hidden = result.unbindOnly;
      form.querySelector('button[value="unbind"]').hidden = !result.unbindOnly;
      document.querySelector('#admin-actions').hidden = false;
      document.querySelector('#verify-admin').hidden = true;
      form.elements.username.disabled = true;
      form.elements.password.disabled = true;
      form.elements.password.value = '';
      adminTimer = setTimeout(lockManagement, 60_000);
      document.querySelector('#admin-status').textContent = result.unbindOnly
        ? '身份验证通过。请在一分钟内确认解绑。学校恢复后，这台设备须重新申请并获批。'
        : result.exitOnly
        ? '身份验证通过。学校已停用，请在一分钟内授权退出。'
        : '身份验证通过。本次管理一分钟内有效，关闭窗口后立即清除。';
      return;
    }
    lockManagement();
    document.querySelector('#admin-status').textContent = '授权成功，正在退出';
  } catch (failure) { lockManagement(); error(failure.message); }
  finally {
    if (action !== 'verify') form.elements.password.value = '';
    for (const button of form.querySelectorAll('button')) button.disabled = false;
  }
};
document.querySelector('#configure').onsubmit = (event) => {
  event.preventDefault();
  run(event.target, async () => {
    await bridge.command('configure', { serverUrl: new FormData(event.target).get('serverUrl') });
    document.querySelector('#state').textContent = '平台地址已保存，请搜索学校';
  });
};
document.querySelector('#search-school').onsubmit = (event) => {
  event.preventDefault();
  run(event.target, async () => {
    const result = await bridge.command('search', { query: new FormData(event.target).get('query') });
    schoolSelect.replaceChildren(new Option(result.schools.length ? '请选择学校' : '未找到已开通的学校', ''));
    classroomSelect.replaceChildren(new Option('请先选择学校', ''));
    for (const school of result.schools) schoolSelect.add(new Option(`${school.name} · ${school.region}`, school.id));
  });
};
let schoolQuery = 0;
schoolSelect.onchange = async () => {
  const generation = ++schoolQuery;
  classroomSelect.replaceChildren(new Option('正在读取班级…', ''));
  if (!schoolSelect.value) return;
  try {
    const result = await bridge.command('classrooms', { schoolId: schoolSelect.value });
    if (generation !== schoolQuery) return;
    classroomSelect.replaceChildren(new Option(result.classrooms.length ? '请选择班级' : '请管理员先创建班级', ''));
    for (const classroom of result.classrooms) classroomSelect.add(new Option(classroom.name, classroom.id));
  } catch (failure) { error(failure.message); }
};
document.querySelector('#apply-device').onsubmit = (event) => {
  event.preventDefault();
  run(event.target, async () => {
    if (!schoolSelect.value || !classroomSelect.value) throw new Error('请选择学校与班级');
    await bridge.command('apply', { schoolId: schoolSelect.value, classroomId: classroomSelect.value, name: new FormData(event.target).get('name') });
  });
};

createMediaSharing(bridge, error);
async function reportMediaInventory(){
  try {
    const devices=await navigator.mediaDevices.enumerateDevices();
    await bridge.command('diagnostics',{cameraCount:Math.min(32,devices.filter(d=>d.kind==='videoinput').length),microphoneCount:Math.min(32,devices.filter(d=>d.kind==='audioinput').length)});
  } catch { /* Inventory is optional and never requests capture permissions. */ }
}
reportMediaInventory();
navigator.mediaDevices.addEventListener('devicechange',reportMediaInventory);

function stopVoice() {
  voicePlayer?.pause();
  voicePlayer = null;
  if (voiceUrl) URL.revokeObjectURL(voiceUrl);
  voiceUrl = null;
}
bridge.onStopVoice(stopVoice);
bridge.onVoice(async (message) => {
  stopVoice();
  try {
    const bytes = Uint8Array.from(atob(message.audioBase64), (character) => character.charCodeAt(0));
    voiceUrl = URL.createObjectURL(new Blob([bytes], { type: message.mime }));
    const player = new Audio(voiceUrl);
    voicePlayer = player;
    let finished = false;
    function finish(successful) {
      if (finished) return;
      finished = true;
      stopVoice();
      bridge.voiceComplete(message.id, successful);
    }
    player.onended = () => finish(true);
    player.onerror = () => finish(false);
    await player.play();
  } catch { stopVoice(); bridge.voiceComplete(message.id, false); }
});
