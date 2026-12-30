'use strict';
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const vm = require('vm');

const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/renderer/data/pinyin-dict.js'), 'utf8'), ctx);
const PinyinIME = require('../src/renderer/ime.js');

let t0 = Date.now();
const ime = new PinyinIME(ctx.window.PINYIN_DICT);
console.log('load ms', Date.now() - t0);

function top(input, n) {
  t0 = Date.now();
  const c = ime.candidates(input, 30);
  const dt = Date.now() - t0;
  const words = c.slice(0, n || 6).map((x) => x.word + (x.consumed < input.length ? '(' + x.consumed + ')' : ''));
  console.log(input.padEnd(16), dt + 'ms', words.join(' '));
  return c.map((x) => x.word);
}

function expectIn(input, word, within) {
  const list = top(input, within);
  assert(list.slice(0, within).includes(word), `${input} should give ${word} in top ${within}`);
}

expectIn('hongloumeng', '红楼梦', 2);
expectIn('hlm', '红楼梦', 5);
expectIn('santi', '三体', 3);
expectIn('xiyouji', '西游记', 2);
expectIn('bainiangudu', '百年孤独', 3);
expectIn('pingfandeshijie', '平凡的世界', 3);
expectIn('xian', '西安', 30);
expectIn("xi'an", '西安', 3);
expectIn('lv', '绿', 5);
expectIn('zhongguo', '中国', 2);
expectIn('zhongg', '中国', 3);
expectIn('liucixin', '刘慈欣', 3);
expectIn('ha', '哈', 10);
expectIn('lishi', '历史', 3);
expectIn('shuxue', '数学', 3);
expectIn('wulixue', '物理学', 3);
top('a');
top('zh');
top('w');
top('sanguoyanyi');
top('zgls');
top('harrypotter');
top('qqqq');
console.log('assoc 三 ->', ime.associate('三').join(' '));
console.log('assoc 红 ->', ime.associate('红').join(' '));

// consumed letters for a partial pick must allow continued typing
const c = ime.candidates('hongloumeng', 50).find((x) => x.word === '红');
assert(c && c.consumed === 4, 'consumed for 红 should be 4');

// ---------- Fuzzy Pinyin (模糊音：前后鼻音、平翘舌、福建/南方 f/h & n/l & r/l、u/v) ----------
console.log('--- fuzzy pinyin ---');
expectIn('zongguo', '中国', 3);         // zh/z 平翘舌
expectIn('suxue', '数学', 3);           // sh/s 平翘舌
expectIn('lisi', '历史', 5);            // sh/s 平翘舌
expectIn('cangan', '长安', 3);          // ch/c 平翘舌
expectIn('pinfandeshijie', '平凡的世界', 3); // ing/in 前后鼻音
expectIn('sangti', '三体', 3);          // an/ang 前后鼻音
expectIn('minchao', '明朝', 3);         // ing/in 前后鼻音
expectIn('xingli', '心理', 5);          // in/ing 前后鼻音
expectIn('shengme', '什么', 3);         // en/eng 前后鼻音
expectIn('rengmin', '人民', 3);         // en/eng 前后鼻音
expectIn('hujian', '福建', 3);          // f/h 福建模糊音
expectIn('huzhou', '福州', 3);          // f/h 福建模糊音
expectIn('fongloumeng', '红楼梦', 3);   // f/h 合成模糊音节 fong -> hong
expectIn('naoshi', '老师', 3);          // n/l 南方模糊音
expectIn('liunai', '牛奶', 3);          // n/l 南方模糊音
expectIn('lenmin', '人民', 3);          // r/l 合成模糊音节 len -> ren
expectIn('lu', '绿', 30);               // u/v 容错

// ---------- Key-order swaps & typo correction (前后按反、触摸屏双击、邻键误触、多键/漏键) ----------
console.log('--- typo & transposition correction ---');
expectIn('snati', '三体', 3);           // an/na 前后按反
expectIn('satni', '三体', 3);           // nt/tn 前后按反
expectIn('zhognguo', '中国', 3);        // ng/gn 前后按反
expectIn('zhonggou', '中国', 3);        // uo/ou 前后按反
expectIn('hognloumeng', '红楼梦', 3);   // ng/gn 前后按反
expectIn('lsihi', '历史', 3);           // is/si 前后按反
expectIn('lihsi', '历史', 3);           // sh/hs 前后按反
expectIn('hzongguo', '中国', 3);        // zh/hz 前后按反
expectIn('xiyuoji', '西游记', 3);       // ou/uo 前后按反
expectIn('shuxeu', '数学', 3);          // ue/eu 前后按反
expectIn('fujain', '福建', 3);          // ia/ai 前后按反
expectIn('ssanti', '三体', 3);          // 误触双击
expectIn('ssanttii', '三体', 3);        // 多次误触双击
expectIn('zhonngguo', '中国', 3);       // 中间字母误触双击
expectIn('sanri', '三体', 3);           // 邻键误触 t->r
expectIn('samti', '三体', 3);           // 邻键误触 n->m
expectIn('lidhi', '历史', 3);           // 邻键误触 s->d
expectIn('shucue', '数学', 3);          // 邻键误触 x->c
expectIn('saznti', '三体', 3);          // 多按杂键 z
expectIn('zhngguo', '中国', 3);         // 漏按元音 o
expectIn('honglumeng', '红楼梦', 3);    // 漏按元音 o
expectIn('zognguo', '中国', 3);         // 组合：平翘舌 + ng/gn 前后按反

// Corrected candidate must consume ALL original mistyped letters
const fixed = ime.candidates('snati', 10).find((x) => x.word === '三体');
assert(fixed && fixed.consumed === 5 && fixed.corrected === 'santi', 'snati -> 三体 should consume 5 and report corrected=santi');
const fixedBounce = ime.candidates('ssanttii', 10).find((x) => x.word === '三体');
assert(fixedBounce && fixedBounce.consumed === 8, 'ssanttii -> 三体 should consume all 8 letters');

// ---------- T9 (九宫格) Fuzzy Pinyin ----------
console.log('--- T9 fuzzy ---');
function expectT9(digits, word, within) {
  const r = ime.t9Candidates(digits, '', 30);
  const words = r.candidates.map((x) => x.word);
  console.log(('t9:' + digits).padEnd(16), words.slice(0, within).join(' '));
  assert(words.slice(0, within).includes(word), `T9 ${digits} should give ${word} in top ${within}`);
}
expectT9('72684', '三体', 3);           // exact santi
expectT9('9664486', '中国', 3);         // fuzzy zongguo -> 中国
expectT9('78983', '数学', 3);           // fuzzy suxue -> 数学
expectT9('485426', '福建', 3);          // fuzzy hujian -> 福建
expectT9('746326', '平凡', 5);          // fuzzy pinfan -> 平凡

// ---------- Expanded full dictionary & no single-char truncation ----------
console.log('--- expanded dictionary & rare chars ---');
const yiCands = ime.candidates('yi', 800).map((x) => x.word);
assert(yiCands.length >= 200, `yi should return full dictionary candidates without 20-char truncation, got ${yiCands.length}`);
for (const ch of ['一', '以', '宜', '仪', '译', '椅', '懿']) {
  assert(yiCands.includes(ch), `yi candidates should include ${ch}`);
}
for (const [py, ch] of [
  ['shi', '诗'],
  ['shi', '释'],
  ['ji', '技'],
  ['ji', '𠮷'],
  ['zhe', '喆'],
  ['jun', '珺'],
  ['yue', '玥'],
  ['tao', '饕'],
  ['tie', '餮'],
  ['da', '龘'],
  ['gui', '龜'],
]) {
  const all = ime.candidates(py, 800).map((x) => x.word);
  assert(all.includes(ch), `${py} should include character ${ch}`);
}

// ---------- Long sentences, fuzzy long sentences, typo-repaired long sentences & manual ' splitting ----------
console.log('--- long sentences & manual splitting ---');
const j1 = ime.candidates('jintianzaoshanghao', 20);
assert.strictEqual(j1[0].word, '今天早上好', `jintianzaoshanghao should rank 今天早上好 #1, got ${j1[0] && j1[0].word}`);
assert(!j1[0].corrected, 'clean jintianzaoshanghao should not report false correction');

const j2 = ime.candidates('jintianzaoshanhao', 20);
assert.strictEqual(j2[0].word, '今天早上好', `jintianzaoshanhao should rank 今天早上好 #1, got ${j2[0] && j2[0].word}`);
assert(!j2[0].corrected, 'fuzzy jintianzaoshanhao should not be hijacked by noisy typo correction');

const j3 = ime.candidates('jintianzoashanghao', 20);
assert.strictEqual(j3[0].word, '今天早上好', `jintianzoashanghao typo should recover 今天早上好 #1, got ${j3[0] && j3[0].word}`);
assert(j3[0].corrected === 'jintianzaoshanghao', 'jintianzoashanghao should report corrected pinyin');

const j4 = ime.candidates("jin'tian'zao'shang'hao", 20);
assert.strictEqual(j4[0].word, '今天早上好', "jin'tian'zao'shang'hao with manual ' splits should rank 今天早上好 #1");

const j5 = ime.candidates('jintianzaoshnahao', 20);
assert.strictEqual(j5[0].word, '今天早上好', `jintianzaoshnahao broken typo should rank 今天早上好 #1, got ${j5[0] && j5[0].word}`);

const j6 = ime.candidates("jin'tian'zoa'shang'hao", 20);
assert.strictEqual(j6[0].word, '今天早上好', `manual split with broken typo should recover 今天早上好 #1, got ${j6[0] && j6[0].word}`);

const j7 = ime.candidates("nih'a", 10);
assert(!j7[0].corrected, "manual split nih'a should not be falsely over-corrected to nia");
assert.strictEqual(j7[0].word, '你好啊', `nih'a should give 你好啊 #1, got ${j7[0] && j7[0].word}`);

// T9 full single-char coverage (no 18-char truncation) & T9 multi-word sentence
const t9Yi = ime.t9Candidates('94', '', 200);
assert(t9Yi.candidates.length >= 120, `T9 94 should not truncate at 18 chars, got ${t9Yi.candidates.length}`);
const t9Long = ime.t9Candidates('546842692674264426', '', 20);
assert(
  t9Long.candidates[0] && t9Long.candidates[0].word.length >= 5,
  `T9 long sentence should compose full sentence, got ${t9Long.candidates[0] && t9Long.candidates[0].word}`
);

expectIn('woshifujianshifandaxuefushuzhongxuexuesheng', '我是福建师范大学附属中学学生', 2);
expectIn('woxiangzhaoyibenguanyuwulixuedeshu', '我想找一本关于物理学的书', 2);
expectIn('pingfandeshjei', '平凡的世界', 2);

const segDesc = ime.describeSegmentation("jin'tian'zao'shan'hao");
assert.deepStrictEqual(
  segDesc.tokens.map((t) => t.t),
  ['jin', 'tian', 'zao', 'shan', 'hao']
);
assert.strictEqual(segDesc.formatted, "jin'tian'zao'shan'hao");
assert.strictEqual(segDesc.broken, 0);

console.log('ALL OK');
