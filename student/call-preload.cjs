const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('classroomCall', {
  send: message => ipcRenderer.send('student-call-event', message),
  onMessage: listener => { ipcRenderer.on('student-call-message', (_event, message) => listener(message)); },
});
