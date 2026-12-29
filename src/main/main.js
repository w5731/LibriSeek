'use strict';
const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, powerSaveBlocker, powerMonitor, protocol, screen, nativeImage, shell, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const log = require('./log');
const { Config } = require('./config');
const { OpacClient } = require('./opac');
const { SmartSearchEngine, suggest } = require('./search-engine');
const { AiLibrarian } = require('./ai-librarian');
const { AnalyticsStore } = require('./analytics');
const { AppUpdater, repoFromPackageJson } = require('./updater');
const watchdog = require('./watchdog-control');

const dataArg = process.argv.find((a) => a.startsWith('--data-dir='));
if (dataArg) app.setPath('userData', dataArg.slice(11));
const userData = app.getPath('userData');
log.init(path.join(userData, 'logs'));
const config = new Config(userData);
const opac = new OpacClient(() => config.data);
const searchEngine = new SmartSearchEngine(opac);
const aiLibrarian = new AiLibrarian(opac, () => config.data);
const analytics = new AnalyticsStore(userData);
const updater = new AppUpdater({
  repo: repoFromPackageJson(path.join(__dirname, '..', '..', 'package.json')),
  currentVersion: app.getVersion(),
  downloadDir: path.join(userData, 'updates'),
  arch: process.arch,
  mirror: config.get('updateMirror'),
  log,
  onStateChange: (st) => {
    if (win && !win.isDestroyed()) win.webContents.send('update:state', st);
    refreshTrayMenu();
  },
});
const args = process.argv.slice(1);
const shotDir = (args.find((a) => a.startsWith('--shot=')) || '').slice(7);
const isDev = args.includes('--dev');

if (config.get('disableGpu')) app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-pinch');
app.commandLine.appendSwitch('overscroll-history-navigation', '0');
app.commandLine.appendSwitch('touch-events', 'enabled');
app.commandLine.appendSwitch('disable-features', 'VirtualKeyboard,WinUseNativeTextInput');

protocol.registerSchemesAsPrivileged([{ scheme: 'slide', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.whenReady().then(start);
}

let win = null;
let tray = null;
let quitting = false;
let desktopUntil = 0;
let sleepBlocker = null;
let gpuCrashes = 0;
let rendererCrashes = 0;
let healthyTimer = null;
let dialogOpen = false;
let adminToken = null;
let enforceTimer = null;
let applyingLock = false;
let updateInitTimer = null;
let updateIntervalTimer = null;
let idleInstallTimer = null;
let rendererIdle = false;
let rendererAdminOpen = false;

process.on('uncaughtException', (e) => log.error('uncaught', e));
process.on('unhandledRejection', (e) => log.error('unhandledRejection', e));

function iconPath() {
  return path.join(__dirname, '..', '..', 'build', 'icon.png');
}

function resolveAppIconImage() {
  const custom = config.get('customIcon');
  if (custom) {
    const customPath = path.join(config.iconsDir, path.basename(custom));
    if (fs.existsSync(customPath)) {
      try {
        const img = nativeImage.createFromPath(customPath);
        if (img && !img.isEmpty()) return img;
      } catch (e) {
        log.warn('custom icon nativeImage load failed', e.message);
      }
    }
  }
  return nativeImage.createFromPath(iconPath());
}

function applyAppIcon() {
  try {
    const img = resolveAppIconImage();
    if (!img || img.isEmpty()) return;
    if (win && !win.isDestroyed()) win.setIcon(img);
    if (tray && !tray.isDestroyed()) tray.setImage(img.resize({ width: 16, height: 16 }));
  } catch (e) {
    log.warn('applyAppIcon failed', e.message);
  }
}

function start() {
  log.info(
    'start',
    app.getVersion(),
    process.versions.electron,
    process.platform,
    process.arch,
    `mode=${isDev ? 'dev' : shotDir ? 'shot' : 'kiosk'}`,
    `fullscreen=${!!config.get('fullscreen')}`,
    `alwaysOnTop=${!!config.get('alwaysOnTop')}`
  );
  if (isDev) {
    log.info('running with --dev flag: kiosk fullscreen and watchdog disabled (use npm start or installer for fullscreen)');
  }
  protocol.registerFileProtocol('slide', (req, cb) => {
    try {
      const u = new URL(req.url);
      const name = decodeURIComponent(u.pathname.replace(/^\//, ''));
      const baseDir = u.hostname === 'icon' ? config.iconsDir : config.slidesDir;
      const full = path.join(baseDir, path.basename(name));
      cb({ path: full });
    } catch (e) {
      log.warn('slide protocol error', e.message);
      cb({ error: -6 });
    }
  });
  applySystemSettings();
  createWindow();
  createTray();
  setInterval(guard, 1500);
  configureUpdateSchedule(true);

  powerMonitor.on('unlock-screen', () => {
    log.info('screen unlocked');
    applySystemSettings();
    showWindow();
    maybeResumeUpdateCheck();
  });
  powerMonitor.on('resume', () => {
    log.info('system resumed');
    applySystemSettings();
    showWindow();
    maybeResumeUpdateCheck();
  });

  const handleDisplayChange = () => {
    if (!isLockActive()) return;
    if (config.get('fullscreen')) {
      applyTopmost();
    }
  };
  screen.on('display-metrics-changed', handleDisplayChange);
  screen.on('display-added', handleDisplayChange);
  screen.on('display-removed', handleDisplayChange);
}

function isLockActive() {
  return !!(win && !win.isDestroyed() && !isDev && !shotDir && !desktopUntil && !quitting && !dialogOpen);
}

function scheduleEnforce(delay) {
  clearTimeout(enforceTimer);
  enforceTimer = setTimeout(() => {
    enforceTimer = null;
    if (!isLockActive()) return;
    if (config.get('fullscreen') || config.get('alwaysOnTop')) {
      showWindow();
    }
  }, delay == null ? 60 : delay);
}

function createWindow() {
  const kiosk = config.get('fullscreen') && !isDev && !shotDir;
  const disp = screen.getPrimaryDisplay();
  const bounds = disp.bounds;
  win = new BrowserWindow({
    x: kiosk ? bounds.x : undefined,
    y: kiosk ? bounds.y : undefined,
    width: shotDir ? 1920 : kiosk ? bounds.width : Math.min(1600, disp.workAreaSize.width),
    height: shotDir ? 1080 : kiosk ? bounds.height : Math.min(1000, disp.workAreaSize.height),
    useContentSize: !!shotDir,
    show: false,
    frame: !kiosk,
    kiosk: false,
    fullscreen: false,
    fullscreenable: true,
    // Keep resizable=true initially so Windows allows fullscreen/kiosk expansion past workArea (covering taskbar);
    // applyTopmost() locks resizable=false immediately after fullscreen/kiosk & full display bounds take effect.
    resizable: true,
    movable: !kiosk,
    minimizable: !kiosk,
    maximizable: !kiosk,
    // Keep skipTaskbar=false even in kiosk/fullscreen: on Windows 10/11, skipTaskbar=true removes the
    // window from ITaskbarList so explorer.exe never demotes the taskbar (Shell_TrayWnd) behind it.
    skipTaskbar: false,
    alwaysOnTop: kiosk || (!!config.get('alwaysOnTop') && !isDev && !shotDir),
    autoHideMenuBar: true,
    backgroundColor: '#1a241e',
    title: 'LibriSeek 图书查询',
    icon: resolveAppIconImage(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: !shotDir,
      devTools: isDev,
    },
  });
  win.setMenu(null);
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.once('ready-to-show', () => {
    if (kiosk) {
      // Show the window BEFORE entering fullscreen/kiosk so Windows Shell receives the fullscreen
      // transition on a visible HWND and demotes the taskbar behind the app.
      win.show();
      applyTopmost();
      win.moveTop();
      win.focus();
      // Re-assert briefly after startup in case Windows shell/taskbar reclaims z-order during boot or launch
      setTimeout(() => isLockActive() && showWindow(), 250);
      setTimeout(() => isLockActive() && showWindow(), 900);
    } else {
      win.show();
      if (isDev && !shotDir) win.maximize();
      applyTopmost();
    }
  });
  win.on('leave-full-screen', () => {
    if (isLockActive() && config.get('fullscreen')) scheduleEnforce(50);
  });
  win.on('minimize', (e) => {
    if (isLockActive() && (config.get('alwaysOnTop') || config.get('fullscreen'))) {
      e.preventDefault();
      scheduleEnforce(30);
    }
  });
  win.on('hide', () => {
    if (isLockActive() && (config.get('alwaysOnTop') || config.get('fullscreen'))) {
      scheduleEnforce(40);
    }
  });
  win.on('blur', () => {
    if (isLockActive() && (config.get('alwaysOnTop') || config.get('fullscreen'))) {
      scheduleEnforce(80);
    }
  });
  const checkBounds = () => {
    if (applyingLock || !isLockActive() || !config.get('fullscreen')) return;
    const b = win.getBounds();
    const d = screen.getPrimaryDisplay().bounds;
    if (b.x !== d.x || b.y !== d.y || b.width !== d.width || b.height !== d.height) {
      scheduleEnforce(60);
    }
  };
  win.on('resized', checkBounds);
  win.on('moved', checkBounds);
  win.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {});

  win.webContents.on('did-finish-load', () => {
    clearTimeout(healthyTimer);
    healthyTimer = setTimeout(() => {
      rendererCrashes = 0;
    }, 60000);
  });

  win.on('close', (e) => {
    if (!quitting) e.preventDefault();
  });
  win.webContents.on('before-input-event', (e, input) => {
    const k = (input.key || '').toLowerCase();
    if (input.control && input.shift && input.alt && k === 's' && input.type === 'keyDown') {
      e.preventDefault();
      if (!input.isAutoRepeat) win.webContents.send('admin:open');
      return;
    }
    if (isDev) return;
    if (
      (input.control && ['r', 'w', 'n', 't', 'p', 'u', 's', 'o', 'm', 'h', '+', '-', '=', '0'].includes(k)) ||
      (input.control && k === 'escape') ||
      k === 'f5' ||
      k === 'f11' ||
      k === 'f12' ||
      k === 'meta' ||
      (input.alt && (k === 'f4' || k === ' ' || k === 'space' || k === 'tab' || k === 'escape'))
    ) {
      e.preventDefault();
    }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('context-menu', (_e, params) => {
    const items = [];
    if (params.isEditable) {
      items.push(
        { label: '剪切', role: 'cut', enabled: params.editFlags.canCut },
        { label: '复制', role: 'copy', enabled: params.editFlags.canCopy },
        { label: '粘贴', role: 'paste', enabled: params.editFlags.canPaste },
        { type: 'separator' },
        { label: '全选', role: 'selectAll', enabled: params.editFlags.canSelectAll }
      );
    } else if (params.selectionText) {
      items.push({ label: '复制', role: 'copy' });
    }
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
  });

  win.webContents.on('render-process-gone', (_e, d) => {
    log.error('renderer gone', d.reason);
    if (quitting) return;
    rendererCrashes++;
    const delay = Math.min(30000, rendererCrashes <= 1 ? 1500 : rendererCrashes * 5000);
    setTimeout(() => {
      if (win && !win.isDestroyed() && !quitting) win.reload();
    }, delay);
  });
  win.on('unresponsive', () => {
    log.warn('window unresponsive');
    setTimeout(() => {
      if (win && !win.isDestroyed() && !quitting) win.webContents.forcefullyCrashRenderer();
    }, 15000);
  });

  if (shotDir && !app.isPackaged) require('../../test/shots').run(win, shotDir, () => quit());
}

function refreshTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  const st = updater.getState();
  let updateLabel = '检查更新…';
  if (st.status === 'checking') updateLabel = '正在检查更新…';
  else if (st.status === 'downloading') updateLabel = '正在后台下载更新…';
  else if (st.status === 'downloaded' && st.downloadedVersion) {
    updateLabel = `新版本 v${st.downloadedVersion} 已就绪（管理设置）`;
  } else if (st.latest && st.latest.hasUpdate) {
    updateLabel = `发现新版本 ${st.latest.tagName || 'v' + st.latest.latestVersion}（管理设置）`;
  }
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '显示查询界面', click: () => showWindow() },
      { label: '回到待机轮播', click: () => sendAttract() },
      { label: updateLabel, click: () => openAdmin('kiosk') },
      { label: '管理设置…', click: () => openAdmin() },
      { type: 'separator' },
      { label: '退出…', click: () => openAdmin('quit') },
    ])
  );
}

function createTray() {
  try {
    tray = new Tray(resolveAppIconImage().resize({ width: 16, height: 16 }));
  } catch (e) {
    log.warn('tray failed', e);
    return;
  }
  tray.setToolTip('LibriSeek 图书查询终端');
  refreshTrayMenu();
  tray.on('click', () => showWindow());
}

function clearIdleInstallTimer() {
  if (idleInstallTimer) {
    clearTimeout(idleInstallTimer);
    idleInstallTimer = null;
  }
}

function canExecuteIdleAutoInstall() {
  if (!app.isPackaged || isDev || shotDir || quitting || dialogOpen || desktopUntil) return false;
  if (!config.get('autoCheckUpdate') || config.get('autoUpdateMode') !== 'silent') return false;
  if (!rendererIdle || rendererAdminOpen) return false;
  const st = updater.getState();
  return !!(st.status === 'downloaded' && updater.canAutoInstall(st.downloadedVersion));
}

function scheduleIdleAutoInstall(delayMs) {
  clearIdleInstallTimer();
  if (!canExecuteIdleAutoInstall()) return;
  idleInstallTimer = setTimeout(() => {
    idleInstallTimer = null;
    if (!canExecuteIdleAutoInstall()) return;
    const st = updater.getState();
    log.info('starting unattended silent auto-update to v' + st.downloadedVersion);
    try {
      updater.install(null, {
        silent: true,
        isAuto: true,
        beforeQuit: () => {
          quitting = true;
          watchdog.markCleanExit(config);
          if (win && !win.isDestroyed()) win.hide();
        },
      });
      setTimeout(() => app.quit(), 100);
    } catch (e) {
      log.warn('unattended silent auto-update failed', e.message);
    }
  }, delayMs == null ? 30000 : delayMs);
}

async function runAutoUpdateCycle(reason) {
  if (shotDir || quitting || !config.get('autoCheckUpdate')) return;
  updater.setMirror(config.get('updateMirror'));
  try {
    const info = await updater.check({ includePrerelease: !!config.get('updateIncludePrerelease') });
    if (!info || !info.hasUpdate) return;
    if (updater.isVersionSkipped(info.latestVersion)) {
      log.info(`auto update skipped version v${info.latestVersion} (${reason})`);
      return;
    }
    if (win && !win.isDestroyed()) {
      win.webContents.send('update:available', updater.getState());
    }
    const mode = config.get('autoUpdateMode') || 'silent';
    if ((mode === 'download' || mode === 'silent') && info.asset && !updater.getState().busy) {
      log.info(`auto downloading update v${info.latestVersion} (${reason}, mode=${mode})`);
      await updater.download(info, (ev) => {
        if (win && !win.isDestroyed()) win.webContents.send('update:progress', ev);
      });
      if (mode === 'silent') {
        scheduleIdleAutoInstall(30000);
      }
    }
  } catch (e) {
    log.warn(`auto update cycle (${reason}) failed`, e.message);
  }
}

function configureUpdateSchedule(runStartupCheck) {
  clearTimeout(updateInitTimer);
  clearInterval(updateIntervalTimer);
  updateInitTimer = null;
  updateIntervalTimer = null;
  updater.setMirror(config.get('updateMirror'));
  if (shotDir || !config.get('autoCheckUpdate')) {
    clearIdleInstallTimer();
    return;
  }
  const hours = Math.max(1, Math.min(168, Number(config.get('updateCheckIntervalHours')) || 6));
  const intervalMs = hours * 3600 * 1000;
  if (runStartupCheck) {
    updateInitTimer = setTimeout(() => {
      updateInitTimer = null;
      runAutoUpdateCycle('startup');
    }, 15000);
  }
  updateIntervalTimer = setInterval(() => {
    runAutoUpdateCycle('interval');
  }, intervalMs);
  scheduleIdleAutoInstall(30000);
}

function maybeResumeUpdateCheck() {
  if (shotDir || !config.get('autoCheckUpdate')) return;
  const st = updater.getState();
  const elapsed = Date.now() - (st.checkedAt || 0);
  if (elapsed >= 3600 * 1000) {
    setTimeout(() => runAutoUpdateCycle('resume'), 10000);
  }
}

function sendAttract() {
  showWindow();
  if (win && !win.isDestroyed()) win.webContents.send('ui:attract');
}

function openAdmin(action) {
  desktopUntil = 0;
  showWindow();
  if (win && !win.isDestroyed()) win.webContents.send('admin:open', action || null);
}

function showWindow() {
  if (!win || win.isDestroyed()) return;
  desktopUntil = 0;
  if (win.isMinimized()) win.restore();
  win.show();
  applyTopmost();
  win.moveTop();
  win.focus();
}

function applyTopmost() {
  if (!win || win.isDestroyed()) return;
  if (isDev || shotDir || desktopUntil || dialogOpen) return;
  const fsOn = !!config.get('fullscreen');
  const topOn = !!config.get('alwaysOnTop');
  applyingLock = true;
  try {
    win.setMenuBarVisibility(false);
    if (fsOn) {
      if (!win.isVisible()) win.show();
      const bounds = screen.getPrimaryDisplay().bounds;
      const cur = win.getBounds();
      const boundsMismatch =
        cur.x !== bounds.x || cur.y !== bounds.y || cur.width !== bounds.width || cur.height !== bounds.height;
      // Keep skipTaskbar=false so Windows Shell recognizes the fullscreen window and hides the taskbar behind it
      win.setSkipTaskbar(false);
      if (!win.isFullScreen() || !win.isKiosk() || boundsMismatch) {
        // Temporarily allow resize so Windows lets Electron enter true borderless fullscreen covering the taskbar
        win.setResizable(true);
        win.setFullScreenable(true);
        if (!win.isFullScreen()) win.setFullScreen(true);
        if (!win.isKiosk()) win.setKiosk(true);
        win.setBounds(bounds);
      }
      win.setMovable(false);
      win.setMinimizable(false);
      win.setMaximizable(false);
      win.setResizable(false);
      win.setAlwaysOnTop(true, 'screen-saver', 1);
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      win.moveTop();
    } else {
      win.setResizable(true);
      win.setMovable(true);
      win.setMinimizable(true);
      win.setMaximizable(true);
      win.setSkipTaskbar(false);
      if (win.isKiosk()) win.setKiosk(false);
      if (win.isFullScreen()) win.setFullScreen(false);
      win.setAlwaysOnTop(topOn, 'screen-saver', 1);
      if (topOn) win.moveTop();
    }
  } finally {
    applyingLock = false;
  }
}

function guard() {
  if (!win || win.isDestroyed() || quitting || shotDir || isDev || dialogOpen) return;
  if (desktopUntil && Date.now() < desktopUntil) return;
  if (desktopUntil) {
    log.info('desktop timeout, restoring');
    desktopUntil = 0;
    showWindow();
    return;
  }
  const fsOn = !!config.get('fullscreen');
  const topOn = !!config.get('alwaysOnTop');
  let boundsMismatch = false;
  if (fsOn) {
    const cur = win.getBounds();
    const d = screen.getPrimaryDisplay().bounds;
    boundsMismatch = cur.x !== d.x || cur.y !== d.y || cur.width !== d.width || cur.height !== d.height;
  }
  const needFs = fsOn && (!win.isKiosk() || !win.isFullScreen() || !win.isAlwaysOnTop() || boundsMismatch);
  const needShow = (topOn || fsOn) && (!win.isVisible() || win.isMinimized() || !win.isFocused());
  if (needShow) showWindow();
  else if (needFs) applyTopmost();
  else if (fsOn || topOn) {
    // Re-assert Windows screen-saver Z-order so taskbar or popped-up windows never stay above the kiosk
    win.setAlwaysOnTop(true, 'screen-saver', 1);
    win.moveTop();
  }
}

function applySystemSettings() {
  if (app.isPackaged && !shotDir) {
    try {
      app.setLoginItemSettings({ openAtLogin: !!config.get('autoStart'), path: process.execPath, args: [] });
    } catch (e) {
      log.warn('login item failed', e);
    }
  }
  if (config.get('preventSleep') && !shotDir) {
    if (sleepBlocker == null || !powerSaveBlocker.isStarted(sleepBlocker)) {
      sleepBlocker = powerSaveBlocker.start('prevent-display-sleep');
    }
  } else if (sleepBlocker != null && powerSaveBlocker.isStarted(sleepBlocker)) {
    powerSaveBlocker.stop(sleepBlocker);
    sleepBlocker = null;
  }
  if (!shotDir && !isDev) {
    if (config.get('watchdog')) watchdog.start(config, log);
    else watchdog.stop();
  }
  applyTopmost();
}

app.on('child-process-gone', (_e, d) => {
  log.warn('child process gone', d.type, d.reason);
  if (d.type === 'GPU' && d.reason !== 'clean-exit' && ++gpuCrashes >= 3 && !config.get('disableGpu')) {
    log.warn('GPU unstable, switching to software rendering');
    config.update({ disableGpu: true });
    relaunch();
  }
});

function quit() {
  quitting = true;
  watchdog.markCleanExit(config);
  app.quit();
}

function relaunch() {
  quitting = true;
  watchdog.markCleanExit(config);
  app.relaunch();
  app.exit(0);
}

app.on('window-all-closed', () => {
  if (quitting) app.quit();
});

// ---------- IPC ----------
function safe(handler) {
  return async (_e, ...a) => {
    try {
      return { ok: true, data: await handler(...a) };
    } catch (e) {
      log.warn('ipc error', e.kind || '', e.message);
      return { ok: false, kind: e.kind || 'server', message: e.message };
    }
  };
}

function requireAdmin(token) {
  if (!adminToken || token !== adminToken) throw Object.assign(new Error('需要管理员验证'), { kind: 'auth' });
}

ipcMain.handle('config:get', safe(() => config.publicView()));
ipcMain.handle('opac:query', safe((params) => opac.query(params)));
ipcMain.handle(
  'opac:smartSearch',
  safe(async (params) => {
    const p = Object.assign({}, params);
    const shouldTrack = !!p._track;
    delete p._track;
    const t0 = Date.now();
    const res = await searchEngine.search(p);
    if (shouldTrack && (p.q || p.classCode)) {
      try {
        analytics.recordSearch({
          query: p.q || '',
          scope: p.scope || 'all',
          docType: p.docType || '',
          classCode: p.classCode || '',
          total: (res && res.paging && res.paging.total) || 0,
          durationMs: Date.now() - t0,
        });
      } catch (e) {
        log.warn('recordSearch failed', e.message);
      }
    }
    return res;
  })
);
ipcMain.handle('opac:suggest', safe((q, history) => suggest(q, history)));
ipcMain.handle('opac:holdings', safe((book) => opac.holdings(book)));
ipcMain.handle('stats:trackView', (_e, payload) => {
  try {
    analytics.recordBookView(payload);
  } catch (e) {
    log.warn('recordBookView failed', e.message);
  }
  return true;
});
ipcMain.handle('ai:meta', safe(() => aiLibrarian.getMeta()));
ipcMain.handle(
  'ai:ask',
  safe(async (payload) => {
    const p = payload || {};
    const t0 = Date.now();
    const msgs = Array.isArray(p.messages) ? p.messages : [];
    const lastUser = [...msgs].reverse().find((m) => m && m.role === 'user');
    const userText = lastUser ? String(lastUser.content || '').trim() : '';
    const sessionId = p.sessionId || `sess_${t0}`;
    const requestId = p.requestId || `ai_${t0}`;
    const liveTrace = [];
    let partialReply = '';
    const onProgress = (ev) => {
      if (ev && ev.type === 'trace' && ev.step) {
        const idx = liveTrace.findIndex((s) => s.id === ev.step.id);
        if (idx >= 0) liveTrace[idx] = ev.step;
        else liveTrace.push(ev.step);
      } else if (ev && ev.type === 'delta' && typeof ev.text === 'string') {
        partialReply = ev.text;
      }
      if (win && !win.isDestroyed()) win.webContents.send('ai:progress', ev);
    };
    try {
      const res = await aiLibrarian.ask(p, onProgress);
      const durationMs = Date.now() - t0;
      const usedLlm = !!(res && res.engineUsed && String(res.engineUsed).startsWith('llm'));
      if (userText) {
        try {
          if (res && res.canceled) {
            analytics.recordAiTurn({
              sessionId,
              requestId,
              userText,
              reply: partialReply,
              books: [],
              trace: liveTrace,
              engineUsed: 'canceled',
              model: config.get('aiApiBase') ? config.get('aiModel') : '',
              durationMs,
              status: 'canceled',
            });
          } else {
            analytics.recordAiTurn({
              sessionId,
              requestId,
              userText,
              reply: (res && res.reply) || '',
              books: (res && res.books) || [],
              followUps: (res && res.followUps) || [],
              trace: (res && res.trace) || liveTrace,
              engineUsed: (res && res.engineUsed) || 'semantic_opac',
              model: usedLlm ? config.get('aiModel') || '' : '',
              durationMs,
              status: 'ok',
            });
          }
        } catch (recErr) {
          log.warn('recordAiTurn failed', recErr.message);
        }
      }
      return res;
    } catch (err) {
      if (userText) {
        try {
          analytics.recordAiTurn({
            sessionId,
            requestId,
            userText,
            reply: partialReply,
            books: [],
            trace: liveTrace,
            engineUsed: 'error',
            model: config.get('aiApiBase') ? config.get('aiModel') || '' : '',
            durationMs: Date.now() - t0,
            status: 'error',
            errorMessage: err && err.message ? err.message : String(err),
          });
        } catch (recErr) {
          log.warn('recordAiTurn error failed', recErr.message);
        }
      }
      throw err;
    }
  })
);
ipcMain.handle('ai:cancel', safe((requestId) => aiLibrarian.cancel(requestId)));
ipcMain.handle('log', (_e, level, msg) => log[level === 'error' ? 'error' : 'info']('[renderer]', msg));

ipcMain.handle(
  'admin:login',
  safe((password) => {
    if (!config.checkAdmin(password)) throw Object.assign(new Error('密码错误'), { kind: 'auth' });
    adminToken = crypto.randomBytes(16).toString('hex');
    return adminToken;
  })
);
ipcMain.handle('admin:logout', () => {
  adminToken = null;
});
ipcMain.handle(
  'admin:save',
  safe((token, patch) => {
    requireAdmin(token);
    const next = Object.assign({}, patch);
    if (next.apiPassword === '') delete next.apiPassword;
    if (next.apiClientSecret === '') delete next.apiClientSecret;
    if (next.aiApiKey === '') delete next.aiApiKey;
    if (next.aiWebSearchApiKey === '') delete next.aiWebSearchApiKey;
    if (next.clearAiApiKey) {
      next.aiApiKey = '';
      delete next.clearAiApiKey;
    }
    if (next.clearAiWebSearchApiKey) {
      next.aiWebSearchApiKey = '';
      delete next.clearAiWebSearchApiKey;
    }
    const prevBase = config.get('apiBase');
    const prevUser = config.get('apiUser');
    const prevPwd = config.get('apiPassword');
    const prevClientId = config.get('apiClientId');
    const prevClientSecret = config.get('apiClientSecret');
    const prevAutoCheck = !!config.get('autoCheckUpdate');
    config.update(next);
    if (
      config.get('apiBase') !== prevBase ||
      config.get('apiUser') !== prevUser ||
      config.get('apiPassword') !== prevPwd ||
      config.get('apiClientId') !== prevClientId ||
      config.get('apiClientSecret') !== prevClientSecret
    ) {
      opac.clearCache();
      searchEngine.clearCache();
    }
    applySystemSettings();
    configureUpdateSchedule(!prevAutoCheck && !!config.get('autoCheckUpdate'));
    return config.publicView();
  })
);
ipcMain.handle(
  'admin:password',
  safe((token, next) => {
    requireAdmin(token);
    if (!next || String(next).length < 4) throw new Error('新密码至少 4 位');
    config.setAdmin(next);
    return true;
  })
);
ipcMain.handle(
  'admin:testApi',
  safe((token, patch) => {
    requireAdmin(token);
    const apiBase = String((patch && patch.apiBase) || config.get('apiBase')).trim();
    if (!/^https?:\/\/[^/\s]+/i.test(apiBase)) throw new Error('服务器地址无效');
    const tmp = new OpacClient(() => ({
      apiBase,
      apiUser: (patch && patch.apiUser) || config.get('apiUser'),
      apiPassword: patch && patch.apiPassword ? patch.apiPassword : config.get('apiPassword'),
      apiClientId: (patch && patch.apiClientId) || config.get('apiClientId'),
      apiClientSecret: patch && patch.apiClientSecret ? patch.apiClientSecret : config.get('apiClientSecret'),
    }));
    return tmp.test();
  })
);
ipcMain.handle(
  'admin:testAi',
  safe((token, patch) => {
    requireAdmin(token);
    const p = patch || {};
    const aiApiBase = String(p.aiApiBase != null ? p.aiApiBase : config.get('aiApiBase')).trim();
    if (aiApiBase && !/^https?:\/\/[^/\s]+/i.test(aiApiBase)) throw new Error('AI 接口地址需以 http:// 或 https:// 开头');
    return aiLibrarian.testConnection({
      aiApiBase,
      aiApiKey: p.aiApiKey ? p.aiApiKey : config.get('aiApiKey'),
      aiModel: p.aiModel || config.get('aiModel'),
    });
  })
);
ipcMain.handle(
  'admin:testWebSearch',
  safe((token, patch) => {
    requireAdmin(token);
    const p = patch || {};
    const aiWebSearchApiBase = String(
      p.aiWebSearchApiBase != null ? p.aiWebSearchApiBase : config.get('aiWebSearchApiBase')
    ).trim();
    if (aiWebSearchApiBase && !/^https?:\/\/[^/\s]+/i.test(aiWebSearchApiBase)) {
      throw new Error('联网搜索接口地址需以 http:// 或 https:// 开头');
    }
    return aiLibrarian.testWebSearch({
      aiWebSearchProvider: p.aiWebSearchProvider || config.get('aiWebSearchProvider'),
      aiWebSearchApiBase,
      aiWebSearchApiKey: p.aiWebSearchApiKey ? p.aiWebSearchApiKey : config.get('aiWebSearchApiKey'),
      aiApiBase: p.aiApiBase != null ? p.aiApiBase : config.get('aiApiBase'),
      aiApiKey: p.aiApiKey ? p.aiApiKey : config.get('aiApiKey'),
    });
  })
);
async function withSystemDialog(fn) {
  dialogOpen = true;
  clearTimeout(enforceTimer);
  if (win && !win.isDestroyed()) win.setAlwaysOnTop(false);
  try {
    return await fn();
  } finally {
    dialogOpen = false;
    if (win && !win.isDestroyed()) {
      if (config.get('fullscreen') || config.get('alwaysOnTop')) showWindow();
      else applyTopmost();
    }
  }
}

ipcMain.handle(
  'admin:addSlides',
  safe(async (token) => {
    requireAdmin(token);
    const r = await withSystemDialog(() =>
      dialog.showOpenDialog(win, {
        title: '选择轮播图片',
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: '图片', extensions: ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif'] }],
      })
    );
    if (!r || r.canceled) return config.get('slides');
    const slides = config.get('slides').slice();
    for (const src of r.filePaths) {
      const ext = path.extname(src).toLowerCase();
      if (!['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif'].includes(ext)) continue;
      const name = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}${ext}`;
      fs.copyFileSync(src, path.join(config.slidesDir, name));
      slides.push(name);
    }
    config.update({ slides });
    return config.get('slides');
  })
);
ipcMain.handle(
  'admin:setIcon',
  safe(async (token) => {
    requireAdmin(token);
    const r = await withSystemDialog(() =>
      dialog.showOpenDialog(win, {
        title: '选择图书馆 / 应用图标',
        properties: ['openFile'],
        filters: [{ name: '图标与图片', extensions: ['png', 'svg', 'ico', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'] }],
      })
    );
    if (!r || r.canceled || !r.filePaths || !r.filePaths.length) {
      return { canceled: true, config: config.publicView() };
    }
    const src = r.filePaths[0];
    const ext = path.extname(src).toLowerCase();
    if (!['.png', '.svg', '.ico', '.jpg', '.jpeg', '.webp', '.bmp', '.gif'].includes(ext)) {
      throw new Error('不支持的图标格式，请选择 PNG、SVG、ICO、JPG 或 WebP 图片');
    }
    const prev = config.get('customIcon');
    const name = `icon-${Date.now()}-${Math.random().toString(36).slice(2, 6)}${ext}`;
    fs.copyFileSync(src, path.join(config.iconsDir, name));
    config.update({ customIcon: name });
    if (prev && prev !== name) {
      fs.rmSync(path.join(config.iconsDir, path.basename(prev)), { force: true });
    }
    applyAppIcon();
    return { canceled: false, config: config.publicView() };
  })
);
ipcMain.handle(
  'admin:resetIcon',
  safe((token) => {
    requireAdmin(token);
    const prev = config.get('customIcon');
    config.update({ customIcon: '' });
    if (prev) {
      fs.rmSync(path.join(config.iconsDir, path.basename(prev)), { force: true });
    }
    applyAppIcon();
    return config.publicView();
  })
);
ipcMain.handle(
  'admin:setSlides',
  safe((token, slides) => {
    requireAdmin(token);
    const clean = Array.isArray(slides) ? slides.map((s) => path.basename(String(s || ''))).filter(Boolean) : [];
    const keep = new Set(clean);
    for (const old of config.get('slides')) {
      if (!keep.has(old)) fs.rmSync(path.join(config.slidesDir, path.basename(old)), { force: true });
    }
    config.update({ slides: clean });
    return config.get('slides');
  })
);
ipcMain.handle(
  'admin:action',
  safe((token, action, minutes) => {
    requireAdmin(token);
    log.info('admin action', action);
    if (action === 'quit') setTimeout(quit, 200);
    else if (action === 'restart') setTimeout(relaunch, 200);
    else if (action === 'clearCache') {
      opac.clearCache();
      searchEngine.clearCache();
      aiLibrarian.clearCache();
      return true;
    } else if (action === 'desktop') {
      desktopUntil = Date.now() + (Math.min(60, Math.max(1, Number(minutes) || 10))) * 60000;
      clearTimeout(enforceTimer);
      win.setAlwaysOnTop(false);
      win.setResizable(true);
      win.setKiosk(false);
      win.setFullScreen(false);
      win.setSkipTaskbar(false);
      win.setMinimizable(true);
      win.minimize();
    } else if (action === 'openLogs') {
      shell.openPath(path.join(userData, 'logs'));
    }
    return true;
  })
);
ipcMain.handle(
  'admin:statsGet',
  safe((token, opts) => {
    requireAdmin(token);
    return analytics.getStats(opts || {});
  })
);
ipcMain.handle(
  'admin:statsClear',
  safe((token) => {
    requireAdmin(token);
    log.info('admin action clearStats');
    return analytics.clearStatsEvents();
  })
);
ipcMain.handle(
  'admin:statsExport',
  safe(async (token, range) => {
    requireAdmin(token);
    const today = new Date();
    const stamp = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`;
    const r = await withSystemDialog(() =>
      dialog.showSaveDialog(win, {
        title: '导出统计报表',
        defaultPath: path.join(app.getPath('desktop'), `LibriSeek-统计报表-${stamp}.csv`),
        filters: [{ name: 'CSV 表格', extensions: ['csv'] }],
      })
    );
    if (!r || r.canceled || !r.filePath) return { canceled: true };
    fs.writeFileSync(r.filePath, analytics.exportStatsCsv(range || '7d'), 'utf8');
    return { canceled: false, filePath: r.filePath };
  })
);
ipcMain.handle(
  'admin:auditList',
  safe((token, opts) => {
    requireAdmin(token);
    return analytics.listAiSessions(opts || {});
  })
);
ipcMain.handle(
  'admin:auditGet',
  safe((token, sessionId) => {
    requireAdmin(token);
    return analytics.getAiSession(sessionId);
  })
);
ipcMain.handle(
  'admin:auditReview',
  safe((token, sessionId, patch) => {
    requireAdmin(token);
    return analytics.reviewAiSession(sessionId, patch || {});
  })
);
ipcMain.handle(
  'admin:auditDelete',
  safe((token, sessionId) => {
    requireAdmin(token);
    return analytics.deleteAiSession(sessionId);
  })
);
ipcMain.handle(
  'admin:auditClear',
  safe((token, opts) => {
    requireAdmin(token);
    log.info('admin action clearAudit');
    return analytics.clearAiSessions(opts || {});
  })
);
ipcMain.handle(
  'admin:auditExport',
  safe(async (token, filters) => {
    requireAdmin(token);
    const today = new Date();
    const stamp = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`;
    const r = await withSystemDialog(() =>
      dialog.showSaveDialog(win, {
        title: '导出 AI 对话记录',
        defaultPath: path.join(app.getPath('desktop'), `LibriSeek-AI对话记录-${stamp}.csv`),
        filters: [{ name: 'CSV 表格', extensions: ['csv'] }],
      })
    );
    if (!r || r.canceled || !r.filePath) return { canceled: true };
    fs.writeFileSync(r.filePath, analytics.exportAuditCsv(filters || {}), 'utf8');
    return { canceled: false, filePath: r.filePath };
  })
);
ipcMain.handle('update:state', safe(() => updater.getState()));
ipcMain.handle(
  'update:check',
  safe(async (token, opts) => {
    requireAdmin(token);
    updater.setMirror(config.get('updateMirror'));
    const p = Object.assign({ includePrerelease: !!config.get('updateIncludePrerelease'), force: true }, opts || {});
    const info = await updater.check(p);
    return { info, state: updater.getState() };
  })
);
ipcMain.handle(
  'update:download',
  safe(async (token) => {
    requireAdmin(token);
    updater.setMirror(config.get('updateMirror'));
    const res = await updater.download(null, (ev) => {
      if (win && !win.isDestroyed()) win.webContents.send('update:progress', ev);
    });
    return { result: res, state: updater.getState() };
  })
);
ipcMain.handle(
  'update:install',
  safe((token, opts) => {
    requireAdmin(token);
    clearIdleInstallTimer();
    const p = opts || {};
    const res = updater.install(null, {
      silent: !!p.silent,
      isAuto: false,
      beforeQuit: () => {
        quitting = true;
        watchdog.markCleanExit(config);
        if (win && !win.isDestroyed()) win.hide();
      },
    });
    setTimeout(() => app.quit(), 100);
    return res;
  })
);
ipcMain.handle(
  'update:skipVersion',
  safe((token, version) => {
    requireAdmin(token);
    clearIdleInstallTimer();
    return updater.skipVersion(version || '');
  })
);
ipcMain.handle('update:setIdle', (_e, payload) => {
  const p = payload && typeof payload === 'object' ? payload : { idle: !!payload };
  if ('idle' in p) rendererIdle = !!p.idle;
  if ('adminOpen' in p) rendererAdminOpen = !!p.adminOpen;
  if (rendererIdle && !rendererAdminOpen) scheduleIdleAutoInstall(30000);
  else clearIdleInstallTimer();
  return true;
});
ipcMain.handle(
  'update:openRelease',
  safe(async (token, url) => {
    requireAdmin(token);
    const target = String(url || (updater.getState().latest && updater.getState().latest.releaseUrl) || `https://github.com/${updater.repo}/releases`);
    if (!/^https:\/\/github\.com\//i.test(target)) throw new Error('无效的发布页面地址');
    desktopUntil = Date.now() + 10 * 60000;
    clearTimeout(enforceTimer);
    if (win && !win.isDestroyed()) {
      win.setAlwaysOnTop(false);
      win.setResizable(true);
      if (win.isKiosk()) win.setKiosk(false);
      if (win.isFullScreen()) win.setFullScreen(false);
      win.setSkipTaskbar(false);
      win.setMinimizable(true);
    }
    await shell.openExternal(target);
    return true;
  })
);
ipcMain.handle('clipboard:readText', () => clipboard.readText() || '');
ipcMain.handle('clipboard:writeText', (_e, text) => {
  clipboard.writeText(String(text == null ? '' : text));
  return true;
});
ipcMain.handle('app:info', () => ({
  version: app.getVersion(),
  electron: process.versions.electron,
  arch: process.arch,
  dataDir: userData,
  packaged: app.isPackaged,
  isDev,
}));
