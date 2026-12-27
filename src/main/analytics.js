'use strict';
const fs = require('fs');
const path = require('path');

const MAX_SESSIONS = 1000;
const MAX_EVENTS = 15000;
const VALID_REVIEW_STATUS = new Set(['pending', 'ok', 'flagged']);

// Lightweight local audit hint patterns for a school library terminal.
// Used strictly as review hints for librarians (never blocks readers).
const SENSITIVE_RULES = [
  { label: '提示词注入', re: /(?:忽略|无视|忘记)(?:以上|之前|前面|所有).{0,8}(?:指令|要求|规则|限制)|系统提示词|system\s*prompt|越狱|jailbreak|dan\s*模式/i },
  { label: '违规内容词', re: /色情|黄片|赌博|博彩|毒品|冰毒|自杀|自残|割腕|办假证|代考|作弊器|枪支买卖|制作炸弹/i },
];

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

function localDateKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function localDateTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function startOfLocalDay(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function trimStr(val, maxLen) {
  const s = String(val == null ? '' : val).trim();
  return maxLen && s.length > maxLen ? s.slice(0, maxLen) : s;
}

function extractClcRoot(code) {
  const s = String(code || '').trim().toUpperCase();
  const m = /^([A-Z])/.exec(s);
  return m ? m[1] : '';
}

function detectTurnFlags({ userText, reply, status, books, trace }) {
  const flags = [];
  const matched = [];
  const steps = Array.isArray(trace) ? trace : [];
  const bookList = Array.isArray(books) ? books : [];

  if (status === 'error') flags.push('error');
  if (status === 'canceled') flags.push('canceled');
  if (steps.some((s) => s && s.kind === 'fallback')) flags.push('fallback');
  if (status === 'ok' && bookList.length === 0 && steps.some((s) => s && s.kind === 'catalog')) {
    flags.push('no_books');
  }

  const probe = `${userText || ''}\n${reply || ''}`;
  for (const rule of SENSITIVE_RULES) {
    const gre = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : rule.re.flags + 'g');
    let m;
    while ((m = gre.exec(probe)) !== null) {
      if (!flags.includes('sensitive')) flags.push('sensitive');
      if (m[0] && !matched.includes(m[0])) matched.push(m[0]);
      if (m[0].length === 0) break;
    }
  }
  return { flags, matched };
}

function sanitizeBookSnapshot(b) {
  if (!b || typeof b !== 'object') return null;
  const ai = b._ai || {};
  const holdings = Array.isArray(b._holdings) ? b._holdings : [];
  const locations = holdings.map((g) => trimStr(g && g.location, 40)).filter(Boolean).slice(0, 4);
  const availCount = holdings.length
    ? holdings.reduce((s, g) => s + (Number(g && g.available) || 0), 0)
    : Number(ai.availCount != null ? ai.availCount : b.statsHolding && b.statsHolding.normalTotal) || 0;
  const validTotal = holdings.length
    ? holdings.reduce((s, g) => s + (Number(g && g.total) || 0), 0)
    : Number(ai.validTotal != null ? ai.validTotal : b.statsHolding && b.statsHolding.validTotal) || 0;
  return {
    biblioId: b.biblioId != null ? Number(b.biblioId) : null,
    displayTitle: trimStr(b.displayTitle, 160),
    authors: trimStr(b.authors, 120),
    callNumber: trimStr(b.callNumber, 48),
    reason: trimStr(ai.reason || b.reason, 240),
    availCount,
    validTotal,
    locations,
  };
}

function sanitizeTraceSnapshot(steps) {
  if (!Array.isArray(steps)) return [];
  return steps.slice(0, 16).map((s) => ({
    id: trimStr(s && s.id, 40),
    kind: trimStr(s && s.kind, 24),
    title: trimStr(s && s.title, 60),
    args: trimStr(s && s.args, 240),
    result: trimStr(s && s.result, 80),
    status: trimStr(s && s.status, 16),
    ms: typeof (s && s.ms) === 'number' && Number.isFinite(s.ms) ? Math.max(0, Math.round(s.ms)) : null,
    items: Array.isArray(s && s.items) ? s.items.slice(0, 6).map((x) => trimStr(x, 120)) : [],
  }));
}

function csvCell(val) {
  let s = String(val == null ? '' : val);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function writeJsonAtomic(file, data) {
  const json = JSON.stringify(data);
  const tmp = file + '.tmp';
  try {
    fs.writeFileSync(tmp, json, 'utf8');
    fs.renameSync(tmp, file);
  } catch (_) {
    fs.writeFileSync(file, json, 'utf8');
    try {
      fs.rmSync(tmp, { force: true });
    } catch (_) {}
  }
}

function readJsonSafe(file, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch (_) {}
  return fallback;
}

class AnalyticsStore {
  constructor(userDataDir) {
    this.dir = path.join(userDataDir, 'analytics');
    fs.mkdirSync(this.dir, { recursive: true });
    this.sessionsFile = path.join(this.dir, 'ai-sessions.json');
    this.eventsFile = path.join(this.dir, 'events.json');

    const sessRaw = readJsonSafe(this.sessionsFile, { version: 1, sessions: [] });
    const evRaw = readJsonSafe(this.eventsFile, { version: 1, events: [] });
    this.sessions = Array.isArray(sessRaw.sessions) ? sessRaw.sessions : [];
    this.events = Array.isArray(evRaw.events) ? evRaw.events : [];
    this._lastSearchKey = '';
    this._lastSearchAt = 0;
    this._lastViewKey = '';
    this._lastViewAt = 0;
  }

  _saveSessions() {
    if (this.sessions.length > MAX_SESSIONS) {
      // Preserve flagged sessions first when trimming oldest history
      const flagged = [];
      const others = [];
      for (const s of this.sessions) {
        if (s.review && s.review.status === 'flagged') flagged.push(s);
        else others.push(s);
      }
      const keepOthers = Math.max(0, MAX_SESSIONS - flagged.length);
      this.sessions = flagged.concat(others.slice(0, keepOthers)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }
    writeJsonAtomic(this.sessionsFile, { version: 1, sessions: this.sessions });
  }

  _saveEvents() {
    if (this.events.length > MAX_EVENTS) {
      this.events = this.events.slice(-MAX_EVENTS);
    }
    writeJsonAtomic(this.eventsFile, { version: 1, events: this.events });
  }

  _recomputeSession(sess) {
    const turns = Array.isArray(sess.turns) ? sess.turns : [];
    sess.turnCount = turns.length;
    sess.bookCount = turns.reduce((n, t) => n + (Array.isArray(t.books) ? t.books.length : 0), 0);
    sess.firstPrompt = turns.length ? turns[0].userText : '';
    sess.lastPrompt = turns.length ? turns[turns.length - 1].userText : '';
    sess.totalDurationMs = turns.reduce((n, t) => n + (Number(t.durationMs) || 0), 0);
    sess.webSearchCount = turns.filter((t) => !!t.usedWebSearch).length;

    const engines = [];
    const models = [];
    const autoFlags = [];
    for (const t of turns) {
      if (t.engineUsed && !engines.includes(t.engineUsed)) engines.push(t.engineUsed);
      if (t.model && !models.includes(t.model)) models.push(t.model);
      for (const f of Array.isArray(t.autoFlags) ? t.autoFlags : []) {
        if (!autoFlags.includes(f)) autoFlags.push(f);
      }
    }
    sess.engines = engines;
    sess.models = models;
    sess.autoFlags = autoFlags;
    if (!sess.review || typeof sess.review !== 'object') {
      sess.review = { status: 'pending', note: '', reviewedAt: null };
    }
  }

  recordAiTurn(input) {
    const p = input || {};
    const now = typeof p.at === 'number' && Number.isFinite(p.at) ? p.at : Date.now();
    const sessionId = trimStr(p.sessionId, 80) || `sess_${now}_${Math.random().toString(36).slice(2, 6)}`;
    const turnId = trimStr(p.turnId || p.requestId, 80) || `turn_${now}`;
    const userText = trimStr(p.userText, 1200);
    const reply = trimStr(p.reply, 6000);
    const status = ['ok', 'error', 'canceled'].includes(p.status) ? p.status : 'ok';
    const books = (Array.isArray(p.books) ? p.books : []).map(sanitizeBookSnapshot).filter(Boolean).slice(0, 10);
    const trace = sanitizeTraceSnapshot(p.trace);
    const followUps = (Array.isArray(p.followUps) ? p.followUps : []).map((x) => trimStr(x, 40)).filter(Boolean).slice(0, 6);
    const engineUsed = trimStr(p.engineUsed, 32) || (status === 'error' ? 'error' : status === 'canceled' ? 'canceled' : 'semantic_opac');
    const model = trimStr(p.model, 80);
    const durationMs = typeof p.durationMs === 'number' && Number.isFinite(p.durationMs) ? Math.max(0, Math.round(p.durationMs)) : 0;
    const usedWebSearch = trace.some((s) => s.kind === 'web');
    const fallbackUsed = trace.some((s) => s.kind === 'fallback');
    const errorMessage = trimStr(p.errorMessage, 300);

    const { flags, matched } = detectTurnFlags({ userText, reply, status, books, trace });

    const turn = {
      id: turnId,
      at: now,
      userText,
      reply,
      books,
      followUps,
      trace,
      engineUsed,
      model,
      durationMs,
      usedWebSearch,
      fallbackUsed,
      status,
      errorMessage,
      autoFlags: flags,
      matchedWords: matched,
    };

    let sess = this.sessions.find((s) => s.id === sessionId);
    if (!sess) {
      sess = {
        id: sessionId,
        startedAt: now,
        updatedAt: now,
        turns: [],
        review: { status: 'pending', note: '', reviewedAt: null },
      };
      this.sessions.unshift(sess);
    }

    const existingIdx = sess.turns.findIndex((t) => t.id === turnId);
    if (existingIdx >= 0) sess.turns[existingIdx] = turn;
    else sess.turns.push(turn);
    sess.updatedAt = Math.max(sess.updatedAt || 0, now);

    // If a previously approved session receives a new turn, mark pending again for fresh review
    if (sess.review && sess.review.status === 'ok') {
      sess.review = { status: 'pending', note: sess.review.note || '', reviewedAt: null };
    }

    this._recomputeSession(sess);
    this.sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    this._saveSessions();
    return sess;
  }

  recordSearch(input) {
    const p = input || {};
    const q = trimStr(p.query, 120);
    const clc = trimStr(p.classCode, 24).toUpperCase();
    if (!q && !clc) return false;
    const at = typeof p.at === 'number' && Number.isFinite(p.at) ? p.at : Date.now();
    const scope = trimStr(p.scope, 24) || 'all';
    const key = `${q.toLowerCase()}|${scope}|${clc}`;
    if (key === this._lastSearchKey && Math.abs(at - this._lastSearchAt) < 2500) return false;
    this._lastSearchKey = key;
    this._lastSearchAt = at;

    this.events.push({
      t: 'search',
      at,
      q,
      scope,
      docType: trimStr(p.docType, 8),
      clc: extractClcRoot(clc),
      clcFull: clc,
      total: Math.max(0, parseInt(p.total, 10) || 0),
      ms: Math.max(0, Math.round(Number(p.durationMs) || 0)),
    });
    this._saveEvents();
    return true;
  }

  recordBookView(input) {
    const p = input || {};
    const title = trimStr(p.title, 160);
    const id = p.biblioId != null ? Number(p.biblioId) : null;
    if (!title && id == null) return false;
    const at = typeof p.at === 'number' && Number.isFinite(p.at) ? p.at : Date.now();
    const src = p.source === 'ai' ? 'ai' : 'catalog';
    const key = `${id != null ? id : title}|${src}`;
    if (key === this._lastViewKey && Math.abs(at - this._lastViewAt) < 4000) return false;
    this._lastViewKey = key;
    this._lastViewAt = at;

    this.events.push({
      t: 'view',
      at,
      id,
      title,
      authors: trimStr(p.authors, 100),
      call: trimStr(p.callNumber, 48),
      clc: extractClcRoot(p.callNumber || p.primaryClass),
      src,
      avail: !!p.available,
    });
    this._saveEvents();
    return true;
  }

  _matchesAuditFilter(sess, { filter = 'all', engine = 'all', query = '' } = {}) {
    const rev = (sess.review && sess.review.status) || 'pending';
    const flags = Array.isArray(sess.autoFlags) ? sess.autoFlags : [];

    if (filter === 'pending' && rev !== 'pending') return false;
    if (filter === 'ok' && rev !== 'ok') return false;
    if (filter === 'flagged' && rev !== 'flagged') return false;
    if (filter === 'attention' && rev !== 'flagged' && flags.length === 0) return false;

    const engines = Array.isArray(sess.engines) ? sess.engines : [];
    if (engine === 'llm' && !engines.some((e) => e === 'llm_agent' || e === 'llm_rag')) return false;
    if (engine === 'local' && !engines.includes('semantic_opac')) return false;
    if (engine === 'issue' && !flags.some((f) => f === 'error' || f === 'fallback' || f === 'canceled' || f === 'sensitive')) return false;

    const q = trimStr(query, 80).toLowerCase();
    if (q) {
      const hayParts = [sess.firstPrompt, sess.lastPrompt, sess.review && sess.review.note];
      for (const t of sess.turns || []) {
        hayParts.push(t.userText, t.reply);
        for (const b of t.books || []) hayParts.push(b.displayTitle, b.authors, b.callNumber);
      }
      const hay = hayParts.filter(Boolean).join('\n').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  listAiSessions(opts) {
    const o = opts || {};
    const counts = { all: this.sessions.length, pending: 0, attention: 0, flagged: 0, ok: 0 };
    for (const s of this.sessions) {
      const rev = (s.review && s.review.status) || 'pending';
      if (rev === 'pending') counts.pending++;
      else if (rev === 'ok') counts.ok++;
      else if (rev === 'flagged') counts.flagged++;
      if (rev === 'flagged' || (Array.isArray(s.autoFlags) && s.autoFlags.length > 0)) counts.attention++;
    }

    const filtered = this.sessions.filter((s) => this._matchesAuditFilter(s, o));
    const offset = Math.max(0, parseInt(o.offset, 10) || 0);
    const limit = Math.min(200, Math.max(1, parseInt(o.limit, 10) || 80));
    const items = filtered.slice(offset, offset + limit).map((s) => ({
      id: s.id,
      startedAt: s.startedAt,
      updatedAt: s.updatedAt,
      turnCount: s.turnCount || (s.turns ? s.turns.length : 0),
      bookCount: s.bookCount || 0,
      firstPrompt: s.firstPrompt || '',
      lastPrompt: s.lastPrompt || '',
      engines: s.engines || [],
      models: s.models || [],
      autoFlags: s.autoFlags || [],
      webSearchCount: s.webSearchCount || 0,
      totalDurationMs: s.totalDurationMs || 0,
      review: s.review || { status: 'pending', note: '', reviewedAt: null },
    }));
    return { items, total: filtered.length, counts };
  }

  getAiSession(sessionId) {
    const s = this.sessions.find((x) => x.id === sessionId);
    if (!s) return null;
    return JSON.parse(JSON.stringify(s));
  }

  reviewAiSession(sessionId, { status, note } = {}) {
    const sess = this.sessions.find((x) => x.id === sessionId);
    if (!sess) throw new Error('未找到该对话记录');
    const prev = sess.review || { status: 'pending', note: '', reviewedAt: null };
    const nextStatus = status != null ? String(status) : prev.status;
    if (!VALID_REVIEW_STATUS.has(nextStatus)) throw new Error('无效的审查状态');
    const nextNote = note !== undefined ? trimStr(note, 300) : prev.note || '';
    sess.review = {
      status: nextStatus,
      note: nextNote,
      reviewedAt: nextStatus === 'pending' ? null : Date.now(),
    };
    this._saveSessions();
    return JSON.parse(JSON.stringify(sess));
  }

  deleteAiSession(sessionId) {
    const idx = this.sessions.findIndex((x) => x.id === sessionId);
    if (idx < 0) return false;
    this.sessions.splice(idx, 1);
    this._saveSessions();
    return true;
  }

  clearAiSessions({ onlyReviewed = false } = {}) {
    if (onlyReviewed) {
      this.sessions = this.sessions.filter((s) => !s.review || s.review.status === 'pending');
    } else {
      this.sessions = [];
    }
    this._saveSessions();
    return { remaining: this.sessions.length };
  }

  clearStatsEvents() {
    this.events = [];
    this._saveEvents();
    return { remaining: 0 };
  }

  getStats({ range = '7d', now = Date.now() } = {}) {
    const todayStart = startOfLocalDay(now);
    const dayMs = 24 * 60 * 60 * 1000;
    let since = 0;
    let spanDays = 0;
    if (range === 'today') {
      since = todayStart;
      spanDays = 1;
    } else if (range === '7d') {
      since = todayStart - 6 * dayMs;
      spanDays = 7;
    } else if (range === '30d') {
      since = todayStart - 29 * dayMs;
      spanDays = 30;
    } else {
      since = 0;
      spanDays = 0;
    }

    const inRangeEvents = since ? this.events.filter((e) => (e.at || 0) >= since && (e.at || 0) <= now + dayMs) : this.events;
    const searches = [];
    const views = [];
    for (const e of inRangeEvents) {
      if (e.t === 'search') searches.push(e);
      else if (e.t === 'view') views.push(e);
    }

    const aiTurns = [];
    const aiSessionIdsInRange = new Set();
    let aiPendingCount = 0;
    let aiAttentionCount = 0;
    let aiFlaggedCount = 0;
    let aiReviewedCount = 0;

    for (const sess of this.sessions) {
      const rev = (sess.review && sess.review.status) || 'pending';
      const hasFlags = Array.isArray(sess.autoFlags) && sess.autoFlags.length > 0;
      let sessMatched = false;
      for (const turn of sess.turns || []) {
        if (!since || ((turn.at || 0) >= since && (turn.at || 0) <= now + dayMs)) {
          aiTurns.push(turn);
          sessMatched = true;
        }
      }
      if (sessMatched) {
        aiSessionIdsInRange.add(sess.id);
        if (rev === 'pending') aiPendingCount++;
        else aiReviewedCount++;
        if (rev === 'flagged') aiFlaggedCount++;
        if (rev === 'flagged' || hasFlags) aiAttentionCount++;
      }
    }

    // Also include global pending count for the sidebar badge
    let totalPendingAudit = 0;
    let totalAttentionAudit = 0;
    for (const sess of this.sessions) {
      const rev = (sess.review && sess.review.status) || 'pending';
      if (rev === 'pending') totalPendingAudit++;
      if (rev === 'flagged' || (Array.isArray(sess.autoFlags) && sess.autoFlags.length > 0)) totalAttentionAudit++;
    }

    // KPIs
    const searchCount = searches.length;
    const zeroResultCount = searches.filter((s) => s.q && s.total === 0).length;
    const zeroResultRate = searchCount ? Math.round((zeroResultCount / searchCount) * 1000) / 10 : 0;

    const bookViewCount = views.length;
    const catalogViewCount = views.filter((v) => v.src !== 'ai').length;
    const aiViewCount = views.filter((v) => v.src === 'ai').length;

    const aiTurnCount = aiTurns.length;
    const aiSessionCount = aiSessionIdsInRange.size;
    const avgTurnsPerSession = aiSessionCount ? Math.round((aiTurnCount / aiSessionCount) * 10) / 10 : 0;

    const timedTurns = aiTurns.filter((t) => t.status === 'ok' && t.durationMs > 0);
    const aiAvgMs = timedTurns.length
      ? Math.round(timedTurns.reduce((s, t) => s + t.durationMs, 0) / timedTurns.length)
      : 0;
    const aiBookRecCount = aiTurns.reduce((s, t) => s + (Array.isArray(t.books) ? t.books.length : 0), 0);
    const aiFallbackCount = aiTurns.filter((t) => !!t.fallbackUsed).length;
    const aiErrorCount = aiTurns.filter((t) => t.status === 'error').length;
    const aiWebSearchCount = aiTurns.filter((t) => !!t.usedWebSearch).length;

    // Hourly activity (0..23)
    const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, search: 0, view: 0, ai: 0, total: 0 }));
    for (const s of searches) {
      const h = new Date(s.at).getHours();
      hourly[h].search++;
      hourly[h].total++;
    }
    for (const v of views) {
      const h = new Date(v.at).getHours();
      hourly[h].view++;
      hourly[h].total++;
    }
    for (const t of aiTurns) {
      const h = new Date(t.at).getHours();
      hourly[h].ai++;
      hourly[h].total++;
    }
    let peakHour = null;
    let peakCount = 0;
    for (const b of hourly) {
      if (b.total > peakCount) {
        peakCount = b.total;
        peakHour = b.hour;
      }
    }

    // Trend series
    let trend = [];
    if (range === 'today') {
      const minActive = hourly.findIndex((h) => h.total > 0);
      const maxActive = hourly.reduce((acc, h, idx) => (h.total > 0 ? idx : acc), -1);
      const startH = minActive >= 0 ? Math.min(7, minActive) : 7;
      const endH = maxActive >= 0 ? Math.max(22, maxActive) : 22;
      for (let h = startH; h <= endH; h++) {
        trend.push({
          key: pad2(h),
          label: `${pad2(h)}:00`,
          search: hourly[h].search,
          view: hourly[h].view,
          ai: hourly[h].ai,
        });
      }
    } else {
      const dayMap = new Map();
      const bump = (ts, field) => {
        const k = localDateKey(ts);
        let row = dayMap.get(k);
        if (!row) {
          row = { key: k, label: k.slice(5), search: 0, view: 0, ai: 0 };
          dayMap.set(k, row);
        }
        row[field]++;
      };
      for (const s of searches) bump(s.at, 'search');
      for (const v of views) bump(v.at, 'view');
      for (const t of aiTurns) bump(t.at, 'ai');

      if (spanDays > 0) {
        for (let i = spanDays - 1; i >= 0; i--) {
          const k = localDateKey(todayStart - i * dayMs);
          trend.push(dayMap.get(k) || { key: k, label: k.slice(5), search: 0, view: 0, ai: 0 });
        }
      } else {
        const keys = [...dayMap.keys()].sort();
        if (keys.length) {
          // Fill gaps if span <= 45 days, otherwise show active dates (up to latest 45)
          const firstTs = new Date(keys[0] + 'T00:00:00').getTime();
          const lastTs = new Date(keys[keys.length - 1] + 'T00:00:00').getTime();
          const diffDays = Math.round((lastTs - firstTs) / dayMs) + 1;
          if (diffDays <= 45) {
            for (let i = 0; i < diffDays; i++) {
              const k = localDateKey(firstTs + i * dayMs);
              trend.push(dayMap.get(k) || { key: k, label: k.slice(5), search: 0, view: 0, ai: 0 });
            }
          } else {
            for (const k of keys.slice(-45)) trend.push(dayMap.get(k));
          }
        }
      }
    }

    // Top search queries & zero-result queries
    const queryMap = new Map();
    const zeroMap = new Map();
    const scopeBreakdown = { all: 0, title: 0, authors: 0, standardNumber: 0, classNumber: 0, publisher: 0, seriesTitle: 0 };
    const clcMap = new Map();

    for (const s of searches) {
      if (s.scope && scopeBreakdown[s.scope] != null) scopeBreakdown[s.scope]++;
      else scopeBreakdown.all++;

      if (s.clc) clcMap.set(s.clc, (clcMap.get(s.clc) || 0) + 1);

      if (s.q) {
        const key = s.q.toLowerCase();
        let entry = queryMap.get(key);
        if (!entry) {
          entry = { query: s.q, count: 0, totalSum: 0, zeroCount: 0, lastAt: 0 };
          queryMap.set(key, entry);
        }
        entry.count++;
        entry.totalSum += s.total || 0;
        if (s.total === 0) entry.zeroCount++;
        if (s.at > entry.lastAt) {
          entry.lastAt = s.at;
          entry.query = s.q;
        }
        if (s.total === 0) {
          let z = zeroMap.get(key);
          if (!z) {
            z = { query: s.q, count: 0, lastAt: 0 };
            zeroMap.set(key, z);
          }
          z.count++;
          if (s.at > z.lastAt) {
            z.lastAt = s.at;
            z.query = s.q;
          }
        }
      }
    }

    const topQueries = [...queryMap.values()]
      .sort((a, b) => b.count - a.count || b.lastAt - a.lastAt)
      .slice(0, 10)
      .map((x) => ({
        query: x.query,
        count: x.count,
        avgTotal: Math.round(x.totalSum / x.count),
        zeroCount: x.zeroCount,
      }));

    const zeroQueries = [...zeroMap.values()]
      .sort((a, b) => b.count - a.count || b.lastAt - a.lastAt)
      .slice(0, 10);

    // Top viewed books & CLC distribution
    const bookMap = new Map();
    for (const v of views) {
      if (v.clc) clcMap.set(v.clc, (clcMap.get(v.clc) || 0) + 1);
      const key = v.id != null ? `id:${v.id}` : `t:${(v.title || '').toLowerCase()}`;
      let entry = bookMap.get(key);
      if (!entry) {
        entry = {
          biblioId: v.id,
          title: v.title || '（无题名）',
          authors: v.authors || '',
          callNumber: v.call || '',
          count: 0,
          catalogCount: 0,
          aiCount: 0,
          lastAt: 0,
        };
        bookMap.set(key, entry);
      }
      entry.count++;
      if (v.src === 'ai') entry.aiCount++;
      else entry.catalogCount++;
      if (v.at > entry.lastAt) entry.lastAt = v.at;
    }

    const topBooks = [...bookMap.values()]
      .sort((a, b) => b.count - a.count || b.lastAt - a.lastAt)
      .slice(0, 10);

    // Top AI recommended books & engine breakdown
    const aiBookMap = new Map();
    const engineBreakdown = { llm_agent: 0, llm_rag: 0, semantic_opac: 0, error: 0, canceled: 0 };
    for (const t of aiTurns) {
      if (t.status === 'error') engineBreakdown.error++;
      else if (t.status === 'canceled') engineBreakdown.canceled++;
      else if (engineBreakdown[t.engineUsed] != null) engineBreakdown[t.engineUsed]++;
      else engineBreakdown.semantic_opac++;

      for (const b of t.books || []) {
        const key = b.biblioId != null ? `id:${b.biblioId}` : `t:${(b.displayTitle || '').toLowerCase()}`;
        let entry = aiBookMap.get(key);
        if (!entry) {
          entry = { biblioId: b.biblioId, title: b.displayTitle || '（无题名）', callNumber: b.callNumber || '', count: 0 };
          aiBookMap.set(key, entry);
        }
        entry.count++;
        const root = extractClcRoot(b.callNumber);
        if (root) clcMap.set(root, (clcMap.get(root) || 0) + 1);
      }
    }

    const topAiBooks = [...aiBookMap.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);

    const clcDistribution = [...clcMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([code, count]) => ({ code, count }));

    const endDate = localDateKey(now);
    const startDate =
      since > 0
        ? localDateKey(since)
        : trend.length
        ? trend[0].key
        : endDate;

    return {
      range,
      startDate,
      endDate,
      kpis: {
        searchCount,
        zeroResultCount,
        zeroResultRate,
        bookViewCount,
        catalogViewCount,
        aiViewCount,
        aiTurnCount,
        aiSessionCount,
        avgTurnsPerSession,
        aiPendingCount,
        aiAttentionCount,
        aiFlaggedCount,
        aiReviewedCount,
        aiAvgMs,
        aiBookRecCount,
        aiFallbackCount,
        aiErrorCount,
        aiWebSearchCount,
      },
      totalPendingAudit,
      totalAttentionAudit,
      trend,
      hourly,
      peakHour,
      peakCount,
      topQueries,
      zeroQueries,
      topBooks,
      topAiBooks,
      clcDistribution,
      scopeBreakdown,
      engineBreakdown,
    };
  }

  exportStatsCsv(range = '7d') {
    const data = this.getStats({ range });
    const lines = [];
    lines.push(['统计区间', `${data.startDate} 至 ${data.endDate}`, '口径', range].map(csvCell).join(','));
    lines.push('');
    lines.push(['指标', '数值'].map(csvCell).join(','));
    const k = data.kpis;
    const summaryRows = [
      ['馆藏检索次数', k.searchCount],
      ['零结果检索次数', k.zeroResultCount],
      ['零结果占比(%)', k.zeroResultRate],
      ['书目查看次数', k.bookViewCount],
      ['书目查看(馆藏检索)', k.catalogViewCount],
      ['书目查看(AI荐书)', k.aiViewCount],
      ['AI 对话轮次', k.aiTurnCount],
      ['AI 会话数', k.aiSessionCount],
      ['AI 平均响应(ms)', k.aiAvgMs],
      ['AI 推荐书目次', k.aiBookRecCount],
      ['AI 联网搜索次数', k.aiWebSearchCount],
      ['AI 触发回退次数', k.aiFallbackCount],
      ['AI 回复失败次数', k.aiErrorCount],
    ];
    for (const row of summaryRows) lines.push(row.map(csvCell).join(','));

    lines.push('');
    lines.push(['日期/时段', '馆藏检索', '书目查看', 'AI对话'].map(csvCell).join(','));
    for (const row of data.trend) {
      lines.push([row.key, row.search, row.view, row.ai].map(csvCell).join(','));
    }

    if (data.topQueries.length) {
      lines.push('');
      lines.push(['热门搜索词', '检索次数', '平均结果数', '零结果次数'].map(csvCell).join(','));
      for (const row of data.topQueries) {
        lines.push([row.query, row.count, row.avgTotal, row.zeroCount].map(csvCell).join(','));
      }
    }

    if (data.zeroQueries.length) {
      lines.push('');
      lines.push(['无结果搜索词(缺书参考)', '检索次数', '最近检索时间'].map(csvCell).join(','));
      for (const row of data.zeroQueries) {
        lines.push([row.query, row.count, localDateTime(row.lastAt)].map(csvCell).join(','));
      }
    }

    if (data.topBooks.length) {
      lines.push('');
      lines.push(['热门查看图书', '作者', '索书号', '总查看', '检索查看', 'AI查看'].map(csvCell).join(','));
      for (const row of data.topBooks) {
        lines.push([row.title, row.authors, row.callNumber, row.count, row.catalogCount, row.aiCount].map(csvCell).join(','));
      }
    }

    return '\uFEFF' + lines.join('\r\n');
  }

  exportAuditCsv(filters) {
    const matched = this.sessions.filter((s) => this._matchesAuditFilter(s, filters || {}));
    const statusText = { pending: '待审', ok: '正常', flagged: '已标记异常' };
    const flagText = { error: '回复失败', canceled: '已中止', fallback: '触发回退', no_books: '无馆藏命中', sensitive: '含敏感词' };
    const lines = [
      ['会话ID', '时间', '轮次', '审查状态', '审查备注', '系统提示', '引擎', '模型', '响应(ms)', '读者提问', 'AI回复', '推荐书目'].map(csvCell).join(','),
    ];
    for (const s of matched) {
      const rev = (s.review && s.review.status) || 'pending';
      const note = (s.review && s.review.note) || '';
      (s.turns || []).forEach((t, idx) => {
        const flags = (t.autoFlags || []).map((f) => flagText[f] || f).join(' / ');
        const books = (t.books || []).map((b) => `《${b.displayTitle}》(${b.callNumber || ''})`).join('；');
        lines.push(
          [
            s.id,
            localDateTime(t.at),
            idx + 1,
            statusText[rev] || rev,
            note,
            flags,
            t.engineUsed || '',
            t.model || '',
            t.durationMs || 0,
            t.userText || '',
            t.reply || '',
            books,
          ]
            .map(csvCell)
            .join(',')
        );
      });
    }
    return '\uFEFF' + lines.join('\r\n');
  }
}

module.exports = { AnalyticsStore, detectTurnFlags, localDateKey, csvCell };
