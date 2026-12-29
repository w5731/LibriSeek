'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_ADMIN_PASSWORD = '123456';

const DEFAULTS = {
  apiBase: '',
  apiUser: '',
  apiPassword: '',
  apiClientId: '',
  apiClientSecret: '',
  libraryName: '福建师范大学附属中学图书馆',
  libraryMotto: '以天下为己任',
  idleSeconds: 90,
  slideSeconds: 8,
  slideTitle: '馆藏检索',
  slideSubtitle: '轻触屏幕查询书名、作者与索书号',
  useBuiltinSlides: true,
  clockOnAttract: true,
  slides: [], // file names inside <userData>/slides
  customIcon: '', // file name inside <userData>/icons
  locationGuide: '', // "馆藏地=说明" per line
  alwaysOnTop: true,
  fullscreen: true,
  autoStart: true,
  watchdog: true,
  preventSleep: true,
  disableGpu: false,
  autoCheckUpdate: true,
  autoUpdateMode: 'silent', // 'notify' | 'download' | 'silent'
  updateCheckIntervalHours: 6,
  updateIncludePrerelease: false,
  updateMirror: '',
  aiEnabled: true,
  aiApiBase: '',
  aiApiKey: '',
  aiModel: 'deepseek-chat',
  aiSystemPrompt: '',
  aiMaxToolRounds: 3,
  aiWebSearchEnabled: true,
  aiWebSearchProvider: 'auto',
  aiWebSearchApiBase: '',
  aiWebSearchApiKey: '',
  adminHash: null,
};

const BOOL_KEYS = ['useBuiltinSlides', 'clockOnAttract', 'alwaysOnTop', 'fullscreen', 'autoStart', 'watchdog', 'preventSleep', 'disableGpu', 'autoCheckUpdate', 'updateIncludePrerelease', 'aiEnabled', 'aiWebSearchEnabled'];
const STR_KEYS = ['apiBase', 'apiUser', 'apiPassword', 'apiClientId', 'apiClientSecret', 'libraryName', 'libraryMotto', 'slideTitle', 'slideSubtitle', 'customIcon', 'locationGuide', 'autoUpdateMode', 'updateMirror', 'aiApiBase', 'aiApiKey', 'aiModel', 'aiSystemPrompt', 'aiWebSearchProvider', 'aiWebSearchApiBase', 'aiWebSearchApiKey'];
const VALID_WEB_SEARCH_PROVIDERS = new Set(['auto', 'bing_rss', 'bocha', 'tavily', 'zhipu', 'serper', 'searxng']);
const VALID_AUTO_UPDATE_MODES = new Set(['notify', 'download', 'silent']);

class Config {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'config.json');
    this.slidesDir = path.join(dir, 'slides');
    this.iconsDir = path.join(dir, 'icons');
    fs.mkdirSync(this.slidesDir, { recursive: true });
    fs.mkdirSync(this.iconsDir, { recursive: true });
    this.data = Object.assign({}, DEFAULTS);
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (saved && typeof saved === 'object') Object.assign(this.data, saved);
    } catch (_) {}
    this._sanitize();
    if (!this.data.adminHash) this.data.adminHash = hashPassword(DEFAULT_ADMIN_PASSWORD);
    this.save();
  }

  _sanitize() {
    this.data.idleSeconds = clampInt(this.data.idleSeconds, 20, 3600, DEFAULTS.idleSeconds);
    this.data.slideSeconds = clampInt(this.data.slideSeconds, 3, 120, DEFAULTS.slideSeconds);
    this.data.updateCheckIntervalHours = clampInt(this.data.updateCheckIntervalHours, 1, 168, DEFAULTS.updateCheckIntervalHours);
    this.data.aiMaxToolRounds = clampInt(this.data.aiMaxToolRounds, 1, 10, DEFAULTS.aiMaxToolRounds);
    if (!Array.isArray(this.data.slides)) this.data.slides = [];
    this.data.slides = this.data.slides
      .map((s) => path.basename(String(s || '')))
      .filter((s) => s && fs.existsSync(path.join(this.slidesDir, s)));
    const iconName = path.basename(String(this.data.customIcon || ''));
    this.data.customIcon = iconName && fs.existsSync(path.join(this.iconsDir, iconName)) ? iconName : '';
    for (const k of BOOL_KEYS) this.data[k] = !!this.data[k];
    for (const k of STR_KEYS) if (typeof this.data[k] !== 'string') this.data[k] = DEFAULTS[k];
    if (!VALID_AUTO_UPDATE_MODES.has(this.data.autoUpdateMode)) this.data.autoUpdateMode = DEFAULTS.autoUpdateMode;
    this.data.updateMirror = String(this.data.updateMirror || '').trim().replace(/\/+$/, '');
    if (this.data.updateMirror && !/^https:\/\/[^/\s]+/i.test(this.data.updateMirror)) this.data.updateMirror = '';
    if (!/^https?:\/\//i.test(this.data.apiBase)) this.data.apiBase = DEFAULTS.apiBase;
    this.data.aiApiBase = String(this.data.aiApiBase || '').trim().replace(/\/+$/, '');
    if (this.data.aiApiBase && !/^https?:\/\/[^/\s]+/i.test(this.data.aiApiBase)) this.data.aiApiBase = '';
    this.data.aiWebSearchProvider = String(this.data.aiWebSearchProvider || 'auto').trim().toLowerCase();
    if (!VALID_WEB_SEARCH_PROVIDERS.has(this.data.aiWebSearchProvider)) this.data.aiWebSearchProvider = 'auto';
    this.data.aiWebSearchApiBase = String(this.data.aiWebSearchApiBase || '').trim().replace(/\/+$/, '');
    if (this.data.aiWebSearchApiBase && !/^https?:\/\/[^/\s]+/i.test(this.data.aiWebSearchApiBase)) this.data.aiWebSearchApiBase = '';
  }

  get(key) {
    return this.data[key];
  }

  update(patch) {
    if (!patch || typeof patch !== 'object') return;
    for (const key of Object.keys(patch)) {
      if (!(key in DEFAULTS) || key === 'adminHash') continue;
      if (key === 'apiBase') {
        const v = String(patch[key] || '').trim().replace(/\/+$/, '');
        if (!/^https?:\/\/[^/\s]+/i.test(v)) throw new Error('服务器地址需以 http:// 或 https:// 开头');
        this.data.apiBase = v;
      } else if (key === 'aiApiBase') {
        const v = String(patch[key] || '').trim().replace(/\/+$/, '');
        if (v && !/^https?:\/\/[^/\s]+/i.test(v)) throw new Error('AI 接口地址需以 http:// 或 https:// 开头（留空则使用内置引擎）');
        this.data.aiApiBase = v;
      } else if (key === 'aiWebSearchApiBase') {
        const v = String(patch[key] || '').trim().replace(/\/+$/, '');
        if (v && !/^https?:\/\/[^/\s]+/i.test(v)) throw new Error('联网搜索接口地址需以 http:// 或 https:// 开头（留空则使用默认地址）');
        this.data.aiWebSearchApiBase = v;
      } else if (key === 'aiWebSearchProvider') {
        const v = String(patch[key] || 'auto').trim().toLowerCase();
        this.data.aiWebSearchProvider = VALID_WEB_SEARCH_PROVIDERS.has(v) ? v : 'auto';
      } else if (key === 'idleSeconds') {
        this.data.idleSeconds = clampInt(patch[key], 20, 3600, this.data.idleSeconds);
      } else if (key === 'slideSeconds') {
        this.data.slideSeconds = clampInt(patch[key], 3, 120, this.data.slideSeconds);
      } else if (key === 'updateCheckIntervalHours') {
        this.data.updateCheckIntervalHours = clampInt(patch[key], 1, 168, this.data.updateCheckIntervalHours);
      } else if (key === 'autoUpdateMode') {
        const v = String(patch[key] || '').trim().toLowerCase();
        this.data.autoUpdateMode = VALID_AUTO_UPDATE_MODES.has(v) ? v : DEFAULTS.autoUpdateMode;
      } else if (key === 'updateMirror') {
        const v = String(patch[key] || '').trim().replace(/\/+$/, '');
        if (v && !/^https:\/\/[^/\s]+/i.test(v)) throw new Error('更新加速地址需以 https:// 开头（留空则直连 GitHub）');
        this.data.updateMirror = v;
      } else if (key === 'aiMaxToolRounds') {
        this.data.aiMaxToolRounds = clampInt(patch[key], 1, 10, this.data.aiMaxToolRounds);
      } else if (key === 'slides') {
        this.data.slides = Array.isArray(patch[key]) ? patch[key].map((s) => path.basename(String(s || ''))).filter(Boolean) : [];
      } else if (BOOL_KEYS.includes(key)) {
        this.data[key] = !!patch[key];
      } else if (STR_KEYS.includes(key)) {
        this.data[key] = String(patch[key] == null ? '' : patch[key]);
      }
    }
    this._sanitize();
    this.save();
  }

  // Values safe to send to the renderer (no secrets).
  publicView() {
    const out = Object.assign({}, this.data);
    delete out.adminHash;
    delete out.apiPassword;
    delete out.apiClientSecret;
    delete out.aiApiKey;
    delete out.aiWebSearchApiKey;
    out.apiPasswordSet = !!this.data.apiPassword;
    out.apiClientSecretSet = !!this.data.apiClientSecret;
    out.aiApiKeySet = !!this.data.aiApiKey;
    out.aiWebSearchApiKeySet = !!this.data.aiWebSearchApiKey;
    out.usingDefaultAdminPassword = verifyPassword(DEFAULT_ADMIN_PASSWORD, this.data.adminHash);
    return out;
  }

  checkAdmin(password) {
    return verifyPassword(String(password || ''), this.data.adminHash);
  }

  setAdmin(password) {
    this.data.adminHash = hashPassword(String(password));
    this.save();
  }

  save() {
    const json = JSON.stringify(this.data, null, 2);
    const tmp = this.file + '.tmp';
    try {
      fs.writeFileSync(tmp, json);
      fs.renameSync(tmp, this.file);
    } catch (_) {
      // Fallback for transient antivirus file locks on Windows
      fs.writeFileSync(this.file, json);
      try {
        fs.rmSync(tmp, { force: true });
      } catch (_) {}
    }
  }
}

function clampInt(val, min, max, fallback) {
  const n = parseInt(val, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  try {
    const [salt, hash] = stored.split(':');
    const test = crypto.scryptSync(password, salt, 32);
    const target = Buffer.from(hash, 'hex');
    if (test.length !== target.length) return false;
    return crypto.timingSafeEqual(test, target);
  } catch (_) {
    return false;
  }
}

module.exports = { Config, DEFAULT_ADMIN_PASSWORD };
