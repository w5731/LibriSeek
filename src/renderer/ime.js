/*
 * Pinyin input engine with accessibility support:
 * - Full pinyin, partial last syllable, initials abbreviation (hlm -> 红楼梦),
 *   mixed forms (honglm), apostrophe separators and associative next-word suggestions.
 * - Fuzzy Pinyin (模糊音): front/back nasals (an/ang, en/eng, in/ing, ian/iang, uan/uang),
 *   flat/retroflex initials (z/zh, c/ch, s/sh), southern/Fujian pairs (f/h, n/l, r/l),
 *   and u/v tolerance (lu/lv, nu/nv, jv/ju, qv/qu, xv/xu, yv/yu).
 * - Typo & key-order correction (纠错与前后按反容错): adjacent-letter transpositions
 *   (snati/zhognguo/lsihi/xiyuoji/hzongguo), touchscreen double-taps (ssanti/zhonngguo),
 *   QWERTY neighbor-key slips (sanri/samti/lidhi), stray extra letters (saznti),
 *   and missing vowels/nasals (zhngguo/honglumeng) — plus T9 fuzzy support.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PinyinIME = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const INITIALS2 = ['zh', 'ch', 'sh'];
  const MAX_TOKENS = 24;
  const MAX_SEGMENTATIONS = 24;

  const T9_MAP = {
    a: '2', b: '2', c: '2',
    d: '3', e: '3', f: '3',
    g: '4', h: '4', i: '4',
    j: '5', k: '5', l: '5',
    m: '6', n: '6', o: '6',
    p: '7', q: '7', r: '7', s: '7',
    t: '8', u: '8', v: '8',
    w: '9', x: '9', y: '9', z: '9',
  };

  // QWERTY neighbor keys matching our touchscreen full-pinyin layout
  const QWERTY_NEAR = {
    q: 'wa',
    w: 'qesa',
    e: 'wrsd',
    r: 'etdf',
    t: 'ryfg',
    y: 'tugh',
    u: 'yihj',
    i: 'uojk',
    o: 'ipkl',
    p: 'ol',
    a: 'qwsz',
    s: 'awedxz',
    d: 'serfcx',
    f: 'drtgvc',
    g: 'ftyhbv',
    h: 'gyujnb',
    j: 'huikmn',
    k: 'jiolm',
    l: 'kop',
    z: 'asx',
    x: 'zsdc',
    c: 'xdfv',
    v: 'cfgb',
    b: 'vghn',
    n: 'bhjm',
    m: 'njk',
  };

  const INSERT_CHARS = ['a', 'e', 'i', 'o', 'u', 'n', 'g', 'h'];

  // Fuzzy initial mapping (symmetric valid pairs; n<->l and r<->l, not n<->r)
  const FUZZY_INIT_VARIANTS = {
    zh: ['zh', 'z'],
    z: ['z', 'zh'],
    ch: ['ch', 'c'],
    c: ['c', 'ch'],
    sh: ['sh', 's'],
    s: ['s', 'sh'],
    f: ['f', 'h'],
    h: ['h', 'f'],
    n: ['n', 'l'],
    r: ['r', 'l'],
    l: ['l', 'n', 'r'],
  };

  function toT9(str) {
    let out = '';
    for (let i = 0; i < str.length; i++) out += T9_MAP[str[i]] || '';
    return out;
  }

  function fuzzyInitialChar(ch) {
    if (ch === 'f') return 'h';
    if (ch === 'n' || ch === 'r') return 'l';
    return ch;
  }

  function splitInitialFinal(syl) {
    if (syl.length >= 2 && (syl.startsWith('zh') || syl.startsWith('ch') || syl.startsWith('sh'))) {
      return [syl.slice(0, 2), syl.slice(2)];
    }
    const c0 = syl[0];
    if ('bpmfdtnlgkhjqxrzcsyw'.indexOf(c0) >= 0) {
      return [c0, syl.slice(1)];
    }
    return ['', syl];
  }

  function finalFuzzyVariants(init, fin) {
    const out = [fin];
    const add = (f) => {
      if (f && out.indexOf(f) < 0) out.push(f);
    };
    // Front/back nasals: an<->ang, en<->eng, in<->ing (also covers ian<->iang, uan<->uang)
    if (fin.endsWith('ang')) add(fin.slice(0, -1));
    else if (fin.endsWith('an')) add(fin + 'g');
    else if (fin.endsWith('eng')) add(fin.slice(0, -1));
    else if (fin.endsWith('en')) add(fin + 'g');
    else if (fin.endsWith('ing')) add(fin.slice(0, -1));
    else if (fin.endsWith('in')) add(fin + 'g');

    // u <-> v tolerance for l/n/j/q/x/y (lu/lv, nu/nv, lue/lve, jv/ju, qv/qu, xv/xu, yv/yu)
    if (init === 'l' || init === 'n' || init === 'j' || init === 'q' || init === 'x' || init === 'y') {
      if (fin.indexOf('v') >= 0) add(fin.replace(/v/g, 'u'));
      if (fin.indexOf('u') >= 0) add(fin.replace(/u/g, 'v'));
    }
    return out;
  }

  function PinyinIME(rawDict, opts) {
    opts = opts || {};
    this.fuzzyEnabled = opts.fuzzy !== false;
    this.correctEnabled = opts.correct !== false;
    this.syllables = new Set();
    this.prefixes = new Set();
    this.fuzzySyllables = new Set(); // valid syllables + synthetic fuzzy spellings (fong, zuang, din, lue, jv...)
    this.fuzzyPrefixes = new Set();
    this.fuzzyMap = new Map(); // any valid or synthetic fuzzy syllable -> Set of valid canonical syllables
    this.buckets = new Map(); // exact initials key -> entries
    this.fuzzyBuckets = new Map(); // coarse fuzzy initials key -> entries
    this.t9Buckets = new Map(); // first-two-digits key -> entries
    this.t9Syllables = new Map(); // digits -> Set of full syllables
    this.t9Prefixes = new Set();
    this.byFirstChar = new Map(); // first char -> multi-char entries
    this.maxWord = 1;
    this._load(rawDict);
  }

  PinyinIME.prototype._load = function (raw) {
    const lines = raw.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const parts = lines[i].split('\t');
      if (parts.length < 3) continue;
      const word = parts[0];
      const syl = parts[1].split(' ');
      const entry = { word: word, syl: syl, w: Number(parts[2]) || 1 };
      let key = '';
      let fkey = '';
      for (let j = 0; j < syl.length; j++) {
        const c0 = syl[j][0];
        key += c0;
        fkey += fuzzyInitialChar(c0);
        if (syl.length === 1) this.syllables.add(syl[j]);
      }
      entry.t9k = toT9(key);
      let b = this.buckets.get(key);
      if (!b) this.buckets.set(key, (b = []));
      b.push(entry);

      let fb = this.fuzzyBuckets.get(fkey);
      if (!fb) this.fuzzyBuckets.set(fkey, (fb = []));
      fb.push(entry);

      const t2 = entry.t9k.slice(0, 2);
      let tb = this.t9Buckets.get(t2);
      if (!tb) this.t9Buckets.set(t2, (tb = []));
      tb.push(entry);

      if (syl.length > 1) {
        const first = word[0];
        let f = this.byFirstChar.get(first);
        if (!f) this.byFirstChar.set(first, (f = []));
        f.push(entry);
        if (syl.length > this.maxWord) this.maxWord = syl.length;
      }
    }

    for (const s of this.syllables) {
      for (let k = 1; k <= s.length; k++) this.prefixes.add(s.slice(0, k));
      const d = toT9(s);
      for (let k = 1; k <= d.length; k++) this.t9Prefixes.add(d.slice(0, k));
      let set = this.t9Syllables.get(d);
      if (!set) this.t9Syllables.set(d, (set = new Set()));
      set.add(s);
    }

    this._buildFuzzyTables();

    for (const b of this.buckets.values()) b.sort((a, c) => c.w - a.w);
    for (const fb of this.fuzzyBuckets.values()) fb.sort((a, c) => c.w - a.w);
    for (const tb of this.t9Buckets.values()) tb.sort((a, c) => c.w - a.w);
    for (const f of this.byFirstChar.values()) f.sort((a, c) => c.w - a.w);
  };

  PinyinIME.prototype._buildFuzzyTables = function () {
    const addMapping = (typed, canonical) => {
      let set = this.fuzzyMap.get(typed);
      if (!set) this.fuzzyMap.set(typed, (set = new Set()));
      set.add(canonical);
      this.fuzzySyllables.add(typed);
    };

    for (const canon of this.syllables) {
      addMapping(canon, canon);
      const [init, fin] = splitInitialFinal(canon);
      const initVars = FUZZY_INIT_VARIANTS[init] || [init];
      const finVars = finalFuzzyVariants(init, fin);

      for (const iv of initVars) {
        for (const fv of finVars) {
          const typed = iv + fv;
          if (!typed) continue;
          // Keep valid syllables AND plausible synthetic fuzzy aliases (e.g. fong->hong, zuang->zhuang, din->ding, lue->lve, jv->ju)
          addMapping(typed, canon);
        }
      }
    }

    for (const fs of this.fuzzySyllables) {
      for (let k = 1; k <= fs.length; k++) this.fuzzyPrefixes.add(fs.slice(0, k));
    }
  };

  // Split letters into tokens. Each token is a full syllable, a lone initial or
  // (for the last token) a syllable prefix. Returns segmentations ordered by quality.
  PinyinIME.prototype.segment = function (input, allowFuzzyAliases) {
    const results = [];
    const self = this;
    const sylSet = allowFuzzyAliases ? this.fuzzySyllables : this.syllables;
    const preSet = allowFuzzyAliases ? this.fuzzyPrefixes : this.prefixes;
    const chunks = input.split("'").filter(Boolean);

    function walkChunk(chunk, pos, acc, out) {
      if (out.length >= MAX_SEGMENTATIONS * 4 || acc.length > MAX_TOKENS) return;
      if (pos === chunk.length) {
        out.push(acc.slice());
        return;
      }
      let matched = false;
      for (let len = Math.min(6, chunk.length - pos); len >= 1; len--) {
        const piece = chunk.slice(pos, pos + len);
        const isLast = pos + len === chunk.length;
        if (sylSet.has(piece)) {
          matched = true;
          const isSynth = allowFuzzyAliases && !self.syllables.has(piece);
          acc.push({ t: piece, full: true, synth: isSynth });
          walkChunk(chunk, pos + len, acc, out);
          acc.pop();
        } else if (isLast && preSet.has(piece)) {
          matched = true;
          acc.push({ t: piece, full: false, synth: false });
          walkChunk(chunk, pos + len, acc, out);
          acc.pop();
        }
      }
      // Lone initial as abbreviation (zh/ch/sh or a single consonant)
      const two = chunk.slice(pos, pos + 2);
      if (INITIALS2.indexOf(two) >= 0) {
        acc.push({ t: two, full: false, synth: false });
        walkChunk(chunk, pos + 2, acc, out);
        acc.pop();
      }
      const one = chunk[pos];
      if (!matched || 'aeiouv'.indexOf(one) < 0) {
        if (preSet.has(one)) {
          acc.push({ t: one, full: false, synth: false });
          walkChunk(chunk, pos + 1, acc, out);
          acc.pop();
        }
      }
    }

    // Beam-DP segmentation for long chunks (> 14 letters) so long sentences never hit DFS cap
    function beamSegmentChunk(chunk) {
      const L = chunk.length;
      const BEAM = 10;
      const dp = new Array(L + 1);
      dp[0] = [{ seg: [], score: 0 }];
      for (let pos = 0; pos < L; pos++) {
        const states = dp[pos];
        if (!states || !states.length) continue;
        const cands = [];
        let matched = false;
        for (let len = Math.min(6, L - pos); len >= 1; len--) {
          const piece = chunk.slice(pos, pos + len);
          const isLast = pos + len === L;
          if (sylSet.has(piece)) {
            matched = true;
            const isSynth = allowFuzzyAliases && !self.syllables.has(piece);
            cands.push({ tok: { t: piece, full: true, synth: isSynth }, len, cost: 2 + (isSynth ? 1.5 : 0) });
          } else if (isLast && preSet.has(piece)) {
            matched = true;
            cands.push({ tok: { t: piece, full: false, synth: false }, len, cost: 5 });
          }
        }
        const two = chunk.slice(pos, pos + 2);
        if (INITIALS2.indexOf(two) >= 0) {
          cands.push({ tok: { t: two, full: false, synth: false }, len: 2, cost: 5 });
        }
        const one = chunk[pos];
        if ((!matched || 'aeiouv'.indexOf(one) < 0) && preSet.has(one)) {
          cands.push({ tok: { t: one, full: false, synth: false }, len: 1, cost: 5 });
        }
        for (let s = 0; s < states.length; s++) {
          const st = states[s];
          if (st.seg.length >= MAX_TOKENS) continue;
          for (let c = 0; c < cands.length; c++) {
            const cand = cands[c];
            const nextPos = pos + cand.len;
            const nextCost = st.score + cand.cost;
            let bucket = dp[nextPos];
            if (!bucket) dp[nextPos] = bucket = [];
            bucket.push({ seg: st.seg.concat(cand.tok), score: nextCost });
          }
        }
        for (let k = pos + 1; k <= Math.min(L, pos + 6); k++) {
          if (dp[k] && dp[k].length > BEAM * 2) {
            dp[k].sort((a, b) => a.score - b.score);
            dp[k].length = BEAM;
          }
        }
      }
      const fin = dp[L] || [];
      fin.sort((a, b) => a.score - b.score);
      const out = [];
      const seen = new Set();
      for (let i = 0; i < fin.length && out.length < MAX_SEGMENTATIONS; i++) {
        const key = fin[i].seg.map((x) => x.t).join("'");
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(fin[i].seg);
      }
      return out;
    }

    let combos = [[]];
    for (const chunk of chunks) {
      let segs;
      if (chunk.length > 14) {
        segs = beamSegmentChunk(chunk);
      } else {
        segs = [];
        walkChunk(chunk, 0, [], segs);
        segs.sort(segCompare);
      }
      if (!segs.length) return [];
      const next = [];
      for (const c of combos) {
        for (const s of segs.slice(0, MAX_SEGMENTATIONS)) {
          if (c.length + s.length > MAX_TOKENS) continue;
          next.push(c.concat(s.map((tok, i) => (i === 0 && c.length ? Object.assign({}, tok, { sep: true }) : tok))));
          if (next.length >= MAX_SEGMENTATIONS * 2) break;
        }
      }
      if (!next.length) return [];
      combos = next;
    }
    combos.sort(segCompare);
    for (const c of combos.slice(0, MAX_SEGMENTATIONS)) results.push(c);
    return results;
  };

  // Describe best segmentation with exact character offsets in rawInput (for interactive UI splitting).
  PinyinIME.prototype.describeSegmentation = function (rawInput) {
    const input = String(rawInput || '').toLowerCase().replace(/[^a-z']/g, '');
    if (!input) return { tokens: [], formatted: '', broken: 0 };
    const segs = this.segment(input, this.fuzzyEnabled);
    const top = segs[0] || [];
    const tokens = [];
    let cursor = 0;
    for (let i = 0; i < top.length; i++) {
      let manualBefore = false;
      while (cursor < input.length && input[cursor] === "'") {
        manualBefore = true;
        cursor++;
      }
      const start = cursor;
      const len = top[i].t.length;
      cursor += len;
      let manualAfter = false;
      if (cursor < input.length && input[cursor] === "'") manualAfter = true;
      tokens.push({
        t: top[i].t,
        full: !!top[i].full,
        synth: !!top[i].synth,
        start,
        end: start + len,
        manualBefore,
        manualAfter,
      });
    }
    const formatted = tokens.map((x) => x.t).join("'");
    return { tokens, formatted, broken: segBrokenCount(top) };
  };

  function segScore(seg) {
    let partial = 0;
    let synth = 0;
    for (const t of seg) {
      if (!t.full) partial++;
      if (t.synth) synth++;
    }
    return seg.length * 2 + partial * 3 + synth * 1.5;
  }
  function segCompare(a, b) {
    return segScore(a) - segScore(b);
  }

  function matchesExact(entry, tokens, start) {
    for (let i = 0; i < entry.syl.length; i++) {
      const tok = tokens[start + i];
      const s = entry.syl[i];
      if (tok.full ? s !== tok.t : s.indexOf(tok.t) !== 0) return false;
    }
    return true;
  }

  // Returns -1 if no match, or count of fuzzy-matched syllables (0 = exact).
  PinyinIME.prototype._fuzzyMatchCount = function (entry, tokens, start) {
    let fuzzyCount = 0;
    for (let i = 0; i < entry.syl.length; i++) {
      const tok = tokens[start + i];
      const s = entry.syl[i];
      if (tok.full) {
        if (s === tok.t) continue;
        const equiv = this.fuzzyMap.get(tok.t);
        if (!equiv || !equiv.has(s)) return -1;
        fuzzyCount++;
      } else {
        if (s.indexOf(tok.t) === 0) continue;
        // Support fuzzy initial abbreviation (e.g. z/zh, c/ch, s/sh, f/h, n/l, r/l) or fuzzy prefix
        if (tok.t.length === 1) {
          const ivs = FUZZY_INIT_VARIANTS[tok.t];
          if (!ivs || !ivs.some((iv) => s.indexOf(iv) === 0)) return -1;
          fuzzyCount++;
        } else if (INITIALS2.indexOf(tok.t) >= 0) {
          if (s[0] !== tok.t[0]) return -1;
          fuzzyCount++;
        } else {
          // Multi-char prefix like "huj" or "zongg"
          const [tInit, tFin] = splitInitialFinal(tok.t);
          const ivs = FUZZY_INIT_VARIANTS[tInit] || [tInit];
          let ok = false;
          for (const iv of ivs) {
            if (s.indexOf(iv + tFin) === 0) {
              ok = true;
              break;
            }
          }
          if (!ok) return -1;
          fuzzyCount++;
        }
      }
    }
    return fuzzyCount;
  };

  PinyinIME.prototype._lookup = function (tokens, start, count, limit) {
    let key = '';
    for (let i = 0; i < count; i++) key += tokens[start + i].t[0];
    const bucket = this.buckets.get(key);
    const out = [];
    if (!bucket) return out;
    for (let i = 0; i < bucket.length && out.length < limit; i++) {
      if (matchesExact(bucket[i], tokens, start)) out.push(bucket[i]);
    }
    return out;
  };

  PinyinIME.prototype._lookupFuzzy = function (tokens, start, count, limit) {
    let fkey = '';
    for (let i = 0; i < count; i++) fkey += fuzzyInitialChar(tokens[start + i].t[0]);
    const bucket = this.fuzzyBuckets.get(fkey);
    const out = [];
    if (!bucket) return out;
    for (let i = 0; i < bucket.length && out.length < limit; i++) {
      const fc = this._fuzzyMatchCount(bucket[i], tokens, start);
      if (fc >= 0) out.push({ entry: bucket[i], fuzzyCount: fc });
    }
    return out;
  };

  function letterLen(tokens, count) {
    let n = 0;
    for (let i = 0; i < count; i++) n += tokens[i].t.length + (tokens[i].sep ? 1 : 0);
    return n;
  }

  // Best full-coverage sentence with quality metrics using dynamic programming over one segmentation.
  PinyinIME.prototype._sentenceInfo = function (tokens, useFuzzy) {
    const n = tokens.length;
    if (!n) return null;
    const isPureAbbrev = n >= 2 && tokens.every((t) => !t.full && t.t.length === 1);
    const best = new Array(n + 1).fill(null);
    best[0] = { score: 0, text: '', wordCount: 0, singleCount: 0, fuzzyCount: 0 };
    for (let i = 0; i < n; i++) {
      if (!best[i]) continue;
      for (let len = 1; len <= Math.min(this.maxWord, n - i); len++) {
        // Penalize non-final broken/partial fragments (e.g. "sh" in "shna") so typo repairs cleanly outrank them
        let brokenPen = 0;
        if (!isPureAbbrev) {
          for (let k = i; k < i + len; k++) {
            if (!tokens[k].full && k < n - 1) brokenPen += 3.8;
          }
        }
        const exact = this._lookup(tokens, i, len, 1)[0];
        let bestCand = null;
        let bestStep = -Infinity;
        let bestFuzzy = 0;

        if (exact) {
          const step = Math.log(exact.w + 1) - 14.5 + (len > 1 ? (len - 1) * 3.8 : -2.2) - brokenPen;
          bestCand = exact;
          bestStep = step;
        }
        if (useFuzzy) {
          const fh = this._lookupFuzzy(tokens, i, len, 1)[0];
          if (fh && fh.entry) {
            const fPen = fh.fuzzyCount * (len > 1 ? 2.6 : 4.2);
            const fStep = Math.log(fh.entry.w + 1) - 14.5 + (len > 1 ? (len - 1) * 3.8 : -2.2) - fPen - brokenPen;
            if (fStep > bestStep) {
              bestCand = fh.entry;
              bestStep = fStep;
              bestFuzzy = fh.fuzzyCount;
            }
          }
        }
        if (!bestCand) continue;
        const score = best[i].score + bestStep;
        if (!best[i + len] || best[i + len].score < score) {
          best[i + len] = {
            score,
            text: best[i].text + bestCand.word,
            wordCount: best[i].wordCount + 1,
            singleCount: best[i].singleCount + (len === 1 ? 1 : 0),
            fuzzyCount: best[i].fuzzyCount + bestFuzzy,
          };
        }
      }
    }
    if (!best[n]) return null;
    const res = best[n];
    res.avgWordLen = n / Math.max(1, res.wordCount);
    return res;
  };

  PinyinIME.prototype._sentence = function (tokens, useFuzzy) {
    const info = this._sentenceInfo(tokens, useFuzzy);
    return info ? info.text : null;
  };

  // Evaluate whole-input dictionary matches from precomputed segmentations.
  PinyinIME.prototype._scoreSegs = function (segs, allowFuzzy, singleLimit) {
    if (!segs || !segs.length) return { segs: [], whole: [], exactWhole: [], top: null };
    const top = segs[0];
    const exactWhole = [];
    const fuzzyWhole = [];
    const seenExact = new Map();
    const seenFuzzy = new Map();
    const singleCap = Math.max(singleLimit || 120, 900);

    for (const seg of segs) {
      if (seg.length > this.maxWord) continue;
      let partial = 0;
      for (const t of seg) if (!t.full) partial++;
      const partialPen = Math.pow(0.35, partial);

      const exactCap = seg.length === 1 ? singleCap : 28;
      const exactHits = this._lookup(seg, 0, seg.length, exactCap);
      for (const e of exactHits) {
        const s = e.w * partialPen;
        if (!seenExact.has(e.word) || s > seenExact.get(e.word)) {
          seenExact.set(e.word, s);
        }
      }

      if (allowFuzzy) {
        const fuzzyCap = seg.length === 1 ? 64 : 18;
        const fuzzyHits = this._lookupFuzzy(seg, 0, seg.length, fuzzyCap);
        for (const fh of fuzzyHits) {
          if (fh.fuzzyCount === 0) continue; // already counted as exact
          const basePen = seg.length === 1 ? 0.035 : Math.pow(0.18, fh.fuzzyCount);
          const s = fh.entry.w * partialPen * basePen;
          if (!seenFuzzy.has(fh.entry.word) || s > seenFuzzy.get(fh.entry.word)) {
            seenFuzzy.set(fh.entry.word, s);
          }
        }
      }
    }

    for (const [word, s] of seenFuzzy.entries()) {
      const exactS = seenExact.get(word);
      if (exactS == null) {
        fuzzyWhole.push({ word, s, fuzzy: true });
      } else if (s > exactS * 2) {
        // e.g. 绿 has a rare exact reading "lu" (绿林) and a much more frequent fuzzy reading "lv"
        seenExact.delete(word);
        fuzzyWhole.push({ word, s, fuzzy: true });
      }
    }
    exactWhole.length = 0;
    for (const [word, s] of seenExact.entries()) exactWhole.push({ word, s, fuzzy: false });
    exactWhole.sort((a, b) => b.s - a.s);
    fuzzyWhole.sort((a, b) => b.s - a.s);

    let whole;
    if (top.length === 1) {
      // Keep top frequent exact chars first, weave in top high-frequency fuzzy chars (e.g. lu -> 绿/女/如),
      // then preserve ALL remaining exact & rare 41448 characters so no character is ever truncated.
      const headCount = Math.min(exactWhole.length, 20);
      const headExact = exactWhole.slice(0, headCount);
      const tailExact = exactWhole.slice(headCount);
      const topFuzzy = fuzzyWhole.filter((f) => f.s >= 800).slice(0, 10);
      const topFuzzySet = new Set(topFuzzy.map((f) => f.word));
      const restFuzzy = fuzzyWhole.filter((f) => !topFuzzySet.has(f.word));
      whole = headExact.concat(topFuzzy, tailExact, restFuzzy);
    } else {
      whole = exactWhole.concat(fuzzyWhole).sort((a, b) => b.s - a.s);
    }
    return { segs, whole, exactWhole, top };
  };

  PinyinIME.prototype._scoreWholeString = function (str, allowFuzzy, singleLimit) {
    return this._scoreSegs(this.segment(str, allowFuzzy), allowFuzzy, singleLimit);
  };

  // Fast heuristic to tell how "broken" a segmentation is (count of partial non-final fragments)
  function segBrokenCount(seg) {
    if (!seg || !seg.length) return 99;
    let broken = 0;
    for (let i = 0; i < seg.length; i++) {
      if (!seg[i].full && i < seg.length - 1) broken++;
    }
    return broken;
  }

  // Generate prioritized typo-repaired pinyin variants for error correction & key-order swaps.
  PinyinIME.prototype._generateRepairs = function (input, topSeg) {
    const clean = input.replace(/'/g, '');
    const L = clean.length;
    if (L < 3 || L > 48) return [];

    const repairs = []; // { str, mult }
    const seen = new Set([clean]);
    const addRepair = (s, mult) => {
      if (!s || s.length < 2 || seen.has(s)) return;
      seen.add(s);
      repairs.push({ str: s, mult });
    };

    // Find error-prone character positions from broken tokens in topSeg first so long sentences focus edits precisely
    const hotPositions = new Set();
    const brokenPositions = new Set();
    if (topSeg && topSeg.length) {
      let pos = 0;
      for (let ti = 0; ti < topSeg.length; ti++) {
        const tok = topSeg[ti];
        const tLen = tok.t.length;
        if (!tok.full || tok.synth) {
          for (let p = Math.max(0, pos - 2); p < Math.min(L, pos + tLen + 4); p++) {
            hotPositions.add(p);
            if (!tok.full && ti < topSeg.length - 1) brokenPositions.add(p);
          }
        }
        pos += tLen;
      }
      if (hotPositions.size === 0 && L <= 22) {
        let p2 = 0;
        for (let ti = 0; ti < topSeg.length; ti++) {
          const t = topSeg[ti].t;
          for (let k = 0; k < t.length; k++) {
            if ('aeiouv'.indexOf(t[k]) >= 0) {
              hotPositions.add(p2 + k);
              if (p2 + k + 1 <= L) hotPositions.add(p2 + k + 1);
            }
          }
          p2 += t.length;
        }
      }
    }
    if (L <= 9) {
      for (let i = 0; i < L; i++) hotPositions.add(i);
    }

    // Tier A1: Collapse accidental double-taps (ssanti -> santi, santtii -> santi, zhonngguo -> zhongguo)
    if (/([a-z])\1/.test(clean)) {
      addRepair(clean.replace(/([a-z])\1+/g, '$1'), 0.42);
      for (let i = 0; i < L - 1; i++) {
        if (clean[i] === clean[i + 1]) {
          addRepair(clean.slice(0, i) + clean.slice(i + 1), 0.4);
        }
      }
    }

    // Tier A2: High-frequency Chinese typing inversions ("前后按反")
    const quickPatterns = [
      [/gn/g, 'ng', 0.42],
      [/hz/g, 'zh', 0.4],
      [/hc/g, 'ch', 0.4],
      [/hs/g, 'sh', 0.4],
      [/eu/g, 'ue', 0.38],
      [/oa/g, 'ao', 0.38],
      [/iou/g, 'iu', 0.38],
      [/uei/g, 'ui', 0.38],
      [/uen/g, 'un', 0.38],
    ];
    let combinedFix = clean;
    for (const [re, rep, mult] of quickPatterns) {
      if (re.test(clean)) {
        addRepair(clean.replace(re, rep), mult);
        combinedFix = combinedFix.replace(re, rep);
      }
    }
    if (combinedFix !== clean) addRepair(combinedFix, 0.38);

    // Tier B: Adjacent-letter transposition — prioritize hot/broken positions first for long sentences!
    const swapOrder = [];
    for (let i = 0; i < L - 1; i++) {
      if (clean[i] === clean[i + 1]) continue;
      if (brokenPositions.has(i) || brokenPositions.has(i + 1)) swapOrder.push(i);
    }
    if (L <= 24 || swapOrder.length === 0) {
      for (let i = 0; i < L - 1; i++) {
        if (clean[i] === clean[i + 1]) continue;
        if (!brokenPositions.has(i) && !brokenPositions.has(i + 1)) swapOrder.push(i);
      }
    }
    for (let k = 0; k < swapOrder.length; k++) {
      const i = swapOrder[k];
      const swapped = clean.slice(0, i) + clean[i + 1] + clean[i] + clean.slice(i + 2);
      addRepair(swapped, 0.32);
    }

    // Tier C: Delete 1 stray brushed key (saznti -> santi, shuxkue -> shuxue)
    if (L >= 4) {
      for (const i of hotPositions) {
        if (i < L) addRepair(clean.slice(0, i) + clean.slice(i + 1), 0.22);
      }
    }

    // Tier D: QWERTY neighbor-key substitution (sanri -> santi, samti -> santi, lidhi -> lishi, shucue -> shuxue)
    const sylCheck = this.fuzzyEnabled ? this.fuzzySyllables : this.syllables;
    const hasLocalSyllable = (str, idx) => {
      const startMin = Math.max(0, idx - 5);
      const endMax = Math.min(str.length, idx + 6);
      for (let s = startMin; s <= idx; s++) {
        for (let e = Math.max(idx + 1, s + 2); e <= Math.min(endMax, s + 6); e++) {
          if (sylCheck.has(str.slice(s, e))) return true;
        }
      }
      return false;
    };

    for (const i of hotPositions) {
      if (i >= L) continue;
      const near = QWERTY_NEAR[clean[i]];
      if (!near) continue;
      for (let j = 0; j < near.length; j++) {
        const alt = clean.slice(0, i) + near[j] + clean.slice(i + 1);
        if (hasLocalSyllable(alt, i)) addRepair(alt, 0.2);
      }
    }

    // Tier E: Insert 1 missing vowel/nasal at broken/vowel boundaries (zhngguo -> zhongguo, honglumeng -> hongloumeng)
    if (L >= 4 && hotPositions.size > 0 && hotPositions.size <= 16) {
      for (const i of hotPositions) {
        for (let j = 0; j < INSERT_CHARS.length; j++) {
          const alt = clean.slice(0, i) + INSERT_CHARS[j] + clean.slice(i);
          if (hasLocalSyllable(alt, Math.min(i, alt.length - 1))) addRepair(alt, 0.16);
        }
      }
    }

    return repairs;
  };

  // Returns [{ word, consumed, corrected?, correctedDisplay? }] where consumed is ORIGINAL input length used.
  PinyinIME.prototype.candidates = function (rawInput, limit) {
    limit = limit || 120;
    const input = String(rawInput || '').toLowerCase().replace(/[^a-z']/g, '');
    if (!input.replace(/'/g, '')) return [];

    const seen = new Set();
    const out = [];
    function add(word, consumed, corrected, correctedDisplay) {
      if (!word || seen.has(word)) return;
      seen.add(word);
      const item = { word: word, consumed: consumed };
      if (corrected) item.corrected = corrected;
      if (correctedDisplay) item.correctedDisplay = correctedDisplay;
      out.push(item);
    }

    const base = this._scoreWholeString(input, this.fuzzyEnabled, limit);
    const top = base.top;
    const origBroken = top ? segBrokenCount(top) : 99;
    const origScore = top ? segScore(top) : 999;

    // Evaluate best sentence(s) from clean original segmentation(s) BEFORE running typo correction
    const origSentences = [];
    if (base.segs && base.segs.length && top) {
      const seenSent = new Set();
      const topScoreVal = segScore(top);
      for (let si = 0; si < Math.min(4, base.segs.length); si++) {
        const seg = base.segs[si];
        if (!seg || seg.length < 2) continue;
        // Skip artificial over-split segmentations (e.g. hao -> ha+o, meng -> m+eng)
        if (si > 0 && (seg.length > top.length || segScore(seg) > topScoreVal + 2)) continue;
        const info = this._sentenceInfo(seg, this.fuzzyEnabled);
        if (info && !seenSent.has(info.text)) {
          seenSent.add(info.text);
          origSentences.push({ info, seg });
        }
      }
      origSentences.sort((a, b) => b.info.score - a.info.score);
    }
    const bestOrigSent = origSentences.length ? origSentences[0].info : null;

    const cleanLen = input.replace(/'/g, '').length;
    const isPureInitials = !!(top && top.length >= 2 && top.every((t) => !t.full && t.t.length === 1));
    const bestExactScore = base.exactWhole.length ? base.exactWhole[0].s : 0;

    // A clean multi-word sentence with strong multi-char phrases (e.g. jintianzaoshanghao / jintianzaoshanhao -> 今天早上好)
    // should NOT be hijacked by speculative single-edit sentence noise!
    const hasCleanStrongSentence = !!(
      origBroken === 0 &&
      top &&
      bestOrigSent &&
      ((top.length >= 4 &&
        bestOrigSent.avgWordLen >= 1.6 &&
        bestOrigSent.singleCount <= Math.floor(top.length / 3) &&
        bestOrigSent.score >= -4.5 * bestOrigSent.wordCount) ||
        (top.length === 3 && bestOrigSent.singleCount === 0 && bestOrigSent.score >= -2))
    );

    const softTypoCheck =
      !input.includes("'") &&
      !isPureInitials &&
      origBroken === 0 &&
      base.exactWhole.length > 0 &&
      cleanLen >= 5 &&
      bestExactScore < 150000;

    const hasManualSep = input.includes("'");
    // Only repair manual-split inputs when a >=3-letter chunk itself has no valid full-syllable parse (e.g. jin'tian'zoa'shang'hao),
    // never override short manual splits like nih'a or xi'an by deleting user letters across '.
    let hasBadLongChunk = false;
    if (hasManualSep && origBroken > 0) {
      const parts = input.split("'").filter(Boolean);
      for (let pi = 0; pi < parts.length; pi++) {
        if (parts[pi].length >= 3) {
          const pSegs = this.segment(parts[pi], this.fuzzyEnabled);
          if (!pSegs.length || segBrokenCount(pSegs[0]) > 0) {
            // Skip valid prefix + initial like "nih" -> ni + h (where only the trailing 1-char initial is partial)
            const pTop = pSegs[0];
            const onlyTrailingInitial =
              pTop &&
              pTop.length >= 2 &&
              !pTop[pTop.length - 1].full &&
              pTop.slice(0, -1).every((t) => t.full);
            if (!onlyTrailingInitial) {
              hasBadLongChunk = true;
              break;
            }
          }
        }
      }
    }

    const needsCorrection =
      this.correctEnabled &&
      cleanLen >= 3 &&
      !(isPureInitials && base.exactWhole.length > 0) &&
      (hasManualSep
        ? hasBadLongChunk
        : origBroken > 0 || softTypoCheck || (base.whole.length === 0 && !hasCleanStrongSentence));

    const repairedWholeHits = [];
    const repairedSentHits = [];
    if (needsCorrection) {
      const repairs = this._generateRepairs(input, top);
      let evaluated = 0;

      for (let i = 0; i < repairs.length && evaluated < 36; i++) {
        const rep = repairs[i];
        if (softTypoCheck && rep.str.length !== cleanLen) continue;
        const rSegs = this.segment(rep.str, this.fuzzyEnabled);
        if (!rSegs.length) continue;
        const rTop = rSegs[0];
        const rBroken = segBrokenCount(rTop);
        // Fast skip repairs that don't actually improve segmentation
        if (rBroken > origBroken || (rBroken > 0 && segScore(rTop) >= origScore)) continue;
        if (softTypoCheck && rBroken > 0) continue;
        evaluated++;

        const scored = this._scoreSegs(rSegs, this.fuzzyEnabled, 24);
        const segBonus = softTypoCheck ? 0.25 : rBroken === 0 && origBroken > 0 ? 2.4 : rBroken === 0 ? 1.4 : 0.7;
        const disp = rTop.map((t) => t.t).join("'");
        for (let k = 0; k < Math.min(4, scored.whole.length); k++) {
          const hit = scored.whole[k];
          if (softTypoCheck && hit.s < bestExactScore * 10) continue;
          repairedWholeHits.push({
            word: hit.word,
            s: hit.s * rep.mult * segBonus,
            corrected: rep.str,
            correctedDisplay: disp,
          });
        }

        // Sentence-level typo repair: require genuine DP sentence score superiority over original sentence!
        if (!softTypoCheck && !scored.whole.length && rTop.length > 1 && rBroken === 0) {
          const rSent = this._sentenceInfo(rTop, this.fuzzyEnabled);
          if (rSent) {
            const editPenalty = Math.max(0.8, -Math.log(rep.mult)) * 1.6;
            const adjScore = rSent.score - editPenalty;
            const origBaseScore = bestOrigSent ? bestOrigSent.score : -1e9;
            const fixedBreak = origBroken > 0 && rBroken === 0;
            // Accept sentence repair ONLY if it fixed a broken syllable cleanly OR beat the original sentence by a wide margin
            if ((fixedBreak && rSent.score > origBaseScore - 1.0) || adjScore > origBaseScore + 3.5) {
              repairedSentHits.push({
                word: rSent.text,
                sentScore: adjScore,
                rawScore: rSent.score,
                corrected: rep.str,
                correctedDisplay: disp,
              });
            }
          }
        }
      }
      repairedWholeHits.sort((a, b) => b.s - a.s);
      repairedSentHits.sort((a, b) => b.sentScore - a.sentScore);
    }

    // 2. Merge whole-input dictionary matches (exact + fuzzy) with clean whole-word repairs
    const mergedWhole = [];
    for (const g of base.whole) mergedWhole.push({ word: g.word, s: g.s, corrected: null, correctedDisplay: null });
    for (const rh of repairedWholeHits.slice(0, 12)) mergedWhole.push(rh);
    if (repairedWholeHits.length) mergedWhole.sort((a, b) => b.s - a.s);

    const wholeTopCap = top && top.length === 1 ? limit : 8;
    for (let i = 0; i < Math.min(wholeTopCap, mergedWhole.length); i++) {
      add(mergedWhole[i].word, input.length, mergedWhole[i].corrected, mergedWhole[i].correctedDisplay);
      if (out.length >= limit) return out;
    }

    // 3. Emit full-coverage sentences (compare repaired sentence vs original sentence by real DP score!)
    const sentList = [];
    for (let i = 0; i < Math.min(3, origSentences.length); i++) {
      sentList.push({
        word: origSentences[i].info.text,
        sentScore: origSentences[i].info.score,
        corrected: null,
        correctedDisplay: null,
      });
    }
    for (let i = 0; i < Math.min(3, repairedSentHits.length); i++) {
      sentList.push({
        word: repairedSentHits[i].word,
        sentScore: repairedSentHits[i].sentScore + (origBroken > 0 ? 4.0 : 0),
        corrected: repairedSentHits[i].corrected,
        correctedDisplay: repairedSentHits[i].correctedDisplay,
      });
    }
    sentList.sort((a, b) => b.sentScore - a.sentScore);
    for (let i = 0; i < sentList.length; i++) {
      add(sentList[i].word, input.length, sentList[i].corrected, sentList[i].correctedDisplay);
      if (out.length >= limit) return out;
    }

    for (let i = wholeTopCap; i < mergedWhole.length; i++) {
      add(mergedWhole[i].word, input.length, mergedWhole[i].corrected, mergedWhole[i].correctedDisplay);
      if (out.length >= limit) return out;
    }

    // 4. Prefix words from the best segmentation, longest first (exact first, then fuzzy).
    if (top) {
      for (let count = Math.min(this.maxWord, top.length - 1); count >= 1; count--) {
        const consumed = letterLen(top, count);
        const found = this._lookup(top, 0, count, count === 1 ? Math.max(limit, 300) : 14);
        for (const e of found) {
          add(e.word, consumed);
          if (out.length >= limit) return out;
        }
        if (this.fuzzyEnabled) {
          const fFound = this._lookupFuzzy(top, 0, count, count === 1 ? 32 : 8);
          for (const fh of fFound) {
            if (fh.fuzzyCount === 0) continue;
            add(fh.entry.word, consumed);
            if (out.length >= limit) return out;
          }
        }
      }
    }
    return out;
  };

  // Words that commonly follow `text` (based on its last character).
  PinyinIME.prototype.associate = function (text, limit) {
    limit = limit || 12;
    const last = String(text || '').slice(-1);
    const list = this.byFirstChar.get(last);
    if (!list) return [];
    const out = [];
    const seen = new Set();
    for (let i = 0; i < list.length && out.length < limit; i++) {
      const rest = list[i].word.slice(1);
      if (!rest || seen.has(rest)) continue;
      seen.add(rest);
      out.push(rest);
    }
    return out;
  };

  // T9 (9-key) pinyin lookup with Fuzzy Pinyin support: returns { syllables: [...], candidates: [{ word, consumed }] }
  PinyinIME.prototype.t9Candidates = function (rawDigits, lockedSyl, limit) {
    limit = limit || 60;
    const digits = String(rawDigits || '').replace(/[^2-9]/g, '');
    if (!digits) return { syllables: [], candidates: [] };
    const self = this;

    // Collect leading candidate syllables for the filter sidebar.
    const sylSet = new Set();
    for (let len = Math.min(6, digits.length); len >= 1; len--) {
      const piece = digits.slice(0, len);
      const exact = this.t9Syllables.get(piece);
      if (exact) {
        for (const s of exact) sylSet.add(s);
      }
    }
    const syllables = [...sylSet]
      .sort((a, b) => {
        const ea = this.buckets.get(a[0]);
        const wa = ea ? ea.find((x) => x.syl.length === 1 && x.syl[0] === a)?.w || 0 : 0;
        const eb = this.buckets.get(b[0]);
        const wb = eb ? eb.find((x) => x.syl.length === 1 && x.syl[0] === b)?.w || 0 : 0;
        return wb - wa;
      })
      .slice(0, 8);

    // Segment digits into syllable-digit tokens (supports up to 14 syllables for T9 sentences).
    const segs = [];
    function walk(pos, acc) {
      if (segs.length >= 28 || acc.length > 14) return;
      if (pos === digits.length) {
        segs.push(acc.slice());
        return;
      }
      if (pos === 0 && lockedSyl) {
        const ld = toT9(lockedSyl);
        if (digits.indexOf(ld) === 0) {
          acc.push({ d: ld, full: true, locked: lockedSyl });
          walk(ld.length, acc);
          acc.pop();
          return;
        }
      }
      let matched = false;
      for (let len = Math.min(6, digits.length - pos); len >= 1; len--) {
        const piece = digits.slice(pos, pos + len);
        const isLast = pos + len === digits.length;
        if (self.t9Syllables.has(piece)) {
          matched = true;
          acc.push({ d: piece, full: true });
          walk(pos + len, acc);
          acc.pop();
        } else if (isLast && self.t9Prefixes.has(piece)) {
          matched = true;
          acc.push({ d: piece, full: false });
          walk(pos + len, acc);
          acc.pop();
        }
      }
      if (!matched) {
        acc.push({ d: digits[pos], full: false });
        walk(pos + 1, acc);
        acc.pop();
      }
    }
    walk(0, []);
    segs.sort((a, b) => a.length - b.length);

    function matchT9Entry(e, seg, start, count) {
      if (e.syl.length !== count) return false;
      for (let i = 0; i < count; i++) {
        const tok = seg[start + i];
        const s = e.syl[i];
        if (tok.locked) {
          if (s !== tok.locked) return false;
        } else {
          const sd = toT9(s);
          if (tok.full ? sd !== tok.d : sd.indexOf(tok.d) !== 0) return false;
        }
      }
      return true;
    }

    const seen = new Set();
    const out = [];
    const add = (word, consumed) => {
      if (seen.has(word)) return;
      seen.add(word);
      out.push({ word, consumed });
    };

    const whole = [];
    for (const seg of segs.slice(0, 14)) {
      if (seg.length > this.maxWord) continue;
      const t2 = seg.length >= 2 ? seg[0].d[0] + seg[1].d[0] : seg[0].d[0];
      const bucket = this.t9Buckets.get(t2);
      if (!bucket) continue;
      let partial = 0;
      for (const t of seg) if (!t.full) partial++;
      const penalty = Math.pow(0.45, partial);
      const hitCap = seg.length === 1 ? Math.max(limit, 240) : 18;
      let hits = 0;
      for (let i = 0; i < bucket.length && hits < hitCap; i++) {
        if (matchT9Entry(bucket[i], seg, 0, seg.length)) {
          whole.push({ word: bucket[i].word, s: bucket[i].w * penalty });
          hits++;
        }
      }
    }

    // T9 Fuzzy Pinyin expansion (e.g. zongguo -> 中国, suxue -> 数学, hujian -> 福建, pinfan -> 平凡)
    if (this.fuzzyEnabled && !lockedSyl) {
      for (const seg of segs.slice(0, 6)) {
        if (seg.length < 2 || seg.length > this.maxWord) continue;
        if (!seg.every((t) => t.full)) continue;
        const posFkeys = [];
        const posCanonSets = [];
        let ok = true;
        for (let i = 0; i < seg.length; i++) {
          const exactSyls = this.t9Syllables.get(seg[i].d);
          if (!exactSyls) {
            ok = false;
            break;
          }
          const canonSet = new Set();
          const fInitChars = new Set();
          for (const es of exactSyls) {
            const fm = this.fuzzyMap.get(es);
            if (fm) {
              for (const cs of fm) {
                canonSet.add(cs);
                fInitChars.add(fuzzyInitialChar(cs[0]));
              }
            }
          }
          posCanonSets.push(canonSet);
          posFkeys.push([...fInitChars]);
        }
        if (!ok) continue;

        // Build bounded cartesian product of fuzzy bucket keys (e.g. 2-3 initials per position)
        let keyCombos = [''];
        for (let i = 0; i < posFkeys.length; i++) {
          const next = [];
          for (const prefix of keyCombos) {
            for (const ch of posFkeys[i]) {
              next.push(prefix + ch);
              if (next.length >= 36) break;
            }
            if (next.length >= 36) break;
          }
          keyCombos = next;
        }

        for (const fkey of keyCombos) {
          const fb = this.fuzzyBuckets.get(fkey);
          if (!fb) continue;
          let hits = 0;
          for (let i = 0; i < fb.length && hits < 8; i++) {
            const e = fb[i];
            if (e.syl.length !== seg.length) continue;
            let allMatch = true;
            for (let j = 0; j < seg.length; j++) {
              if (!posCanonSets[j].has(e.syl[j])) {
                allMatch = false;
                break;
              }
            }
            if (allMatch) {
              whole.push({ word: e.word, s: e.w * 0.16 });
              hits++;
            }
          }
        }
      }
    }

    whole.sort((a, b) => b.s - a.s);
    for (const g of whole) {
      add(g.word, digits.length);
      if (out.length >= limit) return { syllables, candidates: out };
    }

    // T9 full-coverage sentence DP for multi-word T9 inputs (e.g. 546842692674264426 -> 今天早上好)
    const top = segs[0] || [];
    if (top.length > 1) {
      const n = top.length;
      const dp = new Array(n + 1).fill(null);
      dp[0] = { score: 0, text: '' };
      for (let i = 0; i < n; i++) {
        if (!dp[i]) continue;
        for (let len = 1; len <= Math.min(this.maxWord, n - i); len++) {
          const t2 = len >= 2 ? top[i].d[0] + top[i + 1].d[0] : top[i].d[0];
          const bucket = this.t9Buckets.get(t2);
          if (!bucket) continue;
          let found = null;
          for (let b = 0; b < bucket.length; b++) {
            if (matchT9Entry(bucket[b], top, i, len)) {
              found = bucket[b];
              break;
            }
          }
          if (!found) continue;
          const step = Math.log(found.w + 1) - 14.5 + (len > 1 ? (len - 1) * 3.8 : -2.2);
          const nextScore = dp[i].score + step;
          if (!dp[i + len] || dp[i + len].score < nextScore) {
            dp[i + len] = { score: nextScore, text: dp[i].text + found.word };
          }
        }
      }
      if (dp[n] && dp[n].text) {
        add(dp[n].text, digits.length);
        if (out.length >= limit) return { syllables, candidates: out };
      }
    }

    // Prefix matches from the top segmentation.
    for (let count = Math.min(this.maxWord, top.length - 1); count >= 1; count--) {
      const t2 = count >= 2 ? top[0].d[0] + top[1].d[0] : top[0].d[0];
      const bucket = this.t9Buckets.get(t2);
      if (!bucket) continue;
      let consumed = 0;
      for (let i = 0; i < count; i++) consumed += top[i].d.length;
      let hits = 0;
      const cap = count === 1 ? Math.max(limit, 160) : 10;
      for (let i = 0; i < bucket.length && hits < cap; i++) {
        if (matchT9Entry(bucket[i], top, 0, count)) {
          add(bucket[i].word, consumed);
          hits++;
          if (out.length >= limit) return { syllables, candidates: out };
        }
      }
    }
    return { syllables, candidates: out };
  };

  return PinyinIME;
});
