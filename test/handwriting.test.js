'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const HandwritingRecognizer = require('../src/renderer/handwriting.js');

const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/renderer/data/hanzi-mmah.js'), 'utf8'), ctx);
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/renderer/data/pinyin-dict.js'), 'utf8'), ctx);

const tLoad = Date.now();
const freqMap = HandwritingRecognizer.buildFreqMapFromDict(ctx.window.PINYIN_DICT);
const rec = new HandwritingRecognizer(ctx.window.HANZI_MMAH, { freqMap });
console.log(`HW init: ${Date.now() - tLoad}ms, templates=${rec.chars.length}, freqChars=${freqMap.size}`);

// Helper to interpolate smooth polyline points like touchscreen pointermove events
function poly(waypoints, step = 10) {
  const pts = [];
  for (let i = 0; i < waypoints.length - 1; i++) {
    const a = waypoints[i];
    const b = waypoints[i + 1];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const d = Math.hypot(dx, dy);
    const n = Math.max(1, Math.ceil(d / step));
    for (let k = 0; k < n; k++) {
      pts.push([a[0] + (dx * k) / n, a[1] + (dy * k) / n]);
    }
  }
  pts.push(waypoints[waypoints.length - 1]);
  return pts;
}

function check(label, strokes, expectedChar, topN = 6) {
  const t0 = Date.now();
  const res = rec.match(strokes, 16);
  const dt = Date.now() - t0;
  const chars = res.map((r) => r.character);
  const rank = chars.indexOf(expectedChar);
  const info = HandwritingRecognizer.analyzeStrokes(strokes);
  console.log(
    `${label.padEnd(22)} ${String(dt).padStart(3)}ms cursive=${String(info.isCursive).padEnd(5)} ` +
      `S=${info.strokeCount} full=${info.fullSubs.length} clean=${info.cleanSubs.length} ` +
      `-> ${chars.slice(0, 8).join('')}  [expect ${expectedChar} @ ${rank >= 0 ? rank + 1 : 'MISS'}]`
  );
  assert(
    rank >= 0 && rank < topN,
    `${label}: expected "${expectedChar}" in top ${topN}, got ${chars.slice(0, 12).join('')}`
  );
  assert(dt < 120, `${label}: recognition too slow (${dt}ms)`);
}

// ---------- 1. Standard print (楷书) ----------
check('standard 一', [poly([[40, 128], [216, 128]])], '一', 3);
check('standard 二', [poly([[64, 84], [192, 84]]), poly([[40, 176], [216, 176]])], '二', 3);
check('standard 三', [poly([[60, 62], [196, 62]]), poly([[74, 126], [182, 126]]), poly([[40, 192], [216, 192]])], '三', 3);
check('standard 十', [poly([[44, 118], [212, 118]]), poly([[128, 36], [128, 224]])], '十', 3);
check('standard 大', [poly([[48, 102], [208, 102]]), poly([[128, 36], [122, 115], [52, 214]]), poly([[128, 110], [206, 214]])], '大', 3);
check('standard 天', [
  poly([[62, 62], [194, 62]]),
  poly([[46, 118], [210, 118]]),
  poly([[128, 66], [120, 134], [52, 214]]),
  poly([[128, 122], [206, 214]]),
], '天', 3);
check('standard 口', [
  poly([[62, 66], [70, 190]]),
  poly([[64, 68], [192, 68], [184, 186]]),
  poly([[70, 184], [184, 184]]),
], '口', 3);
check('standard 中', [
  poly([[54, 82], [62, 154]]),
  poly([[56, 84], [198, 84], [190, 150]]),
  poly([[62, 148], [190, 148]]),
  poly([[126, 30], [126, 228]]),
], '中', 3);

// ---------- 2. Single-stroke cursive (一笔连写) ----------
check('cursive-1 二', [poly([[64, 80], [192, 80], [42, 176], [214, 176]])], '二', 5);
check('cursive-1 三', [
  poly([[60, 58], [196, 58], [76, 124], [184, 124], [42, 194], [216, 194]]),
], '三', 5);
check('cursive-1 十', [poly([[48, 116], [208, 116], [128, 36], [128, 222]])], '十', 5);
check('cursive-1 人', [poly([[132, 42], [108, 126], [52, 214], [116, 116], [204, 214]])], '人', 5);
check('cursive-1 大', [
  poly([[52, 102], [204, 102], [128, 38], [116, 124], [52, 212], [126, 118], [206, 212]]),
], '大', 6);
check('cursive-1 天', [
  poly([[64, 60], [192, 60], [48, 118], [208, 118], [128, 64], [118, 134], [52, 212], [128, 126], [206, 214]]),
], '天', 6);
check('cursive-1 口', [
  poly([[62, 68], [68, 186], [66, 68], [192, 68], [184, 184], [68, 184]]),
], '口', 6);
check('cursive-1 王', [
  poly([[62, 58], [194, 58], [72, 124], [184, 124], [128, 62], [128, 194], [44, 194], [212, 194]]),
], '王', 3);
check('cursive-1 工', [poly([[62, 64], [194, 64], [128, 66], [128, 194], [42, 196], [214, 196]])], '工', 3);
check('cursive-1 土', [poly([[66, 114], [190, 114], [128, 42], [128, 196], [42, 198], [214, 198]])], '土', 5);
check('cursive-1 上', [poly([[128, 44], [128, 196], [128, 112], [196, 112], [46, 198], [216, 198]])], '上', 3);
check('cursive-1 下', [poly([[44, 62], [214, 62], [124, 66], [124, 216], [128, 118], [186, 154]])], '下', 3);
check('cursive-1 山', [poly([[128, 46], [128, 192], [52, 110], [52, 196], [206, 190], [206, 108], [206, 204]])], '山', 3);
check('cursive-1 木', [poly([[46, 96], [210, 96], [128, 36], [128, 220], [128, 100], [46, 198], [128, 108], [212, 198]])], '木', 3);
check('cursive-1 田', [poly([[52, 60], [62, 194], [56, 62], [202, 62], [192, 192], [128, 64], [128, 190], [60, 126], [196, 126], [64, 192], [192, 192]])], '田', 3);
check('cursive-1 开', [poly([[64, 62], [194, 62], [42, 126], [214, 126], [96, 64], [94, 142], [64, 212], [162, 64], [162, 214]])], '开', 3);
check('cursive-1 门', [poly([[76, 44], [104, 70], [56, 88], [56, 212], [112, 68], [198, 68], [198, 214]])], '门', 3);
check('cursive-1 书', [poly([[64, 74], [176, 74], [166, 120], [48, 120], [204, 120], [194, 186], [124, 38], [124, 220], [146, 56], [172, 72]])], '书', 4);
check('cursive-1 日', [
  poly([[72, 46], [72, 210], [74, 48], [184, 48], [184, 208], [74, 128], [182, 128], [74, 206], [184, 206]]),
], '日', 6);
check('cursive-1 中', [
  poly([[54, 84], [60, 150], [56, 84], [196, 84], [190, 148], [60, 148], [126, 32], [126, 226]]),
], '中', 6);

// ---------- 3. Two-stroke cursive (两笔连写左右结构/包围结构) ----------
// 日(1 stroke) + 月(1 stroke) = 明
check('cursive-2 明', [
  poly([[36, 66], [36, 176], [38, 66], [96, 66], [96, 174], [38, 120], [94, 120], [38, 174], [96, 174]]),
  poly([[136, 44], [134, 140], [116, 214], [138, 46], [210, 46], [210, 214], [136, 100], [208, 100], [136, 150], [208, 150]]),
], '明', 8);

// 木(1 stroke) + 木(1 stroke) = 林
check('cursive-2 林', [
  poly([[30, 96], [110, 96], [72, 38], [72, 216], [72, 102], [28, 184], [72, 114], [106, 166]]),
  poly([[134, 96], [224, 96], [176, 34], [176, 218], [176, 102], [126, 192], [176, 108], [228, 196]]),
], '林', 8);

// ---------- 4. Stroke-order swap (倒插笔: 先竖后横，标准笔顺的 卜/丄 在前，十仍在首页候选) ----------
check('reverse-order 十', [poly([[128, 36], [128, 224]]), poly([[44, 118], [212, 118]])], '十', 8);

// ---------- 5. Expanded orig.json character check ----------
assert(rec.chars.length >= 12000, `expected >= 12000 handwriting chars, got ${rec.chars.length}`);
const hwSet = new Set(rec.chars.map((c) => c[0]));
for (const ch of ['喆', '珺', '玥', '龜', '龍', '書', '學']) {
  assert(hwSet.has(ch), `expanded handwriting dataset should include ${ch}`);
}
console.log('HANDWRITING TESTS OK');
