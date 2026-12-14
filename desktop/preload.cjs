'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cocoaDesktop', {
  probe: () => ipcRenderer.invoke('desktop:probe'),
  convert: (id, bytes, options) => ipcRenderer.invoke('desktop:convert', id, bytes, options),
  cancel: (id) => ipcRenderer.invoke('desktop:cancel', id),
  sample: (name) => ipcRenderer.invoke('desktop:sample', name),
  save: (filename, bytes) => ipcRenderer.invoke('desktop:save', filename, bytes),
  listFonts: () => ipcRenderer.invoke('desktop:font-list'),
  readFont: (id) => ipcRenderer.invoke('desktop:font-read', id),
  findCoveringFont: (ids, text) => ipcRenderer.invoke('desktop:font-coverage', ids, text),
  copy: (text) => ipcRenderer.invoke('desktop:copy', text),
  onProgress(callback) {
    if (typeof callback !== 'function') throw new TypeError('Expected a CocoaPDF progress handler.');
    const listener = (_event, id, progress) => callback(id, progress);
    ipcRenderer.on('desktop:progress', listener);
    return () => ipcRenderer.removeListener('desktop:progress', listener);
  },
});
