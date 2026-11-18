const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ticker', {
  onFeed: (fn) => ipcRenderer.on('feed', (_e, payload) => fn(payload)),
  onControl: (fn) => ipcRenderer.on('control', (_e, payload) => fn(payload)),
  open: (url) => ipcRenderer.send('open', url),
  openLink: (url) => ipcRenderer.send('open:link', url),
  menu: (id) => ipcRenderer.send('menu', id),
  onDismiss: (fn) => ipcRenderer.on('dismiss', (_e, id) => fn(id)),
  onGaming: (fn) => ipcRenderer.on('gaming', (_e, on) => fn(on)),
  shown: (id) => ipcRenderer.send('shown', id),
  // Hover panel: the ticker reports the headline under the mouse and a finished dwell; the panel
  // draws what main sends and reports the mouse entering or leaving it.
  hover: () => ipcRenderer.send('hover'),
  over: (id) => ipcRenderer.send('preview:over', id),
  dwell: (id, rect) => ipcRenderer.send('preview:dwell', id, rect),
  onPreviewOpen: (fn) => ipcRenderer.on('preview:open', (_e, id) => fn(id)),
  onPreview: (fn) => ipcRenderer.on('preview', (_e, payload) => fn(payload)),
  onHoverClear: (fn) => ipcRenderer.on('hover:clear', () => fn()),
  drawn: (id) => ipcRenderer.send('preview:drawn', id),
  overPanel: (inside) => ipcRenderer.send('preview:over-panel', inside),
  dragStart: () => ipcRenderer.send('drag:start'),
  dragMove: (dx, dy) => ipcRenderer.send('drag:move', dx, dy),
  dragEnd: () => ipcRenderer.send('drag:end'),
  getSources: () => ipcRenderer.invoke('sources:get'),
  saveSources: (input) => ipcRenderer.invoke('sources:save', input),
});
