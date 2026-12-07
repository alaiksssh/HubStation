// What the PC page may ask the main process. The phone page asks the same things over HTTP (phone.js).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hub', {
  state: () => ipcRenderer.invoke('state'),
  call: (name, body) => ipcRenderer.invoke('call', name, body),
  onChanged: (fn) => ipcRenderer.on('changed', () => fn()),
  onShowTab: (fn) => ipcRenderer.on('showTab', (event, tab) => fn(tab)),
  pageError: (message) => ipcRenderer.send('pageError', String(message)),
});
