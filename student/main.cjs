const { app, BrowserWindow, Menu, Tray, Notification, desktopCapturer, ipcMain, nativeImage, safeStorage, screen, session,powerMonitor } = require('electron');
const { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, unlinkSync } = require('node:fs');
const path = require('node:path');
const WebSocket = require('ws');
const { consumeInstallationConsent } = require('./installation-consent.cjs');
const {createDiagnostics}=require('./diagnostics.cjs');
const {createUpdater}=require('./updater.cjs');
const {platformOrigin}=require('./platform-address.cjs');
const {createImageWindow}=require('./image-window.cjs');
const { createStudentCalls } = require('./call-window.cjs');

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
let tray;
let quitting = false;
let connection;
let pollTimer;
let currentDevice;
let settings;
let inbox;
let activeVoice;
let playbackTimer;
let controlReady = false;
let overlayReady = false;
let notificationChain = Promise.resolve();
let managementRequested = false;
let diagnostics,lastReport=0,nextPollAt=0,pollFailures=0;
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
let rendererFailures=[];

function openManagement() {
  if (quitting || !control || control.isDestroyed()) return;
  managementRequested = true;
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
  const sharing = connection?.mediaSharing;
  return {
    microphone: sharing?.microphone ?? (settings.allowMicrophone === true),
    camera: sharing?.camera ?? (settings.allowCamera === true),
  };
}
function reportCallMedia(socket) {
  if (socket.classroomCalls) send({type:'call-ready',...mediaPermissions()});
}
function studentState(message) {
  return { serverUrl: settings.serverUrl, hasBinding: !!settings.encryptedToken, device: currentDevice,
    connected: connection?.readyState === WebSocket.OPEN, call:calls?.state(), message };
}
function emitState(message) {
  if (quitting || !control || control.isDestroyed()) return;
  if (currentDevice?.schoolState === 'paused') message = '学校已停用，请由本校管理员验证后退出学生端';
  if (controlReady) sendToWindow(control, 'state', studentState(message));
  if (sharingCount === 0 && !calls?.state() && tray && !tray.isDestroyed()) tray.setToolTip(`教室连接学生端 · ${connection?.readyState === WebSocket.OPEN ? '在线' : '离线'}`);
}
function bindingInvalid(error) {
  return error.status === 401 && (error.code === 'device-binding-invalid' ||
    error.message === '设备绑定已失效，请联系学校管理员');
}
function clearBinding(message) {
  const unbound = { ...settings, encryptedToken: null, allowMicrophone: false, allowCamera: false, installationConsentPending: false };
  try { writeJSON(settingsPath(), unbound); }
  catch { throw new Error('无法保存本机解绑结果，请检查配置目录是否可写后重试。'); }
  settings = unbound;
  currentDevice = null;
  pollFailures = 0;
  nextPollAt = 0;
  const previous = connection;
  connection = null;
  calls?.close();
  previous?.close();
  screenshots?.close();
  sendToWindow(control, 'connection-lost');
  updateSharing({count:0});
  emitState(message);
}
function send(message) {
  if (connection?.readyState === WebSocket.OPEN) connection.send(JSON.stringify(message));
}
function receipt(entry) {
  send({ type: 'ack', messageId: entry.id, status: entry.status === 'playing' ? 'received' : entry.status });
}
function finishVoice(id, successful) {
  if (activeVoice !== id) return;
  clearTimeout(playbackTimer);
  const entry = inbox.entries.find((item) => item.id === id);
  entry.status = successful ? 'played' : 'failed';
  entry.needsAck = true;
  writeJSON(journalPath(), inbox);
  if (existsSync(audioPath(id))) unlinkSync(audioPath(id));
  receipt(entry);
  activeVoice = null;
  playNext();
}
function playNext() {
  if (quitting || !controlReady || activeVoice) return;
  const entry = inbox.entries.find((item) => item.kind === 'voice' && item.status === 'received');
  if (!entry) return;
  activeVoice = entry.id;
  entry.status = 'playing';
  writeJSON(journalPath(), inbox);
  try {
    const audio = readFileSync(audioPath(entry.id));
    if (!sendToWindow(control, 'play-voice', { id: entry.id, mime: entry.mime, audioBase64: audio.toString('base64') })) {
      controlReady = false;
      finishVoice(entry.id, false);
      return;
    }
    playbackTimer = setTimeout(() => {
      sendToWindow(control, 'stop-voice');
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
  inbox.entries = inbox.entries.filter((item) => (item.kind === 'voice' && ['received', 'playing'].includes(item.status)) || item.receivedAt > Date.now() - 24 * 60 * 60 * 1000);
  inbox.entries.push(entry);
  writeJSON(journalPath(), inbox);
  if (message.kind === 'text') {
    if (!sendToWindow(overlay, 'bulletin', message.text)) {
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
  connection = socket;
  socket.on('open', () => { if (connection === socket && !quitting) emitState('已连接，等待获授权的老师访问'); });
  socket.on('error', () => {
    if (connection !== socket || quitting) return;
    diagnostics?.error('network');
    emitState('连接失败，正在等待网络恢复');
  });
  socket.on('close', () => {
    if (connection !== socket) return;
    connection = null;
    calls?.close();
    screenshots?.connectionLost();
    if (quitting) return;
    if (controlReady) sendToWindow(control, 'connection-lost');
    updateSharing({count:0});
    emitState('连接已断开，已收到的语音继续播放');
  });
  socket.on('message', (raw) => {
    if (quitting || connection !== socket) return;
    try {
      const message = JSON.parse(raw.toString());
      if (message.type === 'notification') {
        notificationChain = notificationChain.then(() => notification(message)).catch(() => send({ type: 'ack', messageId: message.id, status: 'failed' }));
      } else if (message.type === 'ready') {
        socket.mediaSharing = message.mediaSharing;
        socket.classroomCalls = message.classroomCalls;
        reportCallMedia(socket);
        if (message.imageNotifications) send({type:'image-notifications-ready', imageDuration:true});
        for (const entry of inbox.entries.filter((item) => item.needsAck).slice(-200)) receipt(entry);
      } else if (message.type === 'media-sharing') {
        socket.mediaSharing = message.mediaSharing;
        reportCallMedia(socket);
        if (controlReady) sendToWindow(control, 'signal', message);
      } else if (typeof message.type === 'string' && message.type.startsWith('call-')) {
        calls?.receive(message);
      } else if (message.type === 'image-notification') {
        screenshots.display(message, successful => {
          if (connection === socket && !quitting) send({type:'ack', messageId:message.id, status:successful ? 'played' : 'failed'});
        });
      } else if (message.type === 'ack-saved') {
        const entry = inbox.entries.find((item) => item.id === message.messageId);
        if (entry && (entry.status === message.status || (entry.status === 'playing' && message.status === 'received'))) {
          entry.needsAck = false;
          writeJSON(journalPath(), inbox);
        }
      } else if (['watch-start', 'watch-end', 'watch-probe', 'watch-extra', 'watch-microphone', 'watch-visibility', 'signal', 'quality'].includes(message.type)) {
        if (controlReady) sendToWindow(control, 'signal', message);
      }
    } catch { emitState('收到无效消息，请联系学校管理员'); }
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
let polling = false;
async function poll() {
  if (!quitting && settings.encryptedToken) diagnostics?.refreshNetwork();
  if (!settings.encryptedToken || polling || quitting || Date.now()<nextPollAt) return;
  polling = true;
  const expectedToken = settings.encryptedToken;
  try {
    const { device } = await requestApi('/devices/me', null, true);
    if (quitting || settings.encryptedToken !== expectedToken) return;
    const previousStatus = currentDevice?.status;
    if (device.status === 'approved' && settings.installationConsentPending) {
      const approved = { ...settings, installationConsentPending: false };
      writeJSON(settingsPath(), approved);
      settings = approved;
    }
    currentDevice = device;
    pollFailures=0;nextPollAt=0;
    if (device.status === 'approved' && previousStatus !== 'approved' && (previousStatus === 'pending' || !managementRequested)) control.hide();
    if (device.status === 'pending' && previousStatus === undefined && !process.argv.includes('--background')) control.show();
    if (['paused','closed'].includes(device.schoolState)) { calls?.close(); connection?.close(); }
    else if (device.status === 'approved'&&controlReady&&captureReady()) connectDevice();
    if(device.status==='approved' && device.schoolState!=='closed')updater?.check();
    if(device.schoolState!=='closed' && diagnostics && Date.now()-lastReport>30000) {
      lastReport=Date.now();
      requestApi('/devices/heartbeat',diagnostics.snapshot(),true).catch(()=>{});
    }
    emitState(device.status === 'pending' ? '接入申请已提交，等待学校管理员批准' : undefined);
  } catch (error) {
    if (quitting || settings.encryptedToken !== expectedToken) return;
    if (bindingInvalid(error)) {
      try { clearBinding('设备绑定已失效，请重新申请接入'); }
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
async function start() {
  Menu.setApplicationMenu(null);
  if(process.platform==='win32')app.setAppUserModelId('cn.classroom.link.student');
  mkdirSync(path.join(app.getPath('userData'), 'voice'), { recursive: true });
  const configuredServer = process.env.CLASSROOM_SERVER?.trim() || require('../package.json').classroomServer;
  const defaultServer = configuredServer ? platformOrigin(configuredServer) : '';
  settings = loadJSON(settingsPath(), { serverUrl: defaultServer, encryptedToken: null });
  if (!settings.serverUrl && !settings.encryptedToken) settings.serverUrl = defaultServer;
  writeJSON(settingsPath(), settings);
  if (app.isPackaged) settings = consumeInstallationConsent(app.getPath('userData'), settings, (value) => writeJSON(settingsPath(), value));
  diagnostics=createDiagnostics(app.getVersion(),mediaPermissions);
  screenshots=createImageWindow();
  calls=createStudentCalls({
    send,sendToWindow,
    canUse:mode => {
      const {microphone,camera}=mediaPermissions();
      return captureReady() && currentDevice?.schoolState === 'active' && connection?.readyState === WebSocket.OPEN &&
        microphone && (mode !== 'video' || camera);
    },
    onState:() => { emitState(); updateSharing(); },
  });
  try{diagnostics.update(loadJSON(path.join(app.getPath('userData'),'updates','startup.json'),{}));}catch{}
  updater=createUpdater({app,origin:()=>settings.serverUrl,userData:app.getPath('userData'),request:route=>requestApi(route,null,true),busy:()=>screenshots.busy()||sharingCount>0||!!calls.state()||!!activeVoice||inbox?.entries.some(entry=>entry.kind==='voice'&&entry.status==='received'),report:value=>diagnostics.update(value),
    reportInstalling:version=>requestApi('/devices/update-installing',{version},true),
    reportDownloaded:version=>requestApi('/devices/update-downloaded',{version},true),
    notifyAvailable:Notification.isSupported()?version=>new Notification({title:'教室连接有新版本可以更新',body:`版本 ${version} 已可用，请联系学校管理员或等待自动更新。`,silent:true}).show():undefined
  });
  inbox = loadJSON(journalPath(), { entries: [] });
  for (const entry of inbox.entries) if (entry.status === 'playing') {
    entry.status = 'failed';
    entry.needsAck = true;
    if (existsSync(audioPath(entry.id))) unlinkSync(audioPath(entry.id));
  }
  writeJSON(journalPath(), inbox);
  const preferences = { preload: path.join(__dirname, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false };
  startupRecord('starting','windows');
  control = new BrowserWindow({ width: 750, height: 850, minWidth: 500, minHeight: 500, title: '教室连接学生端', show: false, webPreferences: preferences });
  const bounds = screen.getPrimaryDisplay().bounds;
  overlay = new BrowserWindow({ ...bounds, frame: false, transparent: true, alwaysOnTop: true, skipTaskbar: true, focusable: false, show: false, webPreferences: preferences });
  overlay.setAlwaysOnTop(true, 'screen-saver');
  overlay.setIgnoreMouseEvents(true);
  for (const window of [control, overlay]) {
    window.setMenuBarVisibility(false);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event) => event.preventDefault());
  }
  function canCapture(contents, type) {
    if (contents !== control.webContents) return calls.allows(contents, type);
    const permissions = mediaPermissions();
    return captureReady() && (type === 'audio' ? permissions.microphone : type === 'video' && permissions.camera);
  }
  function canCaptureDisplay(contents) { return captureReady() && contents === control.webContents; }
  session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
    permission === 'display-capture' ? canCaptureDisplay(contents) : permission === 'media' && canCapture(contents, details.mediaType));
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(details.isMainFrame !== false && (permission === 'display-capture' ? canCaptureDisplay(contents)
      : permission === 'media' && details.mediaTypes?.length > 0 && details.mediaTypes.every(type => canCapture(contents, type)))));
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      if (!captureReady()||request.frame !== control.webContents.mainFrame) return callback(null);
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      if (!captureReady()) return callback(null);
      const primary = sources.find((source) => source.display_id === String(screen.getPrimaryDisplay().id)) ?? sources[0];
      callback(primary ? { video: primary, audio: 'loopback' } : null);
    } catch { callback(null); }
  });
  ipcMain.handle('student-command', async (event, command, payload = {}) => {
    if (event.sender !== control.webContents) throw new Error('无效调用来源');
    switch (command) {
      case 'state': return studentState();
      case 'media-permissions': return mediaPermissions();
      case 'diagnostics': {
        const value={};
        for(const key of ['cameraCount','microphoneCount'])if(Number.isInteger(payload[key])&&payload[key]>=0&&payload[key]<=32)value[key]=payload[key];
        if(['none','permission-denied','device-missing','device-busy','constraints','device-ended','media-connection','capture-failed'].includes(payload.lastError))value.lastError=payload.lastError;
        diagnostics.media(value);return {ok:true};
      }
      case 'admin': {
        if (!['verify', 'exit', 'unbind'].includes(payload.action)) throw new Error('无效管理操作');
        const expectedToken = settings.encryptedToken;
        const unbinding = payload.action === 'unbind';
        let authorization;
        try {
          authorization=await requestApi('/devices/admin-authorize', { action:payload.action, username: payload.username, password: payload.password,authorization:payload.authorization }, true);
        } catch (failure) {
          if ((unbinding || currentDevice?.schoolState === 'closed') && bindingInvalid(failure)) {
            if (settings.encryptedToken === expectedToken) clearBinding('设备绑定已失效，请重新申请接入');
            return { ok: true, unbound: true };
          }
          if ((unbinding || currentDevice?.schoolState === 'closed') && (!failure.status || failure.status >= 500)) {
            throw new Error('无法确认解绑结果。请检查网络后重新验证并重试。');
          }
          throw failure;
        }
        if (settings.encryptedToken !== expectedToken) {
          if (unbinding && !settings.encryptedToken) return { ok: true, unbound: true };
          throw new Error('设备绑定已变化，请重新验证');
        }
        if(!authorization.ok)throw new Error('管理员身份未验证');
        if (payload.action === 'verify') return { ok: true,authorization:authorization.authorization,exitOnly:authorization.exitOnly === true,unbindOnly:authorization.unbindOnly === true };
        if (unbinding) {
          clearBinding('本机绑定已解除，请重新申请接入');
          return { ok: true, unbound: true };
        }
        setImmediate(() => app.quit());
        return { ok: true };
      }
      case 'request-exit': {
        if (settings.encryptedToken && currentDevice?.status !== 'pending') throw new Error('已绑定设备需由本校学校管理员授权退出');
        setImmediate(() => app.quit());
        return { ok: true };
      }
      case 'configure': {
        if (settings.encryptedToken) throw new Error('设备已绑定，请先联系管理员处理设备替换');
        settings.serverUrl = platformOrigin(payload.serverUrl);
        writeJSON(settingsPath(), settings);
        emitState();
        return { ok: true };
      }
      case 'search': return requestApi(`/schools/search?q=${encodeURIComponent(payload.query)}`);
      case 'classrooms': return requestApi(`/schools/${encodeURIComponent(payload.schoolId)}/classrooms`);
      case 'apply': {
        if (settings.encryptedToken) throw new Error('已有设备接入申请，请等待管理员处理');
        if (!safeStorage.isEncryptionAvailable()) throw new Error('系统凭据保护不可用，暂时无法保存设备绑定');
        const result = await requestApi('/devices/apply', { schoolId: payload.schoolId, classroomId: payload.classroomId, name: payload.name });
        if (!settings.installationConsentPending) {
          settings.allowMicrophone = false;
          settings.allowCamera = false;
        }
        settings.encryptedToken = safeStorage.encryptString(result.token).toString('base64');
        writeJSON(settingsPath(), settings);
        await poll();
        return { ok: true };
      }
      case 'cancel': {
        await requestApi('/devices/cancel', {}, true);
        settings.encryptedToken = null;
        currentDevice = null;
        writeJSON(settingsPath(), settings);
        emitState('已取消申请，请重新选择学校与班级');
        return { ok: true };
      }
      default: throw new Error('未知操作');
    }
  });
  ipcMain.on('student-signal', (event, message) => {
    if (event.sender !== control.webContents || !message || !['signal', 'watch-probe', 'watch-extra', 'watch-microphone', 'media-devices', 'quality-result', 'watch-error', 'watch-end'].includes(message.type)) return;
    send(message);
  });
  ipcMain.on('voice-complete', (event, id, successful) => { if (event.sender === control.webContents) finishVoice(id, successful === true); });
  ipcMain.on('sharing-state',(event,state)=>{
    if(event.sender!==control.webContents||!state||!Number.isInteger(state.count)||state.count<0)return;
    if(state.count>0&&!captureReady()){updateSharing({count:0});connection?.close();sendToWindow(control, 'connection-lost');return;}
    updateSharing({count:state.count,screen:!!state.screen,systemAudio:!!state.systemAudio,microphone:!!state.microphone,camera:!!state.camera});
  });
  ipcMain.on('overlay-visible', (event, visible) => { if (event.sender === overlay.webContents) { if (visible) overlay.showInactive(); else overlay.hide(); } });
  control.webContents.on('did-finish-load', () => { controlReady = true; emitState(); playNext(); });
  control.webContents.on('render-process-gone',()=>{
    controlReady=false;diagnostics.error('renderer-crashed');connection?.close();updateSharing({count:0});
    if(activeVoice)finishVoice(activeVoice,false);
    rendererFailures=rendererFailures.filter(at=>at>Date.now()-60000);rendererFailures.push(Date.now());
    if(rendererFailures.length<=3)setTimeout(()=>{if(!quitting&&!control.isDestroyed())control.reload();},2000);
  });
  let overlayFailures=[];
  overlay.webContents.on('did-finish-load',()=>{overlayReady=true;});
  overlay.webContents.on('render-process-gone',()=>{
    overlayReady=false;updateSharing({count:0});diagnostics.error('renderer-crashed');connection?.close();
    if(controlReady)sendToWindow(control, 'connection-lost');
    overlayFailures=overlayFailures.filter(at=>at>Date.now()-60000);overlayFailures.push(Date.now());
    if(overlayFailures.length<=3)setTimeout(()=>{if(!quitting&&!overlay.isDestroyed())overlay.reload();},2000);
  });
  control.on('close', (event) => { if (!quitting) { event.preventDefault(); control.hide(); } });
  control.on('closed', () => { controlReady = false; });
  overlay.on('closed', () => { overlayReady = false; });
  control.on('hide', () => { managementRequested = false; if (controlReady) sendToWindow(control, 'management-closed'); });
  await overlay.loadFile(path.join(__dirname, 'overlay.html'));
  await control.loadFile(path.join(__dirname, 'index.html'));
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
  if (!settings.encryptedToken && !process.argv.includes('--background')) control.show();
  screen.on('display-metrics-changed', () => overlay.setBounds(screen.getPrimaryDisplay().bounds));
  if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: true, path: process.execPath, args: ['--background'] });
  for(const event of ['resume','unlock-screen'])powerMonitor.on(event,()=>{
    screenshots.close();
    calls.close();
    nextPollAt=0;pollFailures=0;const previous=connection;connection=null;previous?.terminate();
    if(controlReady)sendToWindow(control, 'connection-lost');updateSharing({count:0});poll();
  });
  pollTimer = setInterval(poll, 5000);
  startupRecord('ready','ready');
  if(nonce&&/^[a-f0-9-]{36}$/.test(nonce))setTimeout(()=>{
    if(quitting||!controlReady||!captureReady()||control.isDestroyed())return;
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
  clearInterval(pollTimer);
  clearTimeout(playbackTimer);
  const socket = connection;
  connection = null;
  calls?.close();
  screenshots?.close();
  socket?.close();
});
