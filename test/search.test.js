'use strict';
const assert = require('assert');
const { parseQuery, scoreBook, rankBooks, buildRecallPlan, suggest } = require('../src/main/search-engine');

// 1. Query parsing: spaces, Chinese segmentation, structured intents
{
  const p1 = parseQuery('刘慈欣 三体', 'all');
  assert.deepStrictEqual(p1.terms, ['刘慈欣', '三体']);
  assert(p1.authorHints.includes('刘慈欣'));

  const p2 = parseQuery('刘慈欣三体黑暗森林', 'all');
  assert(p2.terms.includes('刘慈欣'), `expected 刘慈欣 in ${p2.terms}`);
  assert(p2.terms.includes('三体'), `expected 三体 in ${p2.terms}`);
  assert(p2.terms.includes('黑暗森林'), `expected 黑暗森林 in ${p2.terms}`);

  const p3 = parseQuery('978-7-5366-9293-0', 'all');
  assert.strictEqual(p3.intent, 'isbn');
  assert.strictEqual(p3.isbn, '9787536692930');

  const p4 = parseQuery('I247.55/LC21', 'all');
  assert.strictEqual(p4.intent, 'callNumber');
  assert.strictEqual(p4.callNumber, 'I247.55/LC21');

  const p5 = parseQuery('人民文学出版社 红楼梦 2018', 'all');
  assert.strictEqual(p5.yearHint, '2018');
  assert.strictEqual(p5.publisherHint, '人民文学出版社');
  assert(p5.terms.includes('红楼梦'));

  const p6 = parseQuery('高中物理必修一', 'all');
  assert(p6.terms.includes('高中物理') || (p6.terms.includes('高中') && p6.terms.includes('物理')));
}

// 2. Recall plan generation
{
  const plan1 = buildRecallPlan(parseQuery('刘慈欣 三体', 'all'), { docType: '1' });
  assert(plan1.some((r) => r.title === '三体' && r.authors === '刘慈欣'), 'should plan exact title+author recall');

  const plan2 = buildRecallPlan(parseQuery('9787536692930', 'all'), { docType: '1' });
  assert.strictEqual(plan2.length, 1);
  assert.strictEqual(plan2[0].standardNumber, '9787536692930');

  const plan3 = buildRecallPlan(parseQuery('三体 黑暗', 'all'), { docType: '1' });
  assert(plan3.some((r) => r.title === '三体') && plan3.some((r) => r.title === '黑暗'));
}

// 3. Ranking & sorting modes
{
  const books = [
    {
      biblioId: 1,
      displayTitle: '三体世界指南',
      authors: '《三体百科》编委会编',
      publishers: '中国大百科全书出版社',
      callNumber: 'I207.42/ST2',
      statsHolding: { validTotal: 1, normalTotal: 1 },
      displayContents: [{ Item1: '出版发行项', Item2: '北京 : 中国大百科全书出版社, 2022' }],
    },
    {
      biblioId: 2,
      displayTitle: '三体',
      authors: '刘慈欣著',
      publishers: '重庆出版社',
      callNumber: 'I247.55/LC21',
      summary: '文化大革命如火如荼进行的同时，军方探寻外星文明的绝密计划红岸工程取得了突破性进展。',
      statsHolding: { validTotal: 5, normalTotal: 3 },
      displayContents: [{ Item1: '出版发行项', Item2: '重庆 : 重庆出版社, 2008' }],
    },
    {
      biblioId: 3,
      displayTitle: '三体. Ⅱ, 黑暗森林',
      authors: '刘慈欣著',
      publishers: '重庆出版社',
      callNumber: 'I247.55/LC21',
      statsHolding: { validTotal: 4, normalTotal: 0 },
      displayContents: [{ Item1: '出版发行项', Item2: '重庆 : 重庆出版社, 2008' }],
    },
    {
      biblioId: 4,
      displayTitle: '《三体》中的物理学',
      authors: '李淼著',
      publishers: '四川科学技术出版社',
      callNumber: 'O4-49/LM',
      statsHolding: { validTotal: 6, normalTotal: 6 },
      displayContents: [{ Item1: '出版发行项', Item2: '成都 : 四川科学技术出版社, 2015' }],
    },
  ];

  // Exact canonical book 《三体》 must rank #1 for "三体" in both relevance and recommend
  const qSanti = parseQuery('三体', 'all');
  const byRel = rankBooks(books, qSanti, 'relevance', 2026);
  assert.strictEqual(byRel[0].biblioId, 2, `expected 《三体》 #1 by relevance, got ${byRel[0].displayTitle}`);
  const byRec = rankBooks(books, qSanti, 'recommend', 2026);
  assert.strictEqual(byRec[0].biblioId, 2, `expected 《三体》 #1 by recommend, got ${byRec[0].displayTitle}`);

  // Multi-term "刘慈欣 黑暗森林" must put biblioId 3 (#2 book) at #1
  const qDark = parseQuery('刘慈欣 黑暗森林', 'all');
  const darkRel = rankBooks(books, qDark, 'relevance', 2026);
  assert.strictEqual(darkRel[0].biblioId, 3, `expected 黑暗森林 #1, got ${darkRel[0].displayTitle}`);

  // Sort by available must put normalTotal=6 first and normalTotal=0 last
  const byAvail = rankBooks(books, qSanti, 'available', 2026);
  assert.strictEqual(byAvail[0].biblioId, 4);
  assert.strictEqual(byAvail[byAvail.length - 1].biblioId, 3);

  // Sort by year_desc & year_asc
  const byNew = rankBooks(books, qSanti, 'year_desc', 2026);
  assert.strictEqual(byNew[0].biblioId, 1); // 2022
  const byOld = rankBooks(books, qSanti, 'year_asc', 2026);
  assert(byOld[0].biblioId === 2 || byOld[0].biblioId === 3); // 2008
}

// 4. Autocomplete suggestions
{
  const sEmpty = suggest('', [{ kw: '百年孤独' }]);
  assert.strictEqual(sEmpty[0].text, '百年孤独');
  assert(sEmpty.length >= 6);

  const sPrefix = suggest('刘慈', []);
  assert(sPrefix.some((x) => x.text === '刘慈欣'));

  const sMulti = suggest('刘慈欣 黑', []);
  assert(sMulti.some((x) => x.text === '刘慈欣 黑暗森林'));

  const sCall = suggest('I247.5', []);
  assert(sCall.some((x) => x.kind === '索书号'));
}

console.log('SEARCH ENGINE TESTS OK');
