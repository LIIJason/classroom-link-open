const {contextBridge, ipcRenderer} = require('electron');

contextBridge.exposeInMainWorld('classroomImage', {
  onImage: listener => ipcRenderer.on('classroom-image', (_event, message) => listener(message)),
  report: result => ipcRenderer.send('classroom-image-result', result),
});
