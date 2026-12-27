'use strict';
// Spawns a detached watchdog that relaunches the app if it is killed or crashes.
// A clean exit writes a marker file so the watchdog stands down.
const { app } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

let child = null;

function markerFile(config) {
  return path.join(config.dir, 'clean-exit');
}

function start(config, log) {
  if (child || !config.get('watchdog')) return;
  try {
    fs.rmSync(markerFile(config), { force: true });
    const passthrough = process.argv.filter((a) => a.startsWith('--data-dir='));
    const launch = (app.isPackaged ? [] : [app.getAppPath()]).concat(passthrough);
    // The script is unpacked from app.asar so plain Node mode can load it.
    const script = path.join(__dirname.replace('app.asar', 'app.asar.unpacked'), 'watchdog.js');
    child = spawn(
      process.execPath,
      [script, String(process.pid), markerFile(config), JSON.stringify(launch)],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }),
      }
    );
    child.unref();
    log.info('watchdog started', child.pid);
  } catch (e) {
    log.warn('watchdog failed', e);
  }
}

function stop() {
  if (!child) return;
  try {
    child.kill();
  } catch (_) {}
  child = null;
}

function markCleanExit(config) {
  try {
    fs.writeFileSync(markerFile(config), String(Date.now()));
  } catch (_) {}
  stop();
}

module.exports = { start, stop, markCleanExit };
