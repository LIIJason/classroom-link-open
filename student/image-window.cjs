const {BrowserWindow, ipcMain} = require('electron');
const path = require('node:path');

const MAX_BASE64_LENGTH = Math.ceil(5 * 1024 * 1024 / 3) * 4;

function createImageWindow() {
  let window, loaded, pending;

  function finish(success) {
    if (!pending) return;
    const request = pending;
    pending = undefined;
    clearTimeout(request.timer);
    request.report(success);
  }

  function getWindow() {
    if (window && !window.isDestroyed()) return window;
    const current = window = new BrowserWindow({
      width:1000, height:700, minWidth:360, minHeight:260, alwaysOnTop:true, show:false, title:'教室截图',
      webPreferences:{preload:path.join(__dirname, 'image-preload.cjs'), contextIsolation:true, nodeIntegration:false, sandbox:true},
    });
    current.webContents.setWindowOpenHandler(() => ({action:'deny'}));
    current.webContents.on('will-navigate', event => event.preventDefault());
    current.webContents.on('render-process-gone', () => { if (!current.isDestroyed()) current.destroy(); });
    current.on('closed', () => {
      if (window !== current) return;
      window = loaded = undefined;
      finish(false);
    });
    loaded = current.loadFile(path.join(__dirname, 'image.html'));
    return current;
  }

  ipcMain.on('classroom-image-result', (event, result) => {
    if (!window || event.sender !== window.webContents || event.senderFrame !== event.sender.mainFrame || !result) return;
    if (result.action === 'close') {
      window.destroy();
      return;
    }
    if (!pending || result.id !== pending.id) return;
    if (result.action === 'displayed') {
      if (window.isMinimized()) window.restore();
      window.showInactive();
      finish(true);
    } else if (result.action === 'failed') {
      finish(false);
      if (!window.isVisible()) window.destroy();
    }
  });

  return {
    async display({id, mime, imageBase64}, report) {
      if (!/^[a-f0-9-]{36}$/.test(id) || !['image/png','image/jpeg'].includes(mime) ||
          typeof imageBase64 !== 'string' || !imageBase64.length || imageBase64.length > MAX_BASE64_LENGTH) {
        report(false);
        return;
      }
      finish(false);
      const request = pending = {id, report, timer:setTimeout(() => {
        finish(false);
        if (window && !window.isDestroyed()) window.destroy();
      }, 8000)};
      try {
        const current = getWindow();
        await loaded;
        if (pending === request && !current.isDestroyed()) current.webContents.send('classroom-image', {id, mime, imageBase64});
      } catch {
        if (pending === request) {
          finish(false);
          if (window && !window.isDestroyed()) window.destroy();
        }
      }
    },
    close() {
      finish(false);
      if (window && !window.isDestroyed()) window.destroy();
    },
    busy() { return !!pending || !!(window && !window.isDestroyed() && window.isVisible()); },
  };
}

module.exports = {createImageWindow};
