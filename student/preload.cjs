const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, listener) {
  const handler = (_event, value) => listener(value);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}
contextBridge.exposeInMainWorld('student', {
  command: (command, payload) => ipcRenderer.invoke('student-command', command, payload),
  signal: (message) => ipcRenderer.send('student-signal', message),
  voiceComplete: (id, successful) => ipcRenderer.send('voice-complete', id, successful),
  sharingState: (state) => ipcRenderer.send('sharing-state', state),
  overlayVisible: (visible) => ipcRenderer.send('overlay-visible', visible),
  onState: (listener) => subscribe('state', listener),
  onSignal: (listener) => subscribe('signal', listener),
  onConnectionLost: (listener) => subscribe('connection-lost', listener),
  onVoice: (listener) => subscribe('play-voice', listener),
  onStopVoice: (listener) => subscribe('stop-voice', listener),
  onBulletin: (listener) => subscribe('bulletin', listener),
  onAdminRequired: (listener) => subscribe('admin-required', listener),
  onManagementClosed: (listener) => subscribe('management-closed', listener),
});
