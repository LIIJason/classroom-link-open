const path = require('node:path');
const { BrowserWindow, ipcMain } = require('electron');

function createStudentCalls({ send, sendToWindow, canUse, onState }) {
  let active;

  function close(announce = false, failure) {
    if (!active) return;
    const call = active;
    active = undefined;
    clearTimeout(call.lease);
    if (announce) send({type:'call-end',callId:call.id,failure});
    if (!call.window.isDestroyed()) call.window.destroy();
    onState();
  }

  function renew(call) {
    clearTimeout(call.lease);
    call.lease = setTimeout(() => close(true), 25_000);
  }

  async function start(message) {
    const {callId, mode, teacherName, iceServers} = message;
    if (active || !['voice','video'].includes(mode) || !canUse(mode)) {
      send({type:'call-end',callId,failure:'media'});
      return;
    }
    const window = new BrowserWindow({
      width:760, height:460, minWidth:300, minHeight:210,
      title:'教室视频通话', show:false, frame:false, skipTaskbar:true, closable:false, minimizable:false, maximizable:false,
      webPreferences: {
        preload:path.join(__dirname,'call-preload.cjs'), sandbox:true, contextIsolation:true,
        nodeIntegration:false, backgroundThrottling:false,
      },
    });
    const call = active = {
      id:callId, mode, window, teacherName:String(teacherName || '老师').replace(/[\r\n\t]/g,' ').slice(0,48),
      connected:false, capturing:false,
    };
    const lost = () => { if (active === call) close(true); };
    window.webContents.setWindowOpenHandler(() => ({action:'deny'}));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.on('render-process-gone', lost);
    window.on('closed', lost);
    renew(call);
    onState();
    try {
      await window.loadFile(path.join(__dirname,'call.html'));
      if (active === call && !sendToWindow(window, 'student-call-message', {type:'call-start',mode,iceServers})) close(true);
    } catch {
      if (active === call) close(true);
    }
  }

  ipcMain.on('student-call-event', (event, message) => {
    const call = active;
    if (!call || event.sender !== call.window.webContents || event.senderFrame !== event.sender.mainFrame || !message) return;
    const {id, mode} = call;
    switch (message.type) {
      case 'call-accept':
        if (call.capturing) return;
        if (!canUse(mode)) return close(true,'media');
        call.capturing = true;
        send({type:'call-accept',callId:id,directProbe:true});
        onState();
        break;
      case 'call-probe':
        send({type:'call-probe',callId:id,probeId:message.probeId,action:message.action,reason:message.reason});
        break;
      case 'call-signal':
        send({type:'call-signal',callId:id,probeId:message.probeId,description:message.description,candidate:message.candidate});
        break;
      case 'call-connected':
        call.connected = true;
        if (mode === 'video' && !call.window.isVisible()) call.window.showInactive();
        send({type:'call-connected',callId:id});
        onState();
        break;
      case 'call-reconnecting':
        call.connected = false;
        onState();
        break;
      case 'call-end':
        close(true, message.failure === 'media' ? 'media' : undefined);
        break;
    }
  });

  return {
    receive(message) {
      if (message.type === 'call-start') {
        start(message).catch(() => send({type:'call-end',callId:message.callId}));
        return;
      }
      if (message.type === 'call-error') return close(true);
      if (!active || message.callId !== active.id) return;
      if (message.type === 'call-end') close();
      if (message.type === 'call-pulse') renew(active);
      if (message.type === 'call-signal' || message.type === 'call-probe') sendToWindow(active.window,'student-call-message',message);
    },
    allows(contents, mediaType) {
      return !!active && contents === active.window.webContents && canUse(active.mode) &&
        (mediaType === 'audio' || (active.mode === 'video' && mediaType === 'video'));
    },
    state() {
      if (!active) return null;
      const {mode,teacherName,connected,capturing} = active;
      return {mode,teacherName,connected,microphone:capturing,camera:capturing && mode === 'video'};
    },
    close,
  };
}
module.exports = { createStudentCalls };
