'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('api', {
  getConfig: invoke('config:get'),
  query: invoke('opac:query'),
  smartSearch: invoke('opac:smartSearch'),
  suggest: invoke('opac:suggest'),
  holdings: invoke('opac:holdings'),
  stats: {
    trackView: invoke('stats:trackView'),
  },
  ai: {
    meta: invoke('ai:meta'),
    ask: invoke('ai:ask'),
    cancel: invoke('ai:cancel'),
    onProgress: (cb) => {
      const fn = (_e, data) => cb(data);
      ipcRenderer.on('ai:progress', fn);
      return () => ipcRenderer.removeListener('ai:progress', fn);
    },
  },
  log: invoke('log'),
  info: invoke('app:info'),
  update: {
    state: invoke('update:state'),
    check: invoke('update:check'),
    download: invoke('update:download'),
    install: invoke('update:install'),
    skipVersion: invoke('update:skipVersion'),
    openRelease: invoke('update:openRelease'),
    setIdle: invoke('update:setIdle'),
    onProgress: (cb) => {
      const fn = (_e, data) => cb(data);
      ipcRenderer.on('update:progress', fn);
      return () => ipcRenderer.removeListener('update:progress', fn);
    },
    onAvailable: (cb) => {
      const fn = (_e, data) => cb(data);
      ipcRenderer.on('update:available', fn);
      return () => ipcRenderer.removeListener('update:available', fn);
    },
    onState: (cb) => {
      const fn = (_e, data) => cb(data);
      ipcRenderer.on('update:state', fn);
      return () => ipcRenderer.removeListener('update:state', fn);
    },
  },
  clipboard: {
    readText: invoke('clipboard:readText'),
    writeText: invoke('clipboard:writeText'),
  },
  admin: {
    login: invoke('admin:login'),
    logout: invoke('admin:logout'),
    save: invoke('admin:save'),
    password: invoke('admin:password'),
    testApi: invoke('admin:testApi'),
    testAi: invoke('admin:testAi'),
    testWebSearch: invoke('admin:testWebSearch'),
    addSlides: invoke('admin:addSlides'),
    setSlides: invoke('admin:setSlides'),
    setIcon: invoke('admin:setIcon'),
    resetIcon: invoke('admin:resetIcon'),
    action: invoke('admin:action'),
    statsGet: invoke('admin:statsGet'),
    statsClear: invoke('admin:statsClear'),
    statsExport: invoke('admin:statsExport'),
    auditList: invoke('admin:auditList'),
    auditGet: invoke('admin:auditGet'),
    auditReview: invoke('admin:auditReview'),
    auditDelete: invoke('admin:auditDelete'),
    auditClear: invoke('admin:auditClear'),
    auditExport: invoke('admin:auditExport'),
  },
  onAdminOpen: (cb) => ipcRenderer.on('admin:open', (_e, action) => cb(action)),
  onAttract: (cb) => ipcRenderer.on('ui:attract', () => cb()),
});
