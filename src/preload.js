const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ticker', {
  onFeed: (fn) => ipcRenderer.on('feed', (_e, payload) => fn(payload)),
  onControl: (fn) => ipcRenderer.on('control', (_e, payload) => fn(payload)),
  open: (url) => ipcRenderer.send('open', url),
  menu: () => ipcRenderer.send('menu'),
  shown: (id) => ipcRenderer.send('shown', id),
  dragStart: () => ipcRenderer.send('drag:start'),
  dragMove: (dx, dy) => ipcRenderer.send('drag:move', dx, dy),
  dragEnd: () => ipcRenderer.send('drag:end'),
  getSources: () => ipcRenderer.invoke('sources:get'),
  saveSources: (input) => ipcRenderer.invoke('sources:save', input),
});
