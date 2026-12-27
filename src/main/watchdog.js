'use strict';
// Runs with ELECTRON_RUN_AS_NODE. argv: parentPid markerFile launchArgsJson
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const parentPid = Number(process.argv[2]);
const marker = process.argv[3];
const launchArgs = JSON.parse(process.argv[4] || '[]');
const historyFile = path.join(path.dirname(marker), 'watchdog-restarts.json');

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function recentRestarts() {
  try {
    const list = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    return list.filter((t) => Date.now() - t < 10 * 60000);
  } catch (_) {
    return [];
  }
}

const timer = setInterval(() => {
  if (alive(parentPid)) return;
  clearInterval(timer);
  if (fs.existsSync(marker)) process.exit(0);
  const history = recentRestarts();
  // Back off after repeated crashes so a broken install does not loop forever.
  const delay = history.length >= 5 ? 60000 : 2000;
  history.push(Date.now());
  try {
    fs.writeFileSync(historyFile, JSON.stringify(history));
  } catch (_) {}
  setTimeout(() => {
    if (fs.existsSync(marker)) process.exit(0);
    const env = Object.assign({}, process.env);
    delete env.ELECTRON_RUN_AS_NODE;
    spawn(process.execPath, launchArgs, { detached: true, stdio: 'ignore', env }).unref();
    process.exit(0);
  }, delay);
}, 2000);
