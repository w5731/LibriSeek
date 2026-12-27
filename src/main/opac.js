'use strict';
// Client for the Muse (妙思) OPAC OpenAPI. Runs in the main process.
const http = require('http');
const https = require('https');
const { URL } = require('url');
const log = require('./log');

const TOKEN_MARGIN_MS = 5 * 60 * 1000;
const MAX_CONCURRENT_HOLDINGS = 5;
const ALLOWED_FIELDS = new Set(['title', 'authors', 'standardNumber', 'classNumber', 'publisher', 'seriesTitle']);

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 4 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 4 });

class OpacError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind; // 'network' | 'auth' | 'server' | 'notfound'
  }
}

function request(base, pathname, { method = 'POST', headers = {}, body, timeout = 20000 }) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(pathname, base.endsWith('/') ? base : base + '/');
    } catch (_) {
      reject(new OpacError('network', '图书馆服务器地址无效'));
      return;
    }
    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : http;
    const data = body == null ? null : Buffer.from(body, 'utf8');
    const req = lib.request(
      url,
      {
        method,
        agent: isHttps ? httpsAgent : httpAgent,
        headers: Object.assign({}, headers, data ? { 'Content-Length': data.length } : {}),
        timeout,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', (e) => reject(new OpacError('network', e.message)));
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => reject(new OpacError('network', e.message)));
    if (data) req.write(data);
    req.end();
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function normalizeIsbn(val) {
  return String(val || '')
    .replace(/[\u3000\s\-–—]+/g, '')
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[ｘＸ]/g, 'X')
    .toUpperCase();
}

function parseIssueYear(volume) {
  const m = /(19|20)\d{2}/.exec(String(volume || ''));
  return m ? Number(m[0]) : 0;
}

class Semaphore {
  constructor(limit) {
    this.limit = limit;
    this.running = 0;
    this.queue = [];
  }
  run(fn) {
    return new Promise((resolve, reject) => {
      const exec = () => {
        this.running++;
        Promise.resolve()
          .then(fn)
          .then(resolve, reject)
          .finally(() => {
            this.running--;
            const next = this.queue.shift();
            if (next) next();
          });
      };
      if (this.running < this.limit) exec();
      else this.queue.push(exec);
    });
  }
}

class OpacClient {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.token = null;
    this.refreshToken = null;
    this.tokenExpires = 0;
    this.loginPromise = null;
    this.tokenKey = '';
    this.holdingSem = new Semaphore(MAX_CONCURRENT_HOLDINGS);
  }

  _cfg() {
    const c = this.getConfig();
    const key = `${c.apiBase}|${c.apiUser}|${c.apiPassword}|${c.apiClientId || ''}|${c.apiClientSecret || ''}`;
    if (key !== this.tokenKey) {
      this.token = null;
      this.refreshToken = null;
      this.tokenExpires = 0;
      this.tokenKey = key;
    }
    return c;
  }

  async _tokenRequest(params) {
    const c = this._cfg();
    const res = await request(c.apiBase, 'connect/token', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      timeout: 15000,
    });
    let json = null;
    try {
      json = JSON.parse(res.text);
    } catch (_) {}
    if (res.status !== 200 || !json || !json.access_token) {
      return { ok: false, status: res.status, text: res.text.slice(0, 200) };
    }
    this.token = json.access_token;
    this.refreshToken = json.refresh_token || null;
    this.tokenExpires = Date.now() + (Number(json.expires_in) || 3600) * 1000 - TOKEN_MARGIN_MS;
    log.info('token acquired, expires in', json.expires_in);
    return { ok: true };
  }

  async _acquireToken(preferRefresh) {
    const c = this._cfg();
    if (!c.apiBase) throw new OpacError('auth', '请先在管理设置中配置图书馆服务器地址');
    if (!c.apiUser || !c.apiPassword || !c.apiClientId || !c.apiClientSecret) {
      throw new OpacError('auth', '请先在管理设置中配置完整的图书馆接口账号、密码及 Client ID / Secret');
    }
    if (preferRefresh && this.refreshToken) {
      const rt = this.refreshToken;
      this.refreshToken = null;
      try {
        const refreshed = await this._tokenRequest({
          grant_type: 'refresh_token',
          client_id: c.apiClientId,
          client_secret: c.apiClientSecret,
          refresh_token: rt,
        });
        if (refreshed.ok) return this.token;
        log.warn('refresh failed, falling back to password grant', refreshed.status);
      } catch (e) {
        log.warn('refresh error, falling back to password grant', e.message);
      }
    }
    const r = await this._tokenRequest({
      client_id: c.apiClientId,
      client_secret: c.apiClientSecret,
      grant_type: 'password',
      scope: 'offline_access openid',
      username: c.apiUser,
      password: c.apiPassword,
    });
    if (!r.ok) {
      log.warn('login failed', r.status, r.text);
      throw new OpacError('auth', '图书馆接口账号认证失败');
    }
    return this.token;
  }

  async _getToken(force) {
    this._cfg();
    if (!force && this.token && Date.now() < this.tokenExpires) return this.token;
    if (!this.loginPromise) {
      const tryRefresh = !force && !!this.refreshToken;
      this.loginPromise = this._acquireToken(tryRefresh).finally(() => {
        this.loginPromise = null;
      });
    }
    return this.loginPromise;
  }

  async _call(pathname, payload, retriedAuth, retriedNet) {
    const token = await this._getToken(false);
    const c = this._cfg();
    let res;
    try {
      res = await request(c.apiBase, pathname, {
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(payload),
        timeout: 25000,
      });
    } catch (e) {
      if (!retriedNet && e.kind === 'network') {
        await sleep(350);
        return this._call(pathname, payload, retriedAuth, true);
      }
      throw e;
    }
    if (res.status === 401 && !retriedAuth) {
      this.token = null;
      return this._call(pathname, payload, true, retriedNet);
    }
    if (res.status !== 200) {
      log.warn('api status', pathname, res.status, res.text.slice(0, 200));
      throw new OpacError(res.status === 401 ? 'auth' : 'server', `图书馆服务器返回错误 (${res.status})`);
    }
    let json;
    try {
      json = JSON.parse(res.text);
    } catch (_) {
      throw new OpacError('server', '图书馆服务器返回了无法识别的数据');
    }
    if (json.code !== 0) {
      const msg = (json.errors && json.errors[0] && json.errors[0].message) || json.title || '';
      if (/未找到/.test(msg)) throw new OpacError('notfound', msg);
      throw new OpacError('server', msg || '查询失败');
    }
    return json.data;
  }

  // Multi-filter search supporting title, authors, standardNumber, classNumber,
  // publisher, seriesTitle, publishYearBegin, publishYearEnd, baseDocumentType, sort.
  async query(params) {
    const p = params || {};
    const safeSort = p.sort === 'asc' ? 'asc' : 'desc';
    const safePage = Math.max(1, parseInt(p.page, 10) || 1);
    const safeSize = Math.min(80, Math.max(1, parseInt(p.size, 10) || 20));
    const body = { page: safePage, size: safeSize, sort: safeSort };

    if (p.docType != null && p.docType !== '' && p.docType !== 0 && p.docType !== '0') {
      body.baseDocumentType = String(p.docType);
    }
    for (const f of ALLOWED_FIELDS) {
      if (p[f] != null && String(p[f]).trim() !== '') {
        body[f] = f === 'standardNumber' ? normalizeIsbn(p[f]) : String(p[f]).trim();
      }
    }
    if (p.publishYearBegin && /^\d{4}$/.test(String(p.publishYearBegin).trim())) {
      body.publishYearBegin = String(p.publishYearBegin).trim();
    }
    if (p.publishYearEnd && /^\d{4}$/.test(String(p.publishYearEnd).trim())) {
      body.publishYearEnd = String(p.publishYearEnd).trim();
    }
    try {
      const data = await this._call('openapi/opac', body);
      return {
        list: (data && data.opacList) || [],
        paging: (data && data.paging) || { total: 0, pageTotal: 0, page: safePage, size: safeSize },
      };
    } catch (e) {
      if (e.kind === 'notfound') return { list: [], paging: { total: 0, pageTotal: 0, page: safePage, size: safeSize } };
      throw e;
    }
  }

  clearCache() {
    this.token = null;
    this.refreshToken = null;
    this.tokenExpires = 0;
  }

  async holdings(book) {
    return this.holdingSem.run(() => this._fetchHoldings(book));
  }

  async _fetchHoldings(book) {
    const id = book.biblioId;
    const isSerial = book.baseDocumentType === 2;
    const sh = book.statsHolding || {};
    const ss = book.statsSerials || {};
    const items = [];
    const current = [];
    const tasks = [];
    if (!isSerial && sh.validTotal > 0) {
      tasks.push(
        this._call('openapi/opac/holdingList', { BiblioId: id }).then((d) => {
          for (const lib of (d && d.subLibraryList) || []) {
            const subLib = lib.subLibrary || '';
            for (const h of lib.holdingList || []) items.push(Object.assign({ _subLib: subLib }, h));
          }
        })
      );
    }
    if (isSerial && sh.validTotal > 0) {
      tasks.push(
        this._call('openapi/opac/serialsBindList', { BiblioId: id }).then((d) => {
          for (const lib of (d && d.subLibraryList) || []) {
            const subLib = lib.subLibrary || '';
            for (const y of lib.yearList || []) {
              const year = Number(y.publishYear) || 0;
              for (const h of y.holdingList || []) items.push(Object.assign({ _subLib: subLib, _year: year, _bound: true }, h));
            }
          }
        })
      );
    }
    if (isSerial && ss.validTotal > 0) {
      tasks.push(
        this._call('openapi/opac/serialsList', { BiblioId: id }).then((d) => {
          for (const lib of (d && d.subLibraryList) || []) {
            const subLib = lib.subLibrary || '';
            for (const y of lib.yearList || []) {
              const year = Number(y.issueYear) || 0;
              for (const s of y.serialsList || []) {
                for (const l of s.locationList || []) {
                  current.push({
                    subLibrary: subLib,
                    location: l.location,
                    year,
                    volume: s.volumeName,
                    callNumber: s.callNumber || '',
                    count: l.validTotal || 1,
                  });
                }
              }
            }
          }
        })
      );
    }
    if (!tasks.length) return [];

    const results = await Promise.allSettled(tasks);
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.length && failed.length === results.length) {
      const err = failed[0].reason;
      if (err && err.kind === 'notfound') return [];
      throw err;
    }

    const byLoc = new Map();
    const group = (name, subLibrary) => {
      const key = name || '未注明馆藏地';
      let g = byLoc.get(key);
      if (!g) {
        g = {
          location: key,
          subLibrary: subLibrary || '',
          shelves: [],
          total: 0,
          available: 0,
          onsite: 0,
          hasCurrent: false,
          hasBound: false,
          items: [],
        };
        byLoc.set(key, g);
      }
      return g;
    };

    for (const h of items) {
      const g = group(h.location, h._subLib);
      const shelf = h.shelfNumberName || h.shelfNumber || '';
      const ok = h.holdingState === '正常';
      const onsite = !ok && /不外借|阅览/.test(h.holdingState || '');
      g.total++;
      if (ok) g.available++;
      if (onsite) g.onsite++;
      if (h._bound) g.hasBound = true;
      if (shelf && g.shelves.indexOf(shelf) < 0) g.shelves.push(shelf);
      const volume = [h.volumeNumber, h.volumeTitle].filter(Boolean).join(' ');
      g.items.push({
        accession: h.accessionNumber || '',
        barCode: h.barCode || h.accessionNumber || '',
        shelf,
        state: h.holdingState || '',
        available: ok,
        onsite,
        volume,
        year: h._year || parseIssueYear(volume),
        callNumber: h.callNumber || '',
        price: h.fixedPrice || '',
        current: false,
      });
    }

    for (const s of current) {
      const g = group(s.location, s.subLibrary);
      g.total += s.count;
      g.onsite += s.count;
      g.hasCurrent = true;
      g.items.push({
        accession: '',
        barCode: '',
        shelf: '',
        state: '现刊',
        available: false,
        onsite: true,
        volume: s.volume || '',
        year: s.year || parseIssueYear(s.volume),
        callNumber: s.callNumber || '',
        price: '',
        current: true,
      });
    }

    for (const g of byLoc.values()) {
      if (isSerial) {
        g.items.sort((a, b) => (b.year || 0) - (a.year || 0) || String(b.volume).localeCompare(String(a.volume), 'zh-CN'));
      } else {
        g.items.sort((a, b) => {
          const score = (x) => (x.available ? 0 : x.onsite ? 1 : 2);
          return score(a) - score(b) || String(a.barCode).localeCompare(String(b.barCode));
        });
      }
    }

    return [...byLoc.values()].sort(
      (a, b) => b.available - a.available || b.onsite - a.onsite || b.total - a.total
    );
  }

  async test() {
    const t0 = Date.now();
    this.token = null;
    this.refreshToken = null;
    await this._getToken(true);
    const r = await this.query({ title: '', page: 1, size: 1 });
    return { total: r.paging.total, ms: Date.now() - t0 };
  }
}

module.exports = { OpacClient, OpacError };
