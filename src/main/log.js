'use strict';
const fs = require('fs');
const path = require('path');

const MAX_SIZE = 2 * 1024 * 1024;
let file = null;

function init(dir) {
  fs.mkdirSync(dir, { recursive: true });
  file = path.join(dir, 'app.log');
  try {
    if (fs.statSync(file).size > MAX_SIZE) fs.renameSync(file, file + '.1');
  } catch (_) {}
}

function write(level, args) {
  const msg = args
    .map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : JSON.stringify(a)))
    .join(' ');
  const line = `${new Date().toISOString()} [${level}] ${msg}\n`;
  if (level === 'ERROR') process.stderr.write(line);
  else process.stdout.write(line);
  if (file) {
    try {
      fs.appendFileSync(file, line);
    } catch (_) {}
  }
}

module.exports = {
  init,
  info: (...a) => write('INFO', a),
  warn: (...a) => write('WARN', a),
  error: (...a) => write('ERROR', a),
};
