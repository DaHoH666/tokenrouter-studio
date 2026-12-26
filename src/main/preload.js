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

  // Мои профили
  listProfiles: () => invoke('profiles:list'),
  launchProfile: (dir) => invoke('profiles:launch', dir),
  recreateShortcut: (dir) => invoke('profiles:recreateShortcut', dir),
  deleteProfilePreview: (dir) => invoke('profiles:deletePreview', dir),
  deleteProfile: (payload) => invoke('profiles:delete', payload),
  proxyStatus: (dir) => invoke('profiles:proxyStatus', dir),
  proxyStart: (dir) => invoke('profiles:proxyStart', dir),
  proxyStop: (dir) => invoke('profiles:proxyStop', dir),
  proxyRestart: (dir) => invoke('profiles:proxyRestart', dir),
  updateProfileKey: (payload) => invoke('profiles:updateKey', payload),
  profileCatalog: (dir) => invoke('profiles:catalog', dir),
  rebuildProfile: (payload) => invoke('profiles:rebuild', payload),
  testProfileModel: (dir) => invoke('profiles:testModel', dir),
  profileUpdatePreview: (dir) => invoke('profiles:updatePreview', dir),
  profileUpdateFiles: (payload) => invoke('profiles:updateFiles', payload),
  profileHealth: (dir) => invoke('profiles:health', dir),
  exportProfileHealth: (dir) => invoke('profiles:exportHealth', dir),
  cacheSummary: () => invoke('cache:summary'),

  // Диагностика компонентов
  diagnoseComponents: () => invoke('components:diagnose'),
  repairComponents: () => invoke('components:repair'),

  // О программе
  getAbout: () => invoke('app:about'),
  checkUpdates: () => invoke('app:checkUpdates'),
  downloadUpdate: () => invoke('app:downloadUpdate'),
  installUpdate: () => invoke('app:installUpdate'),
  onUpdateProgress: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('updates:progress', listener);
    return () => {
      try {
        ipcRenderer.removeListener('updates:progress', listener);
      } catch {
        /* ignore */
      }
    };
  },
  getDiagnostics: (clientInfo) => invoke('app:diagnostics', clientInfo),
});
