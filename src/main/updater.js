'use strict';
// Zero-dependency GitHub Releases auto-checker & auto-updater for Windows Electron builds (Node 16+ compatible).
// Supports:
// - Conditional ETag requests (avoids GitHub 60 req/hr unauthenticated rate limit)
// - Automatic fallback to GitHub web redirect + latest.yml when REST API is rate-limited (403/429)
// - SHA256 (release digest / SHA256SUMS.txt) and SHA512 (latest.yml) integrity verification
// - Optional HTTPS mirror fallback, download retries, stale installer cleanup, and persisted state
// - Safe unattended silent update on idle with anti-loop attempt guard
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { URL } = require('url');

const DEFAULT_REPO = 'w5731/LibriSeek';
const DEFAULT_API_BASE = 'https://api.github.com';
const DEFAULT_WEB_BASE = 'https://github.com';
const MAX_REDIRECTS = 6;
const MAX_AUTO_INSTALL_ATTEMPTS = 2;
const STATE_FILE = 'update-state.json';

function parseSemver(input) {
  const raw = String(input || '').trim().replace(/^v/i, '');
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(raw);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
    build: m[5] || '',
    raw,
  };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] !== pb[k]) return pa[k] > pb[k] ? 1 : -1;
  }
  const preA = pa.prerelease;
  const preB = pb.prerelease;
  if (!preA.length && !preB.length) return 0;
  if (!preA.length) return 1;
  if (!preB.length) return -1;
  const len = Math.max(preA.length, preB.length);
  for (let i = 0; i < len; i++) {
    if (i >= preA.length) return -1;
    if (i >= preB.length) return 1;
    const ia = preA[i];
    const ib = preB[i];
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia);
    const nb = /^\d+$/.test(ib);
    if (na && nb) return Number(ia) > Number(ib) ? 1 : -1;
    if (na !== nb) return na ? -1 : 1;
    return ia > ib ? 1 : -1;
  }
  return 0;
}

function isSafeDownloadUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || ''));
  } catch (_) {
    return false;
  }
  if (u.protocol === 'https:') return true;
  if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return true;
  return false;
}

function normalizeMirrorPrefix(mirror) {
  const raw = String(mirror || '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  if (!isSafeDownloadUrl(raw)) return '';
  return raw;
}

function applyMirrorUrl(rawUrl, mirrorPrefix) {
  const prefix = normalizeMirrorPrefix(mirrorPrefix);
  if (!prefix) return rawUrl;
  if (!/^https:\/\/github\.com\//i.test(rawUrl)) return rawUrl;
  return `${prefix}/${rawUrl}`;
}

function normalizeAsset(a) {
  if (!a || !a.name) return null;
  const url = a.browser_download_url || a.downloadUrl || '';
  return {
    name: String(a.name),
    size: Number(a.size || 0),
    downloadUrl: String(url),
    digest: a.digest ? String(a.digest) : '',
    sha512: a.sha512 ? String(a.sha512) : '',
  };
}

function selectWindowsAsset(assets, arch) {
  const list = (Array.isArray(assets) ? assets : [])
    .map(normalizeAsset)
    .filter((a) => a && a.downloadUrl && /\.exe$/i.test(a.name) && !/blockmap/i.test(a.name));
  if (!list.length) return null;
  const targetArch = String(arch || process.arch).toLowerCase();
  const otherArch = targetArch === 'ia32' ? 'x64' : 'ia32';

  const score = (a) => {
    const n = a.name.toLowerCase();
    let s = 0;
    if (n.includes('setup')) s += 40;
    if (n.includes(`-${targetArch}.`) || n.includes(`_${targetArch}.`) || n.includes(`-${targetArch}-`)) s += 100;
    else if (n.includes(`-${otherArch}.`) || n.includes(`_${otherArch}.`) || n.includes(`-${otherArch}-`)) s -= 80;
    else s += 50; // universal dual-arch NSIS installer
    if (n.startsWith('libriseek')) s += 10;
    return s;
  };

  list.sort((x, y) => score(y) - score(x));
  const best = list[0];
  if (score(best) < 0) return null;
  return best;
}

function parseChecksums(text) {
  const map = Object.create(null);
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const m = /^\s*([a-fA-F0-9]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (!m) continue;
    map[path.basename(m[2].trim())] = m[1].toLowerCase();
  }
  return map;
}

// Parse electron-builder latest.yml (minimal zero-dep parser for version, files[].url/sha512/size, path, sha512)
function parseLatestYml(text) {
  const lines = String(text || '').split(/\r?\n/);
  const result = { version: '', path: '', sha512: '', releaseDate: '', files: [] };
  let inFiles = false;
  let cur = null;

  const stripQuotes = (s) => {
    const t = String(s || '').trim();
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
    return t;
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (/^files:\s*$/.test(line)) {
      inFiles = true;
      continue;
    }
    if (inFiles && /^\s+-\s+/.test(line)) {
      cur = {};
      result.files.push(cur);
      const rest = line.replace(/^\s+-\s+/, '');
      const m = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(rest);
      if (m) cur[m[1]] = stripQuotes(m[2]);
      continue;
    }
    if (inFiles && /^\s{4,}([A-Za-z0-9_]+):\s*(.*)$/.test(line) && cur) {
      const m = /^\s+([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
      if (m) cur[m[1]] = stripQuotes(m[2]);
      continue;
    }
    if (/^[A-Za-z0-9_]+:/.test(line)) {
      inFiles = false;
      cur = null;
      const m = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
      if (m) {
        const key = m[1];
        const val = stripQuotes(m[2]);
        if (key === 'version' || key === 'path' || key === 'sha512' || key === 'releaseDate') {
          result[key] = val;
        }
      }
    }
  }
  return result;
}

function extractDigestSha256(digest) {
  const m = /^sha256:([a-fA-F0-9]{64})$/i.exec(String(digest || '').trim());
  return m ? m[1].toLowerCase() : '';
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function httpGetBuffer(rawUrl, { headers = {}, timeout = 15000, redirects = 0, followRedirects = true } = {}) {
  return new Promise((resolve, reject) => {
    if (!isSafeDownloadUrl(rawUrl)) {
      reject(new Error('不安全的更新地址'));
      return;
    }
    const url = new URL(rawUrl);
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(
      url,
      { method: 'GET', headers, timeout },
      (res) => {
        const status = res.statusCode || 0;
        if (followRedirects && [301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          if (redirects >= MAX_REDIRECTS) {
            reject(new Error('更新请求重定向次数过多'));
            return;
          }
          const next = new URL(res.headers.location, url).toString();
          resolve(httpGetBuffer(next, { headers, timeout, redirects: redirects + 1, followRedirects }));
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status, headers: res.headers, body: Buffer.concat(chunks), finalUrl: rawUrl }));
        res.on('error', (e) => reject(e));
      }
    );
    req.on('timeout', () => req.destroy(new Error('连接超时')));
    req.on('error', (e) => reject(e));
    req.end();
  });
}

function httpDownloadFile(rawUrl, destPath, { headers = {}, timeout = 30000, onProgress, redirects = 0 } = {}) {
  return new Promise((resolve, reject) => {
    if (!isSafeDownloadUrl(rawUrl)) {
      reject(new Error('不安全的下载地址'));
      return;
    }
    const url = new URL(rawUrl);
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(
      url,
      { method: 'GET', headers, timeout },
      (res) => {
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          if (redirects >= MAX_REDIRECTS) {
            reject(new Error('下载重定向次数过多'));
            return;
          }
          const next = new URL(res.headers.location, url).toString();
          resolve(httpDownloadFile(next, destPath, { headers, timeout, onProgress, redirects: redirects + 1 }));
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`下载失败（HTTP ${status}）`));
          return;
        }
        const total = Number(res.headers['content-length'] || 0);
        const hash256 = crypto.createHash('sha256');
        const hash512 = crypto.createHash('sha512');
        const out = fs.createWriteStream(destPath);
        let received = 0;
        let lastEmit = 0;
        let finished = false;

        const fail = (err) => {
          if (finished) return;
          finished = true;
          out.destroy();
          try {
            fs.rmSync(destPath, { force: true });
          } catch (_) {}
          reject(err);
        };

        res.on('data', (chunk) => {
          received += chunk.length;
          hash256.update(chunk);
          hash512.update(chunk);
          if (onProgress) {
            const now = Date.now();
            if (now - lastEmit >= 120 || (total && received >= total)) {
              lastEmit = now;
              onProgress({
                phase: 'downloading',
                received,
                total,
                percent: total > 0 ? Math.min(100, Math.round((received / total) * 100)) : -1,
              });
            }
          }
        });
        res.on('error', fail);
        out.on('error', fail);
        out.on('finish', () => {
          if (finished) return;
          finished = true;
          resolve({
            size: received,
            sha256: hash256.digest('hex'),
            sha512: hash512.digest('base64'),
          });
        });
        res.pipe(out);
      }
    );
    req.on('timeout', () => req.destroy(new Error('下载连接超时')));
    req.on('error', (e) => {
      try {
        fs.rmSync(destPath, { force: true });
      } catch (_) {}
      reject(e);
    });
    req.end();
  });
}

function repoFromPackageJson(pkgPath) {
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const raw = (pkg.repository && (pkg.repository.url || pkg.repository)) || '';
    const m = /github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?\/?$/i.exec(String(raw));
    return m ? m[1] : DEFAULT_REPO;
  } catch (_) {
    return DEFAULT_REPO;
  }
}

class AppUpdater {
  constructor(opts = {}) {
    this.repo = String(opts.repo || DEFAULT_REPO).trim();
    this.apiBase = String(opts.apiBase || DEFAULT_API_BASE).replace(/\/+$/, '');
    this.webBase = String(opts.webBase || DEFAULT_WEB_BASE).replace(/\/+$/, '');
    this.mirror = normalizeMirrorPrefix(opts.mirror || '');
    this.currentVersion = String(opts.currentVersion || '0.0.0').trim();
    this.downloadDir = opts.downloadDir || '';
    this.arch = String(opts.arch || process.arch).toLowerCase();
    this.log = opts.log || { info: () => {}, warn: () => {}, error: () => {} };
    this.onStateChange = typeof opts.onStateChange === 'function' ? opts.onStateChange : null;

    this._state = {
      status: 'idle', // idle | checking | available | upToDate | downloading | downloaded | error
      latest: null,
      downloadedPath: '',
      downloadedVersion: '',
      downloadedVerified: false,
      skippedVersion: '',
      lastError: '',
      checkedAt: 0,
      etag: '',
      autoInstallAttempts: {},
      source: '',
    };
    this._busy = false;
    this._checking = false;
    this._loadPersistedState();
  }

  _stateFilePath() {
    return this.downloadDir ? path.join(this.downloadDir, STATE_FILE) : '';
  }

  _loadPersistedState() {
    const p = this._stateFilePath();
    if (!p || !fs.existsSync(p)) return;
    try {
      const saved = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (!saved || typeof saved !== 'object') return;
      if (saved.checkedAt) this._state.checkedAt = Number(saved.checkedAt) || 0;
      if (saved.etag) this._state.etag = String(saved.etag);
      if (saved.skippedVersion) this._state.skippedVersion = String(saved.skippedVersion);
      if (saved.autoInstallAttempts && typeof saved.autoInstallAttempts === 'object') {
        this._state.autoInstallAttempts = saved.autoInstallAttempts;
      }
      if (saved.downloadedVersion && saved.downloadedPath) {
        const cmp = compareSemver(saved.downloadedVersion, this.currentVersion);
        if (cmp > 0 && fs.existsSync(saved.downloadedPath)) {
          this._state.downloadedVersion = String(saved.downloadedVersion);
          this._state.downloadedPath = String(saved.downloadedPath);
          this._state.downloadedVerified = !!saved.downloadedVerified;
          this._state.status = 'downloaded';
        } else {
          // App has already been upgraded to >= downloadedVersion (or file removed); clean up stale installers.
          this._cleanupOldInstallers('');
          if (cmp <= 0) {
            delete this._state.autoInstallAttempts[saved.downloadedVersion];
          }
        }
      }
    } catch (e) {
      this.log.warn('load update-state failed', e.message);
    }
  }

  _savePersistedState() {
    const p = this._stateFilePath();
    if (!p) return;
    try {
      fs.mkdirSync(this.downloadDir, { recursive: true });
      const data = {
        checkedAt: this._state.checkedAt,
        etag: this._state.etag,
        downloadedVersion: this._state.downloadedVersion,
        downloadedPath: this._state.downloadedPath,
        downloadedVerified: this._state.downloadedVerified,
        skippedVersion: this._state.skippedVersion,
        autoInstallAttempts: this._state.autoInstallAttempts,
      };
      const tmp = `${p}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
      fs.renameSync(tmp, p);
    } catch (e) {
      this.log.warn('save update-state failed', e.message);
    }
  }

  _emitState() {
    if (this.onStateChange) {
      try {
        this.onStateChange(this.getState());
      } catch (_) {}
    }
  }

  setMirror(mirror) {
    this.mirror = normalizeMirrorPrefix(mirror || '');
  }

  getState() {
    return Object.assign({}, this._state, {
      currentVersion: this.currentVersion,
      repo: this.repo,
      arch: this.arch,
      mirror: this.mirror,
      busy: this._busy,
      checking: this._checking,
      readyToAutoInstall: this.canAutoInstall(this._state.downloadedVersion),
    });
  }

  skipVersion(version) {
    const clean = String(version || '').trim().replace(/^v/i, '');
    this._state.skippedVersion = clean;
    this._savePersistedState();
    this._emitState();
    return this.getState();
  }

  isVersionSkipped(version) {
    const v = String(version || '').trim().replace(/^v/i, '');
    return !!(v && this._state.skippedVersion && this._state.skippedVersion === v);
  }

  canAutoInstall(version) {
    const v = String(version || '').trim().replace(/^v/i, '');
    if (!v || !this._state.downloadedPath || !fs.existsSync(this._state.downloadedPath)) return false;
    if (this._state.downloadedVersion !== v) return false;
    if (compareSemver(v, this.currentVersion) <= 0) return false;
    if (this.isVersionSkipped(v)) return false;
    const attempts = Number((this._state.autoInstallAttempts && this._state.autoInstallAttempts[v]) || 0);
    return attempts < MAX_AUTO_INSTALL_ATTEMPTS;
  }

  _recordAutoInstallAttempt(version) {
    const v = String(version || '').trim().replace(/^v/i, '');
    if (!v) return;
    if (!this._state.autoInstallAttempts || typeof this._state.autoInstallAttempts !== 'object') {
      this._state.autoInstallAttempts = {};
    }
    this._state.autoInstallAttempts[v] = Number(this._state.autoInstallAttempts[v] || 0) + 1;
    this._savePersistedState();
  }

  _cleanupOldInstallers(keepPath) {
    if (!this.downloadDir || !fs.existsSync(this.downloadDir)) return;
    const keepName = keepPath ? path.basename(keepPath) : '';
    try {
      for (const name of fs.readdirSync(this.downloadDir)) {
        if (!name || name === STATE_FILE || name === keepName) continue;
        if (/\.(exe|part)$/i.test(name)) {
          fs.rmSync(path.join(this.downloadDir, name), { force: true });
        }
      }
    } catch (e) {
      this.log.warn('cleanup old installers failed', e.message);
    }
  }

  _headers(extra) {
    return Object.assign(
      {
        'User-Agent': `LibriSeek/${this.currentVersion}`,
        Accept: 'application/vnd.github+json',
      },
      extra || {}
    );
  }

  // Fallback check via GitHub Web redirect + latest.yml + SHA256SUMS.txt (zero GitHub REST API quota usage!)
  async _checkViaWebLatestYml() {
    const latestPageUrl = `${this.webBase}/${this.repo}/releases/latest`;
    let tagName = '';
    try {
      const res = await httpGetBuffer(latestPageUrl, {
        headers: this._headers({ Accept: 'text/html' }),
        timeout: 15000,
        followRedirects: false,
      });
      if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
        const m = /\/releases\/tag\/([^/?#]+)/i.exec(res.headers.location);
        if (m) tagName = decodeURIComponent(m[1]);
      }
    } catch (_) {}

    const fetchWithMirrorFallback = async (rawUrl, accept) => {
      const urls = [applyMirrorUrl(rawUrl, this.mirror)];
      if (urls[0] !== rawUrl) urls.push(rawUrl);
      for (const u of urls) {
        try {
          const r = await httpGetBuffer(u, { headers: this._headers({ Accept: accept }), timeout: 15000 });
          if (r.status >= 200 && r.status < 300) return r.body.toString('utf8');
        } catch (_) {}
      }
      return '';
    };

    const ymlUrl = tagName
      ? `${this.webBase}/${this.repo}/releases/download/${encodeURIComponent(tagName)}/latest.yml`
      : `${this.webBase}/${this.repo}/releases/latest/download/latest.yml`;
    const ymlText = await fetchWithMirrorFallback(ymlUrl, 'text/plain');
    const parsed = ymlText ? parseLatestYml(ymlText) : null;

    const latestVersion = String((parsed && parsed.version) || tagName.replace(/^v/i, '')).replace(/^v/i, '');
    if (!parseSemver(latestVersion)) return null;
    if (!tagName) tagName = `v${latestVersion}`;

    const dlBase = `${this.webBase}/${this.repo}/releases/download/${encodeURIComponent(tagName)}`;
    const assetMap = new Map();

    // Collect assets from latest.yml (with SHA512)
    if (parsed) {
      for (const f of parsed.files || []) {
        if (!f || !f.url) continue;
        const name = path.basename(f.url);
        assetMap.set(name, {
          name,
          size: Number(f.size || 0),
          downloadUrl: `${dlBase}/${encodeURIComponent(name)}`,
          digest: '',
          sha512: f.sha512 || '',
        });
      }
      if (!assetMap.size && parsed.path) {
        const name = path.basename(parsed.path);
        assetMap.set(name, {
          name,
          size: 0,
          downloadUrl: `${dlBase}/${encodeURIComponent(name)}`,
          digest: '',
          sha512: parsed.sha512 || '',
        });
      }
    }

    // Also inspect SHA256SUMS.txt (lists both x64 and ia32 installers + exact SHA256 digests!)
    const sumsUrl = `${dlBase}/SHA256SUMS.txt`;
    const sumsText = await fetchWithMirrorFallback(sumsUrl, 'text/plain');
    if (sumsText) {
      const sums = parseChecksums(sumsText);
      for (const [name, sha256] of Object.entries(sums)) {
        if (!/\.exe$/i.test(name)) continue;
        const existing = assetMap.get(name);
        if (existing) {
          existing.digest = `sha256:${sha256}`;
        } else {
          assetMap.set(name, {
            name,
            size: 0,
            downloadUrl: `${dlBase}/${encodeURIComponent(name)}`,
            digest: `sha256:${sha256}`,
            sha512: '',
          });
        }
      }
    }

    const asset = selectWindowsAsset(Array.from(assetMap.values()), this.arch);
    const hasUpdate = compareSemver(latestVersion, this.currentVersion) > 0;
    return {
      currentVersion: this.currentVersion,
      latestVersion,
      hasUpdate,
      noRelease: false,
      tagName,
      releaseName: `LibriSeek ${tagName}`,
      publishedAt: (parsed && parsed.releaseDate) || '',
      releaseUrl: `${this.webBase}/${this.repo}/releases/tag/${encodeURIComponent(tagName)}`,
      notes: '',
      prerelease: /-/.test(latestVersion),
      asset,
      sha256Asset: {
        name: 'SHA256SUMS.txt',
        size: 0,
        downloadUrl: sumsUrl,
        digest: '',
        sha512: '',
      },
      latestYmlAsset: null,
      checkedAt: Date.now(),
      source: parsed ? 'latest.yml' : sumsText ? 'sha256sums' : 'github-web',
    };
  }

  _finalizeCheckResult(info) {
    this._state.latest = info;
    this._state.checkedAt = info.checkedAt || Date.now();
    this._state.source = info.source || 'github-api';
    if (
      info.hasUpdate &&
      this._state.downloadedPath &&
      this._state.downloadedVersion === info.latestVersion &&
      fs.existsSync(this._state.downloadedPath)
    ) {
      this._state.status = 'downloaded';
    } else {
      this._state.status = info.hasUpdate ? 'available' : 'upToDate';
    }
    this._savePersistedState();
    this._emitState();
    return info;
  }

  async check({ includePrerelease = false, force = false } = {}) {
    if (this._checking) return this._state.latest;
    this._checking = true;
    const prevStatus = this._state.status;
    this._state.status = 'checking';
    this._state.lastError = '';
    this._emitState();

    try {
      const endpoint = includePrerelease
        ? `${this.apiBase}/repos/${this.repo}/releases?per_page=10`
        : `${this.apiBase}/repos/${this.repo}/releases/latest`;
      const extraHeaders = {};
      if (!force && !includePrerelease && this._state.etag && this._state.latest) {
        extraHeaders['If-None-Match'] = this._state.etag;
      }

      let res;
      try {
        res = await httpGetBuffer(endpoint, { headers: this._headers(extraHeaders) });
      } catch (netErr) {
        if (!includePrerelease) {
          const fallback = await this._checkViaWebLatestYml().catch(() => null);
          if (fallback) return this._finalizeCheckResult(fallback);
        }
        throw netErr;
      }

      if (res.status === 304 && this._state.latest) {
        const cached = Object.assign({}, this._state.latest, { checkedAt: Date.now() });
        cached.hasUpdate = !!parseSemver(cached.latestVersion) && compareSemver(cached.latestVersion, this.currentVersion) > 0;
        return this._finalizeCheckResult(cached);
      }

      if (res.status === 404) {
        const empty = {
          currentVersion: this.currentVersion,
          latestVersion: '',
          hasUpdate: false,
          noRelease: true,
          tagName: '',
          releaseName: '',
          publishedAt: '',
          releaseUrl: `${this.webBase}/${this.repo}/releases`,
          notes: '',
          asset: null,
          sha256Asset: null,
          latestYmlAsset: null,
          checkedAt: Date.now(),
          source: 'github-api',
        };
        return this._finalizeCheckResult(empty);
      }

      if (res.status === 403 || res.status === 429) {
        if (!includePrerelease) {
          const fallback = await this._checkViaWebLatestYml().catch(() => null);
          if (fallback) {
            this.log.info('GitHub REST API rate-limited; resolved release via web/latest.yml fallback');
            return this._finalizeCheckResult(fallback);
          }
        }
        throw new Error('GitHub 接口请求过于频繁，请稍后再试');
      }

      if (res.status < 200 || res.status >= 300) {
        throw new Error(`检查更新失败（HTTP ${res.status}）`);
      }

      if (res.headers && res.headers.etag && !includePrerelease) {
        this._state.etag = String(res.headers.etag);
      }

      let data = JSON.parse(res.body.toString('utf8'));
      if (Array.isArray(data)) {
        data = data.find((r) => r && !r.draft && (includePrerelease || !r.prerelease)) || null;
        if (!data) {
          const empty = {
            currentVersion: this.currentVersion,
            latestVersion: '',
            hasUpdate: false,
            noRelease: true,
            tagName: '',
            releaseName: '',
            publishedAt: '',
            releaseUrl: `${this.webBase}/${this.repo}/releases`,
            notes: '',
            asset: null,
            sha256Asset: null,
            latestYmlAsset: null,
            checkedAt: Date.now(),
            source: 'github-api',
          };
          return this._finalizeCheckResult(empty);
        }
      }

      const tagName = String(data.tag_name || '');
      const latestVersion = tagName.replace(/^v/i, '');
      const hasUpdate = !!parseSemver(latestVersion) && compareSemver(latestVersion, this.currentVersion) > 0;
      const assets = Array.isArray(data.assets) ? data.assets : [];
      const asset = selectWindowsAsset(assets, this.arch);
      const rawSha = assets.find((a) => a && /^sha256sums(\.txt)?$/i.test(String(a.name || '')));
      const sha256Asset = rawSha ? normalizeAsset(rawSha) : null;
      const rawYml = assets.find((a) => a && /^latest\.yml$/i.test(String(a.name || '')));
      const latestYmlAsset = rawYml ? normalizeAsset(rawYml) : null;

      const info = {
        currentVersion: this.currentVersion,
        latestVersion,
        hasUpdate,
        noRelease: false,
        tagName,
        releaseName: String(data.name || tagName || latestVersion),
        publishedAt: String(data.published_at || ''),
        releaseUrl: String(data.html_url || `${this.webBase}/${this.repo}/releases`),
        notes: String(data.body || ''),
        prerelease: !!data.prerelease,
        asset,
        sha256Asset,
        latestYmlAsset,
        checkedAt: Date.now(),
        source: 'github-api',
      };
      return this._finalizeCheckResult(info);
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      this._state.status = prevStatus === 'downloaded' ? 'downloaded' : 'error';
      this._state.lastError = msg;
      this._emitState();
      throw e;
    } finally {
      this._checking = false;
    }
  }

  async _fetchExpectedHashes(info) {
    const expected = { sha256: '', sha512: '' };
    if (!info || !info.asset) return expected;

    const direct256 = extractDigestSha256(info.asset.digest);
    if (direct256) expected.sha256 = direct256;
    if (info.asset.sha512) expected.sha512 = String(info.asset.sha512).trim();

    if (!expected.sha256 && info.sha256Asset && info.sha256Asset.downloadUrl) {
      const urls = [applyMirrorUrl(info.sha256Asset.downloadUrl, this.mirror)];
      if (urls[0] !== info.sha256Asset.downloadUrl) urls.push(info.sha256Asset.downloadUrl);
      for (const u of urls) {
        try {
          const res = await httpGetBuffer(u, {
            headers: this._headers({ Accept: 'application/octet-stream' }),
            timeout: 15000,
          });
          if (res.status >= 200 && res.status < 300) {
            const map = parseChecksums(res.body.toString('utf8'));
            const hit = map[path.basename(info.asset.name)];
            if (hit) {
              expected.sha256 = hit;
              break;
            }
          }
        } catch (e) {
          this.log.warn('fetch SHA256SUMS failed', e.message);
        }
      }
    }

    if (!expected.sha256 && !expected.sha512 && info.latestYmlAsset && info.latestYmlAsset.downloadUrl) {
      try {
        const res = await httpGetBuffer(applyMirrorUrl(info.latestYmlAsset.downloadUrl, this.mirror), {
          headers: this._headers({ Accept: 'text/plain' }),
          timeout: 15000,
        });
        if (res.status >= 200 && res.status < 300) {
          const parsed = parseLatestYml(res.body.toString('utf8'));
          const targetName = path.basename(info.asset.name);
          const matchFile = (parsed.files || []).find((f) => f && path.basename(f.url || '') === targetName);
          if (matchFile && matchFile.sha512) expected.sha512 = matchFile.sha512;
          else if (parsed.path && path.basename(parsed.path) === targetName && parsed.sha512) expected.sha512 = parsed.sha512;
        }
      } catch (e) {
        this.log.warn('fetch latest.yml failed', e.message);
      }
    }

    return expected;
  }

  async download(releaseInfo, onProgress) {
    if (this._busy) throw new Error('正在下载更新，请稍候');
    const info = releaseInfo || this._state.latest;
    if (!info || !info.asset || !info.asset.downloadUrl) {
      throw new Error('当前版本未找到适用于此系统的 Windows 安装包');
    }
    if (!this.downloadDir) throw new Error('未配置更新下载目录');

    const safeName = path.basename(info.asset.name);
    fs.mkdirSync(this.downloadDir, { recursive: true });
    const finalPath = path.join(this.downloadDir, safeName);

    // Reuse already downloaded installer for the same version if present on disk
    if (
      this._state.downloadedVersion === (info.latestVersion || '') &&
      this._state.downloadedPath === finalPath &&
      fs.existsSync(finalPath) &&
      fs.statSync(finalPath).size > 0
    ) {
      const size = fs.statSync(finalPath).size;
      if (onProgress) {
        onProgress({
          phase: 'downloaded',
          received: size,
          total: size,
          percent: 100,
          verified: this._state.downloadedVerified,
          filePath: finalPath,
        });
      }
      return {
        filePath: finalPath,
        size,
        sha256: '',
        verified: this._state.downloadedVerified,
        version: info.latestVersion || '',
        reused: true,
      };
    }

    this._busy = true;
    this._state.status = 'downloading';
    this._state.lastError = '';
    this._emitState();

    const partPath = `${finalPath}.part`;
    const candidateUrls = [];
    const mirrored = applyMirrorUrl(info.asset.downloadUrl, this.mirror);
    candidateUrls.push(mirrored);
    if (mirrored !== info.asset.downloadUrl) candidateUrls.push(info.asset.downloadUrl);

    try {
      const expected = await this._fetchExpectedHashes(info);
      let dlResult = null;
      let lastErr = null;

      for (let uIdx = 0; uIdx < candidateUrls.length && !dlResult; uIdx++) {
        const url = candidateUrls[uIdx];
        for (let attempt = 0; attempt < 2 && !dlResult; attempt++) {
          try {
            dlResult = await httpDownloadFile(url, partPath, {
              headers: this._headers({ Accept: 'application/octet-stream' }),
              onProgress,
            });
          } catch (err) {
            lastErr = err;
            this.log.warn(`download attempt ${attempt + 1} failed (${url})`, err.message);
          }
        }
      }
      if (!dlResult) throw lastErr || new Error('安装包下载失败');

      const { size, sha256, sha512 } = dlResult;
      let verified = false;
      let verifiedAlgo = '';
      if (expected.sha256) {
        if (sha256.toLowerCase() !== expected.sha256.toLowerCase()) {
          fs.rmSync(partPath, { force: true });
          throw new Error('安装包 SHA256 校验失败，已取消更新');
        }
        verified = true;
        verifiedAlgo = 'SHA256';
      } else if (expected.sha512) {
        if (sha512 !== expected.sha512) {
          fs.rmSync(partPath, { force: true });
          throw new Error('安装包 SHA512 校验失败，已取消更新');
        }
        verified = true;
        verifiedAlgo = 'SHA512';
      }

      fs.rmSync(finalPath, { force: true });
      fs.renameSync(partPath, finalPath);
      this._cleanupOldInstallers(finalPath);

      this._state.status = 'downloaded';
      this._state.downloadedPath = finalPath;
      this._state.downloadedVersion = info.latestVersion || '';
      this._state.downloadedVerified = verified;
      this._savePersistedState();
      this._emitState();

      if (onProgress) {
        onProgress({
          phase: 'downloaded',
          received: size,
          total: size,
          percent: 100,
          verified,
          verifiedAlgo,
          filePath: finalPath,
        });
      }
      return { filePath: finalPath, size, sha256, sha512, verified, verifiedAlgo, version: info.latestVersion || '' };
    } catch (e) {
      try {
        fs.rmSync(partPath, { force: true });
      } catch (_) {}
      this._state.status = 'error';
      this._state.lastError = e && e.message ? e.message : String(e);
      this._emitState();
      throw e;
    } finally {
      this._busy = false;
    }
  }

  install(filePath, { silent = false, isAuto = false, beforeQuit } = {}) {
    const target = filePath || this._state.downloadedPath;
    if (!target || !fs.existsSync(target)) throw new Error('未找到已下载的安装包');
    if (!/\.exe$/i.test(target)) throw new Error('安装文件格式无效');
    if (isAuto) {
      const ver = this._state.downloadedVersion;
      if (!this.canAutoInstall(ver)) throw new Error('当前版本暂不满足自动安装条件');
      this._recordAutoInstallAttempt(ver);
    }
    if (typeof beforeQuit === 'function') beforeQuit();
    const args = silent ? ['/S', '--force-run'] : [];
    const child = spawn(target, args, { detached: true, stdio: 'ignore', windowsHide: !!silent });
    child.unref();
    return { launched: true, silent: !!silent, filePath: target };
  }
}

module.exports = {
  AppUpdater,
  DEFAULT_REPO,
  parseSemver,
  compareSemver,
  selectWindowsAsset,
  parseChecksums,
  parseLatestYml,
  extractDigestSha256,
  formatBytes,
  repoFromPackageJson,
  isSafeDownloadUrl,
  normalizeMirrorPrefix,
  applyMirrorUrl,
};
