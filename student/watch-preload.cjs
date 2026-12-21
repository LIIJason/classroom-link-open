const { contextBridge, ipcRenderer } = require('electron');

ipcRenderer.on('watch-ping', () => ipcRenderer.send('watch-pong'));

function subscribe(channel, listener) {
  const handler = (_event, value) => listener(value);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}
contextBridge.exposeInMainWorld('student', {
  command: (command, payload) => ipcRenderer.invoke('watch-command', command, payload),
  signal: message => ipcRenderer.send('student-signal', message),
  sharingState: state => ipcRenderer.send('sharing-state', state),
  onSignal: listener => subscribe('signal', listener),
  onConnectionLost: listener => subscribe('connection-lost', listener),
});
