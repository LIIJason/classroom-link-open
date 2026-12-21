const bridge = window.student;
const errorLabel = document.querySelector('#error');
let adminTimer;
let adminGeneration = 0;
let adminAuthorization;
const adminForm = document.querySelector('#admin-settings');
const pairingForm = document.querySelector('#pairing-start');
const pairingPanel = document.querySelector('#pairing-panel');
const pairingConfirm = document.querySelector('#pairing-confirm');
const pairingCancel = document.querySelector('#pairing-cancel');
const pairingDiscard = document.querySelector('#pairing-discard');
let pairingTimer, pairingTeacher, pairingBusy, pairingSequence=0, countdown;
let pairingError;

async function updatePairing(action, fields) {
  if (pairingBusy) return;
  clearTimeout(pairingTimer);
  const sequence=++pairingSequence, explicit=action!=='status';
  pairingBusy=explicit;
  if (explicit) pairingConfirm.disabled=pairingCancel.disabled=true;
  try {
    const state = await bridge.command('pairing-'+action,fields);
    if (sequence!==pairingSequence) return;
    if (state.status==='rejected') {
      clearInterval(countdown);
      pairingConfirm.hidden=true;
      pairingDiscard.hidden=true;
      document.querySelector('#pairing-status').textContent=state.message;
      document.querySelector('#time-left').textContent='请取消当前二维码后重新扫码。';
      error('');
      return;
    }
    const pending = state.status==='waiting' || state.status==='review';
    if (pairingError && errorLabel.textContent===pairingError) error('');
    pairingError=undefined;
    pairingDiscard.hidden=true;
    pairingPanel.hidden = !pending;
    clearInterval(countdown);
    pairingForm.hidden = pending;
    pairingTeacher = state.teacher?.id;
    pairingConfirm.hidden = state.status!=='review';
    if (pending) {
      const tick=()=>{
        const seconds=Math.max(0,Math.ceil((state.expiresAt-Date.now())/1000));
        document.querySelector('#time-left').textContent=seconds ? `剩余 ${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}` : '请检查二维码有效期';
      };
      tick();
      countdown=setInterval(tick,1000);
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
    const {pending,canDiscard}=await bridge.command('pairing-recovery');
    if (sequence!==pairingSequence) return;
    pairingDiscard.hidden=!canDiscard;
    if (!pending && action==='start' && pairingPanel.hidden) document.querySelector('#setup details').open=true;
    if (pending) {
      if (!canDiscard) error('正在核实上次绑定结果，请保持联网，系统会自动重试。');
      pairingError=errorLabel.textContent;
      pairingTimer=setTimeout(()=>updatePairing('status'),3000);
    }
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
pairingDiscard.onclick=async()=>{
  if (!confirm('仅放弃本机未完成的配对。原二维码到期前仍可被扫描，但无法再在本机确认。继续吗？')) return;
  await updatePairing('discard');
  if (pairingDiscard.hidden) document.querySelector('#setup details').open=true;
};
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
  const address = document.querySelector('[name="serverUrl"]');
  if (document.activeElement !== address) address.value = state.serverUrl ?? '';
  const hasBinding = state.hasBinding ?? !!state.device;
  const canManage = state.device?.status === 'approved';
  if (!hasBinding && !state.serverUrl) address.closest('details').open = true;
  const status = document.querySelector('#state');
  status.hidden = canManage;
  status.textContent = canManage ? '' : state.message ?? (hasBinding ? '正在连接平台，连接后可验证班主任身份' : state.serverUrl ? '请生成绑定二维码' : '请先填写平台地址');
  document.querySelector('#setup').hidden = hasBinding;
  document.querySelector('#control-title').textContent = hasBinding ? '班主任管理' : '连接这个教室';
  document.querySelector('#admin-panel').hidden = !canManage;
  if (!canManage) lockManagement();
  document.querySelector('#unbound-exit').hidden = hasBinding;
}
bridge.onState(applyState);
bridge.command('state').then(applyState).catch((failure) => error(failure.message));
function showManagement() {
  document.querySelector('#admin-panel').scrollIntoView();
  adminForm.elements.username.focus();
}
bridge.onAdminRequired(showManagement);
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
