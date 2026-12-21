const protocol = require('./protocol.cjs');
const { app, BrowserWindow, Menu, Tray, desktopCapturer, ipcMain, nativeImage, safeStorage, screen, session,powerMonitor } = require('electron');
const { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, unlinkSync, readdirSync, lstatSync } = require('node:fs');
const path = require('node:path');
const WebSocket = require('ws');
const { consumeInstallationConsent } = require('./installation-consent.cjs');
const {createDiagnostics}=require('./diagnostics.cjs');
const {createUpdater}=require('./updater.cjs');
const {platformOrigin}=require('./platform-address.cjs');
const {createImageWindow}=require('./image-window.cjs');
const { createStudentCalls } = require('./call-window.cjs');
const { createPairing, pairingRecovery } = require('./pairing.cjs');

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
const dataArgument = process.argv.find((value) => value.startsWith('--classroom-data='));
if (dataArgument) app.setPath('userData', path.resolve(dataArgument.slice(17)));
if (!app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(async()=>{
  startupRecord('starting','data');
  await start();
}).catch(error=>{
  startupRecord('failed',startupStage);
  console.error(error.message);
  app.quit();
});

let control;
let overlay;
let watchWindow;
let watchReady = false;
let missedWatchProbes = 0;
let tray;
let quitting = false;
let connection;
let pollTimer;
let controlTimer;
let missedProbes = 0;
let currentDevice;
let settings;
let inbox;
let activeVoice;
let playbackTimer;
let journalRetry;
let cleanupTimer;
let controlReady = false;
let overlayReady = false;
let lastBulletinChimeAt = -Infinity;
let notificationChain = Promise.resolve();
let managementRequested = false;
let diagnostics,lastReport=0,nextPollAt=0,pollFailures=0;
let awaitingPolicyReport=false;
let screenshots;
let calls;
let updater,sharingCount=0,sharingTrayIcon,idleTrayIcon,callTrayIcon;
let lastSharing = {count:0};
let trayStatus;
let startupStage='data';
function startupRecord(status,stage){
  startupStage=stage;
  try{
    const directory=path.join(app.getPath('userData'),'updates');
    mkdirSync(directory,{recursive:true});
    const file=path.join(directory,'startup.json');
    let previous={};
    try{previous=loadJSON(file,{});}catch{}
    const startup={status,stage,version:app.getVersion(),at:Date.now()};
    const interrupted=stage==='data'&&status==='starting'&&previous.startup?.status==='starting'?previous.startup:null;
    const lastStartupFailure=status==='failed'?startup:interrupted??previous.lastStartupFailure??null;
    const records={startup,lastStartupFailure};
    writeJSON(file,records);
    diagnostics?.update(records);
  }catch{/* A diagnostic write must not prevent startup. */}
}
function captureReady(){return overlayReady&&!!tray&&!tray.isDestroyed();}
function sendToWindow(window, channel, ...args) {
  if (quitting || !window || window.isDestroyed()) return false;
  try {
    const contents = window.webContents;
    if (!contents || contents.isDestroyed()) return false;
    contents.send(channel, ...args);
    return true;
  } catch (error) {
    if (error.message !== 'Object has been destroyed') throw error;
    return false;
  }
}
function updateSharing(state = lastSharing){
  lastSharing=state;
  sharingCount=state.count;
  if(!tray||tray.isDestroyed())return;
  const call=calls?.state();
  const icon=call?callTrayIcon:sharingCount?sharingTrayIcon:idleTrayIcon;
  if(trayStatus!==icon){tray.setImage(icon);trayStatus=icon;}
  const sources=[state.screen&&'屏幕',state.systemAudio&&'系统声音',state.microphone&&'麦克风',state.camera&&'摄像头'].filter(Boolean);
  const details=sharingCount?`共享中：${sources.join('、')||'连接建立中'} · ${sharingCount} 人`:null;
  const callMode=call?.mode==='video'?'视频通话':'语音通话';
  const callDetails=call ? (call.connected ? `正在与 ${call.teacherName} ${callMode}` : `正在接通与 ${call.teacherName} 的${callMode}`) : null;
  const title=`教室连接学生端 · ${app.getVersion()}`;
  tray.setToolTip([callDetails,title,details].filter(Boolean).join('\n'));
  const menu=[{label:'管理员管理',click:openManagement}];
  if(details)menu.unshift({label:details,enabled:false},{type:'separator'});
  if(callDetails)menu.unshift({label:callDetails,enabled:false},{type:'separator'});
  tray.setContextMenu(Menu.buildFromTemplate(menu));
}
const rendererFailures=[];
const watchFailures=[];

function recentFailures(failures) {
  while (failures.length && failures[0] <= Date.now()-60_000) failures.shift();
  return failures.length;
}

function isSender(event, window) {
  return window && !window.isDestroyed() && event.sender === window.webContents &&
    event.senderFrame && event.senderFrame === event.sender.mainFrame;
}

// Keep only the latest timeout, without device names, content or account data.
function recordTimeout(stage) {
  try {
    writeJSON(path.join(app.getPath('userData'), 'last-timeout.json'), {
      stage, version:app.getVersion(), at:Date.now(),
    });
  } catch { /* Diagnostic writes must not block recovery. */ }
}

function checkControl() {
  if (quitting || !controlReady || !settings.encryptedToken || control.isDestroyed() || control.webContents.isLoading()) {
    missedProbes = 0;
    return;
  }
  // Four consecutive missed replies give a busy renderer 20 seconds to recover.
  if (missedProbes >= 4) {
    missedProbes = 0;
    if (recentFailures(rendererFailures) >= 3) return;
    recordTimeout('control');
    control.webContents.forcefullyCrashRenderer();
    return;
  }
  if (sendToWindow(control, 'control-ping')) missedProbes++;
}

function checkWatchWindow() {
  if (quitting || !watchReady || !connection || watchWindow.isDestroyed() || watchWindow.webContents.isLoading()) {
    missedWatchProbes = 0;
    return;
  }
  if (missedWatchProbes >= 4) {
    missedWatchProbes = 0;
    if (recentFailures(watchFailures) >= 3) return;
    recordTimeout('watch-renderer');
    watchWindow.webContents.forcefullyCrashRenderer();
    return;
  }
  if (sendToWindow(watchWindow, 'watch-ping')) missedWatchProbes++;
}

function stopWatches() {
  for (const watchId of connection?.watchIds ?? []) {
    send({type:'watch-error',watchId,failure:'connection'});
  }
  connection?.watchIds.clear();
  updateSharing({count:0});
}

function openManagement() {
  if (quitting || !control) return;
  managementRequested = true;
  if (control.isDestroyed()) return;
  sendToWindow(control, 'management-closed');
  control.show();
  control.focus();
  if (settings.encryptedToken) sendToWindow(control, 'admin-required');
}

function settingsPath() { return path.join(app.getPath('userData'), 'settings.json'); }
function journalPath() { return path.join(app.getPath('userData'), 'inbox.json'); }
function audioPath(id) { return path.join(app.getPath('userData'), 'voice', `${id}.audio`); }
function writeJSON(file, value) {
  writeFileSync(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}
function loadJSON(file, fallback) {
  if (!existsSync(file)) return fallback;
  return JSON.parse(readFileSync(file, 'utf8'));
}
function token() {
  return settings.encryptedToken ? safeStorage.decryptString(Buffer.from(settings.encryptedToken, 'base64')) : null;
}
function mediaPermissions() {
  const policyReady = !!connection?.mediaSharing;
  return {
    // The classroom flags were separate from installation consent and can be ignored.
    microphone: policyReady && settings.allowMicrophone === true,
    camera: policyReady && settings.allowCamera === true,
  };
}
function diagnosticPermissions() {
  return connection?.mediaSharing ? mediaPermissions() : {microphone:null,camera:null};
}
function reportCallMedia(socket) {
  if (socket.mediaSharing) send({type:'call-ready',...mediaPermissions()});
}
function studentState(message) {
  return { serverUrl: settings.serverUrl, hasBinding: !!settings.encryptedToken, device: currentDevice,
    connected: connection?.readyState === WebSocket.OPEN, call:calls?.state(), message };
}
function emitState(message) {
  if (quitting || !control || control.isDestroyed()) return;
  if (currentDevice?.classroomStatus === 'paused') message = '该班级已暂停连接';
  if (controlReady) sendToWindow(control, 'state', studentState(message));
  if (sharingCount === 0 && !calls?.state() && tray && !tray.isDestroyed()) tray.setToolTip(`教室连接学生端 · ${connection?.readyState === WebSocket.OPEN ? '在线' : '离线'}`);
}
function bindingInvalid(error) {
  return error.status === 401 && error.code === 'device-binding-invalid';
}
function retryVoiceCleanup() {
  diagnostics?.error('voice-cleanup');
  if (!quitting && !cleanupTimer) cleanupTimer = setTimeout(cleanVoiceCache, 60_000);
}
function removeVoiceCache(id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) return;
  try { unlinkSync(audioPath(id)); }
  catch (error) {
    if (error.code !== 'ENOENT') retryVoiceCleanup();
  }
}
function cleanVoiceCache() {
  cleanupTimer = null;
  // A failed deletion can outlive both the 24-hour journal and the original binding.
  const keep = new Set(inbox.entries.filter(entry => entry.kind === 'voice' &&
    ['received', 'playing'].includes(entry.status)).map(entry => entry.id));
  const directory = path.join(app.getPath('userData'), 'voice');
  try {
    if (!lstatSync(directory).isDirectory()) return;
    for (const file of readdirSync(directory, {withFileTypes:true})) {
      const id = /^([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\.audio$/.exec(file.name)?.[1];
      if (id && file.isFile() && !keep.has(id)) removeVoiceCache(id);
    }
  } catch { retryVoiceCleanup(); }
}
function discardInbox(previous) {
  clearTimeout(journalRetry);
  journalRetry = null;
  for (const entry of Array.isArray(previous?.entries) ? previous.entries : []) {
    if (entry?.kind === 'voice') removeVoiceCache(entry.id);
  }
}
function resetInbox(previous, deviceId) {
  const empty = {deviceId, entries: []};
  writeJSON(journalPath(), empty);
  discardInbox(previous);
  return empty;
}
function clearBinding(message) {
  const unbound = { ...settings, encryptedToken: null, installationConsentPending: false };
  // A local write failure must not keep revoked notifications playing.
  let saved=false;
  try { writeJSON(settingsPath(), unbound); settings=unbound; saved=true; }
  catch { /* Keep the old credential solely for the next verification and retry. */ }
  currentDevice = null;
  lastReport=0;
  awaitingPolicyReport=false;
  pollFailures = 0;
  nextPollAt = 0;
  const previous = connection;
  connection = null;
  calls?.close();
  previous?.close();
  screenshots?.close();
  clearTimeout(playbackTimer);
  activeVoice = null;
  sendToWindow(overlay, 'stop-voice');
  sendToWindow(overlay, 'clear-bulletins');
  const previousInbox = inbox;
  inbox = {entries: []};
  discardInbox(previousInbox);
  if (!previousInbox) cleanVoiceCache();
  savePlaybackState();
  sendToWindow(watchWindow, 'connection-lost');
  updateSharing({count:0});
  if (!saved) throw new Error('无法保存本机解绑结果，请检查配置目录是否可写后重试。');
  emitState(message);
}
function send(message) {
  if (connection?.readyState === WebSocket.OPEN) connection.send(JSON.stringify(message));
}
function receipt(entry) {
  send({ type: 'ack', messageId: entry.id, status: entry.status === 'playing' ? 'received' : entry.status });
}
const messageRetentionMs = 24 * 60 * 60 * 1000;
// Keep the replay position across reconnects, but never across a change of binding.
const lastReplayed = new WeakMap();
function replayReceipts(socket) {
  const journal = inbox;
  const entries = journal.entries.slice();
  const start = entries.indexOf(lastReplayed.get(journal)) + 1;
  let index = 0;
  function sendBatch() {
    if (quitting || connection !== socket || inbox !== journal || socket.readyState !== WebSocket.OPEN) return;
    // Keep replay below the server's 600 messages/minute and leave room for live traffic.
    // Expired records must not consume a slot, even when retained for offline playback.
    const cutoff = Date.now() - messageRetentionMs;
    let sent = 0;
    while (index < entries.length && sent < 50) {
      const entry = entries[(start + index++) % entries.length];
      if (entry.needsAck && entry.receivedAt > cutoff) {
        receipt(entry);
        lastReplayed.set(journal, entry);
        sent++;
      }
    }
    if (index < entries.length) socket.replayTimer = setTimeout(sendBatch, 8000);
  }
  sendBatch();
}
function savePlaybackState() {
  try {
    writeJSON(journalPath(), inbox);
    return true;
  } catch {
    diagnostics?.error('journal-write');
    if (!quitting && !journalRetry) {
      const journal = inbox;
      journalRetry = setTimeout(() => {
        journalRetry = null;
        if (!quitting && journal === inbox && savePlaybackState()) playNext();
      }, 5000);
    }
    return false;
  }
}
function finishVoice(id, successful) {
  if (activeVoice !== id) return;
  clearTimeout(playbackTimer);
  const entry = inbox.entries.find((item) => item.id === id);
  entry.status = successful ? 'played' : 'failed';
  entry.needsAck = true;
  activeVoice = null;
  savePlaybackState();
  removeVoiceCache(id);
  receipt(entry);
  playNext();
}
function playNext() {
  if (quitting || !overlayReady || activeVoice || journalRetry || !currentDevice || !inbox || inbox.deviceId !== currentDevice.id) return;
  const entry = inbox.entries.find((item) => item.kind === 'voice' && item.status === 'received');
  if (!entry) return;
  entry.status = 'playing';
  // Never start audio until the interruption marker is durable.
  if (!savePlaybackState()) {
    entry.status = 'received';
    return;
  }
  activeVoice = entry.id;
  try {
    const audio = readFileSync(audioPath(entry.id));
    if (!sendToWindow(overlay, 'play-voice', { id: entry.id, mime: entry.mime, audioBase64: audio.toString('base64') })) {
      overlayReady = false;
      finishVoice(entry.id, false);
      return;
    }
    playbackTimer = setTimeout(() => {
      sendToWindow(overlay, 'stop-voice');
      finishVoice(entry.id, false);
    }, 90_000);
  } catch { finishVoice(entry.id, false); }
}
async function notification(message) {
  if (quitting) return;
  if (!/^[a-f0-9-]{36}$/.test(message.id) || !['text', 'voice'].includes(message.kind)) return;
  const existing = inbox.entries.find((entry) => entry.id === message.id);
  if (existing) { receipt(existing); return; }
  const entry = { id: message.id, kind: message.kind, status: 'received', needsAck: true, receivedAt: Date.now() };
  if (message.kind === 'voice') {
    if (!['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav'].includes(message.mime) || typeof message.audioBase64 !== 'string' || message.audioBase64.length > 7 * 1024 * 1024) throw new Error('语音消息格式无效');
    entry.mime = message.mime;
    writeFileSync(audioPath(entry.id), Buffer.from(message.audioBase64, 'base64'), { mode: 0o600 });
  } else if (typeof message.text !== 'string' || message.text.length > 200) throw new Error('文字消息格式无效');
  const cutoff = Date.now() - messageRetentionMs;
  inbox.entries = inbox.entries.filter((item) => (item.kind === 'voice' && ['received', 'playing'].includes(item.status)) || item.receivedAt > cutoff);
  inbox.entries.push(entry);
  try { writeJSON(journalPath(), inbox); }
  catch (error) {
    // The caller reports delivery failure. A later journal retry must not play it.
    inbox.entries.pop();
    if (entry.kind === 'voice') removeVoiceCache(entry.id);
    diagnostics?.error('journal-write');
    throw error;
  }
  if (message.kind === 'text') {
    if (!sendToWindow(overlay, 'bulletin', {text:message.text, playChime:message.playChime===true})) {
      entry.status = 'failed';
      writeJSON(journalPath(), inbox);
      receipt(entry);
      return;
    }
    overlay.showInactive();
  }
  receipt(entry);
  if (message.kind === 'voice') playNext();
}
function connectDevice() {
  if (quitting || (connection && [WebSocket.OPEN, WebSocket.CONNECTING].includes(connection.readyState))) return;
  const url = new URL('/socket', settings.serverUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url.toString(), { headers: { Authorization: `Bearer ${token()}` }, maxPayload: 8 * 1024 * 1024 });
  socket.watchIds = new Set();
  connection = socket;
  socket.on('open', () => { if (connection === socket && !quitting) emitState('已连接，等待获授权的老师访问'); });
  socket.on('error', () => {
    if (connection !== socket || quitting) return;
    diagnostics?.error('network');
    emitState('连接失败，正在等待网络恢复');
  });
  function bindingRevoked() {
    try { clearBinding('设备绑定已失效，请重新扫码绑定'); }
    catch (error) { emitState(error.message); }
  }
  socket.on('close', (code, reason) => {
    clearTimeout(socket.replayTimer);
    if (connection !== socket) return;
    // Older servers only provide the specific replacement reason on close.
    if (!quitting && code===4003 && reason?.toString()==='设备绑定已替换') return bindingRevoked();
    connection = null;
    calls?.close();
    screenshots?.connectionLost();
    if (quitting) return;
    if (watchReady) sendToWindow(watchWindow, 'connection-lost');
    updateSharing({count:0});
    emitState('连接已断开，已收到的语音继续播放');
  });
  socket.on('message', (raw) => {
    if (quitting || connection !== socket) return;
    try {
      const message = JSON.parse(raw.toString());
      if (message.type === 'binding-invalidated') return bindingRevoked();
      if (message.type === 'notification') {
        notificationChain = notificationChain.then(() => {
          if (connection === socket && currentDevice && inbox.deviceId === currentDevice.id) return notification(message);
        }).catch(() => {
          if (connection === socket) send({ type: 'ack', messageId: message.id, status: 'failed' });
        });
      } else if (message.type === 'ready') {
        socket.mediaSharing = message.mediaSharing;
        reportCallMedia(socket);
        replayReceipts(socket);
      } else if (message.type === 'media-sharing') {
        socket.mediaSharing = message.mediaSharing;
        reportCallMedia(socket);
        if (watchReady) sendToWindow(watchWindow, 'signal', message);
      } else if (typeof message.type === 'string' && message.type.startsWith('call-')) {
        calls?.receive(message);
      } else if (message.type === 'image-notification') {
        screenshots.display(message, successful => {
          if (connection === socket && !quitting) send({type:'ack', messageId:message.id, status:successful ? 'played' : 'failed'});
        });
      } else if (message.type === 'ack-saved') {
        const entry = inbox.entries.find((item) => item.id === message.messageId);
        if (!entry?.needsAck) return;
        // The server retains the first final result, even if a restart interrupted our journal write.
        if (['played','failed'].includes(entry.status) && ['played','failed'].includes(message.status)) {
          entry.status = message.status;
        } else if (message.status !== 'received' || !['received','playing'].includes(entry.status)) return;
        entry.needsAck = false;
        savePlaybackState();
      } else if (['watch-start', 'watch-end', 'watch-probe', 'watch-extra', 'watch-microphone', 'watch-visibility', 'signal', 'quality'].includes(message.type)) {
        const {watchId} = message;
        if (message.type === 'watch-start') {
          if (!watchReady || !sendToWindow(watchWindow, 'signal', message)) {
            send({type:'watch-error',watchId,failure:'connection'});
            return;
          }
          socket.watchIds.add(watchId);
        } else if (watchReady && socket.watchIds.has(watchId)) {
          if (message.type === 'watch-end') socket.watchIds.delete(watchId);
          sendToWindow(watchWindow, 'signal', message);
        }
      }
    } catch { emitState('收到无效消息，请联系班主任'); }
  });
}
async function requestApi(route, body, authenticated = false) {
  if (!settings.serverUrl) throw new Error('请先设置平台地址');
  const response = await fetch(new URL(`/api${route}`, settings.serverUrl), {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', 'X-Classroom-Request': '1', ...(authenticated ? { Authorization: `Bearer ${token()}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(12_000),
  });
  const result = await response.json();
  if (!response.ok) { const error = new Error(result.message ?? '请求失败'); error.status = response.status; error.code = result.code; throw error; }
  return result;
}
function reportDiagnostics(expectedToken) {
  // Refresh a pending snapshot on the first poll outside the server's 5 s rate limit.
  const refresh=awaitingPolicyReport && connection?.mediaSharing;
  if(!diagnostics || Date.now()-lastReport<(refresh?5100:30000))return;
  const snapshot=diagnostics.snapshot();
  const sentAt=Date.now();
  lastReport=sentAt;
  if(snapshot.microphoneAllowed===null)awaitingPolicyReport=true;
  requestApi('/devices/heartbeat',snapshot,true).then(response=>{
    if(!response.ok || settings.encryptedToken!==expectedToken)return;
    if(lastReport===sentAt)awaitingPolicyReport=snapshot.microphoneAllowed===null;
    updater?.acknowledgeHeartbeat(snapshot.deferredInstall);
  }).catch(()=>{});
}
let polling = false;
async function poll() {
  if (!quitting && settings.encryptedToken) diagnostics?.refreshNetwork();
  if (!settings.encryptedToken || polling || quitting || Date.now()<nextPollAt) return;
  polling = true;
  const expectedToken = settings.encryptedToken;
  try {
    const binding = await requestApi('/devices/me', null, true);
    if (quitting || settings.encryptedToken !== expectedToken) return;
    if (binding.protocol !== protocol) {
      currentDevice = null;
      connection?.close();
      emitState('请使用教室连接首版服务端');
      return;
    }
    const { device } = binding;
    const wasReady = currentDevice?.status === 'approved' && currentDevice.id === device.id && inbox?.deviceId === device.id;
    if (device.status === 'approved' && settings.installationConsentPending) {
      const approved = { ...settings, installationConsentPending: false };
      writeJSON(settingsPath(), approved);
      settings = approved;
    }
    // Keep verified management available while the notification queue is locked.
    currentDevice = device;
    if (!inbox) {
      try { restoreInbox(); }
      catch { return emitState('无法读取收件记录，请检查文件和访问权限'); }
      if (!inbox) return emitState('收件记录暂时无法读取，正在自动重试');
    }
    if (inbox.deviceId !== device.id) inbox = resetInbox(inbox, device.id);
    playNext();
    pollFailures=0;nextPollAt=0;
    if (device.status === 'approved' && !wasReady && !managementRequested && !control.isDestroyed()) control.hide();
    if (device.status === 'approved' && captureReady()) connectDevice();
    if(device.status==='approved')updater?.check();
    reportDiagnostics(expectedToken);
    emitState();
  } catch (error) {
    if (quitting || settings.encryptedToken !== expectedToken) return;
    if (bindingInvalid(error)) {
      try { clearBinding('设备绑定已失效，请重新扫码绑定'); }
      catch (failure) { emitState(failure.message); }
    } else {
      pollFailures++;nextPollAt=Date.now()+Math.min(60000,5000*2**Math.min(pollFailures-1,4))+Math.floor(Math.random()*1000);
      diagnostics?.error(error.status?'server-unavailable':'network');
      emitState('无法联系平台，正在等待网络恢复');
    }
  } finally { polling = false; }
}

function trayIcon(status) {
  const pixels = Buffer.alloc(32 * 32 * 4);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
    const white = ((x >= 5 && x <= 26 && (y === 7 || y === 8 || y === 21 || y === 22)) || (y >= 7 && y <= 22 && (x === 5 || x === 6 || x === 25 || x === 26)) || (x >= 15 && x <= 16 && y >= 23 && y <= 27) || (y === 27 && x >= 11 && x <= 20));
    const index = (y * 32 + x) * 4;
    pixels[index] = white ? 235 : 53; pixels[index + 1] = white ? 245 : 62; pixels[index + 2] = white ? 240 : 25; pixels[index + 3] = 255;
    const distance = Math.hypot(x - 24.5, y - 24.5);
    if (status && distance <= 7) {
      const dot = distance <= 5;
      pixels[index] = dot ? (status === 'call' ? 248 : 90) : 245;
      pixels[index + 1] = dot ? (status === 'call' ? 170 : 220) : 255;
      pixels[index + 2] = dot ? 38 : 245;
    }
  }
  return nativeImage.createFromBitmap(pixels, { width: 32, height: 32 });
}
function restoreInbox(resetBinding = false) {
  let journal;
  if (!resetBinding) {
    try { journal = JSON.parse(readFileSync(journalPath(), 'utf8')); }
    catch (error) {
      if (['EBUSY', 'EACCES', 'EPERM'].includes(error.code)) {
        // A locked journal may still own queued audio. Do not overwrite it or sweep its cache.
        if (settings.encryptedToken) return;
      } else if (error.code !== 'ENOENT') throw error;
    }
  }
  if (journal !== undefined && !Array.isArray(journal?.entries)) throw new Error('收件记录格式无效');
  inbox = !journal || (!settings.encryptedToken && journal.deviceId) ? {entries: []} : journal;
  cleanVoiceCache();
  for (const entry of inbox.entries) if (entry.status === 'playing') {
    entry.status = 'failed';
    entry.needsAck = true;
    removeVoiceCache(entry.id);
  }
  savePlaybackState();
}
async function start() {
  Menu.setApplicationMenu(null);
  if(process.platform==='win32')app.setAppUserModelId('cn.classroom.link.student');
  mkdirSync(path.join(app.getPath('userData'), 'voice'), { recursive: true });
  const configuredServer = process.env.CLASSROOM_SERVER?.trim() || require('../package.json').classroomServer;
  const defaultServer = configuredServer ? platformOrigin(configuredServer) : '';
  settings = loadJSON(settingsPath(), { serverUrl: defaultServer, encryptedToken: null });
  if (!settings.serverUrl && !settings.encryptedToken) settings.serverUrl = defaultServer;
  writeJSON(settingsPath(), settings);
  let freshInstall = false;
  if (app.isPackaged) settings = consumeInstallationConsent(app.getPath('userData'), settings, (value, {resetBinding}) => {
    freshInstall = resetBinding;
    writeJSON(settingsPath(), value);
  });
  diagnostics=createDiagnostics(app.getVersion(),diagnosticPermissions);
  screenshots=createImageWindow();
  calls=createStudentCalls({
    send,sendToWindow,
    canUse:mode => {
      const {microphone,camera}=mediaPermissions();
      return captureReady() && currentDevice?.classroomStatus === 'active' && connection?.readyState === WebSocket.OPEN &&
        microphone && (mode !== 'video' || camera);
    },
    onState:() => { emitState(); updateSharing(); },
  });
  try{diagnostics.update(loadJSON(path.join(app.getPath('userData'),'updates','startup.json'),{}));}catch{}
  updater=createUpdater({app,origin:()=>settings.serverUrl,userData:app.getPath('userData'),request:route=>requestApi(route,null,true),busy:()=>screenshots.busy()||sharingCount>0||!!calls.state()||!!activeVoice||inbox?.entries.some(entry=>entry.kind==='voice'&&entry.status==='received'),report:value=>diagnostics.update(value),
    reportInstalling:(version,attemptId)=>requestApi('/devices/update-installing',{version,attemptId},true),
    reportDownloaded:version=>requestApi('/devices/update-downloaded',{version},true)
  });
  restoreInbox(freshInstall);
  const preferences = { preload: path.join(__dirname, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false };
  startupRecord('starting','windows');
  control = createControlWindow();
  watchWindow = createWatchWindow();
  const bounds = screen.getPrimaryDisplay().bounds;
  overlay = new BrowserWindow({ ...bounds, frame: false, transparent: true, alwaysOnTop: true, skipTaskbar: true, focusable: false, show: false, webPreferences: preferences });
  overlay.setAlwaysOnTop(true, 'screen-saver');
  overlay.setIgnoreMouseEvents(true);
  configureWindow(overlay);
  function configureWindow(window) {
    window.setMenuBarVisibility(false);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event) => event.preventDefault());
  }
  function watchContents() {
    return watchReady && captureReady() && connection?.readyState === WebSocket.OPEN &&
      connection.watchIds.size && !watchWindow.isDestroyed() ? watchWindow.webContents : null;
  }
  function canCaptureWatch(contents, type) {
    if (!contents || contents !== watchContents()) return false;
    const permissions = mediaPermissions();
    return type === 'audio' ? permissions.microphone : type === 'video' && permissions.camera;
  }
  function canCaptureDisplay(contents) {
    return !!contents && contents === watchContents();
  }
  function setMediaPermissions(targetSession, canCapture, canDisplay = () => false) {
    targetSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
      details.isMainFrame !== false && (permission === 'display-capture' ? canDisplay(contents)
        : permission === 'media' && canCapture(contents, details.mediaType)));
    targetSession.setPermissionRequestHandler((contents, permission, callback, details) =>
      callback(details.isMainFrame !== false && (permission === 'display-capture' ? canDisplay(contents)
        : permission === 'media' && details.mediaTypes?.length > 0 && details.mediaTypes.every(type => canCapture(contents, type)))));
  }
  setMediaPermissions(session.defaultSession, calls.allows);
  setMediaPermissions(control.webContents.session, () => false);
  const watchSession = watchWindow.webContents.session;
  setMediaPermissions(watchSession, canCaptureWatch, canCaptureDisplay);
  watchSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      const socket = connection;
      if (!request.frame || request.frame !== watchContents()?.mainFrame) return callback(null);
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      if (connection !== socket || request.frame !== watchContents()?.mainFrame) return callback(null);
      const primary = sources.find((source) => source.display_id === String(screen.getPrimaryDisplay().id)) ?? sources[0];
      callback(primary ? { video: primary, audio: 'loopback' } : null);
    } catch { callback(null); }
  });
  const pairing=createPairing({
    getSettings:()=>settings,
    saveSettings(value){writeJSON(settingsPath(),value);settings=value;},
    safeStorage,request:requestApi,onBound:poll,
  });
  ipcMain.handle('student-command', async (event, command, payload = {}) => {
    if (!isSender(event, control)) throw new Error('无效调用来源');
    switch (command) {
      case 'state': return studentState();
      case 'pairing-start': return pairing('start',payload);
      case 'pairing-discard': return pairing('discard');
      case 'pairing-recovery': return pairingRecovery(settings);
      case 'pairing-status': return pairing('status');
      case 'pairing-confirm': return pairing('confirm',payload);
      case 'pairing-cancel': return pairing('cancel');
      case 'media-permissions': return mediaPermissions();
      case 'admin': {
        if (!['verify', 'exit', 'unbind'].includes(payload.action)) throw new Error('无效管理操作');
        const expectedToken = settings.encryptedToken;
        const unbinding = payload.action === 'unbind';
        let authorization;
        try {
          authorization=await requestApi('/devices/admin-authorize', { action:payload.action, username: payload.username, password: payload.password,authorization:payload.authorization }, true);
        } catch (failure) {
          if (unbinding && bindingInvalid(failure)) {
            if (settings.encryptedToken === expectedToken) clearBinding('设备绑定已失效，请重新扫码绑定');
            return { ok: true, unbound: true };
          }
          if (unbinding && (!failure.status || failure.status >= 500)) {
            throw new Error('无法确认解绑结果。请检查网络后重新验证并重试。');
          }
          throw failure;
        }
        if (settings.encryptedToken !== expectedToken) {
          if (unbinding && !settings.encryptedToken) return { ok: true, unbound: true };
          throw new Error('设备绑定已变化，请重新验证');
        }
        if(!authorization.ok)throw new Error('管理员身份未验证');
        if (payload.action === 'verify') return { ok: true,authorization:authorization.authorization };
        if (unbinding) {
          clearBinding('本机绑定已解除，请重新扫码绑定');
          return { ok: true, unbound: true };
        }
        setImmediate(() => app.quit());
        return { ok: true };
      }
      case 'request-exit': {
        if (settings.encryptedToken) throw new Error('已绑定设备需由班主任授权退出');
        setImmediate(() => app.quit());
        return { ok: true };
      }
      case 'configure': {
        if (settings.encryptedToken) throw new Error('请先由班主任解除本机绑定');
        if (settings.pairing) throw new Error('请先取消当前的二维码绑定');
        const configured = {...settings,serverUrl:platformOrigin(payload.serverUrl)};
        writeJSON(settingsPath(), configured);
        settings = configured;
        emitState();
        return { ok: true };
      }
      default: throw new Error('未知操作');
    }
  });
  ipcMain.handle('watch-command', (event, command, payload = {}) => {
    if (!isSender(event, watchWindow)) throw new Error('无效采集来源');
    switch (command) {
      case 'media-permissions': return mediaPermissions();
      case 'diagnostics': {
        const value={};
        for(const key of ['cameraCount','microphoneCount'])if(Number.isInteger(payload[key])&&payload[key]>=0&&payload[key]<=32)value[key]=payload[key];
        if(['none','permission-denied','device-missing','device-busy','constraints','device-ended','media-connection','capture-failed'].includes(payload.lastError))value.lastError=payload.lastError;
        if (['permissions','inventory','display','camera','microphone','offer'].includes(payload.timeoutStage)) {
          recordTimeout(payload.timeoutStage);
        }
        diagnostics.media(value);return {ok:true};
      }
      default: throw new Error('未知采集操作');
    }
  });
  ipcMain.on('student-signal', (event, message) => {
    if (!watchReady || !isSender(event, watchWindow) || !connection?.watchIds.has(message?.watchId) || !['signal', 'watch-network', 'watch-probe', 'watch-extra', 'watch-microphone', 'media-devices', 'quality-result', 'watch-relay-quality', 'watch-source-error', 'watch-error', 'watch-end'].includes(message.type)) return;
    if (message.type === 'watch-end' || message.type === 'watch-error') connection.watchIds.delete(message.watchId);
    send(message);
  });
  ipcMain.on('voice-complete', (event, id, successful) => { if (isSender(event, overlay)) finishVoice(id, successful === true); });
  ipcMain.on('sharing-state',(event,state)=>{
    if (!watchReady || !isSender(event, watchWindow) || !state || !Number.isInteger(state.count) || state.count<0) return;
    if (state.count>0 && (!captureReady() || !connection?.watchIds.size)) return;
    updateSharing({count:state.count,screen:!!state.screen,systemAudio:!!state.systemAudio,microphone:!!state.microphone,camera:!!state.camera});
  });
  ipcMain.on('overlay-visible', (event, visible) => { if (event.sender === overlay.webContents) { if (visible) overlay.showInactive(); else overlay.hide(); } });
  ipcMain.handle('bulletin-chime', (event) => {
    if (event.sender !== overlay.webContents || quitting || activeVoice || calls.state()) return false;
    const now = performance.now();
    if (now - lastBulletinChimeAt < 5000) return false;
    lastBulletinChimeAt = now;
    return true;
  });
  ipcMain.on('bulletin-chime-started', (event) => {
    if (event.sender === overlay.webContents) lastBulletinChimeAt = performance.now();
  });
  ipcMain.on('control-pong', event => {
    if (!quitting && isSender(event, control)) missedProbes = 0;
  });
  ipcMain.on('watch-pong', event => {
    if (!quitting && isSender(event, watchWindow)) missedWatchProbes = 0;
  });
  function createControlWindow() {
    const window = new BrowserWindow({
      width: 750, height: 850, minWidth: 500, minHeight: 500,
      title: '教室连接学生端', show: false, webPreferences: {...preferences, partition:'classroom-control'},
    });
    configureWindow(window);
    window.on('close', event => {
      if (quitting) return;
      event.preventDefault();
      window.hide();
    });
    window.on('hide', () => {
      managementRequested = false;
      if (controlReady) sendToWindow(window, 'management-closed');
    });
    window.webContents.on('did-start-loading', () => {
      if (control === window) controlReady = false;
    });
    window.webContents.on('did-finish-load', () => {
      if (quitting || control !== window) return;
      missedProbes = 0;
      controlReady = true;
      emitState();
      if (managementRequested) openManagement();
    });

    window.on('closed', () => { managementRequested = false; });
    superviseWindow(window, rendererFailures, () => control, () => { controlReady = false; }, () => {
      control = createControlWindow();
      loadWindow(control, 'index.html');
    });
    return window;
  }
  function createWatchWindow() {
    // A separate in-memory session prevents Chromium from sharing the management renderer.
    const window = new BrowserWindow({show:false, skipTaskbar:true, focusable:false,
      webPreferences:{...preferences, partition:'classroom-watch', preload:path.join(__dirname, 'watch-preload.cjs')}});
    configureWindow(window);
    function unavailable() {
      if (!watchReady) return;
      watchReady = false;
      stopWatches();
    }
    window.webContents.on('did-start-loading', unavailable);
    window.webContents.on('did-finish-load', () => {
      if (quitting || watchWindow !== window) return;
      missedWatchProbes = 0;
      watchReady = true;
    });
    superviseWindow(window, watchFailures, () => watchWindow, unavailable, () => {
      watchWindow = createWatchWindow();
      loadWindow(watchWindow, 'watch.html');
    });
    return window;
  }
  function loadWindow(window, file) {
    return window.loadFile(path.join(__dirname, file)).catch(() => {
      if (!quitting && !window.isDestroyed() && !window.webContents.isLoading()) window.destroy();
    });
  }
  function superviseWindow(window, failures, current, unavailable, replaceWindow) {
    let recovering = false;
    function recover() {
      if (quitting || window !== current() || recovering) return;
      recovering = true;
      unavailable();
      diagnostics.error('renderer-crashed');
      recentFailures(failures);
      failures.push(Date.now());
      if (failures.length > 3) return;
      setTimeout(() => {
        if (quitting || window !== current()) return;
        recovering = false;
        if (window.isDestroyed()) replaceWindow();
        else window.reload();
      }, 2000);
    }
    window.webContents.on('render-process-gone', recover);
    window.on('closed', recover);
  }
  let overlayFailures=[];
  overlay.webContents.on('did-finish-load',()=>{overlayReady=true;playNext();});
  overlay.webContents.on('render-process-gone',()=>{
    if (quitting) return;
    overlayReady=false;updateSharing({count:0});diagnostics.error('renderer-crashed');connection?.close();
    if (activeVoice) finishVoice(activeVoice, false);
    overlayFailures=overlayFailures.filter(at=>at>Date.now()-60000);overlayFailures.push(Date.now());
    if(overlayFailures.length<=3)setTimeout(()=>{if(!quitting&&!overlay.isDestroyed())overlay.reload();},2000);
  });
  overlay.on('closed', () => { overlayReady = false; });
  await overlay.loadFile(path.join(__dirname, 'overlay.html'));
  await loadWindow(watchWindow, 'watch.html');
  void loadWindow(control, 'index.html');
  const healthArgument=process.argv.find(value=>value.startsWith('--update-health='));
  const nonce=healthArgument?.slice('--update-health='.length);
  startupRecord('starting','tray');
  idleTrayIcon=trayIcon();
  sharingTrayIcon=trayIcon('sharing');
  callTrayIcon=trayIcon('call');
  tray = new Tray(idleTrayIcon);
  updateSharing({count:0});
  tray.on('double-click', openManagement);
  app.on('second-instance', openManagement);
  if (!settings.encryptedToken && !process.argv.includes('--background')) openManagement();
  screen.on('display-metrics-changed', () => overlay.setBounds(screen.getPrimaryDisplay().bounds));
  if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: true, path: process.execPath, args: ['--background'] });
  for(const event of ['resume','unlock-screen'])powerMonitor.on(event,()=>{
    missedProbes = 0;
    missedWatchProbes = 0;
    screenshots.close();
    calls.close();
    nextPollAt=0;pollFailures=0;const previous=connection;connection=null;previous?.terminate();
    if (watchReady) sendToWindow(watchWindow, 'connection-lost');
    updateSharing({count:0});
    poll();
  });
  controlTimer = setInterval(() => { checkControl(); checkWatchWindow(); }, 5000);
  pollTimer = setInterval(poll, 5000);
  startupRecord('ready','ready');
  if(nonce&&/^[a-f0-9-]{36}$/.test(nonce))setTimeout(()=>{
    if(quitting||!controlReady||!watchReady||!captureReady()||control.isDestroyed())return;
    try{
      const directory=path.join(app.getPath('userData'),'updates');mkdirSync(directory,{recursive:true});
      writeJSON(path.join(directory,`health-${nonce}.json`),{nonce,version:app.getVersion(),at:Date.now()});
    }catch{startupRecord('failed','data');}
  },5000);
  await poll();
}
app.on('before-quit', () => {
  quitting = true;
  controlReady = false;
  overlayReady = false;
  watchReady = false;
  clearInterval(pollTimer);
  clearInterval(controlTimer);
  clearTimeout(journalRetry);
  clearTimeout(cleanupTimer);
  clearTimeout(playbackTimer);
  const socket = connection;
  connection = null;
  calls?.close();
  screenshots?.close();
  socket?.close();
});
