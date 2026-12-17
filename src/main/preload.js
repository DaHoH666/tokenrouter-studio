'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, payload) => ipcRenderer.invoke(channel, payload);

contextBridge.exposeInMainWorld('studio', {
  getInfo: () => invoke('app:info'),
  listModels: (apiKey) => invoke('tr:listModels', apiKey),
  rememberKey: (apiKey) => invoke('store:remember', apiKey),
  forgetKey: () => invoke('store:forget'),
  getSavedKey: () => invoke('store:get'),
  chooseFolder: () => invoke('installer:chooseFolder'),
  previewPlan: (payload) => invoke('installer:preview', payload),
  install: (payload) => invoke('installer:install', payload),
  installDeps: (payload) => invoke('deps:install', payload),
  onDepsProgress: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('deps:progress', listener);
    return () => {
      try {
        ipcRenderer.removeListener('deps:progress', listener);
      } catch {
        /* ignore */
      }
    };
  },
  launchClaude: (launchPath) => invoke('claude:launch', launchPath),
  openPath: (target) => invoke('shell:openPath', target),
  openExternal: (url) => invoke('shell:openExternal', url),
  copyText: (text) => invoke('clipboard:write', text),
  uninstallPreview: () => invoke('app:uninstallPreview'),
  uninstall: (payload) => invoke('app:uninstall', payload),
});
