// Build compact renderer data files from vendor sources.
//   vendor/8105.dict.yaml, vendor/41448.dict.yaml, vendor/base.dict.yaml (rime-ice, GPL-3.0)
//   vendor/mmah.json (HanziLookupJS / Make Me a Hanzi, Arphic Public License)
//   vendor/orig.json (HanziLookupJS original dataset, LGPL)
// Output: src/renderer/data/pinyin-dict.js, src/renderer/data/hanzi-mmah.js
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const vendor = path.join(root, 'vendor');
const outDir = path.join(root, 'src', 'renderer', 'data');
const MAX_WORDS = 160000;
const MAX_WORD_LEN = 6;

function readDict(file) {
  const full = path.join(vendor, file);
  if (!fs.existsSync(full)) return [];
  const text = fs.readFileSync(full, 'utf8');
  const idx = text.indexOf('\n...');
  const body = idx >= 0 ? text.slice(idx + 4) : text;
  const rows = [];
  for (const line of body.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const [word, py, w] = line.split('\t');
    if (!word || !py) continue;
    if (!/^[a-z ]+$/.test(py)) continue;
    rows.push({ word, py, w: Number(w) || 0 });
  }
  return rows;
}

// 1. Standard 8105 common characters (keep original corpus frequencies, floor at 10 so standard chars outrank rare extensions).
const baseChars = readDict('8105.dict.yaml')
  .filter((r) => [...r.word].length === 1 && !r.py.includes(' '))
  .map((r) => ({ word: r.word, py: r.py, w: Math.max(10, r.w || 10) }));

// 2. General multi-character words.
const rawBaseWords = readDict('base.dict.yaml').filter((r) => {
  const n = [...r.word].length;
  return n >= 2 && n <= MAX_WORD_LEN && r.py.split(' ').length === n;
});

// Accumulate character-reading evidence from the full word corpus to rank extended/rare characters naturally.
const corpusCharFreq = new Map();
for (const r of rawBaseWords) {
  const cs = [...r.word];
  const ps = r.py.split(' ');
  const w = r.w || 1;
  for (let i = 0; i < cs.length; i++) {
    const k = cs[i] + '|' + ps[i];
    corpusCharFreq.set(k, (corpusCharFreq.get(k) || 0) + w);
  }
}

const words = rawBaseWords
  .map((r) => ({ word: r.word, py: r.py, w: Math.max(1, r.w || 1) }))
  .sort((a, b) => b.w - a.w)
  .slice(0, MAX_WORDS);

// 3. Extended 41448 character table (covers full CJK Unified Ideographs, traditional forms, rare names, historical/chemical chars).
const baseCharKeys = new Set(baseChars.map((r) => r.word + '|' + r.py));
const extCharsRaw = readDict('41448.dict.yaml').filter((r) => [...r.word].length === 1 && !r.py.includes(' '));

// Supplement extra rare/variant characters that appear in base words or common names.
const EXTRA_SINGLE_CHARS = [
  { word: '𠮷', py: 'ji' },
];

const extChars = [];
const extSeen = new Set();
function pushExtChar(word, py) {
  const key = word + '|' + py;
  if (baseCharKeys.has(key) || extSeen.has(key)) return;
  extSeen.add(key);
  const ev = corpusCharFreq.get(key) || 0;
  // Keep extended chars ranked below standard 8105 chars (w >= 10), while ordering
  // corpus-attested chars (2..8) ahead of pure rare chars (1) and BMP chars ahead of Ext-B+.
  const isBmp = word.codePointAt(0) <= 0xffff;
  const w = ev > 0 ? Math.min(8, Math.max(2, Math.round(Math.log10(ev + 1)) + 1)) : isBmp ? 2 : 1;
  extChars.push({ word, py, w });
}

for (const r of extCharsRaw) pushExtChar(r.word, r.py);
for (const r of EXTRA_SINGLE_CHARS) pushExtChar(r.word, r.py);
for (const key of corpusCharFreq.keys()) {
  const sep = key.indexOf('|');
  const word = key.slice(0, sep);
  const py = key.slice(sep + 1);
  if ([...word].length === 1 && /^[a-z]+$/.test(py)) pushExtChar(word, py);
}

const chars = baseChars.concat(extChars);

// Domain words: pinyin taken from an explicit column, the general dictionary,
// or composed from the most frequent reading of each character.
const charReading = new Map();
for (const r of chars) {
  const prev = charReading.get(r.word);
  if (!prev || prev.w < r.w) charReading.set(r.word, r);
}
const wordReading = new Map();
for (const r of words) if (!wordReading.has(r.word)) wordReading.set(r.word, r.py);
const domain = [];
const topWeight = words.length ? words[0].w : 1000000;
for (const line of fs.readFileSync(path.join(__dirname, 'domain-words.txt'), 'utf8').split(/\r?\n/)) {
  if (!line || line.startsWith('#')) continue;
  const [rawWord, explicit] = line.split('\t');
  const word = rawWord.replace(/[·・X]/g, '');
  if ([...word].length < 2) continue;
  let py = explicit || wordReading.get(word);
  if (!py) {
    const syl = [...word].map((c) => (charReading.get(c) || {}).py);
    if (syl.some((s) => !s)) {
      console.warn('skip domain word (no reading):', rawWord);
      continue;
    }
    py = syl.join(' ');
  }
  // High weight so domain words rank first for their exact spelling.
  domain.push({ word, py, w: Math.round(topWeight / 4) });
}

const seen = new Set();
const lines = [];
for (const r of domain.concat(chars, words)) {
  const key = r.word + '|' + r.py;
  if (seen.has(key)) continue;
  seen.add(key);
  lines.push(`${r.word}\t${r.py}\t${r.w}`);
}

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(
  path.join(outDir, 'pinyin-dict.js'),
  '/* Generated by scripts/build-dict.js from rime-ice 8105 + 41448 + base (GPL-3.0). */\n' +
    'window.PINYIN_DICT=' + JSON.stringify(lines.join('\n')) + ';\n'
);

// Merge handwriting datasets: primary mmah.json (high precision with substroke centers)
// + supplemental missing characters from orig.json (covers thousands of additional traditional/rare characters).
const mmah = JSON.parse(fs.readFileSync(path.join(vendor, 'mmah.json'), 'utf8'));
const origPath = path.join(vendor, 'orig.json');
let mergedChars = mmah.chars.slice();
let mergedBuf = Buffer.from(mmah.substrokes, 'base64');

if (fs.existsSync(origPath)) {
  const orig = JSON.parse(fs.readFileSync(origPath, 'utf8'));
  const origBuf = Buffer.from(orig.substrokes, 'base64');
  const have = new Set(mergedChars.map((c) => c[0]));
  // Pick the most detailed template per missing character from orig.json.
  const bestExtra = new Map();
  for (const entry of orig.chars) {
    const ch = entry[0];
    if (have.has(ch)) continue;
    const prev = bestExtra.get(ch);
    if (!prev || entry[2] > prev[2]) bestExtra.set(ch, entry);
  }
  const extraChunks = [mergedBuf];
  let offset = mergedBuf.length;
  for (const entry of bestExtra.values()) {
    const [ch, strokeCount, subCount, origOffset] = entry;
    const byteLen = subCount * 3;
    const slice = origBuf.subarray(origOffset, origOffset + byteLen);
    if (slice.length !== byteLen) continue;
    extraChunks.push(slice);
    mergedChars.push([ch, strokeCount, subCount, offset]);
    offset += byteLen;
  }
  mergedBuf = Buffer.concat(extraChunks);
}

const mergedHw = {
  chars: mergedChars,
  substrokes: mergedBuf.toString('base64'),
};
fs.writeFileSync(
  path.join(outDir, 'hanzi-mmah.js'),
  '/* HanziLookupJS mmah.json + orig.json merged dataset (Arphic / LGPL). */\n' +
    'window.HANZI_MMAH=' + JSON.stringify(mergedHw) + ';\n'
);

const uniqueSingle = new Set(chars.map((r) => r.word)).size;
console.log(
  `chars=${chars.length} (unique=${uniqueSingle}, base8105=${baseChars.length}, ext=${extChars.length}) ` +
    `words=${words.length} total=${lines.length} hwChars=${mergedChars.length}`
);
