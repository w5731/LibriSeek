'use strict';
// Zero-dependency GitHub Releases updater for Windows Electron builds (Node 16+ compatible).
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { URL } = require('url');

const DEFAULT_REPO = 'w5731/LibriSeek';
const DEFAULT_API_BASE = 'https://api.github.com';
const MAX_REDIRECTS = 5;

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

function normalizeAsset(a) {
  if (!a || !a.name) return null;
  const url = a.browser_download_url || a.downloadUrl || '';
  return {
    name: String(a.name),
    size: Number(a.size || 0),
    downloadUrl: String(url),
    digest: a.digest ? String(a.digest) : '',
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
  // Never pick an installer built exclusively for the wrong architecture.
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

function httpGetBuffer(rawUrl, { headers = {}, timeout = 15000, redirects = 0 } = {}) {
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
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          if (redirects >= MAX_REDIRECTS) {
            reject(new Error('更新请求重定向次数过多'));
            return;
          }
          const next = new URL(res.headers.location, url).toString();
          resolve(httpGetBuffer(next, { headers, timeout, redirects: redirects + 1 }));
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status, headers: res.headers, body: Buffer.concat(chunks) }));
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
        const hash = crypto.createHash('sha256');
        const out = fs.createWriteStream(destPath);
        let received = 0;
        let lastEmit = 0;
        let finished = false;

        const fail = (err) => {
          if (finished) return;
          finished = true;
          out.destroy();
          fs.rmSync(destPath, { force: true });
          reject(err);
        };

        res.on('data', (chunk) => {
          received += chunk.length;
          hash.update(chunk);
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
          resolve({ size: received, sha256: hash.digest('hex') });
        });
        res.pipe(out);
      }
    );
    req.on('timeout', () => req.destroy(new Error('下载连接超时')));
    req.on('error', (e) => {
      fs.rmSync(destPath, { force: true });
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
    this.currentVersion = String(opts.currentVersion || '0.0.0').trim();
    this.downloadDir = opts.downloadDir || '';
    this.arch = String(opts.arch || process.arch).toLowerCase();
    this.log = opts.log || { info: () => {}, warn: () => {}, error: () => {} };
    this._state = {
      status: 'idle', // idle | checking | available | upToDate | downloading | downloaded | error
      latest: null,
      downloadedPath: '',
      downloadedVersion: '',
      lastError: '',
      checkedAt: 0,
    };
    this._busy = false;
  }

  getState() {
    return Object.assign({}, this._state, {
      currentVersion: this.currentVersion,
      repo: this.repo,
      arch: this.arch,
      busy: this._busy,
    });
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

  async check({ includePrerelease = false } = {}) {
    this._state.status = 'checking';
    this._state.lastError = '';
    try {
      const endpoint = includePrerelease
        ? `${this.apiBase}/repos/${this.repo}/releases?per_page=10`
        : `${this.apiBase}/repos/${this.repo}/releases/latest`;
      const res = await httpGetBuffer(endpoint, { headers: this._headers() });
      if (res.status === 404) {
        const empty = {
          currentVersion: this.currentVersion,
          latestVersion: '',
          hasUpdate: false,
          noRelease: true,
          tagName: '',
          releaseName: '',
          publishedAt: '',
          releaseUrl: `https://github.com/${this.repo}/releases`,
          notes: '',
          asset: null,
          sha256Asset: null,
          checkedAt: Date.now(),
        };
        this._state.latest = empty;
        this._state.checkedAt = empty.checkedAt;
        this._state.status = 'upToDate';
        return empty;
      }
      if (res.status === 403 || res.status === 429) {
        throw new Error('GitHub 接口请求过于频繁，请稍后再试');
      }
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`检查更新失败（HTTP ${res.status}）`);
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
            releaseUrl: `https://github.com/${this.repo}/releases`,
            notes: '',
            asset: null,
            sha256Asset: null,
            checkedAt: Date.now(),
          };
          this._state.latest = empty;
          this._state.checkedAt = empty.checkedAt;
          this._state.status = 'upToDate';
          return empty;
        }
      }
      const tagName = String(data.tag_name || '');
      const latestVersion = tagName.replace(/^v/i, '');
      const hasUpdate = !!parseSemver(latestVersion) && compareSemver(latestVersion, this.currentVersion) > 0;
      const assets = Array.isArray(data.assets) ? data.assets : [];
      const asset = selectWindowsAsset(assets, this.arch);
      const rawSha = assets.find((a) => a && /^sha256sums(\.txt)?$/i.test(String(a.name || '')));
      const sha256Asset = rawSha ? normalizeAsset(rawSha) : null;
      const info = {
        currentVersion: this.currentVersion,
        latestVersion,
        hasUpdate,
        noRelease: false,
        tagName,
        releaseName: String(data.name || tagName || latestVersion),
        publishedAt: String(data.published_at || ''),
        releaseUrl: String(data.html_url || `https://github.com/${this.repo}/releases`),
        notes: String(data.body || ''),
        prerelease: !!data.prerelease,
        asset,
        sha256Asset,
        checkedAt: Date.now(),
      };
      this._state.latest = info;
      this._state.checkedAt = info.checkedAt;
      if (this._state.downloadedPath && this._state.downloadedVersion === latestVersion && fs.existsSync(this._state.downloadedPath)) {
        this._state.status = 'downloaded';
      } else {
        this._state.status = hasUpdate ? 'available' : 'upToDate';
      }
      return info;
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      this._state.status = 'error';
      this._state.lastError = msg;
      throw e;
    }
  }

  async _fetchExpectedSha256(info) {
    if (!info || !info.asset) return '';
    const direct = extractDigestSha256(info.asset.digest);
    if (direct) return direct;
    if (!info.sha256Asset || !info.sha256Asset.downloadUrl) return '';
    try {
      const res = await httpGetBuffer(info.sha256Asset.downloadUrl, {
        headers: this._headers({ Accept: 'application/octet-stream' }),
        timeout: 15000,
      });
      if (res.status >= 200 && res.status < 300) {
        const map = parseChecksums(res.body.toString('utf8'));
        return map[path.basename(info.asset.name)] || '';
      }
    } catch (e) {
      this.log.warn('fetch SHA256SUMS failed', e.message);
    }
    return '';
  }

  async download(releaseInfo, onProgress) {
    if (this._busy) throw new Error('正在下载更新，请稍候');
    const info = releaseInfo || this._state.latest;
    if (!info || !info.asset || !info.asset.downloadUrl) {
      throw new Error('当前版本未找到适用于此系统的 Windows 安装包');
    }
    if (!this.downloadDir) throw new Error('未配置更新下载目录');
    this._busy = true;
    this._state.status = 'downloading';
    this._state.lastError = '';
    const safeName = path.basename(info.asset.name);
    fs.mkdirSync(this.downloadDir, { recursive: true });
    const finalPath = path.join(this.downloadDir, safeName);
    const partPath = `${finalPath}.part`;
    try {
      const expectedSha = await this._fetchExpectedSha256(info);
      const { size, sha256 } = await httpDownloadFile(info.asset.downloadUrl, partPath, {
        headers: this._headers({ Accept: 'application/octet-stream' }),
        onProgress,
      });
      let verified = false;
      if (expectedSha) {
        if (sha256.toLowerCase() !== expectedSha.toLowerCase()) {
          fs.rmSync(partPath, { force: true });
          throw new Error('安装包 SHA256 校验失败，已取消更新');
        }
        verified = true;
      }
      fs.rmSync(finalPath, { force: true });
      fs.renameSync(partPath, finalPath);
      this._state.status = 'downloaded';
      this._state.downloadedPath = finalPath;
      this._state.downloadedVersion = info.latestVersion || '';
      if (onProgress) {
        onProgress({ phase: 'downloaded', received: size, total: size, percent: 100, verified, filePath: finalPath });
      }
      return { filePath: finalPath, size, sha256, verified, version: info.latestVersion || '' };
    } catch (e) {
      fs.rmSync(partPath, { force: true });
      this._state.status = 'error';
      this._state.lastError = e && e.message ? e.message : String(e);
      throw e;
    } finally {
      this._busy = false;
    }
  }

  install(filePath, { silent = false, beforeQuit } = {}) {
    const target = filePath || this._state.downloadedPath;
    if (!target || !fs.existsSync(target)) throw new Error('未找到已下载的安装包');
    if (!/\.exe$/i.test(target)) throw new Error('安装文件格式无效');
    if (typeof beforeQuit === 'function') beforeQuit();
    const args = silent ? ['/S', '--force-run'] : [];
    const child = spawn(target, args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
    return { launched: true, filePath: target };
  }
}

module.exports = {
  AppUpdater,
  DEFAULT_REPO,
  parseSemver,
  compareSemver,
  selectWindowsAsset,
  parseChecksums,
  extractDigestSha256,
  formatBytes,
  repoFromPackageJson,
  isSafeDownloadUrl,
};
