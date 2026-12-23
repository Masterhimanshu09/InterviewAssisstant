const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  setStealth: (enabled) => ipcRenderer.invoke('set-stealth', enabled),
  getStealth: () => ipcRenderer.invoke('get-stealth'),
  setOpacity: (opacity) => ipcRenderer.invoke('set-opacity', opacity),
  minimize: () => ipcRenderer.invoke('minimize-window'),
  close: () => ipcRenderer.invoke('close-window'),
  captureScreen: () => ipcRenderer.invoke('capture-screen'),
  onHotkey: (cb) => {
    const listener = (_event, action) => cb(action);
    ipcRenderer.on('hotkey', listener);
    return () => ipcRenderer.removeListener('hotkey', listener);
  }
});
