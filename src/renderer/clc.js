/* Complete Chinese Library Classification (中图法) tree & helpers for wide-screen catalog. */
(function () {
  'use strict';

  // Muted, academic spine accent palette (no neon/AI gradients).
  const SPINE_COLORS = {
    A: '#8B3A3A',
    B: '#5B4E77',
    C: '#4C6478',
    D: '#7A423A',
    E: '#55624D',
    F: '#8C6239',
    G: '#2D6A73',
    H: '#3F6589',
    I: '#1D4E7A',
    J: '#8A5068',
    K: '#7D5432',
    N: '#3D6B59',
    O: '#215B78',
    P: '#35607A',
    Q: '#3A7049',
    R: '#8A484F',
    S: '#5A733E',
    T: '#395572',
    U: '#4B6378',
    V: '#335982',
    X: '#3B6F63',
    Z: '#626C78',
  };

  // Authentic hierarchical CLC tree tailored to a Chinese high-school library.
  const TREE = [
    {
      code: 'I',
      name: '文学',
      children: [
        {
          code: 'I2',
          name: '中国文学',
          children: [
            { code: 'I24', name: '中国小说', children: [{ code: 'I242', name: '古代小说' }, { code: 'I247', name: '现当代小说' }] },
            { code: 'I26', name: '中国散文' },
            { code: 'I22', name: '中国诗歌' },
            { code: 'I21', name: '作品集' },
            { code: 'I207', name: '文学评论与研究' },
          ],
        },
        { code: 'I1', name: '世界文学' },
        { code: 'I3', name: '亚洲文学' },
        { code: 'I5', name: '欧洲文学' },
        { code: 'I7', name: '美洲文学' },
      ],
    },
    {
      code: 'G',
      name: '文化教育体育',
      children: [
        { code: 'G63', name: '中学教学参考' },
        { code: 'G4', name: '教育理论' },
        { code: 'G2', name: '信息与阅读' },
        { code: 'G8', name: '体育运动' },
      ],
    },
    {
      code: 'K',
      name: '历史与地理',
      children: [
        {
          code: 'K2',
          name: '中国历史',
          children: [
            { code: 'K22', name: '古代史' },
            { code: 'K25', name: '近现代史' },
          ],
        },
        { code: 'K1', name: '世界历史' },
        { code: 'K81', name: '人物传记' },
        { code: 'K87', name: '考古与文物' },
        { code: 'K9', name: '地理与游记' },
      ],
    },
    {
      code: 'O',
      name: '数理科学和化学',
      children: [
        { code: 'O1', name: '数学' },
        { code: 'O3', name: '力学' },
        { code: 'O4', name: '物理学' },
        { code: 'O6', name: '化学' },
      ],
    },
    {
      code: 'T',
      name: '工业技术',
      children: [
        {
          code: 'TP',
          name: '计算机与信息技术',
          children: [
            { code: 'TP18', name: '人工智能' },
            { code: 'TP31', name: '程序设计' },
          ],
        },
        { code: 'TN', name: '电子与通信' },
      ],
    },
    {
      code: 'B',
      name: '哲学与宗教',
      children: [
        { code: 'B2', name: '中国哲学' },
        { code: 'B5', name: '西方哲学' },
        { code: 'B82', name: '伦理学' },
        { code: 'B84', name: '心理学' },
      ],
    },
    {
      code: 'N',
      name: '自然科学总论',
      children: [{ code: 'N49', name: '科普读物' }],
    },
    {
      code: 'J',
      name: '艺术',
      children: [
        { code: 'J2', name: '绘画' },
        { code: 'J4', name: '摄影' },
        { code: 'J6', name: '音乐' },
        { code: 'J9', name: '电影与戏剧' },
      ],
    },
    {
      code: 'H',
      name: '语言与文字',
      children: [
        { code: 'H1', name: '汉语' },
        { code: 'H31', name: '英语' },
        { code: 'H36', name: '日语' },
      ],
    },
    {
      code: 'D',
      name: '政治与法律',
      children: [
        { code: 'D2', name: '中国共产党' },
        { code: 'D6', name: '中国政治' },
        { code: 'D8', name: '国际政治' },
        { code: 'D9', name: '法律' },
      ],
    },
    { code: 'Z', name: '综合性图书', children: [{ code: 'Z6', name: '辞典与百科' }] },
    { code: 'R', name: '医药与卫生' },
    { code: 'Q', name: '生物科学' },
    {
      code: 'F',
      name: '经济',
      children: [
        { code: 'F0', name: '经济学' },
        { code: 'F2', name: '管理与商业' },
        { code: 'F8', name: '金融' },
      ],
    },
    { code: 'P', name: '天文学与地球科学', children: [{ code: 'P1', name: '天文学' }, { code: 'P5', name: '地质学' }] },
    { code: 'C', name: '社会科学总论', children: [{ code: 'C91', name: '社会学' }, { code: 'C93', name: '管理学' }] },
    { code: 'E', name: '军事' },
    { code: 'A', name: '马列毛邓' },
    { code: 'S', name: '农业科学' },
    { code: 'V', name: '航空航天' },
    { code: 'X', name: '环境科学' },
    { code: 'U', name: '交通运输' },
  ];

  // Build flat map for instant lookup & breadcrumb path construction.
  const NODE_MAP = new Map();
  const PATH_MAP = new Map();
  function walk(nodes, chain) {
    for (const n of nodes) {
      const next = chain.concat([{ code: n.code, name: n.name }]);
      NODE_MAP.set(n.code, n);
      PATH_MAP.set(n.code, next);
      if (n.children) walk(n.children, next);
    }
  }
  walk(TREE, []);

  const LANG_MAP = {
    chi: '中文',
    eng: '英文',
    jpn: '日文',
    fre: '法文',
    ger: '德文',
    rus: '俄文',
    tib: '藏文',
    kor: '韩文',
    spa: '西班牙文',
  };

  const KNOWN_LOCATIONS = [
    '高中综合书库',
    '高中综合书库（初）',
    '初中学生库',
    '三楼阁楼',
    '高中密集架1',
    '万有文库',
    '高中现刊库',
    '高中期刊库',
    '初中现刊库',
    '初中过刊库',
  ];

  function className(callNumber, primaryClass) {
    const raw = String(callNumber || primaryClass || '').trim().toUpperCase();
    if (!raw) return '';
    for (const len of [4, 3, 2, 1]) {
      const sub = raw.slice(0, len);
      if (NODE_MAP.has(sub)) return NODE_MAP.get(sub).name;
    }
    return '';
  }

  function rootClassName(callNumber, primaryClass) {
    const raw = String(callNumber || primaryClass || '').trim().toUpperCase();
    if (!raw) return '';
    if (/^TP/.test(raw)) return '计算机';
    const n = NODE_MAP.get(raw[0]);
    return n ? n.name : '';
  }

  function spineColor(callNumber, primaryClass) {
    const raw = String(callNumber || primaryClass || '').trim().toUpperCase();
    if (!raw) return '#626C78';
    return SPINE_COLORS[raw[0]] || '#626C78';
  }

  function pathForCode(code) {
    if (!code) return [];
    const up = String(code).trim().toUpperCase();
    if (PATH_MAP.has(up)) return PATH_MAP.get(up);
    for (const len of [4, 3, 2, 1]) {
      const sub = up.slice(0, len);
      if (PATH_MAP.has(sub)) return PATH_MAP.get(sub);
    }
    return [{ code: up, name: up }];
  }

  function splitCallNumber(callNumber) {
    const raw = String(callNumber || '').trim();
    if (!raw) return { classPart: '', cutterPart: '' };
    const idx = raw.indexOf('/');
    if (idx < 0) return { classPart: raw, cutterPart: '' };
    return { classPart: raw.slice(0, idx), cutterPart: raw.slice(idx + 1) };
  }

  function shelfPrefix(callNumber) {
    const s = splitCallNumber(callNumber).classPart;
    if (!s || s.length < 2) return s;
    return s.length > 8 ? s.slice(0, 8) : s;
  }

  function langName(code) {
    const k = String(code || '').trim().toLowerCase();
    return LANG_MAP[k] || (k ? k.toUpperCase() : '');
  }

  window.LibriCLC = {
    TREE,
    KNOWN_LOCATIONS,
    className,
    rootClassName,
    spineColor,
    pathForCode,
    splitCallNumber,
    shelfPrefix,
    langName,
  };
})();
