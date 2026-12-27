'use strict';
// Grounded AI Book Recommendation Engine for LibriSeek:
// - Dual-engine architecture:
//   1) Built-in Zero-Config Semantic Knowledge + NLU + Live OPAC Grounding Engine
//      (works 100% on campus intranet with zero external API keys)
//   2) Optional OpenAI-Compatible Streaming LLM RAG Engine (DeepSeek, Qwen, GLM,
//      SiliconFlow, OpenAI, or campus local Ollama/vLLM) with automatic fallback
// - Every recommended book is strictly verified against the live 166,000+ OPAC catalog
//   with real call numbers, borrowable copy counts, and shelf locations.

const http = require('http');
const https = require('https');
const { URL } = require('url');
const { StringDecoder } = require('string_decoder');
const log = require('./log');
const LEX = require('./lexicon');
const { parseQuery } = require('./search-engine');
const { WebSearchClient } = require('./web-search');
const {
  EXAM_NOISE_RE,
  EXAM_INTENT_RE,
  BOOK_NOTES,
  DOMAINS,
  INSPIRATION_GROUPS,
} = require('./ai-knowledge');

// Open-domain topic -> CLC classification hints for arbitrary queries outside the 24 curated domains.
const OPEN_CLC_HINTS = [
  [/围棋|象棋|国际象棋|棋谱|棋道/, 'G891'],
  [/篮球|足球|排球|羽毛球|乒乓球|游泳|跑步|田径|体育|健身/, 'G8'],
  [/书法|篆刻|碑帖|硬笔/, 'J29'],
  [/绘画|素描|水彩|油画|国画|插画|速写/, 'J21'],
  [/摄影|相机|构图|单反/, 'J4'],
  [/音乐|钢琴|古典乐|交响|乐理|吉他|民乐/, 'J6'],
  [/电影|导演|剧本|影视|纪录片/, 'J9'],
  [/建筑|园林|古建|城市规划/, 'TU'],
  [/茶道|茶文化|美食|饮食|烹饪|节气食俗/, 'TS97'],
  [/医学|中医|健康|营养|睡眠|急救|人体/, 'R'],
  [/法律|法学|宪法|刑法|民法|正义|法庭/, 'D9'],
  [/军事|战争|兵器|孙子兵法|战略|海军|空军/, 'E'],
  [/航空|航天|火箭|卫星|飞船|飞机/, 'V'],
  [/地理|旅行|游记|山川|国家地理|风物|徐霞客/, 'K9'],
  [/考古|文物|博物馆|故宫|青铜|瓷器|敦煌|三星堆/, 'K87'],
  [/海洋|深海|鲸|珊瑚/, 'P7'],
  [/气象|气候|台风|天气/, 'P4'],
  [/植物|花卉|树木|本草/, 'Q94'],
  [/动物|鸟类|恐龙|野生动物/, 'Q95'],
  [/化学|元素周期表|分子/, 'O6'],
  [/福建|福州|闽都|闽南|武夷|鼓岭/, 'K295.7'],
  [/教育|教师|课堂|教学/, 'G4'],
  [/新闻|传播|媒体|舆论/, 'G21'],
  [/演讲|口才|辩论|表达/, 'H019'],
];

const CONVERSATIONAL_STOP_RE =
  /我想看|我想读|我想找|我想借|想看|想读|想找|想借|有没有|有啥|有什么|有哪些|请推荐|帮我推荐|给我推荐|能推荐|求推荐|推荐几本|推荐一些|推荐一点|推荐本|推荐|适合高中生读的|适合高中生的|适合高中生|适合高一|适合高二|适合高三|适合学生|适合我|好看的|好读的|有趣的|有意思的|经典的|口碑好的|高分的|不枯燥的|不晦涩的|通俗易懂的|通俗的|不要太厚的|不要太深奥|不要太枯燥|关于|有关|方面的|类型的|题材的|风格的|方向的|相关的|类似的|差不多的|那样的|这种|那种|的图书|的书籍|的好书|的读物|的小说|的书|图书|书籍|好书|书单|书目|读物|我已经看完了|我刚看完|我看完了|已经看完|读完了|看完了|读过|看过|很喜欢|特别喜欢|非常喜欢|喜欢看|喜欢读|喜欢|最近|平时|晚上|周末|能否|可以|请问|麻烦|谢谢|一下|一点|一些|几本|一本|本馆|馆里|图书馆里|图书馆/g;

const REFRESH_RE = /^(换一批|再来一批|再来几本|换一组|再来一组|换几个|还有吗|还有别的吗|其他推荐|别的推荐|重新推荐|再推荐几本|换一换)/;
const SIMILAR_TRIGGER_RE = /(看完|读完|读过|看过|类似|像《|除了《|之后还能|同风格|风格相似)/;
const SERIAL_INTENT_RE = /(期刊|杂志|报刊|合订本|现刊|月刊|半月刊|双月刊|季刊|周刊|旬刊|学报|画报|刊物|文摘)/;
const BOOK_ONLY_INTENT_RE = /(?:只要|仅看|只看|只要看|只要推荐|只推荐)(?:纸质)?图书|不要期刊|不含期刊|排除期刊/;
const FOREIGN_PREFIX_RE = /^\s*[(（\[【]\s*(美|英|日|法|德|俄|苏|奥|意|西|葡|印|加|澳|哥伦比亚|智利|阿根廷|挪|瑞|丹|波|捷|匈|爱尔兰|以|韩|古希腊)/;

function getDocTypeLabel(book) {
  if (!book) return '图书';
  if (book.baseDocumentType === 2) return '期刊';
  if (book.baseDocumentType === 1 || book.baseDocumentType == null) return '图书';
  const named = String(book.documentTypeName || book.baseDocumentTypeName || '').trim();
  return named || '文献';
}

const FOLLOW_UP_PROMPT_LINES = [
  'followUps（后续建议）规范（界面已固定提供“换一批”按钮）：',
  '1) 固定输出 3 条，每条 4~8 字（最多 10 字），口吻自然简短，像读者会直接点击的追问；不要带序号、引号、句号或问号。',
  '2) 严禁输出任何与“换一批”语义相近或泛化刷新的表达，包括但不限于：换一批、换一组、换几本、换一换、再来一批、再来几本、再来一组、再推几本、再推荐、重新推荐、更多推荐、还有吗、还有别的吗、其他推荐、别的推荐、看看别的、换个书单。',
  '3) 3 条建议应覆盖具体且彼此不同的延伸维度（如：篇幅/难度调整、国别/时代切换、细分子主题/流派、阅读场景或写作风格），不要互相重复，也不要重复读者刚提过的条件。',
  '4) 正例风格：["想读更薄一点的","偏青少年成长方向","看外国同类作品"]。',
];

const GENERIC_REFRESH_FOLLOWUP_RE =
  /^(?:换(?:一批|一组|一套|一拨|一换|几本|几个|几部|一些|一点|点别的|些别的|个书单|批书|批看|书)(?:书|看|读|吧|呢)?|再来(?:一批|一组|一套|一拨|几本|几个|几部|一些|一点|几篇|点别的|些别的)(?:书|看|读|吧|呢)?|再(?:推|推荐|给|找|看|换|来|选|挑|列)(?:一批|一组|几本|几个|几部|一些|一点|几篇)?(?:书|吧|呢|看看|看)?|重新(?:推荐|选|挑|来|推|换|生成)(?:一批|几本|一下)?(?:书|吧|呢)?|还有(?:吗|没有|别的吗|其他的吗|其它的吗|推荐吗|别的书吗|其他书吗|更多吗|类似的吗|同类吗|别的|其他|其它)?|更多(?:推荐|书单|好书|选择|同类)?|(?:其他|别的|其它|另)(?:推荐|书单|好书|一批|几本|选几本)|另(?:推|换|找)(?:一批|几本)|(?:看看|看点|换|试试|来点|有没有|再看点)别的(?:书|吧|呢)?|不满意|都不喜欢|没看中)$/;

function isGenericRefreshFollowUp(text) {
  const s = String(text || '')
    .replace(/^[↻🔄\s\-•]+/, '')
    .replace(/^\d+[.、)）]\s*/, '')
    .replace(/[""''「」『』()（）]/g, '')
    .replace(/[。！？?!，,;；\s]+$/, '')
    .trim();
  if (!s) return true;
  if (/(换一批|换一组|再来一批|再来一组|换一换|重新推荐|更多推荐|其他推荐|别的推荐|其它推荐)/.test(s)) return true;
  return GENERIC_REFRESH_FOLLOWUP_RE.test(s);
}

function normalizeFollowUps(rawList, { includeRefresh = false, fallbackList = [], maxTotal = 4 } = {}) {
  const out = [];
  const seen = new Set();
  const pushClean = (item) => {
    const s = String(item || '')
      .replace(/^[↻🔄\s\-•]+/, '')
      .replace(/^\d+[.、)）]\s*/, '')
      .replace(/[。！？?!，,;；\s]+$/, '')
      .trim();
    if (!s || s.length > 20 || isGenericRefreshFollowUp(s)) return;
    const key = normKey(s);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(s);
  };

  if (includeRefresh) {
    out.push('换一批');
    seen.add(normKey('换一批'));
  }

  for (const x of Array.isArray(rawList) ? rawList : []) {
    if (out.length >= maxTotal) break;
    pushClean(x);
  }
  const validFromRaw = out.length - (includeRefresh ? 1 : 0);
  if (validFromRaw < 2) {
    for (const x of Array.isArray(fallbackList) ? fallbackList : []) {
      if (out.length >= maxTotal) break;
      pushClean(x);
    }
  }
  return out.slice(0, maxTotal);
}

function toHalfWidth(str) {
  return String(str || '')
    .replace(/\u3000/g, ' ')
    .replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
}

function normKey(str) {
  return toHalfWidth(str)
    .toLowerCase()
    .replace(/[《》〈〉「」『』""''()（）\[\]【】·•・:：;；,，.。!！?？\-—–_\s]/g, '');
}

function cleanAuthorName(authors) {
  const first = String(authors || '').split(/[,;，；、/]/)[0] || '';
  return first
    .replace(/^\s*[(（\[【][^)）\]】]*[)）\]】]\s*/, '')
    .replace(/\s*[(（\[【]\s*(等)?(主编|编著|编写|编译|选编|整理|编|著|译|绘|撰|校|注|述)+\s*[)）\]】]\s*$/g, '')
    .replace(/(等)?(主编|编著|编写|编译|选编|整理|编|著|译|绘|撰|校|注|述)+\s*$/, '')
    .trim();
}

function extractNationality(authors) {
  const m = /^\s*[(（\[【]\s*([^)）\]】]{1,6})\s*[)）\]】]/.exec(String(authors || ''));
  if (!m) return '';
  const tag = m[1].trim();
  if (/^(清|明|宋|唐|汉|元|晋|民国|战国|春秋|秦|隋|南北朝)$/.test(tag)) return '';
  return tag;
}

function isForeignBook(book) {
  if (FOREIGN_PREFIX_RE.test(String(book.authors || ''))) return true;
  const cn = String(book.callNumber || book.primaryClass || '').trim().toUpperCase();
  if (/^I[13567]/.test(cn)) return true;
  return false;
}

function enrichBookMeta(book) {
  const dc = book.displayContents || [];
  let pubYear = 0;
  let pages = 0;
  let dcBlurb = '';
  let series = book.seriesTitle || '';
  const subjects = [];

  for (const item of dc) {
    const k = item.Item1 || '';
    const v = String(item.Item2 || '').trim();
    if (!v) continue;
    if (k === '出版发行项' && !pubYear) {
      const m = /(19\d{2}|20\d{2})/.exec(v);
      if (m) pubYear = Number(m[1]);
    } else if (k === '载体形态项' && !pages) {
      const m = /(\d{2,4})\s*页/.exec(v);
      if (m) pages = Number(m[1]);
    } else if ((k === '文摘' || k === '内容提要' || k === '提要文摘') && v.length > dcBlurb.length) {
      dcBlurb = v;
    } else if (k === '一般性附注' && !dcBlurb && v.length >= 22) {
      dcBlurb = v;
    } else if (k === '丛编项' && !series) {
      series = v.replace(/^[()（）]+|[()（）]+$/g, '').trim();
    } else if (k === '论题名称主题') {
      for (const s of v.split(/[；;、,，]/)) {
        const clean = s.trim();
        if (clean && !subjects.includes(clean)) subjects.push(clean);
      }
    }
  }

  const rawSummary = String(book.summary || '').trim();
  const blurb = (rawSummary.length >= 16 ? rawSummary : dcBlurb || rawSummary)
    .replace(/\s+/g, ' ')
    .trim();

  const sh = book.statsHolding || {};
  const ss = book.statsSerials || {};
  const isSerial = book.baseDocumentType === 2;
  const docTypeLabel = getDocTypeLabel(book);
  const validTotal = (Number(sh.validTotal) || 0) + (Number(ss.validTotal) || 0);
  const availCount = Number(sh.normalTotal) || 0;
  const onsiteCount = isSerial ? Number(ss.validTotal) || 0 : 0;

  const rawTitle = toHalfWidth(book.displayTitle || '').trim();
  const baseTitle = rawTitle
    .replace(/\s*[=＝]\s*[A-Za-z0-9\s:,'\-]+$/, '')
    .split(/\s*[:：]\s*|\s+[（(]|[,，]\s*第?[一二三四五六七八九十\d]+[版卷册辑]/)[0]
    .trim();
  const firstAuthor = cleanAuthorName(book.authors);
  const workKey = normKey(baseTitle || rawTitle) + '|' + normKey(firstAuthor).slice(0, 6);

  // Lookup curated literary note by exact or base title, verifying author when homonymous titles exist
  let curatedNote = BOOK_NOTES[rawTitle] || BOOK_NOTES[baseTitle] || '';
  if (!curatedNote) {
    const cleanBase = baseTitle.replace(/[《》·•.\s]/g, '');
    for (const [k, note] of Object.entries(BOOK_NOTES)) {
      if (k.replace(/[《》·•.\s]/g, '') === cleanBase) {
        curatedNote = note;
        break;
      }
    }
  }
  if (curatedNote && firstAuthor) {
    const noteLeadAuthor = /^(刘慈欣|阿西莫夫|乔治·奥威尔|赫胥黎|余华|史铁生|路遥|汪曾祺|李娟|三毛|东野圭吾|阿加莎|马伯庸|当年明月|黄仁宇|尤瓦尔·赫拉利|贾雷德·戴蒙德|茨威格|林语堂|钱钟书|杨绛|沈从文|陈忠实|迟子建|阿来|马尔克斯|圣埃克苏佩里|毛姆|黑塞|加缪|诺奖得主卡尼曼|费孝通|兰小欢|曼昆|吴军|伽莫夫|柯朗|曹天元|霍金|物理学家李淼|达尔文|道金斯|法布尔|李泽厚|贡布里希|余秋雨|梁衡|鲁迅|金庸|凡尔纳|大仲马|简·奥斯汀|雨果)/.exec(
      curatedNote
    );
    if (noteLeadAuthor) {
      const expected = noteLeadAuthor[1].replace(/^(乔治·|尤瓦尔·|贾雷德·|圣|诺奖得主|物理学家|简·)/, '');
      if (!String(book.authors || '').includes(expected)) {
        curatedNote = '';
      }
    }
  }

  return {
    rawTitle,
    baseTitle: baseTitle || rawTitle,
    firstAuthor,
    nationality: extractNationality(book.authors),
    isForeign: isForeignBook(book),
    pubYear,
    pages,
    blurb,
    curatedNote,
    subjects,
    series,
    isSerial,
    docTypeLabel,
    validTotal,
    availCount,
    onsiteCount,
    workKey,
  };
}

function extractQuotedTitles(text) {
  const out = [];
  const re = /《([^《》]{1,28})》/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const t = m[1].trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

function extractCoreTopicTerms(text) {
  const stripped = toHalfWidth(text)
    .replace(/《[^《》]+》/g, ' ')
    .replace(CONVERSATIONAL_STOP_RE, ' ')
    .replace(/[，。！？、；：""''（）()\[\]【】…—\-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return [];
  const parsed = parseQuery(stripped, 'all');
  const stopExtra = new Set([
    '什么', '哪些', '怎么', '如何', '为什么', '能不能', '可以', '或者', '以及', '还有', '不要',
    '比较', '特别', '非常', '适合', '高中', '高一', '高二', '高三', '学生', '读者', '老师',
    '感觉', '心情', '时候', '方面', '内容', '故事', '作品', '作者', '经典', '入门', '进阶',
    '轻松', '治愈', '温暖', '深刻', '好看', '有趣', '好读', '短篇', '长篇', '外国', '中国',
    '国内', '国外', '现代', '当代', '最近', '今年', '在架', '可借', '一批', '压力', '减压',
    '睡前', '放松', '焦虑', '迷茫', '内耗', '脑洞', '烧脑', '反转', '催泪', '震撼', '过瘾',
    '静下心', '静心', '大开', '惊艳', '力量', '内心', '看看', '想要', '作家', '同类', '同主题',
    '主题', '篇幅', '更薄', '易读', '叙事', '宏大', '方向', '条件', '偏好', '重新', '学习',
    '读书', '看书', '阅读', '生活', '时间', '平时', '晚自习', '自习', '课余', '假期', '暑假', '寒假',
    '世界观', '结局', '逻辑', '严密', '知识', '公式', '满篇', '枯燥',
  ]);
  return (parsed.terms || [])
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !stopExtra.has(t));
}

function scoreDomainsForText(text) {
  const norm = toHalfWidth(text).toLowerCase();
  const scores = [];
  for (const dom of DOMAINS) {
    let s = 0;
    const hits = [];
    for (const [kw, weight] of dom.keywords) {
      if (norm.includes(kw.toLowerCase())) {
        s += weight;
        hits.push(kw);
      }
    }
    for (const t of dom.seedTitles) {
      if (t.length >= 2 && norm.includes(t.toLowerCase())) {
        s += 6;
        if (!hits.includes(t)) hits.push(t);
      }
    }
    for (const a of dom.seedAuthors) {
      if (a.length >= 2 && norm.includes(a.toLowerCase())) {
        s += 5;
        if (!hits.includes(a)) hits.push(a);
      }
    }
    if (s > 0) scores.push({ domain: dom, score: s, hits });
  }
  scores.sort((a, b) => b.score - a.score);
  return scores;
}

function detectNaturalPrefs(text, uiPrefs) {
  const p = Object.assign(
    {
      availOnly: true,
      lengthPref: '', // '' | 'short' | 'long'
      originPref: '', // '' | 'cn' | 'foreign' | 'recent'
    },
    uiPrefs || {}
  );
  const s = toHalfWidth(text);
  if (/不要太厚|薄一点|短一点|短小|短篇|篇幅短|轻巧|睡前|随手翻|一晚上读完|200页/.test(s)) {
    p.lengthPref = 'short';
  } else if (/长篇巨著|大部头|厚重|宏大史诗|长篇小说/.test(s) && !p.lengthPref) {
    p.lengthPref = 'long';
  }
  if (/外国|国外|欧美|日本|俄国|英国|美国|法国|译著|世界名著/.test(s)) {
    p.originPref = 'foreign';
  } else if (/中国|国内|本土|国产|华语/.test(s) && !/中国历史|中国哲学|中国建筑|中国文学/.test(s)) {
    p.originPref = 'cn';
  } else if (/近几年|新书|最新出版|最近几年|近年/.test(s)) {
    p.originPref = 'recent';
  }
  if (/不限在架|全部馆藏|借出也行/.test(s)) {
    p.availOnly = false;
  } else if (/现在能借|在架可借|能借到|有现货/.test(s)) {
    p.availOnly = true;
  }
  return p;
}

function analyzeConversation(messages, uiPrefs, anchorBook) {
  const userMsgs = (Array.isArray(messages) ? messages : []).filter((m) => m && m.role === 'user' && String(m.content || '').trim());
  const latestText = userMsgs.length ? String(userMsgs[userMsgs.length - 1].content).trim() : '';
  const priorUserTexts = userMsgs.slice(0, -1).map((m) => String(m.content).trim());

  // Collect all previously recommended biblioIds & titles so follow-ups never repeat books.
  const excludeIds = new Set();
  const excludeTitlesNorm = new Set();
  for (const m of Array.isArray(messages) ? messages : []) {
    if (m && m.role === 'assistant' && Array.isArray(m.books)) {
      for (const b of m.books) {
        if (b && b.biblioId != null) excludeIds.add(b.biblioId);
        if (b && b.displayTitle) excludeTitlesNorm.add(normKey(b.displayTitle));
      }
    }
  }

  const isRefresh = REFRESH_RE.test(latestText.replace(/\s+/g, '')) || /换一批|再来几本|重新推荐/.test(latestText);
  const isRefinementFollowUp =
    isRefresh || /同类|同主题|同风格|篇幅更薄|长篇经典|外国作家|中国作家|按「.*」偏好/.test(latestText);
  let domainMatches = scoreDomainsForText(latestText);
  let quotedTitles = extractQuotedTitles(latestText);
  let topicTerms = extractCoreTopicTerms(latestText);

  // Detect explicit author mentions from lexicon
  const mentionedAuthors = [];
  for (const a of LEX.AUTHORS) {
    if (latestText.includes(a) && !mentionedAuthors.includes(a)) mentionedAuthors.push(a);
  }

  // Inherit topic context from previous turns if user sent a refinement/refresh ("换一批", "看看外国作家的同类经典", "想要篇幅更薄的")
  const hasNewTopic =
    (!isRefinementFollowUp && domainMatches.length > 0) ||
    quotedTitles.length > 0 ||
    topicTerms.length > 0 ||
    mentionedAuthors.length > 0 ||
    !!anchorBook;

  if (!hasNewTopic && priorUserTexts.length) {
    for (let i = priorUserTexts.length - 1; i >= 0; i--) {
      const prev = priorUserTexts[i];
      if (/换一批|同类|同主题|篇幅更薄|按「.*」偏好/.test(prev) && i > 0) continue;
      const dm = scoreDomainsForText(prev);
      const qt = extractQuotedTitles(prev);
      const tt = extractCoreTopicTerms(prev);
      if (dm.length || qt.length || tt.length) {
        domainMatches = dm;
        if (!quotedTitles.length) quotedTitles = qt;
        if (!topicTerms.length) topicTerms = tt;
        break;
      }
    }
  }

  if (anchorBook && anchorBook.displayTitle) {
    if (!quotedTitles.includes(anchorBook.displayTitle)) quotedTitles.unshift(anchorBook.displayTitle);
    if (anchorBook.biblioId != null) excludeIds.add(anchorBook.biblioId);
    excludeTitlesNorm.add(normKey(anchorBook.displayTitle));
    if (!domainMatches.length) {
      const anchorProbe = [anchorBook.displayTitle, anchorBook.authors, anchorBook.summary].filter(Boolean).join(' ');
      domainMatches = scoreDomainsForText(anchorProbe);
    }
  }

  // Exclude quoted benchmark titles if user asked for "similar to 《X》" or "already finished 《X》"
  const wantsSimilar = !!anchorBook || SIMILAR_TRIGGER_RE.test(latestText);
  if (wantsSimilar) {
    for (const qt of quotedTitles) excludeTitlesNorm.add(normKey(qt));
  }

  // Open-domain CLC hints
  const clcHints = [];
  const combinedText = [latestText, ...(anchorBook ? [anchorBook.displayTitle] : [])].join(' ');
  for (const [re, code] of OPEN_CLC_HINTS) {
    if (re.test(combinedText) && !clcHints.includes(code)) clcHints.push(code);
  }

  const prefs = detectNaturalPrefs(latestText, uiPrefs);
  const allowExam =
    EXAM_INTENT_RE.test(latestText) ||
    (domainMatches[0] && domainMatches[0].domain.allowExam);

  let wantsSerial =
    SERIAL_INTENT_RE.test(latestText) ||
    (!!anchorBook && anchorBook.baseDocumentType === 2 && !BOOK_ONLY_INTENT_RE.test(latestText));
  const wantsBookOnly = BOOK_ONLY_INTENT_RE.test(latestText);
  if (!wantsSerial && !wantsBookOnly && !hasNewTopic && priorUserTexts.length) {
    for (let i = priorUserTexts.length - 1; i >= 0; i--) {
      if (SERIAL_INTENT_RE.test(priorUserTexts[i])) {
        wantsSerial = true;
        break;
      }
    }
  }
  const docTypeFilter = wantsBookOnly ? '1' : wantsSerial ? '2' : '';

  const turnCount = userMsgs.length;

  return {
    latestText,
    isRefresh,
    wantsSimilar,
    wantsSerial,
    docTypeFilter,
    anchorBook: anchorBook || null,
    quotedTitles,
    mentionedAuthors,
    topicTerms,
    domainMatches: domainMatches.slice(0, 2),
    clcHints,
    prefs,
    allowExam: !!allowExam,
    excludeIds,
    excludeTitlesNorm,
    turnCount,
  };
}

// ---------- OpenAI-compatible SSE HTTP client (with Keep-Alive & Function Calling) ----------
const llmHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 6, maxFreeSockets: 4 });
const llmHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 6, maxFreeSockets: 4 });

const PICKS_DELIM = '---PICKS---';

function safeVisiblePrefix(text, delim) {
  const idx = text.indexOf(delim);
  if (idx >= 0) return text.slice(0, idx);
  const maxCheck = Math.min(delim.length - 1, text.length);
  for (let len = maxCheck; len >= 1; len--) {
    if (delim.startsWith(text.slice(text.length - len))) {
      return text.slice(0, text.length - len);
    }
  }
  return text;
}

const LLM_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'search_library_catalog',
      description:
        '并行检索本馆全部真实馆藏目录（妙思 OPAC，默认涵盖图书、期刊/杂志等全部文献类型），自动滤除教辅噪声、合并重复版本并返回每条馆藏的 biblioId、文献类型、题名、作者、索书号、在架/阅览册数与简介。单次调用支持同时传入多组题名、作者、主题词和中图分类号，尽量一次性查全。',
      parameters: {
        type: 'object',
        properties: {
          titles: {
            type: 'array',
            items: { type: 'string' },
            description: '精准书名或期刊名列表（最多6个，不带书名号），优先填入你最推荐且中学图书馆大概率馆藏的口碑佳作或刊物，如 ["被讨厌的勇气","中国国家地理"]',
          },
          authors: {
            type: 'array',
            items: { type: 'string' },
            description: '代表作者姓名列表（最多3个），如 ["汪曾祺","李娟"]',
          },
          keywords: {
            type: 'array',
            items: { type: 'string' },
            description: '精简核心主题、书名或刊名关键词（最多3个，每词2~5字），如 ["量子力学","敦煌"]',
          },
          clc: {
            type: 'array',
            items: { type: 'string' },
            description: '中图法分类号前缀（最多2个），如 ["B84","O4-49","I247.5"]',
          },
          doc_type: {
            type: 'string',
            enum: ['all', 'book', 'serial'],
            description: '可选：文献类型过滤。默认 "all"（同时检索图书、期刊/杂志等全部馆藏）；仅读者明确只要图书时填 "book"，明确只要期刊/杂志时填 "serial"。',
          },
          publisher: {
            type: 'string',
            description: '可选：出版社或出版单位名称，仅读者点名某出版社时使用',
          },
          publish_year_begin: {
            type: 'string',
            description: '可选：4位起始出版年份（如 "2021"），仅读者明确要求近年新书时使用',
          },
          exclude_titles: {
            type: 'array',
            items: { type: 'string' },
            description: '可选：需排除的题名（例如读者已读完《三体》求推荐类似书时填 ["三体"]）',
          },
          allow_exam: {
            type: 'boolean',
            description: '是否允许返回教辅/刷题/竞赛题库类图书（默认 false；仅读者明确需要教辅或刷题书时设 true）',
          },
          include_locations: {
            type: 'boolean',
            description: '是否同步查询具体书库与架位号（默认 false 速度更快；仅读者明确询问某书或期刊在哪个书库/阅览室时设 true）',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_book_holdings',
      description: '查询指定 1~5 条本馆馆藏（图书或期刊，按 biblioId）的实时馆藏分布，包括所在书库/阅览室名、可借册数、在馆阅览册/期数与架位号。',
      parameters: {
        type: 'object',
        properties: {
          biblio_ids: {
            type: 'array',
            items: { type: 'integer' },
            description: '要查询的图书 biblioId 列表（最多5个）',
          },
        },
        required: ['biblio_ids'],
      },
    },
  },
];

const WEB_SEARCH_TOOL = {
  type: 'function',
  function: {
    name: 'web_search',
    description:
      '联网搜索公开网页信息、近期新书与文学奖项、书籍口碑/简介，或根据模糊情节/金句反查真实书名与作者。适合查最新资讯、核实不确定的书籍信息或拓展书单；若问题本身只需查本馆库存或你已非常熟悉经典书目，直接调用 search_library_catalog 更快。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '简洁精准的中文搜索词（尽量20字内），如 "2024 诺贝尔文学奖 得主 代表作" 或 "外卖员 诗集 书名"',
        },
        freshness: {
          type: 'string',
          enum: ['noLimit', 'oneYear', 'oneMonth', 'oneWeek'],
          description: '可选时效过滤：查最新热点/新书时用 oneYear 或 oneMonth，一般查资料用 noLimit（默认）',
        },
      },
      required: ['query'],
    },
  },
};

function isToolsUnsupportedError(err) {
  if (!err) return false;
  const code = err.statusCode;
  if (code !== 400 && code !== 422 && code !== 501) return false;
  const msg = String(err.message || '') + ' ' + String(err.rawBody || '');
  return /tool|function|tool_choice|not support|unrecognized|unknown field|invalid.*param/i.test(msg);
}

function streamChatTurn({
  apiBase,
  apiKey,
  model,
  messages,
  tools,
  toolChoice,
  temperature = 0.5,
  maxTokens = 950,
  timeoutMs = 24000,
  signal,
  onDelta,
  onReasoning,
  onToolCallStart,
}) {
  return new Promise((resolve, reject) => {
    let endpoint = String(apiBase || '').trim().replace(/\/+$/, '');
    if (!endpoint) return reject(new Error('未配置大模型接口地址'));
    if (!/\/chat\/completions$/i.test(endpoint)) {
      endpoint += /\/v\d+$/i.test(endpoint) ? '/chat/completions' : '/v1/chat/completions';
    }
    let url;
    try {
      url = new URL(endpoint);
    } catch (_) {
      return reject(new Error('大模型接口地址格式无效'));
    }

    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : http;
    const bodyObj = {
      model: model || 'deepseek-chat',
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: true,
    };
    if (Array.isArray(tools) && tools.length) {
      bodyObj.tools = tools;
      if (toolChoice != null) bodyObj.tool_choice = toolChoice;
    }
    const payload = Buffer.from(JSON.stringify(bodyObj), 'utf8');

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      'Content-Length': payload.length,
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const req = lib.request(
      url,
      {
        method: 'POST',
        agent: isHttps ? llmHttpsAgent : llmHttpAgent,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        if (res.statusCode !== 200) {
          const errChunks = [];
          res.on('data', (c) => errChunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(errChunks).toString('utf8').slice(0, 320);
            const err = new Error(`模型接口返回 HTTP ${res.statusCode}${raw ? ': ' + raw : ''}`);
            err.statusCode = res.statusCode;
            err.rawBody = raw;
            reject(err);
          });
          return;
        }

        let fullText = '';
        let sseBuf = '';
        const utf8Decoder = new StringDecoder('utf8');
        let finishReason = '';
        let reasoningNotified = false;
        const toolCallsByIdx = new Map();
        const startedToolNames = new Set();

        const mergeToolCalls = (tcList) => {
          if (!Array.isArray(tcList)) return;
          for (const tc of tcList) {
            if (!tc || typeof tc !== 'object') continue;
            let key = typeof tc.index === 'number' ? tc.index : toolCallsByIdx.size;
            if (tc.id && toolCallsByIdx.has(key) && toolCallsByIdx.get(key).id && toolCallsByIdx.get(key).id !== tc.id) {
              key = toolCallsByIdx.size;
            }
            let entry = toolCallsByIdx.get(key);
            if (!entry) {
              entry = {
                id: tc.id || `call_${key}_${Date.now()}`,
                type: 'function',
                function: { name: '', arguments: '' },
              };
              toolCallsByIdx.set(key, entry);
            }
            if (tc.id) entry.id = tc.id;
            if (tc.function) {
              if (typeof tc.function.name === 'string' && tc.function.name) {
                entry.function.name += tc.function.name;
                if (onToolCallStart && !startedToolNames.has(key)) {
                  startedToolNames.add(key);
                  onToolCallStart(entry.function.name);
                }
              }
              if (typeof tc.function.arguments === 'string' && tc.function.arguments) {
                entry.function.arguments += tc.function.arguments;
              }
            }
          }
        };

        const processSseLine = (line) => {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data:')) return;
          const dataStr = trimmed.slice(5).trim();
          if (dataStr === '[DONE]') return;
          try {
            const parsed = JSON.parse(dataStr);
            const choice = parsed.choices && parsed.choices[0];
            if (!choice) return;
            if (choice.finish_reason) finishReason = choice.finish_reason;
            const deltaObj = choice.delta || choice.message || {};
            if (deltaObj.reasoning_content) {
              if (!reasoningNotified) reasoningNotified = true;
              if (onReasoning) onReasoning(String(deltaObj.reasoning_content));
            }
            if (Array.isArray(deltaObj.tool_calls) && deltaObj.tool_calls.length) {
              mergeToolCalls(deltaObj.tool_calls);
            }
            const deltaText = typeof deltaObj.content === 'string' ? deltaObj.content : '';
            if (deltaText) {
              fullText += deltaText;
              if (onDelta) onDelta(deltaText, fullText);
            }
          } catch (_) {
            // Ignore non-JSON keepalive comments
          }
        };

        res.on('data', (chunk) => {
          sseBuf += utf8Decoder.write(chunk);
          const lines = sseBuf.split(/\r?\n/);
          sseBuf = lines.pop() || '';
          for (const line of lines) processSseLine(line);
        });
        res.on('end', () => {
          sseBuf += utf8Decoder.end();
          if (sseBuf.trim().startsWith('data:')) {
            for (const line of sseBuf.split(/\r?\n/)) processSseLine(line);
            sseBuf = '';
          }
          // Handle non-streaming JSON fallback if provider ignored stream:true
          if (!fullText && toolCallsByIdx.size === 0 && sseBuf.trim().startsWith('{')) {
            try {
              const parsed = JSON.parse(sseBuf.trim());
              const choice = parsed.choices && parsed.choices[0];
              const msg = choice && choice.message;
              if (choice && choice.finish_reason) finishReason = choice.finish_reason;
              if (msg) {
                if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
                  mergeToolCalls(msg.tool_calls);
                }
                if (typeof msg.content === 'string' && msg.content) {
                  fullText = msg.content;
                  if (onDelta) onDelta(msg.content, fullText);
                }
              }
            } catch (_) {}
          }
          const toolCalls = [...toolCallsByIdx.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, v]) => v)
            .filter((tc) => tc.function && tc.function.name);
          resolve({ content: fullText, toolCalls, finishReason });
        });
        res.on('error', reject);
      }
    );

    if (signal) {
      if (signal.aborted) {
        req.destroy(new Error('aborted'));
        return;
      }
      signal.addEventListener('abort', () => req.destroy(new Error('aborted')), { once: true });
    }
    req.on('timeout', () => req.destroy(new Error('连接大模型超时')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function streamChatCompletion(opts) {
  const res = await streamChatTurn(opts);
  return res.content;
}

function safeParseToolArgs(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object') return rawArgs;
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    try {
      return JSON.parse(rawArgs);
    } catch (_) {
      const s = rawArgs.indexOf('{');
      const e = rawArgs.lastIndexOf('}');
      if (s >= 0 && e > s) {
        try {
          return JSON.parse(rawArgs.slice(s, e + 1));
        } catch (_) {}
      }
    }
  }
  return {};
}

function summarizeCatalogArgs(args) {
  const a = args || {};
  const parts = [];
  if (Array.isArray(a.titles) && a.titles.length) {
    parts.push(`书名：${a.titles.slice(0, 4).map((x) => `《${String(x).replace(/[《》]/g, '')}》`).join('、')}`);
  }
  if (Array.isArray(a.authors) && a.authors.length) {
    parts.push(`作者：${a.authors.slice(0, 3).join('、')}`);
  }
  if (Array.isArray(a.keywords) && a.keywords.length) {
    parts.push(`关键词：${a.keywords.slice(0, 3).join('、')}`);
  }
  if (Array.isArray(a.clc) && a.clc.length) {
    parts.push(`分类：${a.clc.slice(0, 2).join('、')}`);
  }
  if (a.doc_type === 'serial') parts.push('类型：期刊');
  else if (a.doc_type === 'book') parts.push('类型：图书');
  if (a.publisher) parts.push(`出版社：${a.publisher}`);
  if (a.publish_year_begin) parts.push(`${a.publish_year_begin}年起`);
  return parts.join(' · ') || '全库检索';
}

function formatTraceStep(step) {
  return {
    id: step.id,
    kind: step.kind || 'catalog',
    title: step.title || '',
    args: step.args || '',
    result: step.result || '',
    items: Array.isArray(step.items) ? step.items.slice(0, 3) : [],
    status: step.status || 'done',
    ms: typeof step.ms === 'number' ? Math.max(0, Math.round(step.ms)) : null,
  };
}

class AiLibrarian {
  constructor(opac, getConfig) {
    this.opac = opac;
    this.getConfig = getConfig;
    this.activeJobs = new Map(); // requestId -> { aborted: bool, abort: fn }
    this.bookCache = new Map(); // biblioId -> { book, meta, holdings? } (LRU up to 300)
    this.webSearch = new WebSearchClient();
  }

  clearCache() {
    this.bookCache.clear();
    this.webSearch.clearCache();
  }

  async testWebSearch(patch) {
    const cfg = Object.assign({}, this.getConfig() || {}, patch || {});
    return this.webSearch.test(cfg);
  }

  _rememberBook(item) {
    if (!item || !item.book || item.book.biblioId == null) return;
    const id = Number(item.book.biblioId);
    const existing = this.bookCache.get(id);
    const merged = existing
      ? {
          book: item.book || existing.book,
          meta: item.meta || existing.meta,
          holdings: item.holdings !== undefined ? item.holdings : existing.holdings,
        }
      : { book: item.book, meta: item.meta || enrichBookMeta(item.book), holdings: item.holdings };
    this.bookCache.delete(id);
    this.bookCache.set(id, merged);
    if (this.bookCache.size > 300) {
      const oldestKey = this.bookCache.keys().next().value;
      this.bookCache.delete(oldestKey);
    }
  }

  getMeta() {
    const cfg = this.getConfig() || {};
    const hasLlm = !!(cfg.aiApiBase && String(cfg.aiApiBase).trim());
    return {
      enabled: cfg.aiEnabled !== false,
      engineMode: hasLlm ? 'llm_agent' : 'semantic_opac',
      engineLabel: hasLlm ? `大模型 · ${cfg.aiModel || 'OpenAI 兼容'}` : '馆藏规则引擎',
      inspirationGroups: INSPIRATION_GROUPS,
    };
  }

  cancel(requestId) {
    if (!requestId) {
      for (const job of this.activeJobs.values()) job.abort();
      this.activeJobs.clear();
      return true;
    }
    const job = this.activeJobs.get(requestId);
    if (job) {
      job.abort();
      this.activeJobs.delete(requestId);
    }
    return true;
  }

  async testConnection(patch) {
    const t0 = Date.now();
    const cfg = Object.assign({}, this.getConfig() || {}, patch || {});
    const apiBase = String(cfg.aiApiBase || '').trim();
    if (!apiBase) {
      const r = await this.opac.query({ page: 1, size: 1 });
      return {
        mode: 'semantic_opac',
        model: '本地馆藏规则引擎',
        opacTotal: (r.paging && r.paging.total) || 0,
        ms: Date.now() - t0,
        reply: '本地规则引擎就绪（免 Key，实时检索本馆 OPAC）。',
      };
    }
    const reply = await streamChatCompletion({
      apiBase,
      apiKey: cfg.aiApiKey || '',
      model: cfg.aiModel || 'deepseek-chat',
      temperature: 0.3,
      maxTokens: 48,
      timeoutMs: 15000,
      messages: [
        { role: 'system', content: '你是图书馆AI选书顾问，请用一句简短中文回复“连接正常”。' },
        { role: 'user', content: '状态自检' },
      ],
    });
    return {
      mode: 'llm_rag',
      model: cfg.aiModel || 'deepseek-chat',
      ms: Date.now() - t0,
      reply: String(reply || '').trim().slice(0, 80) || '模型响应成功',
    };
  }

  // Stage 1 LLM query planner (only runs when external/local LLM is configured):
  // Translates arbitrary abstract natural-language questions into targeted OPAC search seeds.
  async _planQueriesWithLlm({ cfg, messages, signal }) {
    const recent = (Array.isArray(messages) ? messages : [])
      .slice(-4)
      .map((m) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: String(m.content || '').slice(0, 260),
      }));
    const planPrompt = [
      '你是中学图书馆OPAC检索规划助手。根据读者想看的图书或期刊，输出最可能在本馆全部馆藏（含图书、期刊杂志等）命中的检索词。',
      '只输出一行合法JSON（不要解释或代码块）：',
      '{"titles":["具体知名书名或刊名，最多4个"],"authors":["代表作者，最多2个"],"keywords":["核心主题词，最多2个"],"clc":["中图分类号如I247.5/O4-49/K2，最多2个"]}',
    ].join('\n');

    const raw = await streamChatCompletion({
      apiBase: cfg.aiApiBase,
      apiKey: cfg.aiApiKey || '',
      model: cfg.aiModel || 'deepseek-chat',
      temperature: 0.3,
      maxTokens: 180,
      timeoutMs: 9000,
      signal,
      messages: [{ role: 'system', content: planPrompt }, ...recent],
    });
    const clean = String(raw || '').replace(/```json|```/gi, '').trim();
    const s = clean.indexOf('{');
    const e = clean.lastIndexOf('}');
    if (s < 0 || e <= s) return null;
    try {
      const obj = JSON.parse(clean.slice(s, e + 1));
      return {
        titles: Array.isArray(obj.titles) ? obj.titles.map((x) => String(x || '').replace(/[《》]/g, '').trim()).filter(Boolean).slice(0, 4) : [],
        authors: Array.isArray(obj.authors) ? obj.authors.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 2) : [],
        keywords: Array.isArray(obj.keywords) ? obj.keywords.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 2) : [],
        clc: Array.isArray(obj.clc) ? obj.clc.map((x) => String(x || '').trim().toUpperCase()).filter((c) => /^[A-Z][A-Z0-9.\-]{0,7}$/.test(c)).slice(0, 2) : [],
      };
    } catch (_) {
      return null;
    }
  }

  // Build up to 8 diverse parallel OPAC recall queries grounded in user intent, knowledge graph & optional LLM plan.
  async _recallCandidates(analysis, llmPlan) {
    const queries = [];
    const seenSig = new Set();
    const addQuery = (q, size, tag) => {
      if (queries.length >= 9) return;
      const req = Object.assign({ page: 1, size: size || 18, sort: 'desc' }, q);
      if (analysis.docTypeFilter && req.docType == null) {
        req.docType = analysis.docTypeFilter;
      }
      if (analysis.prefs.originPref === 'recent') {
        req.publishYearBegin = String(new Date().getFullYear() - 6);
      }
      const sig = JSON.stringify(req);
      if (seenSig.has(sig)) return;
      seenSig.add(sig);
      queries.push({ req, tag: tag || 'general' });
    };

    // Priority 0: LLM-planned search queries when available
    if (llmPlan) {
      for (const t of llmPlan.titles || []) {
        if (!analysis.excludeTitlesNorm.has(normKey(t))) addQuery({ title: t }, 8, 'llm_seed');
      }
      for (const a of llmPlan.authors || []) addQuery({ authors: a }, 14, 'llm_author');
      for (const k of llmPlan.keywords || []) addQuery({ title: k }, 18, 'llm_kw');
      for (const c of llmPlan.clc || []) addQuery({ classNumber: c }, 24, 'llm_clc');
    }

    // 0. Resolve anchor book from OPAC only if user mentioned an unknown 《Book》 outside curated domains
    let resolvedAnchor = analysis.anchorBook;
    if (!resolvedAnchor && analysis.quotedTitles.length && !analysis.domainMatches.length) {
      try {
        const qt = analysis.quotedTitles[0];
        const qtNorm = normKey(qt);
        const probe = await this.opac.query({ title: qt, page: 1, size: 6 });
        if (probe.list && probe.list.length) {
          resolvedAnchor =
            probe.list.find((b) => normKey(b.displayTitle) === qtNorm) ||
            probe.list.slice().sort((a, b) => String(a.displayTitle || '').length - String(b.displayTitle || '').length)[0];
          if (analysis.wantsSimilar && resolvedAnchor) {
            analysis.excludeIds.add(resolvedAnchor.biblioId);
          }
          if (resolvedAnchor) {
            const meta = enrichBookMeta(resolvedAnchor);
            const probeText = [resolvedAnchor.displayTitle, meta.subjects.join(' '), meta.blurb].join(' ');
            analysis.domainMatches = scoreDomainsForText(probeText).slice(0, 2);
          }
        }
      } catch (_) {}
    }
    analysis.resolvedAnchor = resolvedAnchor;

    // 1. Direct author queries if user asked for a specific writer (and wasn't asking "other than X")
    for (const author of analysis.mentionedAuthors.slice(0, 2)) {
      addQuery({ authors: author }, 25, 'author');
    }

    // 2. Quoted title queries (if user is asking ABOUT that book/series rather than "already finished it")
    if (!analysis.wantsSimilar) {
      for (const qt of analysis.quotedTitles.slice(0, 2)) {
        addQuery({ title: qt }, 15, 'quoted');
      }
    } else if (resolvedAnchor) {
      // Shelf neighbors & subject neighbors of the anchor book!
      const cn = String(resolvedAnchor.callNumber || resolvedAnchor.primaryClass || '').trim();
      const shelfClass = cn.split('/')[0].slice(0, 6);
      if (shelfClass.length >= 2) addQuery({ classNumber: shelfClass }, 32, 'anchor_shelf');
      const anchorMeta = enrichBookMeta(resolvedAnchor);
      if (anchorMeta.firstAuthor) addQuery({ authors: anchorMeta.firstAuthor }, 16, 'anchor_author');
      for (const subj of anchorMeta.subjects.slice(0, 2)) {
        if (subj.length >= 2 && !/^(中国|现代|当代|长篇小说|普及读物)$/.test(subj)) {
          addQuery({ title: subj }, 20, 'anchor_subject');
        }
      }
    }

    // 3. Open-domain user topic terms (only fire open keyword recall when no strong domain matched,
    //    or for terms that aren't already generic words of the matched domain)
    const strongDomain = analysis.domainMatches[0] && analysis.domainMatches[0].score >= 6;
    if (analysis.topicTerms.length && !strongDomain) {
      const sortedTerms = analysis.topicTerms.slice().sort((a, b) => b.length - a.length);
      if (analysis.topicTerms.length >= 2) {
        const combined = analysis.topicTerms.slice(0, 2).join('');
        if (combined.length <= 10) addQuery({ title: combined }, 22, 'topic_combined');
      }
      for (const term of sortedTerms.slice(0, 3)) {
        addQuery({ title: term }, 24, 'topic_term');
      }
    } else if (analysis.topicTerms.length && strongDomain) {
      // Only add specific proper-noun / subject terms (>=2 chars) that weren't generic genre words
      const genreWords = new Set(['小说', '散文', '诗歌', '科普', '历史', '文学', '好书', '名著', '读物', '故事']);
      const specificTerms = analysis.topicTerms.filter((t) => !genreWords.has(t));
      for (const term of specificTerms.slice(0, 2)) {
        addQuery({ title: term }, 16, 'topic_term');
      }
    }

    // 4. Open-domain CLC classification hints
    for (const clc of analysis.clcHints.slice(0, 2)) {
      addQuery({ classNumber: clc }, 32, 'open_clc');
    }

    // 5. Curated Semantic Domain Seeds (rotate offset on multi-turn refresh so "换一批" explores deeper!)
    for (let dIdx = 0; dIdx < analysis.domainMatches.length; dIdx++) {
      const dom = analysis.domainMatches[dIdx].domain;
      if (dom.extraClass) addQuery({ classNumber: dom.extraClass }, 30, 'domain_clc');

      const seeds = dom.seedTitles || [];
      const offset = analysis.isRefresh ? ((analysis.turnCount - 1) * 4) % Math.max(1, seeds.length) : 0;
      const rotatedSeeds = seeds.slice(offset).concat(seeds.slice(0, offset));
      const seedQuota = dIdx === 0 ? 5 : 2;
      let addedSeeds = 0;
      for (const st of rotatedSeeds) {
        if (analysis.excludeTitlesNorm.has(normKey(st))) continue;
        addQuery({ title: st }, 8, 'domain_seed');
        if (++addedSeeds >= seedQuota) break;
      }

      const authors = dom.seedAuthors || [];
      const aOffset = analysis.isRefresh ? (analysis.turnCount - 1) % Math.max(1, authors.length) : 0;
      const rotatedAuthors = authors.slice(aOffset).concat(authors.slice(0, aOffset));
      for (const sa of rotatedAuthors.slice(0, dIdx === 0 ? 2 : 1)) {
        addQuery({ authors: sa }, 14, 'domain_author');
      }

      for (const clc of (dom.clcPrefixes || []).slice(0, 2)) {
        addQuery({ classNumber: clc }, 30, 'domain_clc');
      }
    }

    // 6. Broad fallback if user sent a super vague prompt ("随便推荐几本好书", "今天看什么", "推荐几本期刊")
    if (!queries.length) {
      if (analysis.wantsSerial) {
        const serialSeeds = ['中国国家地理', '科幻世界', '读者', '博物', '青年文摘', '三联生活周刊', '意林', '环球科学'];
        const offset = ((analysis.turnCount - 1) * 3) % serialSeeds.length;
        const picks = serialSeeds.slice(offset).concat(serialSeeds.slice(0, offset));
        for (const st of picks.slice(0, 4)) addQuery({ title: st, docType: '2' }, 6, 'serial_seed');
        addQuery({ docType: '2' }, 30, 'serial_browse');
      } else {
        const fallbackSeeds = ['人间草木', '三体', '人类简史', '长安的荔枝', '苏菲的世界', '数学之美', '活着', '小王子'];
        const offset = ((analysis.turnCount - 1) * 3) % fallbackSeeds.length;
        const picks = fallbackSeeds.slice(offset).concat(fallbackSeeds.slice(0, offset));
        for (const st of picks.slice(0, 5)) addQuery({ title: st }, 8, 'fallback_classic');
        addQuery({ classNumber: 'I247.5' }, 30, 'fallback_clc');
        addQuery({ classNumber: 'N49' }, 25, 'fallback_clc');
      }
    } else if (analysis.wantsSerial && queries.length < 8) {
      // Ensure a broad serial recall branch runs alongside topic terms when reader asks for periodicals
      const nonSerialTerms = analysis.topicTerms.filter((t) => !SERIAL_INTENT_RE.test(t));
      if (nonSerialTerms.length) {
        for (const term of nonSerialTerms.slice(0, 2)) {
          addQuery({ title: term, docType: '2' }, 24, 'serial_topic');
        }
      }
      addQuery({ docType: '2' }, 24, 'serial_browse');
    }

    const settled = await Promise.allSettled(
      queries.map(async (q) => {
        const res = await this.opac.query(q.req);
        return { tag: q.tag, list: res.list || [] };
      })
    );

    const byId = new Map();
    let anyOk = false;
    let firstErr = null;
    for (const s of settled) {
      if (s.status === 'fulfilled') {
        anyOk = true;
        for (const book of s.value.list) {
          if (!book || book.biblioId == null) continue;
          const existing = byId.get(book.biblioId);
          if (existing) {
            existing.tags.add(s.value.tag);
          } else {
            byId.set(book.biblioId, { book, tags: new Set([s.value.tag]) });
          }
        }
      } else if (!firstErr) {
        firstErr = s.reason;
      }
    }
    if (!anyOk && firstErr) throw firstErr;
    return [...byId.values()];
  }

  // Score, deduplicate editions, diversify authors, and pick top candidates.
  _rankCandidates(rawEntries, analysis) {
    const nowYear = new Date().getFullYear();
    const primaryDom = analysis.domainMatches[0] ? analysis.domainMatches[0].domain : null;
    const secondaryDom = analysis.domainMatches[1] ? analysis.domainMatches[1].domain : null;
    const domSeedSet = new Set(
      []
        .concat(primaryDom ? primaryDom.seedTitles : [])
        .concat(secondaryDom ? secondaryDom.seedTitles : [])
        .map((t) => normKey(t))
    );
    const domAuthorSet = new Set(
      []
        .concat(primaryDom ? primaryDom.seedAuthors : [])
        .concat(secondaryDom ? secondaryDom.seedAuthors : [])
        .map((a) => normKey(a))
    );
    const domClcPrefixes = []
      .concat(primaryDom ? primaryDom.clcPrefixes : [])
      .concat(secondaryDom ? secondaryDom.clcPrefixes : [])
      .concat(analysis.clcHints || []);

    const scored = [];
    for (const entry of rawEntries) {
      const book = entry.book;
      if (analysis.excludeIds.has(book.biblioId)) continue;

      const meta = enrichBookMeta(book);
      if (meta.validTotal <= 0) continue; // Only recommend books physically held in the library
      const rawNorm = normKey(meta.rawTitle);
      const baseNormCheck = normKey(meta.baseTitle);
      if (analysis.excludeTitlesNorm.has(rawNorm) || analysis.excludeTitlesNorm.has(baseNormCheck)) {
        continue;
      }
      // When user asks for books similar to 《X》, also skip derivative guides like 《X世界指南》
      if (analysis.wantsSimilar && [...analysis.excludeTitlesNorm].some((ex) => ex.length >= 2 && rawNorm.includes(ex))) {
        continue;
      }

      // Filter exam prep workbooks unless user explicitly requested study/exam materials
      if (!analysis.allowExam) {
        if (EXAM_NOISE_RE.test(meta.rawTitle) || EXAM_NOISE_RE.test(meta.series)) continue;
        const cnUp = String(book.callNumber || '').toUpperCase();
        if (/^G634/.test(cnUp) && /(题|练|卷|考|同步|辅导|复习|学案)/.test(meta.rawTitle)) continue;
      }

      let score = 0;
      const matchedTerms = [];
      const titleLow = meta.rawTitle.toLowerCase();
      const baseNorm = normKey(meta.baseTitle);
      const authorNorm = normKey(meta.firstAuthor);
      const blurbLow = (meta.blurb + ' ' + meta.curatedNote).toLowerCase();
      const subjLow = meta.subjects.join(' ').toLowerCase();
      const cnUp = String(book.callNumber || book.primaryClass || '').trim().toUpperCase();

      // 1. Shelf availability & edition quality
      if (meta.availCount > 0) {
        score += 34 + Math.min(12, Math.log2(meta.availCount + 1) * 4);
      } else if (meta.onsiteCount > 0) {
        score += analysis.wantsSerial && meta.isSerial ? 34 : 22;
      } else {
        score -= analysis.prefs.availOnly ? 45 : 8;
      }
      if (analysis.wantsSerial && meta.isSerial) score += 28;
      if (meta.blurb.length >= 30 || meta.curatedNote) score += 12;
      if (book.callNumber) score += 6;

      // 2. Curated seed & masterpiece match
      const matchesDomClc = domClcPrefixes.some((pre) => cnUp.startsWith(pre.toUpperCase()));
      const matchesDomSeed = domSeedSet.has(baseNorm) || entry.tags.has('llm_seed');
      const matchesDomAuthor = domAuthorSet.has(authorNorm) || entry.tags.has('llm_author');
      if (matchesDomSeed) {
        score += 54;
      } else if (meta.curatedNote && (matchesDomClc || matchesDomAuthor)) {
        score += 34;
      }
      if (matchesDomAuthor) score += 28;
      if (matchesDomClc || entry.tags.has('llm_clc')) score += 24;
      else if (primaryDom && !matchesDomSeed && !matchesDomAuthor && domClcPrefixes.length && !entry.tags.has('llm_kw')) {
        // Keep domain recommendations coherent (prevent off-topic books from outranking literature/science domain)
        const sameRootClass = domClcPrefixes.some((pre) => cnUp[0] && cnUp[0] === pre[0].toUpperCase());
        score -= sameRootClass ? 8 : 34;
      }

      // Penalize derivative study guides of a famous book (e.g. "《三体》阅读指导") over canonical work
      if (/[《》]/.test(meta.rawTitle) && /(指南|百科|导读|解读|评析|赏析|研究)/.test(meta.rawTitle) && !analysis.wantsSimilar) {
        score -= 14;
      }

      // 3. Explicit user topic term matching
      for (const term of analysis.topicTerms) {
        const tLow = term.toLowerCase();
        let hit = false;
        if (titleLow.includes(tLow)) {
          score += 34;
          hit = true;
        }
        if (String(book.authors || '').toLowerCase().includes(tLow)) {
          score += 30;
          hit = true;
        }
        if (subjLow.includes(tLow)) {
          score += 22;
          hit = true;
        }
        if (blurbLow.includes(tLow)) {
          score += 15;
          hit = true;
        }
        if (hit) matchedTerms.push(term);
      }

      // Explicit author mention bonus
      for (const ma of analysis.mentionedAuthors) {
        if (String(book.authors || '').includes(ma)) {
          score += analysis.wantsSimilar ? 16 : 46;
        }
      }

      // 4. User preference constraints (pages, nationality/origin, recency)
      if (analysis.prefs.lengthPref === 'short') {
        if (meta.pages > 0 && meta.pages <= 260) score += 26;
        else if (meta.pages > 260 && meta.pages <= 320) score += 8;
        else if (meta.pages >= 420) score -= 22;
      } else if (analysis.prefs.lengthPref === 'long') {
        if (meta.pages >= 360) score += 24;
        else if (meta.pages > 0 && meta.pages < 180) score -= 14;
      }

      if (analysis.prefs.originPref === 'foreign') {
        score += meta.isForeign ? 32 : -32;
      } else if (analysis.prefs.originPref === 'cn') {
        score += !meta.isForeign ? 26 : -34;
      } else if (analysis.prefs.originPref === 'recent') {
        if (meta.pubYear >= nowYear - 5) score += 30;
        else if (meta.pubYear >= nowYear - 8) score += 12;
        else if (meta.pubYear > 0) score -= 18;
      } else if (meta.pubYear > 0) {
        const age = Math.max(0, nowYear - meta.pubYear);
        if (age <= 6) score += 7;
        else if (age <= 14) score += 4;
      }

      scored.push({ book, meta, score, matchedTerms, tags: entry.tags });
    }

    scored.sort((a, b) => b.score - a.score || b.meta.availCount - a.meta.availCount || b.meta.pubYear - a.meta.pubYear);

    // Deduplicate editions of the exact same work (by workKey AND exact normalized baseTitle when >= 2 chars)
    const bestByWork = new Map();
    const seenBaseTitle = new Set();
    for (const item of scored) {
      const wk = item.meta.workKey;
      const bt = normKey(item.meta.baseTitle);
      if (bestByWork.has(wk)) continue;
      if (bt.length >= 2 && seenBaseTitle.has(bt)) continue;
      bestByWork.set(wk, item);
      if (bt.length >= 2) seenBaseTitle.add(bt);
    }
    let uniqueWorks = [...bestByWork.values()];

    // Enforce availOnly if enough available books exist (>= 3)
    if (analysis.prefs.availOnly) {
      const availList = uniqueWorks.filter((x) => x.meta.availCount > 0 || x.meta.onsiteCount > 0);
      if (availList.length >= 3) uniqueWorks = availList;
    }

    return uniqueWorks;
  }

  _diversifyTop(uniqueWorks, analysis, targetCount = 5) {
    const specificAuthor = analysis.mentionedAuthors.length === 1 && !analysis.wantsSimilar;
    const maxPerAuthor = specificAuthor ? 4 : 1;
    const picked = [];
    const overflow = [];
    const authorCounts = new Map();

    for (const item of uniqueWorks) {
      if (picked.length >= targetCount) break;
      const ak = normKey(item.meta.firstAuthor) || `anon_${item.book.biblioId}`;
      const cnt = authorCounts.get(ak) || 0;
      if (cnt < maxPerAuthor) {
        picked.push(item);
        authorCounts.set(ak, cnt + 1);
      } else {
        overflow.push(item);
      }
    }

    // Backfill up to targetCount if strict 1-per-author cap left fewer than targetCount books
    for (const item of overflow) {
      if (picked.length >= targetCount) break;
      const ak = normKey(item.meta.firstAuthor);
      const cnt = authorCounts.get(ak) || 0;
      if (cnt < 2 || specificAuthor) {
        picked.push(item);
        authorCounts.set(ak, cnt + 1);
      }
    }
    return picked;
  }

  _buildBookReason(item, idx, analysis) {
    const { meta } = item;
    if (meta.curatedNote) {
      return meta.curatedNote;
    }
    if (meta.blurb) {
      const clean = meta.blurb
        .replace(/^本书(共\d+[章篇讲]，?)?/, '')
        .replace(/^内容(提要|简介)[:：]\s*/, '')
        .trim();
      const sents = clean.split(/(?<=[。！？])/);
      let digest = '';
      for (const s of sents) {
        if ((digest + s).length > 68 && digest.length >= 22) break;
        digest += s;
        if (digest.length >= 52) break;
      }
      if (!digest) digest = clean.slice(0, 64) + (clean.length > 64 ? '…' : '');
      if (!/[。！？…]$/.test(digest)) digest += '。';
      return digest;
    }
    const subjPart = meta.subjects.length ? `围绕${meta.subjects.slice(0, 3).join('、')}展开，` : '';
    const seriesPart = meta.series ? `收录于《${meta.series}》，` : '';
    return `${seriesPart}${subjPart}适合进一步拓展阅读。`;
  }

  _buildBuiltinCommentary(picks, analysis) {
    const primaryDom = analysis.domainMatches[0] ? analysis.domainMatches[0].domain : null;
    const availCount = picks.filter((p) => p.meta.availCount > 0).length;
    const onsiteCount = picks.filter((p) => p.meta.availCount <= 0 && p.meta.onsiteCount > 0).length;
    const allSerial = picks.length > 0 && picks.every((p) => p.meta.isSerial);
    const unitNoun = allSerial ? '种期刊' : '本馆藏好书';
    const availNote =
      availCount === picks.length
        ? '全部在架可借'
        : availCount + onsiteCount === picks.length && onsiteCount > 0 && availCount === 0
        ? '全部可馆内阅览'
        : availCount > 0 && onsiteCount > 0
        ? `${availCount} 本可借、${onsiteCount} 种可馆内阅览`
        : availCount > 0
        ? `${availCount} 本在架可借`
        : onsiteCount > 0
        ? `${onsiteCount} 种可馆内阅览`
        : '暂均已借出';

    if (analysis.isRefresh) {
      const topic = primaryDom
        ? primaryDom.label
        : analysis.topicTerms.length
        ? analysis.topicTerms.slice(0, 2).join('、')
        : allSerial
        ? '馆藏期刊'
        : '这一方向';
      return `已换一批「${topic}」馆藏（${availNote}），优先看看《${picks[0].meta.baseTitle}》：`;
    }
    if (analysis.wantsSimilar && (analysis.quotedTitles.length || analysis.resolvedAnchor)) {
      const refTitle = analysis.quotedTitles[0] || (analysis.resolvedAnchor && analysis.resolvedAnchor.displayTitle);
      return `顺着《${refTitle}》的风格与主题，从馆藏中挑出 ${picks.length} ${allSerial ? '种延伸期刊' : '本延伸好书'}（${availNote}）：`;
    }
    if (primaryDom) {
      return `为你挑了 ${picks.length} ${allSerial ? '种' : '本'}「${primaryDom.label}」馆藏${allSerial ? '期刊' : '好书'}（${availNote}），建议先从《${picks[0].meta.baseTitle}》看起：`;
    }
    if (analysis.topicTerms.length || analysis.mentionedAuthors.length) {
      const focus = analysis.mentionedAuthors.concat(analysis.topicTerms).slice(0, 2).join('、');
      return `围绕「${focus}」找到 ${picks.length} ${allSerial ? '种馆藏期刊' : '本馆藏佳作'}（${availNote}）：`;
    }
    return `为你从本馆精选了 ${picks.length} ${unitNoun}（${availNote}）：`;
  }

  _buildFollowUps(picks, analysis) {
    const chips = ['换一批'];
    const primaryDom = analysis.domainMatches[0] ? analysis.domainMatches[0].domain : null;

    if (analysis.prefs.lengthPref !== 'short') chips.push('更短薄易读');
    else chips.push('长篇经典');

    if (analysis.prefs.originPref !== 'foreign') chips.push('外国作家');
    else chips.push('中国作品');

    if (primaryDom && Array.isArray(primaryDom.followUps)) {
      const candidate = primaryDom.followUps.find((f) => !/短篇|更薄|外国/.test(f));
      if (candidate && !chips.includes(candidate)) {
        const clean = candidate.replace(/^(有没有|推荐|想看|看看|更偏)/, '').replace(/[？?]$/, '');
        chips.push(clean.length > 14 ? clean.slice(0, 14) : clean);
      }
    } else if (picks[0]) {
      chips.push(`像《${picks[0].meta.baseTitle}》的书`);
    }
    return chips.slice(0, 4);
  }

  async _synthesizeWithLlm({ cfg, messages, analysis, candidatePool, defaultPicks, signal, emit }) {
    const catalogLines = candidatePool.slice(0, 14).map((item, i) => {
      const b = item.book;
      const m = item.meta;
      const locStr =
        Array.isArray(item.holdings) && item.holdings[0]
          ? `${item.holdings[0].location}(${item.holdings[0].available > 0 ? `可借${item.holdings[0].available}/${item.holdings[0].total}` : item.holdings[0].onsite > 0 ? `阅览${item.holdings[0].onsite}` : `馆藏${item.holdings[0].total}`})`
          : m.availCount > 0
          ? `在架可借${m.availCount}/${m.validTotal}册`
          : m.onsiteCount > 0
          ? `馆内阅览${m.onsiteCount}${m.isSerial ? '期' : '册'}`
          : `馆藏${m.validTotal}${m.isSerial ? '期' : '册'}(暂借出)`;
      const pageStr = m.pages ? `${m.pages}页` : '';
      const yearStr = m.pubYear ? `${m.pubYear}年` : '';
      const snippet = (m.curatedNote || m.blurb || m.subjects.join('；') || '').slice(0, 95);
      return `[ID:${b.biblioId}][${m.docTypeLabel}] 《${b.displayTitle}》 | 作者:${b.authors || '未知'} | 索书号:${b.callNumber || '无'} | ${locStr} | ${[yearStr, pageStr].filter(Boolean).join(' ')} | 简介:${snippet}`;
    });

    const customPersona = String(cfg.aiSystemPrompt || '').trim();
    const sysPrompt = [
      `你是「${cfg.libraryName || '福建师范大学附属中学图书馆'}」的 AI 选书顾问。`,
      '你的读者主要是高中生与中学教师。语气温和、真诚、有书卷气，不浮夸、不说教。',
      customPersona ? `馆员特别要求：${customPersona}` : '',
      '【铁律】你只能推荐下方【本馆真实候选馆藏】列表中带有 [ID:数字] 的图书，绝不能编造列表中不存在的书名或索书号！',
      '请严格按以下两段格式输出：',
      '第一部分：直接输出 1 句简洁自然的导读语（30~65字，不要废话客套，重点书名用《》标出）。',
      '第二部分：另起一行输出分隔符 ---PICKS--- ，紧接着输出单行合法 JSON（不要 markdown 代码块），格式严格为：',
      '{"picks":[{"biblioId":数字,"reason":"25~50字简洁精准的一句话推荐理由"}],"followUps":["短追问1(4~8字)","短追问2(4~8字)","短追问3(4~8字)"]}',
      '请从候选列表中挑选最契合的 4~5 本不同图书放入 picks。',
      ...FOLLOW_UP_PROMPT_LINES.map((line, i) => (i === 0 ? line : '  ' + line)),
      '',
      '【本馆真实候选馆藏】：',
      ...catalogLines,
    ]
      .filter(Boolean)
      .join('\n');

    const recentHistory = (Array.isArray(messages) ? messages : [])
      .slice(-6)
      .map((m) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: String(m.content || '').slice(0, 500),
      }));

    let streamedIntro = '';
    const DELIM = '---PICKS---';

    const rawText = await streamChatCompletion({
      apiBase: cfg.aiApiBase,
      apiKey: cfg.aiApiKey || '',
      model: cfg.aiModel || 'deepseek-chat',
      temperature: 0.55,
      maxTokens: 1050,
      timeoutMs: 25000,
      signal,
      messages: [{ role: 'system', content: sysPrompt }, ...recentHistory],
      onDelta: (_delta, fullSoFar) => {
        const idx = fullSoFar.indexOf(DELIM);
        // Hold back 12 trailing chars before delimiter appears so partial "---PIC" never flashes
        const safeEnd = idx >= 0 ? idx : Math.max(0, fullSoFar.length - 12);
        const visible = fullSoFar.slice(0, safeEnd).trimStart();
        if (visible.length > streamedIntro.length) {
          const chunk = visible.slice(streamedIntro.length);
          streamedIntro = visible;
          emit({ type: 'delta', delta: chunk, text: streamedIntro });
        }
      },
    });

    const delimIdx = rawText.indexOf(DELIM);
    const finalIntro = (delimIdx >= 0 ? rawText.slice(0, delimIdx) : rawText).trim();
    if (finalIntro.length > streamedIntro.length) {
      emit({ type: 'delta', delta: finalIntro.slice(streamedIntro.length), text: finalIntro });
    }

    const byId = new Map(candidatePool.map((c) => [Number(c.book.biblioId), c]));
    let parsedJson = null;
    if (delimIdx >= 0) {
      const jsonPart = rawText
        .slice(delimIdx + DELIM.length)
        .replace(/```json|```/gi, '')
        .trim();
      const firstBrace = jsonPart.indexOf('{');
      const lastBrace = jsonPart.lastIndexOf('}');
      if (firstBrace >= 0 && lastBrace > firstBrace) {
        try {
          parsedJson = JSON.parse(jsonPart.slice(firstBrace, lastBrace + 1));
        } catch (_) {}
      }
    }

    const chosen = [];
    const seenIds = new Set();
    if (parsedJson && Array.isArray(parsedJson.picks)) {
      for (const p of parsedJson.picks) {
        const item = byId.get(Number(p.biblioId));
        if (!item || seenIds.has(item.book.biblioId)) continue;
        seenIds.add(item.book.biblioId);
        chosen.push({
          item,
          reason: String(p.reason || '').trim() || this._buildBookReason(item, chosen.length, analysis),
        });
        if (chosen.length >= 5) break;
      }
    }

    // Fallback matching if LLM didn't return valid JSON picks
    if (chosen.length < 3) {
      for (const item of defaultPicks) {
        if (seenIds.has(item.book.biblioId)) continue;
        seenIds.add(item.book.biblioId);
        chosen.push({
          item,
          reason: this._buildBookReason(item, chosen.length, analysis),
        });
        if (chosen.length >= 5) break;
      }
    }

    const fallbackFollowUps = this._buildFollowUps(
      chosen.map((c) => c.item),
      analysis
    );
    const followUps =
      parsedJson && Array.isArray(parsedJson.followUps)
        ? normalizeFollowUps(parsedJson.followUps, {
            includeRefresh: true,
            fallbackList: fallbackFollowUps,
            maxTotal: 4,
          })
        : fallbackFollowUps;

    return {
      reply: finalIntro || this._buildBuiltinCommentary(defaultPicks, analysis),
      chosen,
      followUps,
      engineUsed: 'llm_rag',
    };
  }

  // ---------- Native Tool-Calling External LLM Agent (fast & autonomous) ----------
  _buildAgentSystemPrompt(cfg, webSearchAllowed) {
    const customPersona = String(cfg.aiSystemPrompt || '').trim();
    const today = new Date().toISOString().slice(0, 10);
    const lines = [
      `你是「${cfg.libraryName || '福建师范大学附属中学图书馆'}」的智能 AI 选书顾问，面向高中生与中学教师（当前日期：${today}）。语气温和真诚、简洁有书卷气，不油腻、不说教、不废话。`,
      customPersona ? `馆员特别要求：${customPersona}` : '',
      '',
      '【工具使用与极速响应原则】',
      '1. 自主判断是否需要查馆藏：',
      '   - 打招呼（如“你好”）、感谢、闲聊、读书方法或馆藏常识问答（如“索书号怎么看”）：直接简洁友好回复，不要调用任何工具，也不要输出 ---PICKS---。',
      '   - 凡涉及找书、找期刊杂志、荐书、查馆里有没有某本书/某本期刊/某位作者、找相似读物、换一批、或查在架与书库位置：必须先调用工具查询本馆真实馆藏，绝不凭空编造书名、刊名、索书号或在架状态！',
      '2. 高效调用 search_library_catalog（追求一次命中、最快响应）：',
      '   - 默认 doc_type="all"，同时检索本馆全部文献（图书、期刊/杂志等）；只有当读者明确只找期刊/杂志时传 doc_type="serial"，明确只找图书时传 doc_type="book"。',
      '   - 充分发挥你的阅读知识，一次性把读者的模糊心情、题材、学科或热点需求，拆解为【titles（3~6本中学馆大概率馆藏的经典/高口碑书名或期刊名，不带书名号）+ authors（代表作者）+ keywords（2~5字精简核心词）+ clc（中图分类号）】合并在单次调用里并行查全。',
      '   - 尽量 1 次调用搞定；仅当首次返回不足 3 本合适真书时，才用更宽泛的关键词或中图法大类补查 1 次。',
      '   - 若读者说“看完了《X》想找类似的”，把 X 填入 exclude_titles，避开原书及衍生导读。',
      '   - 若读者说“换一批”或提出微调（如更薄/外国作家/换风格），结合上文主题换一组不同的书名、作者或分类号重新检索（系统会自动避开本会话已推过的书）。',
      '   - allow_exam 默认 false（自动屏蔽必刷题/五三等教辅）；仅当读者明确要教辅、刷题或竞赛题库时设 true。',
      '   - 仅当读者明确问“在哪个书库/架位/还有几本能借”时，才设 include_locations: true 或调用 get_book_holdings（平时保持 false 速度最快）。',
    ];

    if (webSearchAllowed) {
      lines.push(
        '3. 合理使用 web_search（联网搜索）：',
        '   - 遇到近期新书/文学奖项、热门影视或游戏原著、读者只记得零碎情节/金句需要反查书名，或需要核实冷门书籍评价与背景时，积极使用 web_search 获取准确信息。',
        '   - 平时熟悉的经典书目、常见题材荐书或纯闲聊问答，不必多此一举联网，直接调用 search_library_catalog 或直接回复以保持最快响应。',
        '   - 联网查到的书名/作者若要作为本馆书单卡片推荐，请先调用 search_library_catalog 核验本馆是否收藏，不要把未核验的网上书名直接放进 picks。'
      );
    }

    const fmtNum = webSearchAllowed ? 4 : 3;
    lines.push(
      `${fmtNum}. 回复格式规范：`,
      '   - 当需要向读者展示本馆书籍卡片时，严格分两段输出：',
      '     第一段：直接输出 1~2 句精炼自然的导读或答复（30~85字，重点书名用《》标出；若读者点名的某本新书本馆暂未收录，请坦诚说明并顺势推荐馆内最相近的真书）。',
      `     第二段：另起一行输出分隔符 ${PICKS_DELIM} ，紧接单行合法 JSON（不要 markdown 代码块）：`,
      '     {"picks":[{"biblioId":数字,"reason":"20~48字具体贴合读者需求的推荐理由，点明看点与风格，不写套话"}],"followUps":["短追问1(4~8字)","短追问2(4~8字)","短追问3(4~8字)"]}',
      ...FOLLOW_UP_PROMPT_LINES.map((line, i) => (i === 0 ? '   - ' + line : '     ' + line)),
      '   - 【铁律】picks 里的 biblioId 必须原样来自本轮或前序对话工具返回的真实本馆书目（荐书通常选 4~5 本优先在架可借的不同作品；查特定单本书则放 1~3 本），绝不编造不存在的 biblioId。',
      '   - 若本馆确实完全没查到相关图书或期刊，坦诚告知并给出换词建议，不要输出 ---PICKS---。'
    );

    return lines.filter(Boolean).join('\n');
  }

  _buildAgentMessages(cfg, rawMessages, anchorBook, webSearchAllowed) {
    const history = (Array.isArray(rawMessages) ? rawMessages : []).slice(-8);
    const out = [{ role: 'system', content: this._buildAgentSystemPrompt(cfg, webSearchAllowed) }];

    history.forEach((m, idx) => {
      if (!m) return;
      const role = m.role === 'assistant' ? 'assistant' : 'user';
      let content = String(m.content || '').slice(0, 500);
      if (role === 'assistant' && Array.isArray(m.books) && m.books.length) {
        const listStr = m.books
          .slice(0, 6)
          .map((b, i) => {
            const metaParts = [b.authors ? cleanAuthorName(b.authors) : '', b.callNumber || ''].filter(Boolean).join(', ');
            return `${i + 1}.[ID:${b.biblioId}]《${b.displayTitle}》${metaParts ? `(${metaParts})` : ''}`;
          })
          .join('; ');
        content += `\n[本轮已展示馆藏书单: ${listStr}]`;
      }
      if (role === 'user' && anchorBook && idx === history.length - 1) {
        const anchorMeta = [
          `ID:${anchorBook.biblioId}`,
          `《${anchorBook.displayTitle}》`,
          anchorBook.authors ? `作者:${anchorBook.authors}` : '',
          anchorBook.callNumber ? `索书号:${anchorBook.callNumber}` : '',
        ]
          .filter(Boolean)
          .join(' ');
        content += `\n[参考基准书：${anchorMeta}，请从本馆推荐风格或主题相近的其他图书，不要重复推荐此基准书]`;
      }
      out.push({ role, content });
    });

    return out;
  }

  async _executeCatalogSearchTool(rawArgs, ctx) {
    let args = {};
    if (rawArgs && typeof rawArgs === 'object') {
      args = rawArgs;
    } else if (typeof rawArgs === 'string' && rawArgs.trim()) {
      try {
        args = JSON.parse(rawArgs);
      } catch (_) {
        const s = rawArgs.indexOf('{');
        const e = rawArgs.lastIndexOf('}');
        if (s >= 0 && e > s) {
          try {
            args = JSON.parse(rawArgs.slice(s, e + 1));
          } catch (_) {}
        }
      }
    }

    const cleanArr = (arr, limit, stripQuotes) =>
      (Array.isArray(arr) ? arr : [])
        .map((x) => {
          let s = String(x || '').trim();
          if (stripQuotes) s = s.replace(/[《》<>「」『』]/g, '').trim();
          return s;
        })
        .filter(Boolean)
        .slice(0, limit);

    const titles = cleanArr(args.titles, 6, true);
    const authors = cleanArr(args.authors, 3, false);
    const keywords = cleanArr(args.keywords, 3, true);
    const clc = cleanArr(args.clc, 2, false)
      .map((c) => c.toUpperCase())
      .filter((c) => /^[A-Z][A-Z0-9.\-]{0,7}$/.test(c));
    const publisher = typeof args.publisher === 'string' ? args.publisher.trim() : '';
    const pubYearBegin =
      typeof args.publish_year_begin === 'string' && /^(19|20)\d{2}$/.test(args.publish_year_begin.trim())
        ? args.publish_year_begin.trim()
        : '';
    const allowExam = !!args.allow_exam;
    const includeLocations = !!args.include_locations;
    const rawDocType = typeof args.doc_type === 'string' ? args.doc_type.trim().toLowerCase() : 'all';
    const docTypeParam = rawDocType === 'book' || rawDocType === '1' ? '1' : rawDocType === 'serial' || rawDocType === '2' ? '2' : '';
    const explicitExcludes = new Set(cleanArr(args.exclude_titles, 6, true).map((t) => normKey(t)));
    const requestedTitleNorms = new Set(titles.map((t) => normKey(t)).filter(Boolean));
    const requestedAuthorNorms = new Set(authors.map((a) => normKey(a)).filter(Boolean));

    const queries = [];
    const seenSig = new Set();
    const addQ = (q, size, tag) => {
      if (queries.length >= 8) return;
      const req = Object.assign({ page: 1, size: size || 16, sort: 'desc' }, q);
      if (docTypeParam) req.docType = docTypeParam;
      if (pubYearBegin) req.publishYearBegin = pubYearBegin;
      const sig = JSON.stringify(req);
      if (seenSig.has(sig)) return;
      seenSig.add(sig);
      queries.push({ req, tag });
    };

    for (const t of titles) addQ({ title: t }, 8, 'tool_title');
    for (const a of authors) addQ({ authors: a }, 14, 'tool_author');
    for (const k of keywords) addQ({ title: k }, 18, 'tool_kw');
    for (const c of clc) addQ({ classNumber: c }, 24, 'tool_clc');
    if (publisher) addQ({ publisher }, 18, 'tool_pub');
    if (!queries.length && docTypeParam === '2') {
      addQ({}, 24, 'tool_serial');
    }

    if (!queries.length) {
      return { found: 0, books: [], note: '未提供有效检索参数，请至少传入 titles、authors、keywords 或 clc 之一。' };
    }

    const settled = await Promise.allSettled(
      queries.map(async (q) => {
        const res = await this.opac.query(q.req);
        return { tag: q.tag, list: res.list || [] };
      })
    );

    const byId = new Map();
    let anyOk = false;
    let firstErr = null;
    for (const s of settled) {
      if (s.status === 'fulfilled') {
        anyOk = true;
        for (const book of s.value.list) {
          if (!book || book.biblioId == null) continue;
          const existing = byId.get(book.biblioId);
          if (existing) existing.tags.add(s.value.tag);
          else byId.set(book.biblioId, { book, tags: new Set([s.value.tag]) });
        }
      } else if (!firstErr) {
        firstErr = s.reason;
      }
    }
    if (!anyOk && firstErr) throw firstErr;

    const scored = [];
    const nowYear = new Date().getFullYear();

    for (const entry of byId.values()) {
      const book = entry.book;
      const meta = enrichBookMeta(book);
      if (meta.validTotal <= 0) continue;

      const rawNorm = normKey(meta.rawTitle);
      const baseNorm = normKey(meta.baseTitle);
      const isExplicitlyRequestedTitle =
        requestedTitleNorms.has(rawNorm) ||
        requestedTitleNorms.has(baseNorm) ||
        [...requestedTitleNorms].some((rt) => rt.length >= 2 && (baseNorm === rt || rawNorm.startsWith(rt)));

      if (explicitExcludes.has(rawNorm) || explicitExcludes.has(baseNorm)) continue;
      if ([...explicitExcludes].some((ex) => ex.length >= 2 && rawNorm.includes(ex))) continue;
      if (ctx.anchorId != null && book.biblioId === ctx.anchorId) continue;

      // Skip previously recommended books UNLESS the LLM specifically looked up that exact title
      if (!isExplicitlyRequestedTitle) {
        if (ctx.excludeIds.has(book.biblioId)) continue;
        if (ctx.excludeTitlesNorm.has(rawNorm) || ctx.excludeTitlesNorm.has(baseNorm)) continue;
      }

      if (!allowExam) {
        if (EXAM_NOISE_RE.test(meta.rawTitle) || EXAM_NOISE_RE.test(meta.series)) continue;
        const cnUp = String(book.callNumber || '').toUpperCase();
        if (/^G634/.test(cnUp) && /(题|练|卷|考|同步|辅导|复习|学案)/.test(meta.rawTitle)) continue;
      }

      let score = 0;
      const titleLow = meta.rawTitle.toLowerCase();
      const authorLow = String(book.authors || '').toLowerCase();
      const authorNorm = normKey(meta.firstAuthor);
      const blurbLow = (meta.blurb + ' ' + meta.curatedNote).toLowerCase();
      const subjLow = meta.subjects.join(' ').toLowerCase();
      const cnUp = String(book.callNumber || book.primaryClass || '').trim().toUpperCase();

      // Exact & prefix title matching
      if (requestedTitleNorms.has(baseNorm) || requestedTitleNorms.has(rawNorm)) {
        score += 72;
      } else if (isExplicitlyRequestedTitle) {
        score += 42;
      } else if (entry.tags.has('tool_title')) {
        score += 18;
      }

      // Author match
      if (requestedAuthorNorms.has(authorNorm) || authors.some((a) => authorLow.includes(a.toLowerCase()))) {
        score += 42;
      }

      // Keyword match
      for (const kw of keywords) {
        const kLow = kw.toLowerCase();
        if (titleLow.includes(kLow)) score += 32;
        else if (authorLow.includes(kLow)) score += 24;
        else if (subjLow.includes(kLow)) score += 18;
        else if (blurbLow.includes(kLow)) score += 12;
      }

      // CLC match
      if (clc.some((c) => cnUp.startsWith(c))) score += 20;

      // Availability & edition quality
      if (meta.availCount > 0) score += 34 + Math.min(12, Math.log2(meta.availCount + 1) * 4);
      else if (meta.onsiteCount > 0) score += docTypeParam === '2' && meta.isSerial ? 34 : 22;
      else score -= isExplicitlyRequestedTitle ? 6 : 26;
      if (docTypeParam === '2' && meta.isSerial) score += 24;

      if (meta.blurb.length >= 25 || meta.curatedNote) score += 10;
      if (book.callNumber) score += 5;
      if (meta.pubYear > 0 && nowYear - meta.pubYear <= 8) score += 6;

      // Penalize derivative study guides over original works
      if (/[《》]/.test(meta.rawTitle) && /(指南|百科|导读|解读|评析|赏析|研究|阅读指导)/.test(meta.rawTitle)) {
        score -= 18;
      }

      scored.push({ book, meta, score });
    }

    scored.sort((a, b) => b.score - a.score || b.meta.availCount - a.meta.availCount || b.meta.pubYear - a.meta.pubYear);

    // Deduplicate editions of the same work
    const unique = [];
    const seenWork = new Set();
    const seenBase = new Set();
    for (const item of scored) {
      const bt = normKey(item.meta.baseTitle);
      if (seenWork.has(item.meta.workKey)) continue;
      if (bt.length >= 2 && seenBase.has(bt)) continue;
      seenWork.add(item.meta.workKey);
      if (bt.length >= 2) seenBase.add(bt);
      unique.push(item);
    }

    // Diversify authors so up to 12 returned candidates span distinct writers (unless querying a single author)
    const singleAuthorMode = authors.length === 1 && titles.length === 0 && keywords.length === 0;
    const maxPerAuthor = singleAuthorMode ? 6 : 2;
    const picked = [];
    const overflow = [];
    const authorCounts = new Map();
    for (const item of unique) {
      if (picked.length >= 12) break;
      const ak = normKey(item.meta.firstAuthor) || `id_${item.book.biblioId}`;
      const cnt = authorCounts.get(ak) || 0;
      if (cnt < maxPerAuthor) {
        picked.push(item);
        authorCounts.set(ak, cnt + 1);
      } else {
        overflow.push(item);
      }
    }
    for (const item of overflow) {
      if (picked.length >= 12) break;
      picked.push(item);
    }

    // Only fetch live shelf locations inside the tool when explicitly requested or for a single exact-title lookup
    const isSingleTitleLookup = titles.length === 1 && !authors.length && !keywords.length && !clc.length && picked.length > 0 && picked.length <= 2;
    const shouldFetchLocs = includeLocations || isSingleTitleLookup;
    if (shouldFetchLocs) {
      await Promise.allSettled(
        picked.slice(0, 6).map(async (item) => {
          item.holdings = await this.opac.holdings(item.book);
        })
      );
    }

    for (const item of picked) {
      const id = Number(item.book.biblioId);
      const prev = ctx.verifiedBookPool.get(id);
      if (prev && prev.holdings !== undefined && item.holdings === undefined) {
        item.holdings = prev.holdings;
      }
      ctx.verifiedBookPool.set(id, item);
      this._rememberBook(item);
    }

    const booksOut = picked.map((item) => {
      const { book, meta, holdings } = item;
      const unit = meta.isSerial ? '期' : '册';
      const rec = {
        biblioId: Number(book.biblioId),
        docType: meta.docTypeLabel,
        title: book.displayTitle || '',
        authors: book.authors || '',
        callNumber: book.callNumber || '',
        avail:
          meta.availCount > 0 && meta.onsiteCount > 0
            ? `可借${meta.availCount}册/现刊${meta.onsiteCount}期`
            : meta.availCount > 0
            ? `可借${meta.availCount}/${meta.validTotal}册`
            : meta.onsiteCount > 0
            ? `馆内阅览${meta.onsiteCount}${unit}`
            : `已借完(${meta.validTotal}${unit})`,
      };
      if (meta.pubYear) rec.year = meta.pubYear;
      if (meta.pages) rec.pages = meta.pages;
      if (Array.isArray(holdings) && holdings.length) {
        rec.locations = holdings.slice(0, 2).map((g) => {
          const shelf = g.shelves && g.shelves.length ? ` 架位${g.shelves[0]}` : '';
          return `${g.location}(可借${g.available}/${g.total}${shelf})`;
        });
      }
      const snippet = (meta.curatedNote || meta.blurb || meta.subjects.join('；') || '').slice(0, 88);
      if (snippet) rec.summary = snippet;
      return rec;
    });

    return {
      found: unique.length,
      returned: booksOut.length,
      books: booksOut,
    };
  }

  async _executeHoldingsTool(rawArgs, ctx) {
    let args = {};
    if (rawArgs && typeof rawArgs === 'object') args = rawArgs;
    else if (typeof rawArgs === 'string' && rawArgs.trim()) {
      try {
        args = JSON.parse(rawArgs);
      } catch (_) {}
    }
    const ids = (Array.isArray(args.biblio_ids) ? args.biblio_ids : [])
      .map((x) => Number(x))
      .filter((n) => Number.isFinite(n) && n > 0)
      .slice(0, 5);
    if (!ids.length) {
      return { holdings: [], note: '未提供有效的 biblio_ids。' };
    }

    const out = [];
    await Promise.allSettled(
      ids.map(async (id) => {
        const entry = ctx.verifiedBookPool.get(id) || this.bookCache.get(id);
        const bookStub =
          (entry && entry.book) || {
            biblioId: id,
            baseDocumentType: 1,
            statsHolding: { validTotal: 1, normalTotal: 1 },
          };
        const groups =
          entry && Array.isArray(entry.holdings) ? entry.holdings : await this.opac.holdings(bookStub);
        if (entry) {
          entry.holdings = groups;
          ctx.verifiedBookPool.set(id, entry);
          this._rememberBook(entry);
        }
        out.push({
          biblioId: id,
          title: (entry && entry.book && entry.book.displayTitle) || '',
          callNumber: (entry && entry.book && entry.book.callNumber) || '',
          locations: Array.isArray(groups)
            ? groups.map((g) => ({
                location: g.location,
                available: g.available,
                total: g.total,
                onsite: g.onsite,
                shelves: (g.shelves || []).slice(0, 3),
              }))
            : [],
        });
      })
    );
    return { holdings: out };
  }

  async _executeWebSearchTool(rawArgs, cfg, signal) {
    let args = {};
    if (rawArgs && typeof rawArgs === 'object') args = rawArgs;
    else if (typeof rawArgs === 'string' && rawArgs.trim()) {
      try {
        args = JSON.parse(rawArgs);
      } catch (_) {
        const s = rawArgs.indexOf('{');
        const e = rawArgs.lastIndexOf('}');
        if (s >= 0 && e > s) {
          try {
            args = JSON.parse(rawArgs.slice(s, e + 1));
          } catch (_) {}
        }
      }
    }
    const query = String(args.query || '').trim();
    if (!query) return { ok: false, error: '未提供有效的搜索关键词 query。' };
    try {
      const res = await this.webSearch.search({
        query,
        freshness: args.freshness || 'noLimit',
        maxResults: 5,
        cfg,
        signal,
        timeoutMs: 5500,
      });
      const out = {
        ok: true,
        query: res.query,
        providerLabel: res.providerLabel || '',
        results: res.results.map((r) => {
          const item = { title: r.title, snippet: r.snippet };
          if (r.site) item.site = r.site;
          if (r.date) item.date = r.date;
          return item;
        }),
        hint: '以上为互联网公开信息，不可直接作为本馆馆藏书单；若需推荐本馆可借书目，请据此调用 search_library_catalog 检索本馆真实馆藏。',
      };
      if (res.answer) out.answer = res.answer;
      return out;
    } catch (err) {
      log.warn('AI web_search error:', err.message);
      return {
        ok: false,
        error: err.message || '联网搜索暂不可用',
        hint: '联网搜索暂不可用，请直接结合自身知识并调用 search_library_catalog 检索本馆真实馆藏作答。',
      };
    }
  }

  async _askWithLlmAgent({ cfg, rawMessages, anchorBook, analysis, signal, emit, pushTrace }) {
    const verifiedBookPool = new Map();
    // Hydrate books from previous turns (if cached in memory) so follow-ups can cite or inspect them
    for (const m of Array.isArray(rawMessages) ? rawMessages : []) {
      if (m && m.role === 'assistant' && Array.isArray(m.books)) {
        for (const b of m.books) {
          const cached = b && b.biblioId != null ? this.bookCache.get(Number(b.biblioId)) : null;
          if (cached) verifiedBookPool.set(Number(b.biblioId), cached);
        }
      }
    }

    const ctx = {
      verifiedBookPool,
      excludeIds: new Set(analysis.excludeIds),
      excludeTitlesNorm: new Set(analysis.excludeTitlesNorm),
      anchorId: anchorBook && anchorBook.biblioId != null ? Number(anchorBook.biblioId) : null,
    };

    const webSearchAllowed = cfg.aiWebSearchEnabled !== false;
    const rawMaxRounds = parseInt(cfg.aiMaxToolRounds, 10);
    const maxToolRounds = Number.isFinite(rawMaxRounds) ? Math.min(10, Math.max(1, rawMaxRounds)) : 3;
    const activeTools = webSearchAllowed ? [...LLM_TOOLS, WEB_SEARCH_TOOL] : LLM_TOOLS;
    const convo = this._buildAgentMessages(cfg, rawMessages, anchorBook, webSearchAllowed);
    let finalRawText = '';
    let streamedVisible = '';
    let usedCatalogSearch = false;
    let sawDelim = false;
    let stepSeq = 0;

    for (let round = 0; round <= maxToolRounds; round++) {
      if (signal.aborted) return { canceled: true };
      const allowTools = round < maxToolRounds;

      if (round === 0 || !usedCatalogSearch) {
        emit({ type: 'stage', stage: 'thinking', label: '思考中…' });
      } else {
        emit({ type: 'stage', stage: 'compose', label: '整理推荐书单…' });
      }

      let roundStreamed = '';
      let stageClearedForProse = false;
      let reasoningBuf = '';
      let reasoningTotalLen = 0;
      let reasoningStepId = null;
      let reasoningT0 = 0;
      const finishReasoningStep = () => {
        if (!reasoningStepId) return;
        const excerpt = reasoningBuf.replace(/\s+/g, ' ').trim();
        pushTrace({
          id: reasoningStepId,
          kind: 'think',
          title: '深度思考',
          args: excerpt.length > 140 ? excerpt.slice(0, 139) + '…' : excerpt,
          result: `${reasoningTotalLen} 字`,
          status: 'done',
          ms: Date.now() - reasoningT0,
        });
        reasoningStepId = null;
      };

      const turn = await streamChatTurn({
        apiBase: cfg.aiApiBase,
        apiKey: cfg.aiApiKey || '',
        model: cfg.aiModel || 'deepseek-chat',
        messages: convo,
        tools: activeTools,
        toolChoice: allowTools ? 'auto' : 'none',
        temperature: round === 0 ? 0.45 : 0.52,
        maxTokens: 920,
        timeoutMs: 25000,
        signal,
        onReasoning: (rChunk) => {
          const s = String(rChunk || '');
          reasoningTotalLen += s.length;
          if (!reasoningStepId) {
            reasoningStepId = `think_${++stepSeq}`;
            reasoningT0 = Date.now();
            pushTrace({ id: reasoningStepId, kind: 'think', title: '深度思考', args: '分析提问与书单策略…', status: 'running' });
          }
          if (reasoningBuf.length < 320) reasoningBuf += s;
          if (!roundStreamed) emit({ type: 'stage', stage: 'thinking', label: '思考中…' });
        },
        onToolCallStart: (toolName) => {
          finishReasoningStep();
          if (toolName === 'web_search') {
            emit({ type: 'stage', stage: 'web_search', label: '联网搜索相关信息…' });
          } else if (toolName === 'get_book_holdings') {
            emit({ type: 'stage', stage: 'holdings', label: '核验在架状态与书库…' });
          } else {
            emit({ type: 'stage', stage: 'recall', label: '检索本馆真实馆藏…' });
          }
        },
        onDelta: (_delta, fullSoFar) => {
          finishReasoningStep();
          if (!sawDelim && fullSoFar.includes(PICKS_DELIM)) {
            sawDelim = true;
            emit({ type: 'stage', stage: 'holdings', label: '核验在架状态与书库…' });
          }
          const visible = safeVisiblePrefix(fullSoFar, PICKS_DELIM).trimStart();
          if (visible.length > roundStreamed.length) {
            if (!stageClearedForProse && !sawDelim) {
              stageClearedForProse = true;
              emit({ type: 'stage', stage: 'streaming', label: '' });
            }
            const chunk = visible.slice(roundStreamed.length);
            roundStreamed = visible;
            streamedVisible = visible;
            emit({ type: 'delta', delta: chunk, text: visible });
          }
        },
      });
      finishReasoningStep();

      if (signal.aborted) return { canceled: true };

      // If model invoked tool(s), execute them in parallel and feed results back
      if (allowTools && turn.toolCalls && turn.toolCalls.length > 0) {
        const hasSearch = turn.toolCalls.some((tc) => tc.function.name === 'search_library_catalog');
        const hasWeb = turn.toolCalls.some((tc) => tc.function.name === 'web_search');
        const hasHoldingsOnly = !hasSearch && !hasWeb && turn.toolCalls.some((tc) => tc.function.name === 'get_book_holdings');
        if (hasSearch) {
          usedCatalogSearch = true;
          emit({ type: 'stage', stage: 'recall', label: hasWeb ? '联网查询并检索本馆馆藏…' : '检索本馆真实馆藏…' });
        } else if (hasWeb) {
          emit({ type: 'stage', stage: 'web_search', label: '联网搜索相关信息…' });
        } else if (hasHoldingsOnly) {
          emit({ type: 'stage', stage: 'holdings', label: '核验在架状态与书库…' });
        }

        // Clear any brief pre-tool filler text so the final turn streams cleanly
        if (roundStreamed) {
          streamedVisible = '';
          emit({ type: 'delta', delta: '', text: '' });
        }

        convo.push({
          role: 'assistant',
          content: turn.content || null,
          tool_calls: turn.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.function.name,
              arguments: tc.function.arguments || '{}',
            },
          })),
        });

        const toolResults = await Promise.all(
          turn.toolCalls.map(async (tc) => {
            const t0 = Date.now();
            const stepId = `tool_${++stepSeq}`;
            const parsedArgs = safeParseToolArgs(tc.function.arguments);
            try {
              let data;
              if (tc.function.name === 'search_library_catalog') {
                const argsText = summarizeCatalogArgs(parsedArgs);
                pushTrace({ id: stepId, kind: 'catalog', title: '检索本馆馆藏', args: argsText, status: 'running' });
                data = await this._executeCatalogSearchTool(parsedArgs, ctx);
                const retCount = Number(data && data.returned) || 0;
                const foundTotal = Number(data && data.found) || retCount;
                const sampleBooks = Array.isArray(data && data.books)
                  ? data.books.slice(0, 3).map((b) => `《${b.title}》${b.callNumber ? ` · ${b.callNumber}` : ''}${b.avail ? `（${b.avail}）` : ''}`)
                  : [];
                pushTrace({
                  id: stepId,
                  kind: 'catalog',
                  title: '检索本馆馆藏',
                  args: argsText,
                  result: retCount > 0 ? `命中 ${foundTotal} 本（取前 ${retCount} 本）` : '暂未匹配到馆藏',
                  items: sampleBooks,
                  status: retCount > 0 ? 'done' : 'warn',
                  ms: Date.now() - t0,
                });
              } else if (tc.function.name === 'get_book_holdings') {
                const ids = Array.isArray(parsedArgs.biblio_ids) ? parsedArgs.biblio_ids : [];
                const argsText = `核验 ${ids.length || 1} 本书实时书库与架位`;
                pushTrace({ id: stepId, kind: 'holdings', title: '核验在架与书库', args: argsText, status: 'running' });
                data = await this._executeHoldingsTool(parsedArgs, ctx);
                const list = Array.isArray(data && data.holdings) ? data.holdings : [];
                const items = list.slice(0, 3).map((h) => {
                  const loc0 = h.locations && h.locations[0];
                  return `${h.title ? `《${h.title}》` : `ID:${h.biblioId}`}${loc0 ? ` · ${loc0.location} 可借 ${loc0.available}/${loc0.total}` : ''}`;
                });
                pushTrace({
                  id: stepId,
                  kind: 'holdings',
                  title: '核验在架与书库',
                  args: argsText,
                  result: `已核验 ${list.length} 本`,
                  items,
                  status: 'done',
                  ms: Date.now() - t0,
                });
              } else if (tc.function.name === 'web_search') {
                const qText = String(parsedArgs.query || '').trim();
                const argsText = qText ? `「${qText}」` : '联网查询';
                pushTrace({ id: stepId, kind: 'web', title: '联网搜索', args: argsText, status: 'running' });
                if (!webSearchAllowed) {
                  data = { ok: false, error: '管理员已在设置中关闭联网搜索工具。' };
                } else {
                  data = await this._executeWebSearchTool(parsedArgs, cfg, signal);
                }
                const ok = !!(data && data.ok);
                const resList = Array.isArray(data && data.results) ? data.results : [];
                const engineSuffix = data && data.providerLabel ? ` · ${data.providerLabel}` : '';
                pushTrace({
                  id: stepId,
                  kind: 'web',
                  title: '联网搜索',
                  args: argsText + engineSuffix,
                  result: ok ? `命中 ${resList.length} 条资料` : '暂不可用',
                  items: ok
                    ? resList.slice(0, 3).map((r) => `${r.title}${r.site ? ` · ${r.site}` : ''}`)
                    : data && data.error
                    ? [String(data.error).slice(0, 80)]
                    : [],
                  status: ok ? 'done' : 'warn',
                  ms: Date.now() - t0,
                });
              } else {
                data = { error: `未知工具: ${tc.function.name}` };
              }
              return { id: tc.id, name: tc.function.name, content: JSON.stringify(data) };
            } catch (toolErr) {
              log.warn('AI tool error:', tc.function.name, toolErr.message);
              pushTrace({
                id: stepId,
                kind: tc.function.name === 'web_search' ? 'web' : tc.function.name === 'get_book_holdings' ? 'holdings' : 'catalog',
                title: tc.function.name === 'web_search' ? '联网搜索' : tc.function.name === 'get_book_holdings' ? '核验在架与书库' : '检索本馆馆藏',
                args: toolErr.message || '执行异常',
                result: '调用失败',
                status: 'warn',
                ms: Date.now() - t0,
              });
              return { id: tc.id, name: tc.function.name, content: JSON.stringify({ error: toolErr.message || '查询失败' }) };
            }
          })
        );

        if (signal.aborted) return { canceled: true };
        for (const tr of toolResults) {
          convo.push({
            role: 'tool',
            tool_call_id: tr.id,
            content: tr.content,
          });
        }
        sawDelim = false;
        continue;
      }

      // Final answer turn reached!
      finalRawText = turn.content || '';
      break;
    }

    const delimIdx = finalRawText.indexOf(PICKS_DELIM);
    const finalIntro = (delimIdx >= 0 ? finalRawText.slice(0, delimIdx) : finalRawText).trim();
    if (finalIntro !== streamedVisible) {
      emit({
        type: 'delta',
        delta: finalIntro.startsWith(streamedVisible) ? finalIntro.slice(streamedVisible.length) : '',
        text: finalIntro,
      });
    }

    let parsedJson = null;
    if (delimIdx >= 0) {
      const jsonPart = finalRawText
        .slice(delimIdx + PICKS_DELIM.length)
        .replace(/```json|```/gi, '')
        .trim();
      const firstBrace = jsonPart.indexOf('{');
      const lastBrace = jsonPart.lastIndexOf('}');
      if (firstBrace >= 0 && lastBrace > firstBrace) {
        try {
          parsedJson = JSON.parse(jsonPart.slice(firstBrace, lastBrace + 1));
        } catch (_) {}
      }
    }

    const chosen = [];
    const seenIds = new Set();
    if (parsedJson && Array.isArray(parsedJson.picks)) {
      for (const pick of parsedJson.picks) {
        const id = Number(pick && pick.biblioId);
        const item = verifiedBookPool.get(id);
        if (!item || seenIds.has(id)) continue;
        seenIds.add(id);
        chosen.push({
          item,
          reason: String(pick.reason || '').trim() || this._buildBookReason(item, chosen.length, analysis),
        });
        if (chosen.length >= 5) break;
      }
    }

    // Recovery if the model searched OPAC & cited real 《Title》s in prose but omitted ---PICKS---
    if (!chosen.length && usedCatalogSearch && verifiedBookPool.size > 0) {
      const citedTitles = extractQuotedTitles(finalIntro);
      for (const ct of citedTitles) {
        const ctNorm = normKey(ct);
        for (const [id, item] of verifiedBookPool.entries()) {
          if (seenIds.has(id)) continue;
          const bt = normKey(item.meta.baseTitle);
          const rt = normKey(item.meta.rawTitle);
          if (bt === ctNorm || rt === ctNorm || (ctNorm.length >= 2 && (bt.includes(ctNorm) || ctNorm.includes(bt)))) {
            seenIds.add(id);
            chosen.push({ item, reason: this._buildBookReason(item, chosen.length, analysis) });
            break;
          }
        }
        if (chosen.length >= 5) break;
      }
    }

    // Single parallel wave to fetch live holdings ONLY for the final chosen books that don't have holdings yet
    const needHoldings = chosen.filter((c) => c.item.holdings === undefined);
    if (needHoldings.length > 0) {
      const hT0 = Date.now();
      const hStepId = `hold_${++stepSeq}`;
      const hArgs = `核验 ${needHoldings.length} 本入选书目的实时书库与可借册数`;
      emit({ type: 'stage', stage: 'holdings', label: '核验在架状态与书库…' });
      pushTrace({ id: hStepId, kind: 'holdings', title: '核验在架与书库', args: hArgs, status: 'running' });
      await Promise.allSettled(
        needHoldings.map(async (c) => {
          c.item.holdings = await this.opac.holdings(c.item.book);
          this._rememberBook(c.item);
        })
      );
      const availCnt = needHoldings.filter(
        (c) => Array.isArray(c.item.holdings) && c.item.holdings.some((g) => g.available > 0 || g.onsite > 0)
      ).length;
      pushTrace({
        id: hStepId,
        kind: 'holdings',
        title: '核验在架与书库',
        args: hArgs,
        result: `${availCnt}/${needHoldings.length} 本在架可借`,
        status: 'done',
        ms: Date.now() - hT0,
      });
    }
    if (signal.aborted) return { canceled: true };

    let followUps = [];
    const fallbackFollowUps =
      chosen.length >= 2
        ? this._buildFollowUps(
            chosen.map((c) => c.item),
            analysis
          )
        : [];
    if (parsedJson && Array.isArray(parsedJson.followUps) && parsedJson.followUps.length) {
      followUps = normalizeFollowUps(parsedJson.followUps, {
        includeRefresh: chosen.length >= 2,
        fallbackList: fallbackFollowUps,
        maxTotal: chosen.length >= 2 ? 4 : 3,
      });
    } else if (chosen.length >= 2) {
      followUps = fallbackFollowUps;
    }

    const books = chosen.map((c, idx) => {
      const { book, meta, holdings } = c.item;
      return Object.assign({}, book, {
        _ai: {
          rank: idx + 1,
          reason: c.reason,
          pages: meta.pages,
          pubYear: meta.pubYear,
          availCount: meta.availCount,
          validTotal: meta.validTotal,
          onsiteCount: meta.onsiteCount,
          isSerial: meta.isSerial,
          docTypeLabel: meta.docTypeLabel,
          isForeign: meta.isForeign,
          nationality: meta.nationality,
          subjects: meta.subjects.slice(0, 4),
        },
        _holdings: Array.isArray(holdings) ? holdings : null,
      });
    });

    return {
      reply: finalIntro || (books.length ? this._buildBuiltinCommentary(chosen.map((c) => c.item), analysis) : '请问您想看哪方面的书？'),
      books,
      followUps,
      candidateCount: verifiedBookPool.size,
      engineUsed: 'llm_agent',
      intentLabel: '',
    };
  }

  async ask(payload, onProgress) {
    const p = payload || {};
    const requestId = String(p.requestId || Date.now());
    const cfg = this.getConfig() || {};
    if (cfg.aiEnabled === false) {
      throw new Error('管理员已在设置中关闭 AI 选书顾问');
    }

    let aborted = false;
    const abortListeners = [];
    const signal = {
      get aborted() {
        return aborted;
      },
      addEventListener(_ev, fn) {
        abortListeners.push(fn);
      },
    };
    const job = {
      abort() {
        aborted = true;
        for (const fn of abortListeners) {
          try {
            fn();
          } catch (_) {}
        }
      },
    };
    this.activeJobs.set(requestId, job);

    const emit = (ev) => {
      if (!aborted && typeof onProgress === 'function') {
        onProgress(Object.assign({ requestId }, ev));
      }
    };

    const traceSteps = [];
    const pushTrace = (rawStep) => {
      const step = formatTraceStep(rawStep);
      const idx = traceSteps.findIndex((s) => s.id === step.id);
      if (idx >= 0) traceSteps[idx] = step;
      else traceSteps.push(step);
      emit({ type: 'trace', step });
    };

    try {
      const hasLlm = !!(cfg.aiApiBase && String(cfg.aiApiBase).trim());
      const analysis = analyzeConversation(p.messages || [], p.prefs || {}, p.anchorBook || null);
      if (aborted) return { canceled: true };

      // Primary path when external LLM is configured: native Function Calling Agent
      let tryLegacyLlm = false;
      if (hasLlm) {
        try {
          const agentRes = await this._askWithLlmAgent({
            cfg,
            rawMessages: p.messages || [],
            anchorBook: p.anchorBook || null,
            analysis,
            signal,
            emit,
            pushTrace,
          });
          if (aborted || (agentRes && agentRes.canceled)) return { canceled: true };
          return Object.assign({ requestId, trace: traceSteps }, agentRes);
        } catch (agentErr) {
          if (aborted) return { canceled: true };
          if (isToolsUnsupportedError(agentErr)) {
            log.warn('AI model does not support tools, downgrading to 2-stage RAG:', agentErr.message);
            tryLegacyLlm = true;
            pushTrace({
              id: 'fallback_rag',
              kind: 'fallback',
              title: '切换两阶段检索',
              args: '当前模型不支持工具调用，自动切换为两阶段馆藏检索',
              result: '已切换',
              status: 'warn',
            });
          } else {
            log.warn('AI LLM agent fallback to semantic_opac:', agentErr.message);
            pushTrace({
              id: 'fallback_local',
              kind: 'fallback',
              title: '回退本地引擎',
              args: String(agentErr.message || '外部大模型暂不可用').slice(0, 90),
              result: '已回退',
              status: 'warn',
            });
          }
        }
      }

      // Fallback path: local semantic_opac rule engine (or legacy 2-stage LLM RAG for tool-less models)
      emit({ type: 'stage', stage: 'intent', label: tryLegacyLlm ? '理解提问并规划馆藏检索…' : '解析阅读意图…' });

      let llmPlan = null;
      if (tryLegacyLlm && !analysis.isRefresh) {
        const planT0 = Date.now();
        pushTrace({ id: 'plan_1', kind: 'think', title: '规划检索词', args: '由大模型拆解提问生成馆藏查询词', status: 'running' });
        try {
          llmPlan = await this._planQueriesWithLlm({ cfg, messages: p.messages || [], signal });
          pushTrace({
            id: 'plan_1',
            kind: 'think',
            title: '规划检索词',
            args: llmPlan ? summarizeCatalogArgs(llmPlan) : '采用内置主题图谱检索',
            result: llmPlan ? '规划完成' : '使用内置策略',
            status: 'done',
            ms: Date.now() - planT0,
          });
        } catch (planErr) {
          if (aborted) return { canceled: true };
          log.warn('AI LLM query-plan fallback:', planErr.message);
          pushTrace({ id: 'plan_1', kind: 'think', title: '规划检索词', args: '改用内置主题图谱', result: '已跳过', status: 'warn', ms: Date.now() - planT0 });
        }
      } else {
        const primaryDom = analysis.domainMatches[0] ? analysis.domainMatches[0].domain : null;
        const intentDesc = primaryDom
          ? `识别主题：${primaryDom.label}`
          : analysis.topicTerms.length
          ? `提取关键词：${analysis.topicTerms.slice(0, 3).join('、')}`
          : analysis.quotedTitles.length
          ? `参考书目：《${analysis.quotedTitles[0]}》`
          : '通用馆藏精选策略';
        pushTrace({ id: 'intent_local', kind: 'think', title: '解析阅读意图', args: intentDesc, result: '完成', status: 'done' });
      }
      if (aborted) return { canceled: true };

      const recallT0 = Date.now();
      emit({ type: 'stage', stage: 'recall', label: '检索本馆真实馆藏…' });
      pushTrace({ id: 'recall_local', kind: 'catalog', title: '检索本馆馆藏', args: '多路并行检索妙思 OPAC 并滤除教辅与重复版本', status: 'running' });
      const rawEntries = await this._recallCandidates(analysis, llmPlan);
      if (aborted) return { canceled: true };

      const rankedPool = this._rankCandidates(rawEntries, analysis);
      let topPicks = this._diversifyTop(rankedPool, analysis, 5);
      pushTrace({
        id: 'recall_local',
        kind: 'catalog',
        title: '检索本馆馆藏',
        args: '多路并行检索妙思 OPAC 并滤除教辅与重复版本',
        result: rankedPool.length > 0 ? `初筛 ${rankedPool.length} 本馆藏` : '暂未匹配',
        items: topPicks.slice(0, 3).map((x) => `《${x.book.displayTitle}》${x.book.callNumber ? ` · ${x.book.callNumber}` : ''}`),
        status: rankedPool.length > 0 ? 'done' : 'warn',
        ms: Date.now() - recallT0,
      });

      // Broad relaxation if user's exclusions/filters exhausted the pool
      if (!topPicks.length && analysis.excludeIds.size > 0) {
        analysis.excludeIds.clear();
        const relaxedPool = this._rankCandidates(rawEntries, analysis);
        topPicks = this._diversifyTop(relaxedPool, analysis, 5);
      }

      if (!topPicks.length) {
        const emptyReply = '馆藏中暂未匹配到相关图书或期刊，换个词试试。';
        emit({ type: 'delta', delta: emptyReply, text: emptyReply });
        return {
          requestId,
          reply: emptyReply,
          books: [],
          followUps: ['温暖治愈的散文', '类似《三体》的科幻', '有趣的中国历史'],
          engineUsed: 'semantic_opac',
          intentLabel: '',
          trace: traceSteps,
        };
      }

      const holdT0 = Date.now();
      emit({ type: 'stage', stage: 'holdings', label: '核验在架状态与书库…' });
      const toFetch = tryLegacyLlm
        ? [...new Set([...topPicks, ...rankedPool.slice(0, 8)])].slice(0, 8)
        : topPicks.slice(0, 5);
      pushTrace({ id: 'hold_local', kind: 'holdings', title: '核验在架与书库', args: `并行查询 ${toFetch.length} 本书实时书库与可借册数`, status: 'running' });
      await Promise.allSettled(
        toFetch.map(async (item) => {
          const groups = await this.opac.holdings(item.book);
          item.holdings = groups;
          this._rememberBook(item);
        })
      );
      const localAvail = toFetch.filter(
        (item) => Array.isArray(item.holdings) && item.holdings.some((g) => g.available > 0 || g.onsite > 0)
      ).length;
      pushTrace({
        id: 'hold_local',
        kind: 'holdings',
        title: '核验在架与书库',
        args: `并行查询 ${toFetch.length} 本书实时书库与可借册数`,
        result: `${localAvail}/${toFetch.length} 本在架可借`,
        status: 'done',
        ms: Date.now() - holdT0,
      });
      if (aborted) return { canceled: true };

      emit({ type: 'stage', stage: 'compose', label: '整理推荐书单…' });
      let result = null;

      if (tryLegacyLlm) {
        try {
          result = await this._synthesizeWithLlm({
            cfg,
            messages: p.messages || [],
            analysis,
            candidatePool: toFetch.concat(rankedPool.slice(8, 16)),
            defaultPicks: topPicks,
            signal,
            emit,
          });
        } catch (llmErr) {
          if (aborted) return { canceled: true };
          log.warn('AI legacy LLM fallback to semantic_opac:', llmErr.message);
        }
      }

      if (!result) {
        const reply = this._buildBuiltinCommentary(topPicks, analysis);
        emit({ type: 'delta', delta: reply, text: reply });
        result = {
          reply,
          chosen: topPicks.map((item, idx) => ({
            item,
            reason: this._buildBookReason(item, idx, analysis),
          })),
          followUps: this._buildFollowUps(topPicks, analysis),
          engineUsed: 'semantic_opac',
        };
      }

      // Ensure every chosen book has holdings fetched
      await Promise.allSettled(
        result.chosen.map(async (c) => {
          if (c.item.holdings === undefined) {
            c.item.holdings = await this.opac.holdings(c.item.book);
            this._rememberBook(c.item);
          }
        })
      );

      const books = result.chosen.map((c, idx) => {
        const { book, meta, holdings } = c.item;
        return Object.assign({}, book, {
          _ai: {
            rank: idx + 1,
            reason: c.reason,
            pages: meta.pages,
            pubYear: meta.pubYear,
            availCount: meta.availCount,
            validTotal: meta.validTotal,
            onsiteCount: meta.onsiteCount,
            isSerial: meta.isSerial,
            docTypeLabel: meta.docTypeLabel,
            isForeign: meta.isForeign,
            nationality: meta.nationality,
            subjects: meta.subjects.slice(0, 4),
          },
          _holdings: Array.isArray(holdings) ? holdings : null,
        });
      });

      const primaryDom = analysis.domainMatches[0] ? analysis.domainMatches[0].domain : null;
      const intentLabel =
        analysis.wantsSimilar && (analysis.quotedTitles[0] || analysis.resolvedAnchor)
          ? `相似延伸 · 《${analysis.quotedTitles[0] || (analysis.resolvedAnchor && analysis.resolvedAnchor.displayTitle)}》`
          : primaryDom
          ? primaryDom.label
          : analysis.topicTerms.length
          ? `主题检索 · ${analysis.topicTerms.slice(0, 2).join(' / ')}`
          : '精选馆藏荐读';

      return {
        requestId,
        reply: result.reply,
        books,
        followUps: result.followUps,
        candidateCount: rankedPool.length,
        engineUsed: result.engineUsed,
        intentLabel,
        trace: traceSteps,
      };
    } finally {
      this.activeJobs.delete(requestId);
    }
  }
}

module.exports = {
  AiLibrarian,
  analyzeConversation,
  enrichBookMeta,
  extractCoreTopicTerms,
  scoreDomainsForText,
  safeVisiblePrefix,
  isGenericRefreshFollowUp,
  normalizeFollowUps,
  FOLLOW_UP_PROMPT_LINES,
  LLM_TOOLS,
  WEB_SEARCH_TOOL,
};
