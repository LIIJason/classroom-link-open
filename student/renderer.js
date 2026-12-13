import { createMediaSharing } from './media.js';

const bridge = window.student;
const errorLabel = document.querySelector('#error');
let voicePlayer;
let voiceUrl;
let adminTimer;
let adminGeneration = 0;
let adminAuthorization;
const adminForm = document.querySelector('#admin-settings');
const pairingForm = document.querySelector('#pairing-start');
const pairingPanel = document.querySelector('#pairing-panel');
const pairingConfirm = document.querySelector('#pairing-confirm');
const pairingCancel = document.querySelector('#pairing-cancel');
let pairingTimer, pairingTeacher, pairingBusy, pairingSequence=0;

async function updatePairing(action, fields) {
  if (pairingBusy) return;
  clearTimeout(pairingTimer);
  const sequence=++pairingSequence, explicit=action!=='status';
  pairingBusy=explicit;
  if (explicit) pairingConfirm.disabled=pairingCancel.disabled=true;
  try {
    const state = await bridge.command('pairing-'+action,fields);
    if (sequence!==pairingSequence) return;
    const pending = state.status==='waiting' || state.status==='review';
    pairingPanel.hidden = !pending;
    pairingForm.hidden = pending;
    pairingTeacher = state.teacher?.id;
    pairingConfirm.hidden = state.status!=='review';
    if (pending) {
      const qr=document.querySelector('#pairing-qr');
      if (qr.src!==state.qr) qr.src=state.qr;
      const teacher = state.teacher;
      const identity = teacher && (teacher.name === teacher.account ? teacher.account : teacher.name + '（' + teacher.account + '）');
      document.querySelector('#pairing-status').textContent=teacher
        ? `${identity}申请绑定「${state.classroomName}」。请现场核对。${state.replacing?'确认后将解除原设备的绑定。':''}`
        : '请老师用手机扫码登录。二维码 5 分钟内有效。';
      pairingTimer=setTimeout(()=>updatePairing('status'),2000);
    } else {
      document.querySelector('#pairing-qr').removeAttribute('src');
      if (state.status==='expired' && !['cancel','status'].includes(action)) error('二维码已失效，请重新生成');
    }
  } catch (failure) {
    if (sequence!==pairingSequence) return;
    error(failure.message);
    if (!pairingPanel.hidden) pairingTimer=setTimeout(()=>updatePairing('status'),3000);
  } finally {
    if (sequence===pairingSequence) {
      pairingBusy=false;
      pairingConfirm.disabled=pairingCancel.disabled=false;
    }
  }
}
pairingForm.onsubmit=event=>{
  event.preventDefault();
  run(pairingForm,()=>updatePairing('start',{name:new FormData(pairingForm).get('name')}));
};
pairingConfirm.onclick=()=>updatePairing('confirm',{teacherId:pairingTeacher});
pairingCancel.onclick=()=>updatePairing('cancel');
updatePairing('status');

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
  document.querySelector('#state').textContent = state.message ?? (state.connected ? '已连接，等待获授权的老师访问' : hasBinding ? '正在连接平台' : state.serverUrl ? '请生成绑定二维码' : '请先填写平台地址');
  setup.hidden = hasBinding;
  document.querySelector('#control-title').textContent = hasBinding ? '管理员管理' : '连接这个教室';
  document.querySelector('#admin-panel').hidden = state.device?.status !== 'approved';
  if (state.device?.status !== 'approved') lockManagement();
  document.querySelector('#admin-instructions').textContent = '请由班主任验证身份后授权退出或解除本机绑定。';
  document.querySelector('#unbound-exit').hidden = hasBinding;
  const details = document.querySelector('#binding-details');
  details.hidden = !state.device;
  if (state.device) {
    details.replaceChildren();
    const title = document.createElement('strong');
    title.textContent = state.device.classroomName;
    const paragraph = document.createElement('p');
    paragraph.textContent = '设备已绑定，可以关闭窗口，软件继续运行。';
    details.append(title, paragraph);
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
    if (action==='unbind' && !confirm('确认解除本机绑定？班级及老师授权会保留。')) return;
    const result = await bridge.command('admin', { action, username: values.get('username'), password: values.get('password'),authorization:adminAuthorization });
    if (generation !== adminGeneration) return;
    if (result.unbound) {
      lockManagement();
      return;
    }
    if (action === 'verify') {
      adminAuthorization=result.authorization;
      form.querySelector('button[value="unbind"]').hidden = false;
      document.querySelector('#admin-actions').hidden = false;
      document.querySelector('#verify-admin').hidden = true;
      form.elements.username.disabled = true;
      form.elements.password.disabled = true;
      form.elements.password.value = '';
      adminTimer = setTimeout(lockManagement, 60_000);
      document.querySelector('#admin-status').textContent = '身份验证通过。本次管理一分钟内有效，关闭窗口后立即清除。';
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
    document.querySelector('#state').textContent = '平台地址已保存，可以生成绑定二维码';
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
