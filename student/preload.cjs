const { contextBridge, ipcRenderer } = require('electron');

// A blocked renderer cannot acknowledge this even if the main process is online.
ipcRenderer.on('control-ping', () => ipcRenderer.send('control-pong'));

function subscribe(channel, listener) {
  const handler = (_event, value) => listener(value);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}
contextBridge.exposeInMainWorld('student', {
  command: (command, payload) => ipcRenderer.invoke('student-command', command, payload),
  voiceComplete: (id, successful) => ipcRenderer.send('voice-complete', id, successful),
  overlayVisible: (visible) => ipcRenderer.send('overlay-visible', visible),
  requestBulletinChime: () => ipcRenderer.invoke('bulletin-chime'),
  bulletinChimeStarted: () => ipcRenderer.send('bulletin-chime-started'),
  onState: (listener) => subscribe('state', listener),
  onVoice: (listener) => subscribe('play-voice', listener),
  onStopVoice: (listener) => subscribe('stop-voice', listener),
  onBulletin: (listener) => subscribe('bulletin', listener),
  onClearBulletins: (listener) => subscribe('clear-bulletins', listener),
  onAdminRequired: (listener) => subscribe('admin-required', listener),
  onManagementClosed: (listener) => subscribe('management-closed', listener),
});
