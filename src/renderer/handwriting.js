/*
 * Offline Chinese handwriting recognizer with cursive / connected-stroke (连笔/行书) support.
 * Uses merged HanziLookup (mmah + orig) compact substroke dataset and adds:
 * - Aspect-preserving 256x256 normalization + touch jitter smoothing
 * - Cursive ligature (回锋/牵丝) detection and stroke decomposition
 * - Asymmetric ligature-tolerant DP alignment with dynamic band & relaxed stroke count bounds
 * - Order-independent spatial substroke reranking for stroke-order variations (倒插笔)
 * - Gentle character frequency prior so common characters beat obscure variants on near-ties
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HandwritingRecognizer = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MAX_STROKES = 48;
  const MAX_SUBSTROKES = 64;
  const NORM_SIZE = 256;
  const AVG_SUB_LEN = 0.33;
  const BASE_SKIP_PENALTY = 1.75;
  const CURSIVE_REF_SKIP_PENALTY = 1.48;
  const CORRECT_STROKE_BONUS = 0.1;
  const CORRECT_STROKE_CAP = 10;

  function decodeBase64(b64) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const lut = new Uint8Array(256);
    for (let i = 0; i < alphabet.length; i++) lut[alphabet.charCodeAt(i)] = i;
    let outLen = Math.floor(b64.length * 0.75);
    if (b64.endsWith('=')) {
      outLen--;
      if (b64.endsWith('==')) outLen--;
    }
    const out = new Uint8Array(outLen);
    let idx = 0;
    for (let i = 0; i < b64.length; i += 4) {
      const a = lut[b64.charCodeAt(i)];
      const b = lut[b64.charCodeAt(i + 1)];
      const c = lut[b64.charCodeAt(i + 2)];
      const d = lut[b64.charCodeAt(i + 3)];
      out[idx++] = (a << 2) | (b >> 4);
      if (idx < outLen) out[idx++] = ((b & 15) << 4) | (c >> 2);
      if (idx < outLen) out[idx++] = ((c & 3) << 6) | d;
    }
    return out;
  }

  function makeCubicCurve(x1, y1, cx1, cy1, cx2, cy2, x2, y2) {
    const px = 3 * (cx1 - x1);
    const fx = 3 * (cx2 - cx1) - px;
    const ax = x2 - x1 - fx - px;
    const py = 3 * (cy1 - y1);
    const fy = 3 * (cy2 - cy1) - py;
    const ay = y2 - y1 - fy - py;

    function solveX(targetX) {
      const d = x1 - targetX;
      const p = (3 * px / ax - (fx * fx) / (ax * ax)) / 3;
      const q = (2 * fx * fx * fx / (ax * ax * ax) - 9 * fx * px / (ax * ax) + 27 * d / ax) / 27;
      const disc = (q * q) / 4 + (p * p * p) / 27;
      const roots = [];
      if (disc > 0) {
        const s = -q;
        const u = Math.cbrt(s / 2 + Math.sqrt(disc));
        const v = Math.cbrt(s / 2 - Math.sqrt(disc));
        roots.push(u + v - fx / (3 * ax));
      } else if (p === 0 && q === 0 && disc === 0) {
        roots.push(-Math.cbrt(d / ax));
      } else {
        const r = Math.sqrt((q * q) / 4 - disc);
        const cr = Math.cbrt(r);
        const phi = Math.acos(Math.max(-1, Math.min(1, -q / (2 * r))));
        const shift = -fx / (3 * ax);
        roots.push(2 * cr * Math.cos(phi / 3) + shift);
        roots.push(-cr * (Math.cos(phi / 3) + Math.sqrt(3) * Math.sin(phi / 3)) + shift);
        roots.push(-cr * (Math.cos(phi / 3) - Math.sqrt(3) * Math.sin(phi / 3)) + shift);
      }
      for (let i = 0; i < roots.length; i++) {
        const t = roots[i];
        if (t >= -1e-7 && t <= 1 + 1e-7) return Math.max(0, Math.min(1, t));
      }
      return 0;
    }

    function sample(count) {
      const out = new Float32Array(count);
      const step = (x2 - x1) / count;
      let x = x1;
      for (let i = 0; i < count; i++) {
        const t = solveX(Math.min(x, x2));
        out[i] = ay * t * t * t + fy * t * t + py * t + y1;
        x += step;
      }
      return out;
    }

    return { sample, solveX, yAt: (t) => ay * t * t * t + fy * t * t + py * t + y1 };
  }

  // Symmetric circular direction similarity table indexed by circular diff 0..128 (0°..180°)
  const DIR_TABLE = new Float32Array(129);
  for (let i = 0; i <= 128; i++) {
    const rad = (i * Math.PI) / 128;
    const c = Math.cos(rad);
    // +1 at 0°, ~0.68 at 45°, ~-0.08 at 90°, -0.65 at 180°
    DIR_TABLE[i] = c >= 0 ? Math.pow(c, 1.15) : -0.65 * Math.pow(-c, 0.85) - 0.08 * (1 + c);
  }
  const LEN_TABLE = makeCubicCurve(0, 0, 0.25, 1, 0.75, 1, 1, 1).sample(129);
  const POS_TABLE = new Float32Array(451);
  for (let i = 0; i <= 450; i++) POS_TABLE[i] = 1 - Math.sqrt(i) / 22;

  function dist(a, b) {
    const dx = a[0] - b[0];
    const dy = a[1] - b[1];
    return Math.sqrt(dx * dx + dy * dy);
  }

  // HanziLookup angle convention: 0=right(→), 64=up(↑), 128=left(←), 192=down(↓)
  function encodeDirection(a, b) {
    const dx = a[0] - b[0];
    const dy = a[1] - b[1];
    const angle = Math.PI - Math.atan2(dy, dx);
    let v = Math.round((256 * angle) / (2 * Math.PI));
    if (v >= 256) v = 0;
    if (v < 0) v = (v % 256 + 256) % 256;
    return v;
  }

  function dirDiff(d1, d2) {
    let diff = Math.abs(d1 - d2);
    if (diff > 128) diff = 256 - diff;
    return diff;
  }

  // Turning angle in degrees between consecutive segments (0 = straight, 180 = U-turn)
  function turnDegrees(dPrev, dNext) {
    return (dirDiff(dPrev, dNext) * 180) / 128;
  }

  // Normalize all strokes into [0, 256] square preserving aspect ratio & centering.
  function normalizeStrokes(rawStrokes) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let ptCount = 0;
    for (let i = 0; i < rawStrokes.length; i++) {
      const s = rawStrokes[i];
      if (!s || !s.length) continue;
      for (let j = 0; j < s.length; j++) {
        const p = s[j];
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[1] > maxY) maxY = p[1];
        ptCount++;
      }
    }
    if (!ptCount) return [];
    const w = Math.max(1, maxX - minX);
    const h = Math.max(1, maxY - minY);
    const span = Math.max(w, h, 24);
    const scale = (NORM_SIZE * 0.88) / span;
    const ox = (NORM_SIZE - w * scale) / 2;
    const oy = (NORM_SIZE - h * scale) / 2;

    const norm = [];
    for (let i = 0; i < rawStrokes.length; i++) {
      const s = rawStrokes[i];
      if (!s || !s.length) continue;
      const pts = [];
      for (let j = 0; j < s.length; j++) {
        const x = (s[j][0] - minX) * scale + ox;
        const y = (s[j][1] - minY) * scale + oy;
        if (!pts.length || Math.abs(x - pts[pts.length - 1][0]) + Math.abs(y - pts[pts.length - 1][1]) >= 1.2) {
          pts.push([x, y]);
        }
      }
      if (pts.length === 1) pts.push([pts[0][0] + 1, pts[0][1] + 1]);
      norm.push(smoothPoints(pts));
    }
    return norm;
  }

  // Light 3-point smoothing preserving sharp corners and stroke endpoints.
  function smoothPoints(pts) {
    if (pts.length <= 3) return pts;
    const out = [pts[0]];
    for (let i = 1; i < pts.length - 1; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      const c = pts[i + 1];
      const d1 = encodeDirection(a, b);
      const d2 = encodeDirection(b, c);
      if (turnDegrees(d1, d2) >= 55) {
        out.push(b);
      } else {
        out.push([(a[0] + b[0] * 2 + c[0]) / 4, (a[1] + b[1] * 2 + c[1]) / 4]);
      }
    }
    out.push(pts[pts.length - 1]);
    return out;
  }

  // Extract pivot indexes from one normalized stroke using HanziLookup + sharp-turn detector.
  function extractPivots(pts, minLen, localRatio, cumRatio) {
    const n = pts.length;
    if (n <= 2) return [0, n - 1];
    const mark = new Uint8Array(n);
    mark[0] = 1;
    let first = 0;
    let prev = 0;
    let pivot = 1;
    let localDist = dist(pts[first], pts[pivot]);
    let runningDist = localDist;

    for (let i = 2; i < n; i++) {
      const seg = dist(pts[pivot], pts[i]);
      localDist += seg;
      runningDist += seg;
      const dPrev = dist(pts[prev], pts[i]);
      const dFirst = dist(pts[first], pts[i]);
      // Also detect sharp directional bends that cursive turns create even over short spans
      const sharpTurn =
        dist(pts[first], pts[pivot]) >= minLen * 0.75 &&
        seg >= 4 &&
        turnDegrees(encodeDirection(pts[first], pts[pivot]), encodeDirection(pts[pivot], pts[i])) >= 72;

      if (localDist > localRatio * dPrev || runningDist > cumRatio * dFirst || sharpTurn) {
        if (mark[prev] && dist(pts[prev], pts[pivot]) < minLen) mark[prev] = 0;
        mark[pivot] = 1;
        runningDist = seg;
        first = pivot;
      }
      localDist = seg;
      prev = pivot;
      pivot = i;
    }
    mark[pivot] = 1;
    if (mark[prev] && prev !== 0 && dist(pts[prev], pts[pivot]) < minLen) mark[prev] = 0;

    const pivots = [];
    for (let i = 0; i < n; i++) if (mark[i]) pivots.push(i);
    if (pivots.length < 2) return [0, n - 1];
    return pivots;
  }

  function isHorizontalRight(dir) {
    return dir <= 26 || dir >= 232;
  }

  function isDownward(dir) {
    return dir >= 165 && dir <= 225;
  }

  function subWeight(len) {
    return len >= 32 ? 1 : 0.2 + 0.8 * (len / 32);
  }

  // Classify how likely a substroke inside a multi-segment stroke is a cursive ligature (回锋/牵丝).
  function tagLigatures(strokeSubs) {
    const m = strokeSubs.length;
    if (m <= 1) return;

    for (let i = 0; i < m; i++) {
      const cur = strokeSubs[i];
      const prev = i > 0 ? strokeSubs[i - 1] : null;
      const next = i < m - 1 ? strokeSubs[i + 1] : null;
      const turnIn = prev ? turnDegrees(prev.direction, cur.direction) : 0;
      const turnOut = next ? turnDegrees(cur.direction, next.direction) : 0;
      cur.turnIn = turnIn;
      cur.turnOut = turnOut;
      cur.isReverseClose = false;

      let prob = 0;
      const d = cur.direction;
      const len = cur.length;

      // Cursive enclosure bottom-closing horizontal written right-to-left (口/日/中)
      // Exclude fly-back before a standard right-going bottom horizontal (工/土/王/国)
      const isFlybackBeforeHoriz = !!(next && isHorizontalRight(next.direction) && turnOut >= 140);
      const isRightToLeftClose =
        !isFlybackBeforeHoriz &&
        prev &&
        isDownward(prev.direction) &&
        d >= 114 &&
        d <= 142 &&
        turnIn >= 65 &&
        turnIn <= 115 &&
        len >= 32;

      if (isRightToLeftClose) {
        cur.isReverseClose = true;
        cur.ligatureProb = 0.25;
        continue;
      }

      // 1. Strongly upward / upper-left / leftward fly-back strokes (rare in standard Hanzi except tiny hooks)
      if (d >= 46 && d <= 140) {
        if (next) {
          if (turnIn >= 85 || turnOut >= 85) prob = Math.max(prob, len >= 22 ? 0.92 : 0.72);
          else prob = Math.max(prob, 0.65);
        } else {
          if (len >= 55 && turnIn >= 110) prob = Math.max(prob, 0.78);
        }
      }

      // 2. Z-shape leftward/down-left return strictly between two horizontal strokes (连笔“二/三/王/天/工”)
      if (prev && next && d >= 112 && d <= 172) {
        if (isHorizontalRight(prev.direction) && isHorizontalRight(next.direction) && turnIn >= 115 && turnOut >= 115) {
          prob = Math.max(prob, 0.93);
        } else if (d <= 142 && turnIn >= 125 && turnOut >= 120 && len >= 28) {
          prob = Math.max(prob, 0.84);
        }
      }

      // 3. Long upper-right jump between bottom of one stroke and top of next stroke
      if (prev && next && d >= 18 && d <= 52 && len >= 42) {
        if (turnIn >= 95 && turnOut >= 85) {
          prob = Math.max(prob, 0.86);
        } else if (isDownward(prev.direction) && len >= 52) {
          prob = Math.max(prob, 0.82);
        }
      }

      // 4. Tight U-turn bridge segment sandwiched between two larger real strokes (never kill standard real strokes)
      const isStandardMain = isHorizontalRight(d) || isDownward(d) || (d >= 145 && d <= 185);
      if (
        !isStandardMain &&
        prev &&
        next &&
        turnIn >= 130 &&
        turnOut >= 125 &&
        len < Math.min(prev.length, next.length) * 0.85
      ) {
        prob = Math.max(prob, 0.76);
      }

      cur.ligatureProb = prob;
    }
  }

  function analyzeStrokes(rawStrokes) {
    const norm = normalizeStrokes(rawStrokes);
    if (!norm.length) {
      return {
        strokeCount: 0,
        fullSubs: [],
        cleanSubs: [],
        isCursive: false,
        estimatedStrokes: 0,
      };
    }

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < norm.length; i++) {
      for (let j = 0; j < norm[i].length; j++) {
        const p = norm[i][j];
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[1] > maxY) maxY = p[1];
      }
    }
    const bw = maxX - minX;
    const bh = maxY - minY;
    const major = Math.max(bw, bh, 1);
    const diag = Math.sqrt(major * major * 2);

    const fullSubs = [];
    const cleanSubs = [];
    let ligatureCount = 0;
    let maxSubsInSingleStroke = 0;
    let virtualStrokeBreaks = 0;

    for (let sIdx = 0; sIdx < norm.length; sIdx++) {
      const pts = norm[sIdx];
      const pivots = extractPivots(pts, 11.5, 1.1, 1.09);
      const strokeSubs = [];
      for (let k = 0; k < pivots.length - 1; k++) {
        const a = pts[pivots[k]];
        const b = pts[pivots[k + 1]];
        const d = dist(a, b);
        if (d < 1.5) continue;
        const dir = encodeDirection(a, b);
        const len = Math.min(255, Math.round((Math.min(d / diag, 1)) * 255));
        let mx = (a[0] + b[0]) / 2;
        let my = (a[1] + b[1]) / 2;
        if (bw > bh) {
          mx = (mx - minX) / major;
          my = (my - minY + (major - bh) / 2) / major;
        } else {
          mx = (mx - minX + (major - bw) / 2) / major;
          my = (my - minY) / major;
        }
        strokeSubs.push({
          direction: dir,
          length: Math.max(1, len),
          centerX: Math.max(0, Math.min(15, Math.round(mx * 15))),
          centerY: Math.max(0, Math.min(15, Math.round(my * 15))),
          strokeIdx: sIdx,
          ligatureProb: 0,
          turnIn: 0,
          turnOut: 0,
        });
      }
      tagLigatures(strokeSubs);
      if (strokeSubs.length > maxSubsInSingleStroke) maxSubsInSingleStroke = strokeSubs.length;

      let prevKept = false;
      for (let k = 0; k < strokeSubs.length; k++) {
        const sub = strokeSubs[k];
        fullSubs.push(sub);
        if (sub.ligatureProb >= 0.72) {
          ligatureCount++;
          if (prevKept) virtualStrokeBreaks++;
          prevKept = false;
        } else {
          cleanSubs.push(sub);
          prevKept = true;
        }
      }
    }

    const strokeCount = norm.length;
    const isCursive =
      ligatureCount > 0 ||
      maxSubsInSingleStroke >= 3 ||
      (strokeCount <= 3 && fullSubs.length >= strokeCount * 2 + 1) ||
      fullSubs.length >= strokeCount * 2.2;

    const estimatedStrokes = isCursive
      ? Math.max(strokeCount + virtualStrokeBreaks, Math.round(cleanSubs.length * 0.78))
      : strokeCount;

    return {
      strokeCount,
      fullSubs: fullSubs.slice(0, MAX_SUBSTROKES),
      cleanSubs: (cleanSubs.length ? cleanSubs : fullSubs).slice(0, MAX_SUBSTROKES),
      isCursive,
      ligatureCount,
      estimatedStrokes: Math.max(1, Math.min(MAX_STROKES, estimatedStrokes)),
    };
  }

  function scoreSubPair(inSub, refDir, refLen, refCenter) {
    const dScore = dirScore(inSub.direction, refDir, inSub.length);
    const lScore = lenScore(inSub.length, refLen);
    let score = dScore * lScore;
    if (refCenter) {
      const dx = inSub.centerX - refCenter[0];
      const dy = inSub.centerY - refCenter[1];
      const posFactor = POS_TABLE[Math.min(450, dx * dx + dy * dy)];
      score = score > 0 ? score * posFactor : score / posFactor;
    }
    return score;
  }

  function dirScore(d1, d2, len) {
    const diff = dirDiff(d1, d2);
    let t = DIR_TABLE[diff];
    if (len < 64) {
      const boost = Math.min(1, 1 - t) * (1 - len / 64);
      t += boost;
    }
    return t;
  }

  function lenScore(l1, l2) {
    if (l1 <= 0 || l2 <= 0) return LEN_TABLE[0];
    const ratio = l1 > l2 ? Math.round((l2 << 7) / l1) : Math.round((l1 << 7) / l2);
    return LEN_TABLE[Math.min(128, Math.max(0, ratio))];
  }

  function HandwritingRecognizer(dataset, opts) {
    opts = opts || {};
    this.chars = dataset.chars || [];
    this.substrokes =
      dataset.substrokes instanceof Uint8Array
        ? dataset.substrokes
        : decodeBase64(String(dataset.substrokes || ''));
    this.freqMap = opts.freqMap || null;
    this._dp = new Float64Array((MAX_SUBSTROKES + 1) * (MAX_SUBSTROKES + 1));
    // Precompute effective substroke weight per template & bucket index by substroke count for fast lookup
    this.refWeights = new Float32Array(this.chars.length);
    this.bySubCount = new Array(MAX_SUBSTROKES + 1);
    for (let m = 0; m <= MAX_SUBSTROKES; m++) this.bySubCount[m] = [];
    for (let i = 0; i < this.chars.length; i++) {
      const entry = this.chars[i];
      const m = entry[2];
      const off = entry[3];
      let w = 0;
      for (let j = 0; j < m; j++) w += subWeight(this.substrokes[off + 3 * j + 1]);
      this.refWeights[i] = Math.max(1, w);
      if (m >= 1 && m <= MAX_SUBSTROKES) this.bySubCount[m].push(i);
    }
  }

  HandwritingRecognizer.prototype.setFreqMap = function (freqMap) {
    this.freqMap = freqMap || null;
  };

  HandwritingRecognizer.buildFreqMapFromDict = function (rawPinyinDict) {
    const map = new Map();
    if (!rawPinyinDict) return map;
    const lines = String(rawPinyinDict).split('\n');
    for (let i = 0; i < lines.length; i++) {
      const tab1 = lines[i].indexOf('\t');
      if (tab1 <= 0) continue;
      const word = lines[i].slice(0, tab1);
      if ([...word].length !== 1) continue;
      const tab2 = lines[i].indexOf('\t', tab1 + 1);
      if (tab2 < 0) continue;
      const w = Number(lines[i].slice(tab2 + 1)) || 1;
      const prev = map.get(word) || 0;
      if (w > prev) map.set(word, w);
    }
    return map;
  };

  function scoreSubPairAllowReverse(inSub, refDir, refLen, refCenter) {
    let s = scoreSubPair(inSub, refDir, refLen, refCenter);
    if (inSub.isReverseClose && (refDir <= 26 || refDir >= 232)) {
      const flipped = {
        direction: 0,
        length: inSub.length,
        centerX: inSub.centerX,
        centerY: inSub.centerY,
      };
      const alt = scoreSubPair(flipped, refDir, refLen, refCenter) * 0.85;
      if (alt > s) s = alt;
    }
    return s;
  }

  HandwritingRecognizer.prototype._dpMatch = function (inSubs, entry, refWeight, band, useLigatureSkip, refSkipMult) {
    const n = inSubs.length;
    const m = entry[2];
    const offset = entry[3];
    const data = this.substrokes;
    const stride = MAX_SUBSTROKES + 1;
    const dp = this._dp;

    // Initialize borders
    dp[0] = 0;
    let effInW = 0;
    for (let i = 1; i <= n; i++) {
      const sub = inSubs[i - 1];
      const lig = useLigatureSkip ? sub.ligatureProb || 0 : 0;
      effInW += subWeight(sub.length) * (1 - 0.85 * lig);
      const skipPen = (sub.length / 256) * BASE_SKIP_PENALTY * (1 - 0.9 * lig);
      dp[i * stride] = dp[(i - 1) * stride] - skipPen;
    }
    for (let j = 1; j <= m; j++) {
      dp[j] = -AVG_SUB_LEN * refSkipMult * j;
    }

    for (let i = 0; i < n; i++) {
      const sub = inSubs[i];
      const lig = useLigatureSkip ? sub.ligatureProb || 0 : 0;
      const skipInPen = (sub.length / 256) * BASE_SKIP_PENALTY * (1 - 0.9 * lig);
      const rowPrev = i * stride;
      const rowCur = (i + 1) * stride;

      for (let j = 0; j < m; j++) {
        let best = -1e9;
        if (Math.abs(i - j) <= band) {
          const base = offset + 3 * j;
          const refDir = data[base];
          const refLen = data[base + 1];
          const refPosByte = data[base + 2];
          const refCenter = refPosByte > 0 ? [(refPosByte & 240) >>> 4, refPosByte & 15] : null;

          const skipIn = dp[rowPrev + j + 1] - skipInPen;
          const skipRef = dp[rowCur + j] - (refLen / 256) * refSkipMult;
          const skipBest = skipIn > skipRef ? skipIn : skipRef;

          let pair = scoreSubPairAllowReverse(sub, refDir, refLen, refCenter);
          // Discourage matching a clear fly-back ligature onto a real reference stroke
          if (lig >= 0.72 && pair > 0) pair *= 1 - 0.55 * lig;
          const diagVal = dp[rowPrev + j] + pair;
          best = diagVal > skipBest ? diagVal : skipBest;
        }
        dp[rowCur + j + 1] = best;
      }
    }
    const raw = dp[n * stride + m];
    const denom = Math.max(1, (Math.max(1, effInW) + refWeight) * 0.5);
    return raw / denom;
  };

  // Order-independent best-first spatial matching (avoids tiny serif ticks stealing main strokes).
  HandwritingRecognizer.prototype._spatialBagScore = function (inSubs, entry, refWeight) {
    const n = inSubs.length;
    const m = entry[2];
    if (!n || !m) return -2;
    const offset = entry[3];
    const data = this.substrokes;

    // Order reference substrokes longest-first so primary strokes claim their best matches before tiny ticks
    const refOrder = new Array(m);
    for (let j = 0; j < m; j++) refOrder[j] = j;
    refOrder.sort((a, b) => data[offset + 3 * b + 1] - data[offset + 3 * a + 1]);

    const used = new Uint8Array(n);
    let total = 0;
    let matchedW = 0;

    for (let k = 0; k < m; k++) {
      const j = refOrder[k];
      const base = offset + 3 * j;
      const refDir = data[base];
      const refLen = data[base + 1];
      const refPosByte = data[base + 2];
      const refCenter = refPosByte > 0 ? [(refPosByte & 240) >>> 4, refPosByte & 15] : null;
      const rw = subWeight(refLen);

      let bestIdx = -1;
      let bestScore = -1e9;
      for (let i = 0; i < n; i++) {
        if (used[i]) continue;
        const s = scoreSubPairAllowReverse(inSubs[i], refDir, refLen, refCenter);
        if (s > bestScore) {
          bestScore = s;
          bestIdx = i;
        }
      }
      if (bestIdx >= 0 && bestScore > 0.05) {
        used[bestIdx] = 1;
        total += bestScore * rw;
        matchedW += rw;
      } else {
        total -= (refLen / 256) * 1.15;
      }
    }
    let effInW = 0;
    for (let i = 0; i < n; i++) {
      const lig = inSubs[i].ligatureProb || 0;
      effInW += subWeight(inSubs[i].length) * (1 - 0.85 * lig);
      if (!used[i]) {
        total -= (inSubs[i].length / 256) * 0.95 * (1 - 0.88 * lig);
      }
    }
    const denom = Math.max(1, (Math.max(1, effInW) + refWeight) * 0.5);
    const coverage = matchedW / Math.max(refWeight, 1);
    return total / denom + (coverage - 0.5) * 0.25;
  };

  HandwritingRecognizer.prototype._freqBonus = function (ch) {
    if (!this.freqMap) return 0;
    const w = this.freqMap.get(ch);
    if (!w) return -0.07;
    if (w < 10) return -0.03;
    return Math.min(0.11, Math.log10(w + 1) * 0.015);
  };

  HandwritingRecognizer.prototype.match = function (rawStrokes, limit) {
    limit = limit || 24;
    const info = analyzeStrokes(rawStrokes);
    if (!info.fullSubs.length) return [];

    const S = info.strokeCount;
    const fullSubs = info.fullSubs;
    const cleanSubs = info.cleanSubs;
    const isCursive = info.isCursive;
    const estS = info.estimatedStrokes;

    let minStroke;
    let maxStroke;
    let minSub;
    let maxSub;

    if (isCursive) {
      minStroke = Math.max(1, Math.min(S, estS) - 2);
      maxStroke = Math.min(MAX_STROKES, Math.max(S + 5, Math.ceil(cleanSubs.length * 1.35) + 3, estS + 5));
      minSub = Math.max(1, Math.min(cleanSubs.length, fullSubs.length) - 3);
      maxSub = Math.min(MAX_SUBSTROKES, Math.max(cleanSubs.length + 6, fullSubs.length + 2));
    } else {
      const sTol = Math.max(2, Math.round(S * 0.35) + 1);
      minStroke = Math.max(1, S - sTol);
      maxStroke = Math.min(MAX_STROKES, S + sTol + (S <= 4 ? 1 : 0));
      const subTol = Math.max(3, Math.round(fullSubs.length * 0.45) + 1);
      minSub = Math.max(1, fullSubs.length - subTol);
      maxSub = Math.min(MAX_SUBSTROKES, fullSubs.length + subTol);
    }

    const poolSize = Math.max(limit * 4, 96);
    const bestByChar = new Map();
    const chars = this.chars;
    const refWeights = this.refWeights;
    const hasCleanAlt = isCursive && cleanSubs.length !== fullSubs.length;
    const bagSubs = hasCleanAlt ? cleanSubs : fullSubs;
    const alwaysBag = fullSubs.length <= 6;
    // For heavy multi-stroke cursive input, run fast cleanSubs DP first and refine top 200 with fullSubs DP
    const twoStageCursive = hasCleanAlt && fullSubs.length >= 11;

    let targetWeight = 0;
    for (let i = 0; i < bagSubs.length; i++) targetWeight += subWeight(bagSubs[i].length);

    for (let subM = minSub; subM <= maxSub; subM++) {
      const bucket = this.bySubCount[subM];
      if (!bucket || !bucket.length) continue;
      for (let b = 0; b < bucket.length; b++) {
        const idx = bucket[b];
        const entry = chars[idx];
        const refStrokes = entry[1];
        if (refStrokes < minStroke || refStrokes > maxStroke) continue;

        const rw = refWeights[idx];
        let dpScore;
        let cleanScore = null;

        if (twoStageCursive) {
          const bandClean = Math.max(4, Math.abs(cleanSubs.length - subM) + 3);
          cleanScore = this._dpMatch(cleanSubs, entry, rw, bandClean, false, CURSIVE_REF_SKIP_PENALTY);
          dpScore = cleanScore * 1.04;
        } else {
          const bandFull = Math.max(
            isCursive ? 6 : 3,
            Math.abs(fullSubs.length - subM) + (isCursive ? 5 : 2)
          );
          dpScore = this._dpMatch(
            fullSubs,
            entry,
            rw,
            bandFull,
            isCursive,
            isCursive ? CURSIVE_REF_SKIP_PENALTY : BASE_SKIP_PENALTY
          );

          if (hasCleanAlt) {
            const bandClean = Math.max(4, Math.abs(cleanSubs.length - subM) + 3);
            cleanScore = this._dpMatch(cleanSubs, entry, rw, bandClean, false, CURSIVE_REF_SKIP_PENALTY);
            dpScore = Math.max(cleanScore * 1.04, dpScore * 0.94, cleanScore * 0.68 + dpScore * 0.34);
          }
        }

        if (!isCursive && refStrokes === S && S < CORRECT_STROKE_CAP) {
          dpScore += (0.06 * (CORRECT_STROKE_CAP - S)) / CORRECT_STROKE_CAP;
        } else if (isCursive && Math.abs(refStrokes - estS) <= 1 && estS < 12) {
          dpScore += 0.035;
        }

        // Compare effective stroke weight instead of raw substroke count (ignores tiny entry ticks)
        dpScore -= Math.abs(rw - targetWeight) * (isCursive ? 0.02 : 0.028);

        let roughScore = dpScore;
        let bagScore = null;
        if (alwaysBag) {
          bagScore = this._spatialBagScore(bagSubs, entry, rw);
          roughScore = Math.max(dpScore, dpScore * 0.4 + bagScore * 0.6);
        }

        const ch = entry[0];
        const prev = bestByChar.get(ch);
        if (!prev || roughScore > prev.rawScore) {
          bestByChar.set(ch, { character: ch, entry, rw, rawScore: roughScore, dpScore, cleanScore, bagScore });
        }
      }
    }

    const candidates = Array.from(bestByChar.values());
    candidates.sort((a, b) => b.rawScore - a.rawScore);
    const shortlist = candidates.slice(0, twoStageCursive ? Math.max(poolSize, 180) : poolSize);

    const bagWeight = isCursive ? 0.36 : 0.22;

    for (let i = 0; i < shortlist.length; i++) {
      const item = shortlist[i];
      if (twoStageCursive && item.cleanScore != null) {
        const subM = item.entry[2];
        const bandFull = Math.max(6, Math.abs(fullSubs.length - subM) + 5);
        const fullDp = this._dpMatch(fullSubs, item.entry, item.rw, bandFull, true, CURSIVE_REF_SKIP_PENALTY);
        const blendedDp = Math.max(item.cleanScore * 1.04, fullDp * 0.94, item.cleanScore * 0.68 + fullDp * 0.34);
        const strokeAdj = Math.abs(item.entry[1] - estS) <= 1 && estS < 12 ? 0.035 : 0;
        item.dpScore = blendedDp + strokeAdj - Math.abs(item.rw - targetWeight) * 0.02;
      }
      const spatial = item.bagScore != null ? item.bagScore : this._spatialBagScore(bagSubs, item.entry, item.rw);
      const freq = this._freqBonus(item.character);
      const blended = item.dpScore * (1 - bagWeight) + spatial * bagWeight;
      const reorderLift = spatial >= 0.72 ? spatial * 0.86 + Math.max(-0.2, item.dpScore) * 0.14 - 0.05 : -1e9;
      const base = Math.max(blended, item.dpScore * 0.35 + spatial * 0.65, reorderLift);
      item.score = base + freq;
    }

    shortlist.sort((a, b) => b.score - a.score);
    return shortlist.slice(0, limit).map((x) => ({
      character: x.character,
      score: x.score,
      isCursive,
    }));
  };

  HandwritingRecognizer.analyzeStrokes = analyzeStrokes;
  HandwritingRecognizer.decodeBase64 = decodeBase64;
  return HandwritingRecognizer;
});
