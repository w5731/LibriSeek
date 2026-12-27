'use strict';
// Baidu-style unified omni-search engine for LibriSeek:
// - Space & Chinese segmentation (domain FMM + Intl.Segmenter)
// - Auto intent recognition (ISBN, CLC call number, year, publisher, author)
// - Parallel multi-branch OPAC recall + deduplication + LRU pool caching
// - Multi-factor relevance & library recommendation scoring + selectable sort modes
// - Instant autocomplete suggestions

const LEX = require('./lexicon');

const VALID_SCOPES = new Set(['all', 'title', 'authors', 'standardNumber', 'classNumber', 'publisher', 'seriesTitle']);
const VALID_SORTS = new Set(['recommend', 'relevance', 'available', 'year_desc', 'year_asc']);
const STOP_WORDS = new Set(['的', '了', '和', '与', '及', '在', '是', '之', '中', '上', '下', '全', '版', '书', '集', '卷', '册', '第']);
const PUBLISHER_RE = /(出版社|书局|印书馆|出版公司|书社|杂志社)$/;
const CALL_NUMBER_RE = /^[A-Z]{1,2}\d+(?:\.\d+)?(?:[-./:][A-Z0-9.\-:]+)*$/i;
const YEAR_RE = /^(19\d{2}|20\d{2})$/;
const POOL_TTL_MS = 3 * 60 * 1000;
const MAX_POOL_CACHE = 40;

const zhSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('zh-CN', { granularity: 'word' })
    : null;

function toHalfWidth(str) {
  return String(str || '')
    .replace(/\u3000/g, ' ')
    .replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
}

function cleanText(str) {
  return toHalfWidth(str).replace(/\s+/g, ' ').trim();
}

function normCompare(str) {
  return toHalfWidth(str)
    .toLowerCase()
    .replace(/[《》〈〉「」『』""''()（）\[\]【】·•・:：;；,，.。!！?？\-—–_\s]/g, '');
}

function extractIsbn(str) {
  const s = toHalfWidth(str).replace(/^(?:isbn|issn)[:：\s]*/i, '').trim();
  const compact = s.replace(/[\s\-–—]+/g, '').toUpperCase();
  if (/^(?:97[89]\d{10}|\d{9}[\dX])$/.test(compact)) return compact;
  if (/^\d{4}-?\d{3}[\dX]$/i.test(s)) return s.toUpperCase();
  return '';
}

function isCallNumber(str) {
  const s = toHalfWidth(str).trim();
  if (s.length < 2 || s.length > 24) return false;
  return CALL_NUMBER_RE.test(s);
}

// Segment a single contiguous chunk using domain lexicon FMM + Intl.Segmenter fallback.
function segmentChunk(chunk) {
  const raw = cleanText(chunk).replace(/[《》<>""''「」『』]/g, '');
  if (!raw) return [];
  if (raw.length <= 2 || /^[a-z0-9.\-/:]+$/i.test(raw)) return [raw];
  if (LEX.WORD_SET.has(raw)) return [raw];

  const pieces = [];
  let i = 0;
  let buf = '';
  const flushBuf = () => {
    if (!buf) return;
    if (zhSegmenter && /[\u4e00-\u9fff]/.test(buf) && buf.length > 2) {
      for (const seg of zhSegmenter.segment(buf)) {
        if (seg.isWordLike && seg.segment.trim()) pieces.push(seg.segment.trim());
      }
    } else {
      const m = buf.match(/[a-z0-9]+|[\u4e00-\u9fff]+/gi);
      if (m) pieces.push(...m);
      else pieces.push(buf);
    }
    buf = '';
  };

  while (i < raw.length) {
    let matched = '';
    const maxLen = Math.min(LEX.MAX_WORD_LEN, raw.length - i);
    for (let len = maxLen; len >= 2; len--) {
      const sub = raw.slice(i, i + len);
      if (LEX.WORD_SET.has(sub)) {
        matched = sub;
        break;
      }
    }
    if (matched) {
      flushBuf();
      pieces.push(matched);
      i += matched.length;
    } else {
      buf += raw[i];
      i++;
    }
  }
  flushBuf();

  // Filter pure stop words only when meaningful tokens remain.
  const meaningful = pieces.filter((p) => p.length > 1 || (!STOP_WORDS.has(p) && /[a-z0-9\u4e00-\u9fff]/i.test(p)));
  return meaningful.length ? meaningful : pieces.length ? pieces : [raw];
}

function dedupeTerms(arr) {
  const seen = new Set();
  const out = [];
  for (const t of arr) {
    const k = t.toLowerCase();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

function parseQuery(rawInput, scope) {
  const safeScope = VALID_SCOPES.has(scope) ? scope : 'all';
  const raw = cleanText(rawInput);
  if (!raw) {
    return {
      raw: '',
      scope: safeScope,
      intent: 'browse',
      isbn: '',
      callNumber: '',
      yearHint: '',
      publisherHint: '',
      authorHints: [],
      chunks: [],
      terms: [],
      highlightTerms: [],
    };
  }

  // Whole-input ISBN check
  const wholeIsbn = extractIsbn(raw);
  if (wholeIsbn && (safeScope === 'all' || safeScope === 'standardNumber')) {
    return {
      raw,
      scope: safeScope,
      intent: 'isbn',
      isbn: wholeIsbn,
      callNumber: '',
      yearHint: '',
      publisherHint: '',
      authorHints: [],
      chunks: [wholeIsbn],
      terms: [wholeIsbn],
      highlightTerms: [wholeIsbn],
    };
  }

  // Whole-input CLC call number check
  if (isCallNumber(raw) && (safeScope === 'all' || safeScope === 'classNumber')) {
    const code = raw.toUpperCase();
    return {
      raw,
      scope: safeScope,
      intent: 'callNumber',
      isbn: '',
      callNumber: code,
      yearHint: '',
      publisherHint: '',
      authorHints: [],
      chunks: [code],
      terms: [code],
      highlightTerms: [code],
    };
  }

  // Split by spaces & common separators (preserving user's explicit space boundaries)
  const rawChunks = raw
    .split(/[\s,，、;；+]+/)
    .map((c) => c.replace(/^[《》""''「」『』]+|[《》""''「」『』]+$/g, '').trim())
    .filter(Boolean);

  let isbn = '';
  let callNumber = '';
  let yearHint = '';
  let publisherHint = '';
  const authorHints = [];
  const primaryChunks = [];

  for (const ch of rawChunks) {
    const subIsbn = extractIsbn(ch);
    if (subIsbn && !isbn) {
      isbn = subIsbn;
      continue;
    }
    if (YEAR_RE.test(ch) && rawChunks.length > 1 && !yearHint) {
      yearHint = ch;
      continue;
    }
    if (isCallNumber(ch) && rawChunks.length > 1 && !callNumber) {
      callNumber = ch.toUpperCase();
      continue;
    }
    primaryChunks.push(ch);
  }
  if (!primaryChunks.length && yearHint) {
    primaryChunks.push(yearHint);
    yearHint = '';
  }

  // Segment each chunk (keep both exact space chunks and segmented sub-terms)
  const segmented = [];
  for (const ch of primaryChunks) {
    const segs = segmentChunk(ch);
    for (const s of segs) segmented.push(s);
  }
  const terms = dedupeTerms(segmented);

  // Detect publisher & author hints
  for (const t of dedupeTerms(primaryChunks.concat(terms))) {
    if (!publisherHint && (PUBLISHER_RE.test(t) || LEX.PUBLISHER_SET.has(t))) {
      publisherHint = t;
    }
    if (LEX.AUTHOR_SET.has(t) && !authorHints.includes(t)) {
      authorHints.push(t);
    }
  }

  let intent = 'smart';
  if (safeScope !== 'all') intent = safeScope;
  else if (isbn) intent = 'isbn';
  else if (callNumber && !terms.length) intent = 'callNumber';
  else if (publisherHint && terms.length === 1) intent = 'publisher';
  else if (authorHints.length === 1 && terms.length === 1) intent = 'author';

  const highlightTerms = dedupeTerms(
    primaryChunks
      .concat(terms)
      .concat(yearHint ? [yearHint] : [])
      .concat(callNumber ? [callNumber] : [])
      .concat(isbn ? [isbn] : [])
  )
    .filter((t) => t.length >= 1)
    .sort((a, b) => b.length - a.length);

  return {
    raw,
    scope: safeScope,
    intent,
    isbn,
    callNumber,
    yearHint,
    publisherHint,
    authorHints,
    chunks: primaryChunks,
    terms,
    highlightTerms,
  };
}

function extractPublishYear(book) {
  for (const d of book.displayContents || []) {
    if (d.Item1 === '出版发行项') {
      const m = /(19\d{2}|20\d{2})/.exec(d.Item2 || '');
      if (m) return Number(m[1]);
    }
  }
  return 0;
}

function extractFirstAuthor(authors) {
  const first = String(authors || '').split(/[,;，；、]/)[0] || '';
  return first
    .replace(/^\s*[(（\[【][^)）\]】]*[)）\]】]/, '')
    .replace(/(等)?(主编|编著|编写|编译|选编|整理|编|著|译|绘|撰|校|注)+\s*$/, '')
    .trim();
}

function extractSubjectsText(book) {
  const parts = [];
  for (const d of book.displayContents || []) {
    if (d.Item1 === '论题名称主题' || d.Item1 === '丛编项' || d.Item1 === '一般性附注') {
      if (d.Item2) parts.push(String(d.Item2));
    }
  }
  return parts.join(' ');
}

function availabilityStats(book) {
  const sh = book.statsHolding || {};
  const ss = book.statsSerials || {};
  const isSerial = book.baseDocumentType === 2;
  const validTotal = (Number(sh.validTotal) || 0) + (Number(ss.validTotal) || 0);
  const availCount = Number(sh.normalTotal) || 0;
  const onsiteCount = isSerial ? Number(ss.validTotal) || 0 : 0;
  return { validTotal, availCount, onsiteCount };
}

function computeQuality(book, nowYear) {
  const { validTotal, availCount, onsiteCount } = availabilityStats(book);
  const pubYear = extractPublishYear(book);
  let q = 0;

  if (availCount > 0) q += 20 + Math.min(12, Math.log2(availCount + 1) * 4.2);
  else if (onsiteCount > 0) q += 10 + Math.min(5, Math.log2(onsiteCount + 1) * 2);
  else if (validTotal > 0) q += 2; // has copies, currently borrowed
  else q -= 8; // no paper copy

  if (validTotal > 0) q += Math.min(10, Math.log2(validTotal + 1) * 3);

  if (pubYear > 0) {
    const age = Math.max(0, nowYear - pubYear);
    if (age <= 2) q += 9;
    else if (age <= 5) q += 6;
    else if (age <= 10) q += 3;
    else if (age <= 20) q += 1;
  }

  if (book.summary && String(book.summary).trim().length > 20) q += 3;
  return { quality: q, pubYear, validTotal, availCount, onsiteCount };
}

function scoreBook(book, parsed, nowYear) {
  const year = nowYear || new Date().getFullYear();
  const base = computeQuality(book, year);

  if (!parsed || !parsed.raw) {
    return {
      relevance: 0,
      quality: base.quality,
      recommend: base.quality,
      pubYear: base.pubYear,
      availCount: base.availCount,
      onsiteCount: base.onsiteCount,
      validTotal: base.validTotal,
      exactTitle: false,
      matchedFields: [],
      matchedTerms: [],
      coverage: 1,
    };
  }

  const titleRaw = toHalfWidth(book.displayTitle || '');
  const titleLow = titleRaw.toLowerCase();
  const titleNorm = normCompare(titleRaw);
  const coreTitleLow = titleLow.split(/[:：\.。\s（(]/)[0] || titleLow;
  const authorsLow = toHalfWidth(book.authors || '').toLowerCase();
  const firstAuthorLow = toHalfWidth(extractFirstAuthor(book.authors)).toLowerCase();
  const pubLow = toHalfWidth(book.publishers || '').toLowerCase();
  const seriesLow = toHalfWidth(book.seriesTitle || '').toLowerCase();
  const callLow = toHalfWidth(book.callNumber || '').toLowerCase();
  const isbnNorm = toHalfWidth(book.standardNumber || '').replace(/[\s\-–—]+/g, '').toUpperCase();
  const subjectsLow = toHalfWidth(extractSubjectsText(book)).toLowerCase();
  const summaryLow = toHalfWidth(book.summary || '').toLowerCase();

  let relevance = 0;
  let exactTitle = false;
  const matchedFieldSet = new Set();
  const matchedTermSet = new Set();

  // 1. Direct structured matches (ISBN / CallNumber)
  if (parsed.isbn && isbnNorm.includes(parsed.isbn)) {
    relevance += 150;
    matchedFieldSet.add('isbn');
    matchedTermSet.add(parsed.isbn);
  }
  if (parsed.callNumber) {
    const cnLow = parsed.callNumber.toLowerCase();
    if (callLow === cnLow) {
      relevance += 145;
      matchedFieldSet.add('callNumber');
      matchedTermSet.add(parsed.callNumber);
    } else if (callLow.startsWith(cnLow)) {
      relevance += 95;
      matchedFieldSet.add('callNumber');
      matchedTermSet.add(parsed.callNumber);
    } else if (callLow.includes(cnLow)) {
      relevance += 55;
      matchedFieldSet.add('callNumber');
      matchedTermSet.add(parsed.callNumber);
    }
  }

  // 2. Full query exact / phrase bonus
  const fullNorm = normCompare(parsed.chunks.join(''));
  const fullLow = parsed.chunks.join(' ').toLowerCase();
  if (fullNorm.length >= 1) {
    if (titleNorm === fullNorm) {
      relevance += 145;
      exactTitle = true;
      matchedFieldSet.add('title');
    } else if (normCompare(coreTitleLow) === fullNorm) {
      relevance += 118;
      exactTitle = true;
      matchedFieldSet.add('title');
    } else if (titleNorm.startsWith(fullNorm)) {
      relevance += 68;
      matchedFieldSet.add('title');
    } else if (titleLow.includes(fullLow) || titleNorm.includes(fullNorm)) {
      relevance += 44;
      matchedFieldSet.add('title');
    }

    if (firstAuthorLow && normCompare(firstAuthorLow) === fullNorm) {
      relevance += 95;
      matchedFieldSet.add('authors');
    } else if (authorsLow.includes(fullLow)) {
      relevance += 42;
      matchedFieldSet.add('authors');
    }

    if (seriesLow && seriesLow.includes(fullLow)) {
      relevance += 28;
      matchedFieldSet.add('series');
    }
    if (pubLow && pubLow.includes(fullLow)) {
      relevance += 30;
      matchedFieldSet.add('publisher');
    }
  }

  // 3. Per-term weighted scoring & multi-term coverage algorithm
  const evalTerms = parsed.terms.length ? parsed.terms : parsed.chunks;
  let matchedCount = 0;
  let titleMatchedChars = 0;
  let tokenRawScore = 0;

  for (const term of evalTerms) {
    const tLow = term.toLowerCase();
    const tNorm = normCompare(term);
    if (!tNorm) continue;
    const lenWeight = Math.min(2.2, Math.sqrt(Math.max(1, tNorm.length)));
    let bestTermScore = 0;

    if (titleLow.includes(tLow) || titleNorm.includes(tNorm)) {
      let s = 38 * lenWeight;
      if (titleNorm === tNorm) {
        s += 42;
        exactTitle = true;
      } else if (titleLow.startsWith(tLow) || coreTitleLow.includes(tLow)) {
        s += 14;
      }
      bestTermScore = Math.max(bestTermScore, s);
      titleMatchedChars += tNorm.length;
      matchedFieldSet.add('title');
    }

    if (authorsLow.includes(tLow) || (firstAuthorLow && normCompare(firstAuthorLow) === tNorm)) {
      let s = 34 * lenWeight;
      if (firstAuthorLow && normCompare(firstAuthorLow) === tNorm) s += 20;
      bestTermScore = Math.max(bestTermScore, s);
      matchedFieldSet.add('authors');
    }

    if (callLow.includes(tLow)) {
      const s = (callLow.startsWith(tLow) ? 32 : 20) * lenWeight;
      bestTermScore = Math.max(bestTermScore, s);
      matchedFieldSet.add('callNumber');
    }

    if (pubLow.includes(tLow) || (PUBLISHER_RE.test(term) && pubLow.includes(tLow.replace(PUBLISHER_RE, '')))) {
      const s = 26 * lenWeight;
      bestTermScore = Math.max(bestTermScore, s);
      matchedFieldSet.add('publisher');
    }

    if (seriesLow.includes(tLow)) {
      bestTermScore = Math.max(bestTermScore, 24 * lenWeight);
      matchedFieldSet.add('series');
    }

    if (subjectsLow.includes(tLow)) {
      bestTermScore = Math.max(bestTermScore, 14 * lenWeight);
      matchedFieldSet.add('subject');
    }

    if (summaryLow.includes(tLow)) {
      bestTermScore = Math.max(bestTermScore, 9 * lenWeight);
      matchedFieldSet.add('summary');
    }

    if (bestTermScore > 0) {
      matchedCount++;
      tokenRawScore += bestTermScore;
      matchedTermSet.add(term);
    }
  }

  const totalTerms = Math.max(1, evalTerms.length);
  const coverage = matchedCount / totalTerms;

  if (evalTerms.length > 1) {
    if (coverage >= 1) {
      // Every user term matched -> huge precision boost
      tokenRawScore = tokenRawScore * 1.35 + 68;
    } else if (coverage > 0) {
      tokenRawScore = tokenRawScore * (0.38 + 0.62 * coverage);
    }
    // Cross-field synergy (e.g. Author + Title, Publisher + Title)
    if (matchedFieldSet.has('title') && (matchedFieldSet.has('authors') || matchedFieldSet.has('publisher') || matchedFieldSet.has('callNumber'))) {
      tokenRawScore += 28;
    }
  }

  relevance += tokenRawScore;

  // Title conciseness bonus: canonical book title ranks above long derivative/guide titles
  if (titleMatchedChars > 0 && titleNorm.length > 0) {
    const ratio = Math.min(1, titleMatchedChars / titleNorm.length);
    relevance += ratio * 22;
  }

  // Year hint bonus
  if (parsed.yearHint && base.pubYear === Number(parsed.yearHint)) {
    relevance += 42;
    matchedFieldSet.add('year');
    matchedTermSet.add(parsed.yearHint);
  }

  const recommend = relevance * 0.8 + base.quality * 1.25;

  return {
    relevance,
    quality: base.quality,
    recommend,
    pubYear: base.pubYear,
    availCount: base.availCount,
    onsiteCount: base.onsiteCount,
    validTotal: base.validTotal,
    exactTitle,
    matchedFields: [...matchedFieldSet],
    matchedTerms: [...matchedTermSet],
    coverage,
  };
}

function rankBooks(books, parsed, sortMode, nowYear) {
  const mode = VALID_SORTS.has(sortMode) ? sortMode : 'recommend';
  const year = nowYear || new Date().getFullYear();
  const hasQuery = !!(parsed && parsed.raw);

  const scored = books.map((book, idx) => ({
    book,
    idx,
    meta: scoreBook(book, parsed, year),
  }));

  // In recommend mode without exact-author query, apply gentle author-diversity
  // decay so a single author's 8-volume set doesn't monopolize the entire first screen.
  const applyDiversity =
    mode === 'recommend' && (!hasQuery || (parsed.intent !== 'author' && parsed.scope !== 'authors'));

  if (applyDiversity) {
    scored.sort((a, b) => b.meta.recommend - a.meta.recommend || a.idx - b.idx);
    const authorSeen = new Map();
    for (const item of scored) {
      if (item.meta.exactTitle) continue;
      const a = extractFirstAuthor(item.book.authors);
      if (!a) continue;
      const seen = authorSeen.get(a) || 0;
      if (seen >= 2) {
        item.meta.recommend -= Math.min(18, (seen - 1) * 5.5);
      }
      authorSeen.set(a, seen + 1);
    }
  }

  scored.sort((a, b) => {
    const ma = a.meta;
    const mb = b.meta;
    if (mode === 'relevance' && hasQuery) {
      return mb.relevance - ma.relevance || mb.quality - ma.quality || mb.pubYear - ma.pubYear || a.idx - b.idx;
    }
    if (mode === 'available') {
      const sa = ma.availCount > 0 ? 2 : ma.onsiteCount > 0 ? 1 : 0;
      const sb = mb.availCount > 0 ? 2 : mb.onsiteCount > 0 ? 1 : 0;
      return sb - sa || mb.availCount - ma.availCount || mb.relevance - ma.relevance || mb.quality - ma.quality || a.idx - b.idx;
    }
    if (mode === 'year_desc') {
      return mb.pubYear - ma.pubYear || mb.relevance - ma.relevance || mb.quality - ma.quality || a.idx - b.idx;
    }
    if (mode === 'year_asc') {
      const ya = ma.pubYear > 0 ? ma.pubYear : 9999;
      const yb = mb.pubYear > 0 ? mb.pubYear : 9999;
      return ya - yb || mb.relevance - ma.relevance || mb.quality - ma.quality || a.idx - b.idx;
    }
    // Default: recommend
    return mb.recommend - ma.recommend || mb.relevance - ma.relevance || mb.pubYear - ma.pubYear || a.idx - b.idx;
  });

  return scored.map((s) =>
    Object.assign({}, s.book, {
      _match: {
        score: Math.round(s.meta.relevance),
        recommend: Math.round(s.meta.recommend),
        coverage: Number(s.meta.coverage.toFixed(2)),
        exactTitle: s.meta.exactTitle,
        matchedFields: s.meta.matchedFields,
        matchedTerms: s.meta.matchedTerms,
        pubYear: s.meta.pubYear,
        availCount: s.meta.availCount,
        validTotal: s.meta.validTotal,
      },
    })
  );
}

// Build up to 4 deduplicated OPAC recall queries for Baidu-style multi-field matching.
function buildRecallPlan(parsed, baseFilters) {
  const plan = [];
  const seen = new Set();
  const add = (fields, size) => {
    if (plan.length >= 4) return;
    const req = Object.assign({}, baseFilters, fields, { page: 1, size: size || 50, sort: 'desc' });
    const sig = JSON.stringify(req);
    if (seen.has(sig)) return;
    seen.add(sig);
    plan.push(req);
  };

  // Explicit single-field scope selected by user
  if (parsed.scope !== 'all') {
    const val = parsed.scope === 'standardNumber' ? parsed.isbn || parsed.raw : parsed.raw;
    add({ [parsed.scope]: val }, 60);
    // If user entered space-separated tokens in explicit title mode, also recall by longest token
    if (parsed.scope === 'title' && parsed.terms.length > 1) {
      const sorted = parsed.terms.slice().sort((a, b) => b.length - a.length);
      add({ title: sorted[0] }, 60);
    }
    return plan;
  }

  // Structured intents
  if (parsed.intent === 'isbn' || (parsed.isbn && !parsed.terms.length)) {
    add({ standardNumber: parsed.isbn }, 40);
    return plan;
  }
  if (parsed.intent === 'callNumber' || (parsed.callNumber && !parsed.terms.length)) {
    add({ classNumber: parsed.callNumber }, 60);
    return plan;
  }

  const terms = parsed.terms.length ? parsed.terms : parsed.chunks;
  if (!terms.length) return plan;

  // Single-term smart recall
  if (terms.length === 1) {
    const t = terms[0];
    if (parsed.publisherHint) {
      const pubCore = t.replace(/(出版社|出版公司)$/, '') || t;
      add({ publisher: pubCore }, 60);
      add({ title: t }, 40);
    } else if (parsed.authorHints.length) {
      add({ authors: t }, 60);
      add({ title: t }, 40);
    } else {
      add({ title: t }, 60);
      if (t.length >= 2 && t.length <= 10 && !/\d/.test(t)) {
        add({ authors: t }, 40);
      }
      if (parsed.callNumber) add({ classNumber: parsed.callNumber }, 40);
    }
    return plan;
  }

  // Multi-term recall (space-separated or Chinese-segmented)
  const authorHint = parsed.authorHints[0] || '';
  const pubHint = parsed.publisherHint || '';
  const nonAuthor = terms.filter((t) => t !== authorHint);
  const nonPub = terms.filter((t) => t !== pubHint);

  if (authorHint && nonAuthor.length) {
    const titleCand = nonAuthor.slice().sort((a, b) => b.length - a.length)[0];
    add({ title: titleCand, authors: authorHint }, 40);
    add({ title: titleCand }, 40);
    if (nonAuthor.length > 1) add({ title: nonAuthor.join('') }, 30);
    return plan;
  }

  if (pubHint && nonPub.length) {
    const pubCore = pubHint.replace(/(出版社|出版公司)$/, '') || pubHint;
    const titleCand = nonPub.slice().sort((a, b) => b.length - a.length)[0];
    add({ title: titleCand, publisher: pubCore }, 40);
    add({ title: titleCand }, 40);
    return plan;
  }

  if (terms.length === 2) {
    const [a, b] = terms;
    // Cross title+author pairs cover "作者 书名" and "书名 作者" regardless of order
    if (a.length <= 10 && b.length <= 16) add({ title: b, authors: a }, 30);
    if (b.length <= 10 && a.length <= 16) add({ title: a, authors: b }, 30);
    const [longer, shorter] = a.length >= b.length ? [a, b] : [b, a];
    add({ title: longer }, 45);
    if (shorter.length >= 2) add({ title: shorter }, 30);
    return plan;
  }

  // 3+ terms (e.g. "高中 物理 必修一" or "刘慈欣 三体 黑暗森林")
  const joined = terms.join('');
  const byLen = terms.slice().sort((a, b) => b.length - a.length);
  if (joined.length <= 16) add({ title: joined }, 30);
  add({ title: byLen[0] }, 45);
  if (byLen[1]) add({ title: byLen[1] }, 35);
  const maybeAuthor = terms.find((t) => t.length >= 2 && t.length <= 4 && /^[\u4e00-\u9fff]+$/.test(t) && t !== byLen[0]);
  if (maybeAuthor) add({ authors: maybeAuthor }, 30);
  else if (byLen[2] && byLen[2].length >= 2) add({ title: byLen[2] }, 30);

  return plan;
}

// Instant Baidu-style autocomplete suggestions (zero network latency).
function suggest(rawInput, history) {
  const raw = cleanText(rawInput);
  const hist = Array.isArray(history) ? history : [];
  const out = [];
  const seen = new Set();
  const push = (text, kind, extra) => {
    const key = text.toLowerCase();
    if (!key || seen.has(key) || out.length >= 8) return;
    seen.add(key);
    out.push(Object.assign({ text, kind }, extra || {}));
  };

  if (!raw) {
    for (const h of hist.slice(0, 4)) {
      const kw = typeof h === 'string' ? h : h && h.kw;
      if (kw) push(kw, '最近');
    }
    for (const item of LEX.HOT_QUERIES) push(item.text, item.tag);
    return out;
  }

  const low = raw.toLowerCase();

  // Structured quick actions
  const isbn = extractIsbn(raw);
  if (isbn) push(isbn, 'ISBN', { scope: 'standardNumber' });
  else if (/^97[89][\d\-]{3,}$/.test(raw)) push(raw, 'ISBN 检索', { scope: 'standardNumber' });

  if (isCallNumber(raw)) push(raw.toUpperCase(), '索书号', { scope: 'classNumber' });

  // Recent history prefix/contains matches
  for (const h of hist) {
    const kw = typeof h === 'string' ? h : h && h.kw;
    if (kw && kw.toLowerCase().includes(low) && kw.toLowerCase() !== low) {
      push(kw, '最近');
    }
  }

  // Multi-word completion: complete the trailing token while keeping leading prefix
  const spaceIdx = raw.lastIndexOf(' ');
  const prefix = spaceIdx >= 0 ? raw.slice(0, spaceIdx + 1) : '';
  const tail = (spaceIdx >= 0 ? raw.slice(spaceIdx + 1) : raw).toLowerCase();

  if (tail) {
    const exactPrefix = [];
    const contains = [];
    for (const item of LEX.SUGGEST_ITEMS) {
      if (item.key.startsWith(tail)) exactPrefix.push(item);
      else if (tail.length >= 2 && item.key.includes(tail)) contains.push(item);
    }
    exactPrefix.sort((a, b) => b.weight - a.weight || a.text.length - b.text.length);
    contains.sort((a, b) => b.weight - a.weight || a.text.length - b.text.length);
    for (const item of exactPrefix.concat(contains)) {
      push(prefix + item.text, item.kind);
      if (out.length >= 8) break;
    }
  }

  return out;
}

class SmartSearchEngine {
  constructor(opac) {
    this.opac = opac;
    this.poolCache = new Map(); // cacheKey -> { at, books, serverTotal, parsed, multiRecall }
  }

  clearCache() {
    this.poolCache.clear();
  }

  _getPool(key) {
    const entry = this.poolCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.at > POOL_TTL_MS) {
      this.poolCache.delete(key);
      return null;
    }
    // LRU touch
    this.poolCache.delete(key);
    this.poolCache.set(key, entry);
    return entry;
  }

  _setPool(key, value) {
    if (this.poolCache.size >= MAX_POOL_CACHE) {
      const oldest = this.poolCache.keys().next().value;
      if (oldest != null) this.poolCache.delete(oldest);
    }
    this.poolCache.set(key, Object.assign({ at: Date.now() }, value));
  }

  async search(params) {
    const p = params || {};
    const page = Math.max(1, parseInt(p.page, 10) || 1);
    const size = Math.min(40, Math.max(1, parseInt(p.size, 10) || 20));
    const scope = VALID_SCOPES.has(p.scope) ? p.scope : 'all';
    const sortMode = VALID_SORTS.has(p.sortMode) ? p.sortMode : 'recommend';
    const parsed = parseQuery(p.q || '', scope);

    const baseFilters = {};
    if (p.docType != null && p.docType !== '' && p.docType !== 0 && p.docType !== '0') {
      baseFilters.docType = String(p.docType);
    }
    if (p.classCode) baseFilters.classNumber = String(p.classCode).trim();
    if (p.publisherFilter) baseFilters.publisher = String(p.publisherFilter).trim();
    if (p.authorFilter) baseFilters.authors = String(p.authorFilter).trim();
    if (p.publishYearBegin) baseFilters.publishYearBegin = String(p.publishYearBegin).trim();
    if (p.publishYearEnd) baseFilters.publishYearEnd = String(p.publishYearEnd).trim();

    // 1. Browse mode (no keyword): fast server pass-through for chronological sorts,
    //    60-book ranked pool for recommend/available on top pages.
    if (!parsed.raw) {
      if (sortMode === 'year_desc' || sortMode === 'year_asc') {
        const res = await this.opac.query(
          Object.assign({}, baseFilters, { page, size, sort: sortMode === 'year_asc' ? 'asc' : 'desc' })
        );
        const list = rankBooks(res.list || [], parsed, sortMode);
        return {
          list,
          paging: res.paging,
          parsed,
        };
      }

      // Recommend / Available browse mode: use a cached 60-item pool for pages 1..3
      const browseKey = `browse|${JSON.stringify(baseFilters)}`;
      if (page <= 3) {
        let entry = this._getPool(browseKey);
        if (!entry) {
          const res = await this.opac.query(Object.assign({}, baseFilters, { page: 1, size: 60, sort: 'desc' }));
          entry = {
            books: res.list || [],
            serverTotal: (res.paging && res.paging.total) || 0,
          };
          this._setPool(browseKey, entry);
        }
        const ranked = rankBooks(entry.books, parsed, sortMode);
        const start = (page - 1) * size;
        const slice = ranked.slice(start, start + size);
        const total = Math.max(entry.serverTotal, ranked.length);
        return {
          list: slice,
          paging: {
            total,
            pageTotal: Math.max(1, Math.ceil(total / size)),
            page,
            size,
            poolSize: ranked.length,
          },
          parsed,
        };
      }

      // Page 4+ browse fallback: native server pagination with per-page ranking
      const res = await this.opac.query(Object.assign({}, baseFilters, { page, size, sort: 'desc' }));
      return {
        list: rankBooks(res.list || [], parsed, sortMode),
        paging: res.paging,
        parsed,
      };
    }

    // 2. Smart Search mode (keyword present): parallel multi-branch recall + cached pool
    const poolKey = `search|${scope}|${parsed.raw.toLowerCase()}|${JSON.stringify(baseFilters)}`;
    let entry = this._getPool(poolKey);

    if (!entry) {
      const plan = buildRecallPlan(parsed, baseFilters);
      const settled = await Promise.allSettled(plan.map((req) => this.opac.query(req)));

      const byId = new Map();
      let maxServerTotal = 0;
      let anySucceeded = false;
      let firstErr = null;

      for (const s of settled) {
        if (s.status === 'fulfilled') {
          anySucceeded = true;
          const r = s.value;
          const t = (r.paging && r.paging.total) || 0;
          if (t > maxServerTotal) maxServerTotal = t;
          for (const b of r.list || []) {
            if (!byId.has(b.biblioId)) byId.set(b.biblioId, b);
          }
        } else if (!firstErr) {
          firstErr = s.reason;
        }
      }

      // Broad fallback if initial recall returned 0 hits
      if (anySucceeded && byId.size === 0 && scope === 'all') {
        const fbReqs = [];
        if (parsed.terms.length === 1) {
          fbReqs.push(Object.assign({}, baseFilters, { seriesTitle: parsed.terms[0], page: 1, size: 40, sort: 'desc' }));
          fbReqs.push(Object.assign({}, baseFilters, { publisher: parsed.terms[0], page: 1, size: 40, sort: 'desc' }));
          // Character bigram fallback for compound Chinese words without spaces
          if (/^[\u4e00-\u9fff]{4,}$/.test(parsed.terms[0])) {
            fbReqs.push(Object.assign({}, baseFilters, { title: parsed.terms[0].slice(0, 2), page: 1, size: 50, sort: 'desc' }));
          }
        }
        if (fbReqs.length) {
          const fb = await Promise.allSettled(fbReqs.map((req) => this.opac.query(req)));
          for (const s of fb) {
            if (s.status === 'fulfilled') {
              const r = s.value;
              const t = (r.paging && r.paging.total) || 0;
              if (t > maxServerTotal) maxServerTotal = t;
              for (const b of r.list || []) {
                if (!byId.has(b.biblioId)) byId.set(b.biblioId, b);
              }
            }
          }
        }
      }

      if (!anySucceeded && firstErr) throw firstErr;

      const merged = [...byId.values()];
      entry = {
        books: merged,
        serverTotal: plan.length === 1 ? maxServerTotal : Math.max(merged.length, Math.min(maxServerTotal, merged.length)),
        multiRecall: plan.length > 1,
        singlePlanReq: plan.length === 1 ? plan[0] : null,
      };
      this._setPool(poolKey, entry);
    }

    // Score & sort the candidate pool according to selected sortMode
    let ranked = rankBooks(entry.books, parsed, sortMode);

    // If multi-term search produced both full-coverage matches and low-relevance noise,
    // keep everything with positive relevance (and drop zero-score noise if better matches exist).
    const positive = ranked.filter((b) => b._match && b._match.score > 0);
    if (positive.length > 0) ranked = positive;

    const start = (page - 1) * size;
    // If single-branch query has deeper pages beyond the cached pool, fetch directly from server.
    if (start >= ranked.length && entry.singlePlanReq && page > 1) {
      const res = await this.opac.query(
        Object.assign({}, entry.singlePlanReq, {
          page,
          size,
          sort: sortMode === 'year_asc' ? 'asc' : 'desc',
        })
      );
      return {
        list: rankBooks(res.list || [], parsed, sortMode),
        paging: res.paging,
        parsed,
      };
    }

    const total = entry.multiRecall ? ranked.length : Math.max(entry.serverTotal, ranked.length);
    return {
      list: ranked.slice(start, start + size),
      paging: {
        total,
        pageTotal: Math.max(1, Math.ceil(total / size)),
        page,
        size,
        poolSize: ranked.length,
      },
      parsed,
    };
  }
}

module.exports = {
  SmartSearchEngine,
  parseQuery,
  scoreBook,
  rankBooks,
  buildRecallPlan,
  suggest,
  extractPublishYear,
  VALID_SCOPES,
  VALID_SORTS,
};
