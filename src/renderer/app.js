(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const api = window.api;
  const CLC = window.LibriCLC;

  const BUILTIN_SLIDES = [
    'assets/slides/slide-1.jpg',
    'assets/slides/slide-2.jpg',
    'assets/slides/slide-3.jpg',
  ];
  const SCOPES = {
    all: {
      label: '全部',
      placeholder: '输入书名、作者、出版社、索书号或 ISBN，支持空格多词（如：刘慈欣 三体）',
      mode: 'py',
    },
    title: { label: '书名', placeholder: '输入书名关键词（支持空格多词）', mode: 'py' },
    authors: { label: '作者', placeholder: '输入作者或译者姓名', mode: 'py' },
    standardNumber: { label: 'ISBN', placeholder: '输入 ISBN / ISSN 编号', mode: 'num' },
    classNumber: { label: '索书号', placeholder: '输入分类号或索书号（如 I247.5）', mode: 'en' },
    publisher: { label: '出版社', placeholder: '输入出版社名称', mode: 'py' },
    seriesTitle: { label: '丛书', placeholder: '输入丛书系列名', mode: 'py' },
  };
  const YEAR_RANGES = [
    { id: '1y', label: '近1年', begin: String(new Date().getFullYear() - 1), end: '' },
    { id: '3y', label: '近3年', begin: String(new Date().getFullYear() - 3), end: '' },
    { id: '5y', label: '近5年', begin: String(new Date().getFullYear() - 5), end: '' },
    { id: '10y', label: '近10年', begin: String(new Date().getFullYear() - 10), end: '' },
    { id: '2010s', label: '2010年代', begin: '2010', end: '2019' },
    { id: 'old', label: '2010年前', begin: '', end: '2009' },
  ];
  const TYPES = { '': '文献', 1: '图书', 2: '期刊' };
  const PAGE_SIZE = 20;
  const IDLE_WARN_SECONDS = 10;
  const HOLDINGS_TTL_MS = 2 * 60 * 1000;
  const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
  const MOD_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'NumLock', 'ScrollLock', 'Process', 'OS']);

  const state = {
    cfg: {},
    scope: 'all', // 'all' | 'title' | 'authors' | 'standardNumber' | 'classNumber' | 'publisher' | 'seriesTitle'
    docType: '1', // '' | '1' | '2'
    sortMode: 'recommend', // 'recommend' | 'relevance' | 'available' | 'year_desc' | 'year_asc'
    view: 'list', // 'list' | 'table'
    detailTab: 'holdings', // 'holdings' | 'info'
    text: '',
    caret: 0,
    // Primary filters (mutually exclusive: 'latest' vs search 'kw')
    latest: false,
    kw: '',
    kwScope: 'all',
    parsed: null,
    // Secondary filters (combinable with primary and with each other)
    classCode: '',
    yearRange: '',
    yearBegin: '',
    yearEnd: '',
    yearDraftBegin: '',
    yearDraftEnd: '',
    yearInputFocus: null, // null | 'begin' | 'end'
    publisherFilter: '',
    authorFilter: '',
    // Client-side secondary filters (on loaded page)
    filterLoc: '',
    filterLang: '',
    filterAvail: false,
    // Results & pagination
    mode: 'home', // 'home' | 'latest' | 'results'
    page: 1,
    pageTotal: 1,
    total: 0,
    seq: 0,
    items: [],
    selectedId: null,
    // Tree state
    expandedNodes: new Set(['I']),
    // Session history
    history: [],
    // Suggestions dropdown
    suggestOpen: false,
    suggestItems: [],
    suggestIndex: -1,
    suggestSeq: 0,
    scopeOpen: false,
    // Holdings cache
    holdings: new Map(), // biblioId -> { groups, at }
    yearFilter: new Map(), // biblioId|location -> year number
    homeReady: false,
    // Attract / idle
    attract: true,
    lastActive: Date.now(),
    slideIndex: 0,
    guide: new Map(),
    kbOpen: false,
    aiMode: false,
    aiBook: null,
    detailWidthPx: null,
    sidebarWidthPx: null,
  };

  let ime = null;
  let kb = null;
  let suggestTimer = null;
  let detailCloseTimer = null;
  let detailOpenTimer = null;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // Safely render text with <mark class="hl"> highlights for matched search terms.
  function appendHighlighted(parent, text, terms) {
    const raw = String(text == null ? '' : text);
    if (!raw) return;
    const list = (terms || []).filter((t) => t && t.length >= 1);
    if (!list.length) {
      parent.append(document.createTextNode(raw));
      return;
    }
    const sorted = [...new Set(list)].sort((a, b) => b.length - a.length).slice(0, 10);
    const re = new RegExp(`(${sorted.map(escapeRegex).join('|')})`, 'gi');
    let last = 0;
    let m;
    while ((m = re.exec(raw)) !== null) {
      if (m.index > last) parent.append(document.createTextNode(raw.slice(last, m.index)));
      const mark = document.createElement('mark');
      mark.className = 'hl';
      mark.textContent = m[0];
      parent.append(mark);
      last = m.index + m[0].length;
      if (m[0].length === 0) break;
    }
    if (last < raw.length) parent.append(document.createTextNode(raw.slice(last)));
  }

  function activeHighlightTerms() {
    if (!state.kw || !state.parsed) return [];
    return state.parsed.highlightTerms || [];
  }

  // ---------- startup ----------
  async function init() {
    const r = await api.getConfig();
    ime = new PinyinIME(window.PINYIN_DICT);
    window.PINYIN_DICT = null;
    kb = new Keyboard($('kb'), {
      ime,
      modes: ['py', 't9', 'hw', 'en', 'num'],
      dock: 'center',
      allowDock: true,
      submitLabel: '检索',
      onHide: () => setKeyboard(false),
    });
    kb.setTarget(searchTarget);
    window.LibriAdmin.init({
      ime,
      onSaved: applyConfig,
      onPreviewAttract: () => {
        window.LibriAdmin.close();
        showAttract();
      },
      onClearCache: () => {
        state.holdings.clear();
        state.homeReady = false;
        loadHome();
      },
    });
    applyConfig(r.ok ? r.data : {});
    if (window.LibriAI) {
      await window.LibriAI.init({
        getKb: () => kb,
        isKbOpen: () => state.kbOpen,
        setKeyboard: (open) => setKeyboard(open),
        onModeChange: (isAi, hasChat) => handleAiModeChange(isAi, hasChat),
        onLayoutChange: (hasChat) => syncAiWorkspaceColumns(hasChat),
        selectAiBook: (book, holdings) => {
          if (Array.isArray(holdings) || holdings === null) {
            state.holdings.set(book.biblioId, { groups: holdings, at: Date.now() });
          }
          state.aiBook = book;
          if (state.aiMode) {
            syncDetailPane();
            renderDetail(book, true);
          }
        },
        clearAiBook: () => {
          state.aiBook = null;
          if (state.aiMode) syncDetailPane();
        },
      });
    }
    renderClcTree();
    renderYearFacets();
    syncFilterState();
    renderHistory();
    setKeyboard(false);
    bind();
    updateClock();
    setInterval(idleTick, 1000);
    renderInput();
    showAttract();
    setTimeout(() => Keyboard.matcher(), 1500);
  }

  function applyBrandIcon(customIcon) {
    const pairs = [
      [$('brandSvg'), $('brandImg')],
      [$('attractBrandSvg'), $('attractBrandImg')],
    ];
    const url = customIcon ? `slide://icon/${encodeURIComponent(customIcon)}` : '';
    for (const [svg, img] of pairs) {
      if (!svg || !img) continue;
      if (url) {
        img.onerror = () => {
          img.classList.add('hidden');
          svg.classList.remove('hidden');
        };
        img.src = url;
        img.classList.remove('hidden');
        svg.classList.add('hidden');
      } else {
        img.onerror = null;
        img.removeAttribute('src');
        img.classList.add('hidden');
        svg.classList.remove('hidden');
      }
    }
  }

  function applyConfig(cfg) {
    state.cfg = cfg;
    const libName = cfg.libraryName || '福建师范大学附属中学图书馆';
    $('libName').textContent = libName;
    $('brand').title = libName;
    $('attractBrand').textContent = libName;
    $('attractMotto').textContent = cfg.libraryMotto || '';
    $('attractMotto').classList.toggle('hidden', !cfg.libraryMotto);
    $('attractTitle').textContent = cfg.slideTitle || '馆藏检索';
    $('attractSub').textContent = cfg.slideSubtitle || '';
    $('attractClock').classList.toggle('hidden', cfg.clockOnAttract === false);
    applyBrandIcon(cfg.customIcon || '');
    state.guide = new Map();
    for (const line of String(cfg.locationGuide || '').split(/\r?\n/)) {
      const m = line.split(/[=＝]/);
      if (m.length >= 2 && m[0].trim()) state.guide.set(m[0].trim(), m.slice(1).join('=').trim());
    }
    buildSlides();
    if (window.LibriAI) window.LibriAI.refreshMeta();
  }

  function clampDetailWidth(px) {
    const ws = $('workspace');
    const wsW = ws ? ws.getBoundingClientRect().width : window.innerWidth;
    if (!wsW) return px;
    const minW = Math.min(340, Math.round(wsW * 0.26));
    const sideW = state.aiMode ? 0 : $('catalogSidebar').getBoundingClientRect().width;
    const minMain = state.aiMode ? Math.min(440, Math.round(wsW * 0.34)) : Math.min(400, Math.round(wsW * 0.28));
    const maxW = Math.max(minW, Math.min(Math.round(wsW * 0.68), Math.round(wsW - sideW - minMain)));
    return Math.max(minW, Math.min(maxW, Math.round(px)));
  }

  function clampSidebarWidth(px) {
    const ws = $('workspace');
    const wsW = ws ? ws.getBoundingClientRect().width : window.innerWidth;
    if (!wsW) return px;
    const minW = 200;
    const detailW = hasActiveDetailBook() ? resolveDetailWidthPx() : 0;
    const maxW = Math.max(minW, Math.min(440, Math.round(wsW * 0.34), Math.round(wsW - detailW - 380)));
    return Math.max(minW, Math.min(maxW, Math.round(px)));
  }

  function resolveDetailWidthPx() {
    const ws = $('workspace');
    const wsW = ws ? ws.getBoundingClientRect().width : window.innerWidth;
    const raw = state.detailWidthPx != null ? state.detailWidthPx : Math.round(wsW * (state.aiMode ? 0.42 : 0.4));
    return clampDetailWidth(raw);
  }

  function applyPanelWidths() {
    const ws = $('workspace');
    if (!ws) return;
    if (state.detailWidthPx != null) {
      state.detailWidthPx = clampDetailWidth(state.detailWidthPx);
      ws.style.setProperty('--detail-w', `${state.detailWidthPx}px`);
    } else {
      ws.style.removeProperty('--detail-w');
    }
    if (state.sidebarWidthPx != null) {
      state.sidebarWidthPx = clampSidebarWidth(state.sidebarWidthPx);
      ws.style.setProperty('--sidebar-w', `${state.sidebarWidthPx}px`);
    } else {
      ws.style.removeProperty('--sidebar-w');
    }
  }

  function hasActiveDetailBook() {
    if (state.aiMode) return !!state.aiBook;
    return state.selectedId != null && state.items.some((b) => b.biblioId === state.selectedId);
  }

  function syncDetailPane(immediate) {
    const show = hasActiveDetailBook();
    const ws = $('workspace');
    const pane = $('detailPane');
    const resizer = $('detailResizer');
    const wasClosed = pane.classList.contains('is-closed');

    clearTimeout(detailCloseTimer);
    clearTimeout(detailOpenTimer);

    if (immediate) ws.classList.add('no-anim');

    if (show) {
      applyPanelWidths();
      const targetW = resolveDetailWidthPx();
      pane.style.setProperty('--detail-lock-w', `${targetW}px`);
      if (wasClosed && !immediate) {
        pane.classList.add('is-opening');
        detailOpenTimer = setTimeout(() => {
          pane.classList.remove('is-opening');
        }, 260);
      } else {
        pane.classList.remove('is-opening');
      }
      pane.classList.remove('is-closed');
      pane.setAttribute('aria-hidden', 'false');
      if (resizer) resizer.classList.remove('is-closed');
      ws.classList.remove('no-detail');
    } else {
      pane.classList.remove('is-opening');
      if (!wasClosed && !immediate) {
        const curW = pane.getBoundingClientRect().width;
        if (curW > 60) pane.style.setProperty('--detail-lock-w', `${Math.round(curW)}px`);
      }
      pane.classList.add('is-closed');
      pane.setAttribute('aria-hidden', 'true');
      if (resizer) resizer.classList.add('is-closed');
      ws.classList.add('no-detail');

      if (immediate) {
        $('detailBody').innerHTML = '';
      } else if (!wasClosed) {
        detailCloseTimer = setTimeout(() => {
          if (!hasActiveDetailBook()) $('detailBody').innerHTML = '';
        }, 260);
      } else {
        $('detailBody').innerHTML = '';
      }
    }

    if (immediate) {
      void ws.offsetWidth;
      ws.classList.remove('no-anim');
    }
  }

  function closeDetail() {
    if (state.aiMode) {
      state.aiBook = null;
      if (window.LibriAI && window.LibriAI.clearSelection) {
        window.LibriAI.clearSelection();
      }
    } else {
      state.selectedId = null;
      document.querySelectorAll('#resultList .row.selected, #resultTbody tr.selected').forEach((n) => n.classList.remove('selected'));
    }
    syncDetailPane();
  }

  function syncAiWorkspaceColumns(hasChat) {
    if (!state.aiMode) return;
    $('workspace').classList.toggle('ai-empty', !hasChat);
    syncDetailPane();
  }

  function handleAiModeChange(isAi, hasChat) {
    state.aiMode = !!isAi;
    setScopeMenu(false);
    closeSuggest();
    clearNudge();
    const aiComp = $('aiComposer');
    if (aiComp) {
      clearTimeout(aiComp._nudgeTimer);
      aiComp._nudgeTimer = null;
      if (aiComp._nudgeEnd) {
        aiComp.removeEventListener('animationend', aiComp._nudgeEnd);
        aiComp._nudgeEnd = null;
      }
      aiComp.classList.remove('nudge');
    }
    $('searchStrip').classList.toggle('hidden', state.aiMode);
    $('catalogSidebar').classList.toggle('hidden', state.aiMode);
    if ($('sidebarResizer')) $('sidebarResizer').classList.toggle('hidden', state.aiMode);
    $('catalogMain').classList.toggle('hidden', state.aiMode);
    $('aiStudio').classList.toggle('hidden', !state.aiMode);
    $('workspace').classList.toggle('ai-mode', state.aiMode);
    $('workspace').classList.toggle('ai-empty', state.aiMode && !hasChat);
    $('types').classList.toggle('hidden', state.aiMode);
    $('homeBtn').classList.toggle('hidden', state.aiMode);
    $('modeCatalogBtn').classList.toggle('active', !state.aiMode);
    $('modeCatalogBtn').setAttribute('aria-selected', String(!state.aiMode));
    $('aiToggleBtn').classList.toggle('active', state.aiMode);
    $('aiToggleBtn').setAttribute('aria-selected', String(state.aiMode));

    if (kb) {
      blurYearInput(false);
      kb.reset();
      kb.setMode(state.aiMode ? 'py' : (SCOPES[state.scope] || SCOPES.all).mode);
      kb.setTarget(state.aiMode && window.LibriAI ? window.LibriAI.inputTarget : searchTarget);
      kb.setSubmitLabel(state.aiMode ? '推荐' : '检索');
    }
    if (window.LibriAI) window.LibriAI.syncKeyboard(state.kbOpen);

    if (state.aiMode) {
      syncDetailPane(true);
      if (state.aiBook) renderDetail(state.aiBook, false);
    } else {
      renderInput();
      const book = state.items.find((b) => b.biblioId === state.selectedId);
      syncDetailPane(true);
      if (book) renderDetail(book, false);
    }
  }

  function bindResizers() {
    const ws = $('workspace');
    const detailResizer = $('detailResizer');
    const sidebarResizer = $('sidebarResizer');

    function wireHandle(handle, getStart, onMove, onReset) {
      if (!handle) return;
      let drag = null;
      const stop = () => {
        if (!drag) return;
        drag = null;
        void ws.offsetWidth;
        ws.classList.remove('resizing');
        handle.classList.remove('dragging');
      };
      handle.addEventListener('pointerdown', (e) => {
        const startW = getStart();
        if (startW == null) return;
        e.preventDefault();
        drag = { id: e.pointerId, startX: e.clientX, startW };
        try {
          handle.setPointerCapture(e.pointerId);
        } catch (_) {}
        $('detailPane').classList.remove('is-opening');
        ws.classList.add('resizing');
        handle.classList.add('dragging');
      });
      window.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        onMove(drag.startW, e.clientX - drag.startX);
      });
      window.addEventListener('pointerup', (e) => {
        if (drag && e.pointerId === drag.id) stop();
      });
      window.addEventListener('pointercancel', stop);
      window.addEventListener('blur', stop);
      handle.addEventListener('dblclick', () => onReset());
    }

    wireHandle(
      detailResizer,
      () => (hasActiveDetailBook() ? $('detailPane').getBoundingClientRect().width : null),
      (startW, dx) => {
        const nextW = clampDetailWidth(startW - dx);
        state.detailWidthPx = nextW;
        ws.style.setProperty('--detail-w', `${nextW}px`);
      },
      () => {
        state.detailWidthPx = null;
        applyPanelWidths();
      }
    );

    wireHandle(
      sidebarResizer,
      () => (state.aiMode ? null : $('catalogSidebar').getBoundingClientRect().width),
      (startW, dx) => {
        const nextW = clampSidebarWidth(startW + dx);
        state.sidebarWidthPx = nextW;
        ws.style.setProperty('--sidebar-w', `${nextW}px`);
      },
      () => {
        state.sidebarWidthPx = null;
        applyPanelWidths();
      }
    );

    window.addEventListener('resize', () => applyPanelWidths());
  }

  // ---------- scope selector ----------
  function setScopeMenu(open) {
    state.scopeOpen = !!open;
    $('scopeMenu').classList.toggle('hidden', !state.scopeOpen);
    $('scopeBtn').classList.toggle('open', state.scopeOpen);
    $('scopeBtn').setAttribute('aria-expanded', String(state.scopeOpen));
    if (state.scopeOpen) closeSuggest();
  }

  function setScope(scope, openKb) {
    if (!SCOPES[scope]) return;
    const changed = state.scope !== scope;
    state.scope = scope;
    setScopeMenu(false);
    syncFilterState();
    if (kb) kb.setMode(SCOPES[scope].mode);
    if (openKb) setKeyboard(true);
    renderInput();
    if (changed && state.kw) {
      state.kwScope = scope;
      executeQuery(1);
    }
  }

  // ---------- Baidu-style live suggestion dropdown ----------
  function scheduleSuggest() {
    clearTimeout(suggestTimer);
    suggestTimer = setTimeout(() => {
      if (state.suggestOpen || state.kbOpen) refreshSuggest();
    }, 55);
  }

  function suggestQueryText() {
    const composeTop = kb && kb.composing() && kb.cands && kb.cands[0] ? kb.cands[0].word : '';
    const parts = Keyboard.caret.split(state.text, state.caret);
    return (parts.before + composeTop + parts.after).trim();
  }

  async function refreshSuggest() {
    const seq = ++state.suggestSeq;
    const q = suggestQueryText();
    const r = await api.suggest(q, state.history);
    if (seq !== state.suggestSeq || !r.ok) return;
    state.suggestItems = r.data || [];
    state.suggestIndex = -1;
    renderSuggest();
  }

  function openSuggest() {
    setScopeMenu(false);
    state.suggestOpen = true;
    $('searchInput').setAttribute('aria-expanded', 'true');
    $('bar').classList.add('focused');
    refreshSuggest();
  }

  function closeSuggest() {
    state.suggestOpen = false;
    state.suggestIndex = -1;
    $('suggestMenu').classList.add('hidden');
    $('searchInput').setAttribute('aria-expanded', 'false');
    if (!state.kbOpen) $('bar').classList.remove('focused');
  }

  function applySuggestion(item) {
    if (!item) return;
    if (kb) kb.reset();
    setSearchText(item.text);
    if (item.scope && SCOPES[item.scope]) state.scope = item.scope;
    else if (state.scope !== 'all') state.scope = 'all';
    closeSuggest();
    renderInput();
    syncFilterState();
    submitSearch();
  }

  function renderSuggest() {
    const menu = $('suggestMenu');
    if (!state.suggestOpen) {
      menu.classList.add('hidden');
      return;
    }
    const items = state.suggestItems;
    if (!items.length) {
      menu.classList.add('hidden');
      return;
    }
    menu.innerHTML = '';
    const q = suggestQueryText();

    if (!q) {
      const recent = items.filter((x) => x.kind === '最近');
      const hot = items.filter((x) => x.kind !== '最近');
      if (recent.length) {
        menu.append(el('div', 'suggest-head', '最近搜索'));
        const grid = el('div', 'suggest-hot-grid');
        for (const it of recent) {
          const b = el('button', 'suggest-hot');
          b.type = 'button';
          b.append(el('span', null, it.text));
          b.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            applySuggestion(it);
          });
          grid.append(b);
        }
        menu.append(grid);
      }
      if (hot.length) {
        menu.append(el('div', 'suggest-head', '热门检索'));
        const grid = el('div', 'suggest-hot-grid');
        for (const it of hot) {
          const b = el('button', 'suggest-hot');
          b.type = 'button';
          b.append(el('span', null, it.text), el('em', null, it.kind));
          b.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            applySuggestion(it);
          });
          grid.append(b);
        }
        menu.append(grid);
      }
      menu.classList.remove('hidden');
      return;
    }

    const terms = q.split(/\s+/).filter(Boolean);
    items.forEach((it, idx) => {
      const b = el('button', 'suggest-item' + (idx === state.suggestIndex ? ' active' : ''));
      b.type = 'button';
      b.setAttribute('role', 'option');
      b.setAttribute('aria-selected', String(idx === state.suggestIndex));
      const ico = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      ico.setAttribute('viewBox', '0 0 24 24');
      ico.setAttribute('class', 'suggest-ico');
      ico.setAttribute('aria-hidden', 'true');
      ico.innerHTML =
        it.kind === '最近'
          ? '<circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2"/><polyline points="12 8 12 12 15 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>'
          : '<circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" stroke-width="2"/><line x1="15.5" y1="15.5" x2="20" y2="20" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>';
      const txt = el('span', 'suggest-text');
      appendHighlighted(txt, it.text, terms);
      b.append(ico, txt, el('span', 'suggest-tag', it.kind));
      b.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        applySuggestion(it);
      });
      menu.append(b);
    });

    // Only offer AI bridge in search dropdown when query looks like a reading request/sentence
    const looksLikeQuestion = q.length >= 5 || /推荐|想看|想读|类似|适合|有什么|好书|好看|什么书/.test(q);
    if (looksLikeQuestion && window.LibriAI && window.LibriAI.isEnabled()) {
      const aiRow = el('button', 'suggest-ai-bridge');
      aiRow.type = 'button';
      const spark = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      spark.setAttribute('viewBox', '0 0 24 24');
      spark.setAttribute('class', 'suggest-ai-ico');
      spark.setAttribute('aria-hidden', 'true');
      spark.innerHTML = '<path d="M12 2.5l2.1 6.1 6.1 2.1-6.1 2.1-2.1 6.1-2.1-6.1-6.1-2.1 6.1-2.1z" fill="currentColor"/>';
      const label = el('span', 'suggest-ai-text');
      label.append(document.createTextNode('用 AI 推荐「'), el('b', null, q.slice(0, 26)), document.createTextNode('」相关馆藏'));
      aiRow.append(spark, label, el('span', 'suggest-ai-go', 'AI 荐书 →'));
      aiRow.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        if (kb) kb.reset();
        closeSuggest();
        setKeyboard(false);
        window.LibriAI.open(q);
      });
      menu.append(aiRow);
    }

    menu.classList.remove('hidden');
  }

  // ---------- left sidebar: persistent animated CLC Tree View ----------
  const clcDom = {
    built: false,
    rootRow: null,
    rootBtn: null,
    nodes: new Map(),
  };

  function initClcTree() {
    if (clcDom.built) return;
    const box = $('clcTree');
    box.innerHTML = '';

    const rootRow = el('div', 'tree-row');
    const rootTog = el('span', 'tree-toggle empty', '');
    const rootBtn = el('button', 'tree-btn');
    rootBtn.type = 'button';
    rootBtn.append(el('span', 'tree-code', 'ALL'), el('span', 'tree-name', '全部馆藏'));
    rootBtn.addEventListener('click', () => selectClass(''));
    rootRow.append(rootTog, rootBtn);
    box.append(rootRow);
    clcDom.rootRow = rootRow;
    clcDom.rootBtn = rootBtn;

    for (const node of CLC.TREE) box.append(buildTreeNode(node));
    clcDom.built = true;
  }

  function renderClcTree() {
    initClcTree();
    const isRoot = !state.classCode;
    clcDom.rootRow.classList.toggle('active', isRoot);
    if (isRoot) clcDom.rootBtn.setAttribute('aria-current', 'true');
    else clcDom.rootBtn.removeAttribute('aria-current');

    for (const [code, entry] of clcDom.nodes) {
      const expanded = entry.hasKids && state.expandedNodes.has(code);
      const active = state.classCode === code;
      entry.row.classList.toggle('active', active);
      if (active) entry.btn.setAttribute('aria-current', 'true');
      else entry.btn.removeAttribute('aria-current');

      if (entry.hasKids) {
        entry.wrap.classList.toggle('expanded', expanded);
        entry.tog.setAttribute('aria-expanded', String(expanded));
        entry.tog.setAttribute('aria-label', `${expanded ? '收起' : '展开'}${entry.name}子分类`);
      }
    }
  }

  function buildTreeNode(node) {
    const hasKids = !!(node.children && node.children.length > 0);
    const wrap = el('div', 'tree-node');
    const row = el('div', 'tree-row');
    const tog = el('button', 'tree-toggle' + (hasKids ? '' : ' empty'));
    tog.type = 'button';
    if (hasKids) {
      tog.append(el('span', 'tree-toggle-ico', '▸'));
      tog.addEventListener('click', (e) => {
        e.stopPropagation();
        if (state.expandedNodes.has(node.code)) state.expandedNodes.delete(node.code);
        else state.expandedNodes.add(node.code);
        renderClcTree();
      });
    }
    const btn = el('button', 'tree-btn');
    btn.type = 'button';
    btn.append(el('span', 'tree-code', node.code), el('span', 'tree-name', node.name));
    btn.addEventListener('click', () => {
      if (hasKids) state.expandedNodes.add(node.code);
      selectClass(node.code);
    });
    row.append(tog, btn);
    wrap.append(row);

    if (hasKids) {
      const kids = el('div', 'tree-children');
      const inner = el('div', 'tree-children-inner');
      for (const ch of node.children) inner.append(buildTreeNode(ch));
      kids.append(inner);
      wrap.append(kids);
    }

    clcDom.nodes.set(node.code, { wrap, row, tog, btn, hasKids, name: node.name });
    return wrap;
  }

  function selectClass(code) {
    if (state.aiMode && window.LibriAI) window.LibriAI.close();
    state.classCode = code;
    if (code) {
      for (const p of CLC.pathForCode(code)) state.expandedNodes.add(p.code);
    }
    state.filterLoc = '';
    state.filterLang = '';
    state.page = 1;
    renderClcTree();
    executeQuery(1, !!code);
  }

  function formatActiveYearLabel() {
    if (state.yearRange) {
      const yr = YEAR_RANGES.find((y) => y.id === state.yearRange);
      return yr ? yr.label : '';
    }
    if (state.yearBegin && state.yearEnd) {
      return state.yearBegin === state.yearEnd ? `${state.yearBegin}年` : `${state.yearBegin}–${state.yearEnd}`;
    }
    if (state.yearBegin) return `${state.yearBegin}起`;
    if (state.yearEnd) return `${state.yearEnd}前`;
    return '';
  }

  function syncYearCustomUI() {
    const bEl = $('yearBeginInput');
    const eEl = $('yearEndInput');
    const wrap = $('yearCustom');
    const btn = $('yearApplyBtn');
    const note = $('yearHeaderNote');
    const clearBtn = $('yearClearBtn');
    if (!bEl || !eEl) return;

    bEl.value = state.yearDraftBegin;
    eEl.value = state.yearDraftEnd;
    bEl.classList.toggle('is-focused', state.yearInputFocus === 'begin');
    eEl.classList.toggle('is-focused', state.yearInputFocus === 'end');
    wrap.classList.toggle('focused', !!state.yearInputFocus);
    wrap.classList.toggle('has-value', !!(state.yearBegin || state.yearEnd));

    const bOk = /^\d{4}$/.test(state.yearDraftBegin);
    const eOk = /^\d{4}$/.test(state.yearDraftEnd);
    const changed = state.yearDraftBegin !== state.yearBegin || state.yearDraftEnd !== state.yearEnd;
    const canApply = (bOk || eOk) && (changed || !!state.yearRange);
    btn.classList.toggle('ready', canApply);

    const activeLabel = formatActiveYearLabel();
    if (activeLabel) {
      note.classList.add('hidden');
      clearBtn.textContent = activeLabel;
      clearBtn.classList.remove('hidden');
    } else {
      note.classList.remove('hidden');
      clearBtn.classList.add('hidden');
    }
  }

  function makeYearInputTarget(which) {
    const key = which === 'begin' ? 'yearDraftBegin' : 'yearDraftEnd';
    return {
      insert(s) {
        const digits = String(s || '').replace(/\D/g, '');
        if (!digits) return;
        state[key] = (state[key] + digits).slice(0, 4);
        syncYearCustomUI();
        if (which === 'begin' && state.yearDraftBegin.length === 4 && !state.yearDraftEnd) {
          focusYearInput('end');
        }
      },
      backspace() {
        if (state[key].length) {
          state[key] = state[key].slice(0, -1);
          syncYearCustomUI();
        } else if (which === 'end') {
          focusYearInput('begin');
        }
      },
      clear() {
        state[key] = '';
        syncYearCustomUI();
      },
      submit() {
        applyCustomYearRange();
      },
    };
  }

  function focusYearInput(which) {
    state.yearInputFocus = which;
    closeSuggest();
    setScopeMenu(false);
    if (kb) {
      kb.reset();
      kb.setMode('num');
      kb.setTarget(makeYearInputTarget(which));
      kb.setSubmitLabel('筛选');
    }
    syncYearCustomUI();
    setKeyboard(true);
  }

  function blurYearInput(closeKb) {
    if (!state.yearInputFocus) return;
    state.yearInputFocus = null;
    if (kb && !state.aiMode) {
      kb.reset();
      kb.setMode((SCOPES[state.scope] || SCOPES.all).mode);
      kb.setTarget(searchTarget);
      kb.setSubmitLabel('检索');
    }
    syncYearCustomUI();
    if (closeKb) setKeyboard(false);
  }

  function applyCustomYearRange() {
    const maxY = new Date().getFullYear() + 1;
    const norm = (raw) => {
      const s = String(raw || '').replace(/\D/g, '');
      if (s.length !== 4) return '';
      const n = parseInt(s, 10);
      if (n < 1900 || n > maxY) return String(Math.max(1900, Math.min(maxY, n)));
      return s;
    };
    let b = norm(state.yearDraftBegin);
    let e = norm(state.yearDraftEnd);
    if (b && e && Number(b) > Number(e)) [b, e] = [e, b];
    state.yearDraftBegin = b;
    state.yearDraftEnd = e;
    state.yearBegin = b;
    state.yearEnd = e;
    state.yearRange = '';
    state.latest = false;
    state.page = 1;
    blurYearInput(true);
    renderYearFacets();
    executeQuery(1);
  }

  function clearYearFilter() {
    state.yearRange = '';
    state.yearBegin = '';
    state.yearEnd = '';
    state.yearDraftBegin = '';
    state.yearDraftEnd = '';
    state.latest = false;
    state.page = 1;
    blurYearInput(false);
    renderYearFacets();
    executeQuery(1);
  }

  function renderYearFacets() {
    const box = $('yearFacets');
    box.innerHTML = '';
    for (const yr of YEAR_RANGES) {
      const b = el('button', 'year-tag' + (state.yearRange === yr.id ? ' active' : ''), yr.label);
      b.type = 'button';
      b.addEventListener('click', () => {
        const next = state.yearRange === yr.id ? '' : yr.id;
        state.yearRange = next;
        state.yearBegin = '';
        state.yearEnd = '';
        state.yearDraftBegin = '';
        state.yearDraftEnd = '';
        state.latest = false;
        state.page = 1;
        blurYearInput(false);
        renderYearFacets();
        executeQuery(1);
      });
      box.append(b);
    }
    syncYearCustomUI();
  }

  function renderDynamicFacets() {
    const rows = state.items;
    const locMap = new Map();
    const authorMap = new Map();
    const pubMap = new Map();
    const langMap = new Map();

    for (const book of rows) {
      const cached = getCachedHoldings(book.biblioId);
      if (Array.isArray(cached)) {
        for (const g of cached) locMap.set(g.location, (locMap.get(g.location) || 0) + 1);
      }
      const a = firstAuthor(book.authors);
      if (a) authorMap.set(a, (authorMap.get(a) || 0) + 1);
      if (book.publishers) {
        const pub = String(book.publishers).split(/[;；,，]/)[0].trim();
        if (pub) pubMap.set(pub, (pubMap.get(pub) || 0) + 1);
      }
      const lg = CLC.langName(book.language);
      if (lg) langMap.set(lg, (langMap.get(lg) || 0) + 1);
    }

    // Location facet (current page)
    const locEntries = [...locMap.entries()].sort((a, b) => b[1] - a[1]);
    if (state.filterLoc && !locMap.has(state.filterLoc)) locEntries.unshift([state.filterLoc, 0]);
    $('locFacetSec').classList.toggle('hidden', !locEntries.length);
    const locBox = $('locFacets');
    locBox.innerHTML = '';
    for (const [name, cnt] of locEntries.slice(0, 10)) {
      const b = el('button', 'facet-item' + (state.filterLoc === name ? ' active' : ''));
      b.type = 'button';
      b.append(el('span', null, name), el('span', 'facet-cnt', String(cnt)));
      b.addEventListener('click', () => {
        state.filterLoc = state.filterLoc === name ? '' : name;
        renderDynamicFacets();
        syncFilterState();
        renderItemsView();
      });
      locBox.append(b);
    }

    // Author facet
    const authEntries = [...authorMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    if (state.authorFilter && !authEntries.some(([n]) => n === state.authorFilter)) {
      authEntries.unshift([state.authorFilter, 0]);
    }
    $('authorFacetSec').classList.toggle('hidden', authEntries.length < 2 && !state.authorFilter);
    const authBox = $('authorFacets');
    authBox.innerHTML = '';
    for (const [name, cnt] of authEntries) {
      const b = el('button', 'facet-item' + (state.authorFilter === name ? ' active' : ''));
      b.type = 'button';
      b.append(el('span', null, name));
      if (cnt > 0) b.append(el('span', 'facet-cnt', String(cnt)));
      b.addEventListener('click', () => {
        state.authorFilter = state.authorFilter === name ? '' : name;
        executeQuery(1);
      });
      authBox.append(b);
    }

    // Publisher facet
    const pubEntries = [...pubMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    if (state.publisherFilter && !pubEntries.some(([n]) => n === state.publisherFilter)) {
      pubEntries.unshift([state.publisherFilter, 0]);
    }
    $('pubFacetSec').classList.toggle('hidden', pubEntries.length < 2 && !state.publisherFilter);
    const pubBox = $('pubFacets');
    pubBox.innerHTML = '';
    for (const [name, cnt] of pubEntries) {
      const b = el('button', 'facet-item' + (state.publisherFilter === name ? ' active' : ''));
      b.type = 'button';
      b.append(el('span', null, name));
      if (cnt > 0) b.append(el('span', 'facet-cnt', String(cnt)));
      b.addEventListener('click', () => {
        state.publisherFilter = state.publisherFilter === name ? '' : name;
        executeQuery(1);
      });
      pubBox.append(b);
    }

    // Language facet (current page)
    const langEntries = [...langMap.entries()].sort((a, b) => b[1] - a[1]);
    if (state.filterLang && !langMap.has(state.filterLang)) langEntries.unshift([state.filterLang, 0]);
    $('langFacetSec').classList.toggle('hidden', langEntries.length < 2 && !state.filterLang);
    const langBox = $('langFacets');
    langBox.innerHTML = '';
    for (const [name, cnt] of langEntries) {
      const b = el('button', 'year-tag' + (state.filterLang === name ? ' active' : ''), cnt > 0 ? `${name} ${cnt}` : name);
      b.type = 'button';
      b.addEventListener('click', () => {
        state.filterLang = state.filterLang === name ? '' : name;
        renderDynamicFacets();
        syncFilterState();
        renderItemsView();
      });
      langBox.append(b);
    }
  }

  // ---------- filter reset & nav state sync ----------
  function syncFilterState() {
    const clr = $('resetFiltersBtn');
    if (clr) clr.classList.toggle('hidden', !hasAnyFilter());
    syncNavState();
  }

  function syncNavState() {
    const homeBtn = $('homeBtn');
    if (homeBtn) {
      homeBtn.classList.toggle('active', !!state.latest);
      homeBtn.setAttribute('aria-pressed', String(!!state.latest));
    }
    const availBtn = $('availOnlyBtn');
    if (availBtn) {
      availBtn.classList.toggle('active', state.filterAvail);
      availBtn.setAttribute('aria-pressed', String(state.filterAvail));
    }
    const kbBtn = $('kbToggle');
    if (kbBtn) kbBtn.setAttribute('aria-expanded', String(state.kbOpen));

    const scopeLabel = $('scopeLabel');
    if (scopeLabel) scopeLabel.textContent = (SCOPES[state.scope] && SCOPES[state.scope].label) || '全部';
    document.querySelectorAll('.scope-opt').forEach((b) => {
      const on = b.dataset.scope === state.scope;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    });

    document.querySelectorAll('.doc-type').forEach((b) => {
      const on = b.dataset.type === state.docType;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    });

    // Show "最相关" only when a keyword query is active
    const relBtn = document.querySelector('#sortBar .seg[data-sort="relevance"]');
    if (relBtn) relBtn.classList.toggle('hidden', !state.kw);
    if (!state.kw && state.sortMode === 'relevance') state.sortMode = 'recommend';

    document.querySelectorAll('#sortBar .seg').forEach((b) => {
      const on = b.dataset.sort === state.sortMode;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    });
    document.querySelectorAll('#viewBar .seg').forEach((b) => {
      const on = b.dataset.view === state.view;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    });
  }

  function renderHistory() {
    const wrap = $('historyWrap');
    const list = $('historyList');
    wrap.classList.toggle('hidden', !state.history.length);
    list.innerHTML = '';
    for (const h of state.history.slice(0, 8)) {
      const b = el('button', 'hist-chip', h.kw);
      b.type = 'button';
      b.addEventListener('click', () => {
        setSearchText(h.kw);
        setScope(h.scope || 'all', false);
        submitSearch();
      });
      list.append(b);
    }
  }

  function pushHistory(scope, kw) {
    if (!kw) return;
    state.history = [{ scope, kw }].concat(state.history.filter((x) => x.kw !== kw)).slice(0, 10);
    renderHistory();
  }

  function hasServerFilter() {
    return !!(state.latest || state.kw || state.classCode || state.yearRange || state.yearBegin || state.yearEnd || state.publisherFilter || state.authorFilter);
  }

  function hasClientFilter() {
    return !!(state.filterLoc || state.filterLang || state.filterAvail);
  }

  function hasAnyFilter() {
    return hasServerFilter() || hasClientFilter();
  }

  function resetFilters(reloadHome) {
    state.seq++;
    state.latest = false;
    state.scope = 'all';
    state.kwScope = 'all';
    setSearchText('', 0);
    state.kw = '';
    state.parsed = null;
    state.classCode = '';
    state.yearRange = '';
    state.yearBegin = '';
    state.yearEnd = '';
    state.yearDraftBegin = '';
    state.yearDraftEnd = '';
    blurYearInput(false);
    state.publisherFilter = '';
    state.authorFilter = '';
    state.filterLoc = '';
    state.filterLang = '';
    state.filterAvail = false;
    state.sortMode = 'recommend';
    state.page = 1;
    closeSuggest();
    setScopeMenu(false);
    if (kb) kb.reset();
    $('availOnlyBtn').classList.remove('active');
    renderClcTree();
    renderYearFacets();
    renderInput();
    syncFilterState();
    if (reloadHome) executeQuery(1);
  }

  function toggleLatest() {
    if (state.latest) {
      state.latest = false;
      if (state.yearRange === '1y') state.yearRange = '';
      if (state.sortMode === 'year_desc') state.sortMode = 'recommend';
    } else {
      state.latest = true;
      state.yearRange = '1y';
      state.yearBegin = '';
      state.yearEnd = '';
      state.yearDraftBegin = '';
      state.yearDraftEnd = '';
      blurYearInput(false);
      state.sortMode = 'year_desc';
      if (kb) kb.reset();
      setSearchText('', 0);
      state.kw = '';
      state.parsed = null;
      closeSuggest();
      setKeyboard(false);
      renderInput();
    }
    state.page = 1;
    renderYearFacets();
    syncFilterState();
    executeQuery(1);
  }

  // ---------- input ----------
  function setSearchText(nextText, nextCaret) {
    const str = String(nextText == null ? '' : nextText);
    state.text = str;
    state.caret = Keyboard.caret.clamp(str, nextCaret);
  }

  const searchTarget = {
    insert(s) {
      const res = Keyboard.caret.insert(state.text, state.caret, s, 60);
      state.text = res.text;
      state.caret = res.caret;
      renderInput(true);
      scheduleSuggest();
    },
    backspace() {
      const res = Keyboard.caret.backspace(state.text, state.caret);
      state.text = res.text;
      state.caret = res.caret;
      renderInput(true);
      scheduleSuggest();
    },
    deleteForward() {
      const res = Keyboard.caret.deleteForward(state.text, state.caret);
      state.text = res.text;
      state.caret = res.caret;
      renderInput(true);
      scheduleSuggest();
    },
    clear() {
      setSearchText('', 0);
      renderInput(true);
      scheduleSuggest();
    },
    setCaret(pos) {
      const next = Keyboard.caret.clamp(state.text, pos);
      if (next !== state.caret) {
        state.caret = next;
        renderInput(true);
      } else {
        Keyboard.caret.restartBlink($('inputCaret'));
      }
    },
    moveCaret(delta) {
      this.setCaret(state.caret + delta);
    },
    submit() {
      if (state.suggestOpen && state.suggestIndex >= 0 && state.suggestItems[state.suggestIndex]) {
        applySuggestion(state.suggestItems[state.suggestIndex]);
        return;
      }
      submitSearch();
    },
    composeChanged() {
      renderInput(true);
      scheduleSuggest();
    },
  };

  function renderInput(restartBlink) {
    const compose = kb ? kb.composing() : '';
    const parts = Keyboard.caret.split(state.text, state.caret);
    state.caret = parts.caret;
    $('inputText').textContent = parts.before;
    $('composing').textContent = compose;
    $('inputTextAfter').textContent = parts.after;
    $('placeholder').textContent = (SCOPES[state.scope] || SCOPES.all).placeholder;
    $('placeholder').classList.toggle('hidden', !!(state.text || compose));
    $('clearBtn').classList.toggle('hidden', !(state.text || compose));
    const inner = $('searchInputInner');
    const caretEl = $('inputCaret');
    if (!(state.text || compose) && inner) inner.scrollLeft = 0;
    else Keyboard.caret.scrollIntoView(inner, caretEl);
    if (restartBlink) Keyboard.caret.restartBlink(caretEl);
  }

  function setType(type, silent) {
    state.docType = type;
    syncFilterState();
    if (!silent) executeQuery(1);
  }

  function setSort(sortMode) {
    if (state.sortMode === sortMode) return;
    state.sortMode = sortMode;
    if (sortMode === 'year_asc') state.latest = false;
    syncFilterState();
    executeQuery(1);
  }

  function setView(view) {
    state.view = view;
    syncFilterState();
    renderItemsView();
  }

  function setKeyboard(show) {
    state.kbOpen = !!show;
    if (!state.kbOpen && state.yearInputFocus) blurYearInput(false);
    $('kb').classList.toggle('kb-closed', !state.kbOpen);
    $('kbToggle').classList.toggle('active', state.kbOpen);
    $('kbToggle').setAttribute('aria-expanded', String(state.kbOpen));
    $('bar').classList.toggle('focused', !state.aiMode && !state.yearInputFocus && (state.kbOpen || state.suggestOpen));
    $('kbToggleText').textContent = state.kbOpen ? '收起' : '键盘';
    if (window.LibriAI) window.LibriAI.syncKeyboard(state.kbOpen);
    if (state.kbOpen && kb && kb.mode === 'hw') requestAnimationFrame(() => kb._sizeCanvas());
  }

  function showSkeleton(count) {
    const sk = $('skeleton');
    sk.innerHTML = '';
    for (let i = 0; i < (count || 6); i++) sk.append(el('div', 'skel-row'));
    sk.classList.remove('hidden');
    $('resultList').classList.add('hidden');
    $('resultTable').classList.add('hidden');
    $('stateBox').classList.add('hidden');
  }

  function hideSkeleton() {
    $('skeleton').classList.add('hidden');
  }

  function renderCallNumber(target, callNumber) {
    target.innerHTML = '';
    const raw = String(callNumber || '').trim();
    if (!raw) {
      target.textContent = '暂无';
      return;
    }
    const idx = raw.indexOf('/');
    if (idx < 0) {
      target.textContent = raw;
      return;
    }
    target.append(document.createTextNode(raw.slice(0, idx)), el('span', 'call-slash', '/'), document.createTextNode(raw.slice(idx + 1)));
  }

  // ---------- server queries ----------
  async function loadHome() {
    return executeQuery(1);
  }

  function submitSearch() {
    const val = state.text.trim().replace(/\s+/g, ' ');
    closeSuggest();
    setScopeMenu(false);
    if (!val) {
      if (state.kw) {
        state.kw = '';
        state.parsed = null;
        if (state.sortMode === 'relevance') state.sortMode = 'recommend';
        setKeyboard(false);
        executeQuery(1);
        return;
      }
      nudge();
      return;
    }
    if (state.latest) {
      state.latest = false;
      if (state.yearRange === '1y') {
        state.yearRange = '';
        renderYearFacets();
      }
      if (state.sortMode === 'year_desc') state.sortMode = 'recommend';
    }
    state.kw = val;
    state.kwScope = state.scope;
    pushHistory(state.scope, val);
    renderInput();
    setKeyboard(false);
    executeQuery(1, true);
  }

  function updateResultsInfo(shownCount) {
    const info = $('resultsInfo');
    info.innerHTML = '';
    const typeLabel = TYPES[state.docType] || '文献';
    const isDefault = !hasServerFilter();
    if (isDefault) {
      info.append(document.createTextNode(`全部${typeLabel} · 共 `), el('b', null, String(state.total)), document.createTextNode(' 种'));
    } else {
      info.append(document.createTextNode('找到 '), el('b', null, String(state.total)), document.createTextNode(` 种${typeLabel}`));
    }
    // Show subtle segmentation feedback when smart search split multiple terms or detected structured hints
    if (state.kw && state.parsed) {
      const p = state.parsed;
      const parts = [];
      if (p.intent === 'isbn') parts.push(`ISBN ${p.isbn}`);
      else if (p.intent === 'callNumber') parts.push(`索书号 ${p.callNumber}`);
      else if (p.terms && p.terms.length > 1) parts.push(`分词：${p.terms.join(' · ')}`);
      if (p.yearHint) parts.push(`年份 ${p.yearHint}`);
      if (parts.length) info.append(el('span', 'match-hint', `（${parts.join('，')}）`));
    }
    if (hasClientFilter() && state.items.length) {
      const shown = shownCount != null ? shownCount : visibleItems().length;
      info.append(document.createTextNode(' · 本页匹配 '), el('b', null, String(shown)), document.createTextNode(` / ${state.items.length}`));
    }
  }

  async function executeQuery(page, track) {
    const isDefault = !hasServerFilter();
    state.mode = state.latest ? 'latest' : isDefault ? 'home' : 'results';
    state.page = page || 1;
    state.filterLoc = '';
    state.filterLang = '';
    const seq = ++state.seq;
    syncFilterState();

    const params = {
      q: state.kw || '',
      scope: state.kw ? state.kwScope : 'all',
      docType: state.docType,
      sortMode: state.sortMode,
      page: state.page,
      size: PAGE_SIZE,
    };
    if (track && state.page === 1) params._track = true;
    if (state.classCode) params.classCode = state.classCode;
    if (state.publisherFilter) params.publisherFilter = state.publisherFilter;
    if (state.authorFilter) params.authorFilter = state.authorFilter;
    if (state.yearRange) {
      const yr = YEAR_RANGES.find((y) => y.id === state.yearRange);
      if (yr) {
        if (yr.begin) params.publishYearBegin = yr.begin;
        if (yr.end) params.publishYearEnd = yr.end;
      }
    } else if (state.yearBegin || state.yearEnd) {
      if (state.yearBegin) params.publishYearBegin = state.yearBegin;
      if (state.yearEnd) params.publishYearEnd = state.yearEnd;
    } else if (state.latest) {
      params.publishYearBegin = String(new Date().getFullYear() - 1);
    }

    busy(true);
    state.selectedId = null;
    $('resultList').innerHTML = '';
    $('resultTbody').innerHTML = '';
    if (!state.aiMode) syncDetailPane();
    $('pager').classList.add('hidden');
    showSkeleton(6);

    const r = await api.smartSearch(params);
    if (seq !== state.seq) return;
    busy(false);
    hideSkeleton();
    if (!r.ok) {
      state.homeReady = false;
      api.log('error', `query ${r.kind}: ${r.message}`);
      if (!state.aiMode) syncDetailPane();
      showState(
        isDefault ? '连接失败' : '查询失败',
        r.kind === 'network' ? '图书馆服务器无响应' : '服务暂时不可用',
        true
      );
      return;
    }
    state.items = r.data.list || [];
    state.parsed = r.data.parsed || null;
    state.total = (r.data.paging && r.data.paging.total) || 0;
    state.pageTotal = Math.max(1, (r.data.paging && r.data.paging.pageTotal) || 1);
    state.homeReady = isDefault && state.page === 1 && state.docType === '1' && state.sortMode === 'recommend';
    updateResultsInfo();
    $('listScroll').scrollTop = 0;

    if (!state.items.length) {
      if (!state.aiMode) syncDetailPane();
      const canAiRescue = !!(state.kw && window.LibriAI && window.LibriAI.isEnabled());
      showState(
        '未找到匹配书目',
        '试试精简关键词、用空格分开多个词，或让 AI 选书顾问按您的阅读想法推荐馆藏好书',
        false,
        canAiRescue ? '✦ 让 AI 选书顾问帮我推荐相关好书' : '',
        canAiRescue ? () => window.LibriAI.open(state.kw) : null
      );
      renderDynamicFacets();
      return;
    }
    hideState();
    renderItemsView(true);
    updatePager();
    if (!state.aiMode) syncDetailPane();
    renderDynamicFacets();
    loadHoldingsForCurrent(seq);
  }

  function updatePager() {
    const show = state.pageTotal > 1;
    $('pager').classList.toggle('hidden', !show);
    if (!show) return;
    $('pagerInfo').textContent = `${state.page} / ${state.pageTotal}`;
    $('prevPage').disabled = state.page <= 1;
    $('nextPage').disabled = state.page >= state.pageTotal;
  }

  function getCachedHoldings(biblioId) {
    const e = state.holdings.get(biblioId);
    if (!e) return undefined;
    if (Date.now() - e.at > HOLDINGS_TTL_MS) {
      state.holdings.delete(biblioId);
      return undefined;
    }
    return e.groups;
  }

  async function loadHoldingsForCurrent(seq) {
    await Promise.all(
      state.items.map(async (book) => {
        let groups = getCachedHoldings(book.biblioId);
        if (groups === undefined) {
          const sh = book.statsHolding || {};
          const ss = book.statsSerials || {};
          if (!(sh.validTotal > 0 || ss.validTotal > 0)) groups = [];
          else {
            const r = await api.holdings({
              biblioId: book.biblioId,
              baseDocumentType: book.baseDocumentType,
              statsHolding: sh,
              statsSerials: ss,
            });
            groups = r.ok ? r.data : null;
          }
          if (groups !== null) state.holdings.set(book.biblioId, { groups, at: Date.now() });
        }
        if (seq !== state.seq) return;
        updateRowWhere(book.biblioId, groups);
        if (!state.aiMode && state.selectedId === book.biblioId) renderDetail(book);
      })
    );
    if (seq === state.seq) {
      renderDynamicFacets();
      if (state.filterAvail || state.filterLoc) renderItemsView();
    }
  }

  // ---------- client-side filtering ----------
  function visibleItems() {
    return state.items.filter((book) => {
      if (state.filterLang && CLC.langName(book.language) !== state.filterLang) return false;
      if (state.filterLoc || state.filterAvail) {
        const g = getCachedHoldings(book.biblioId);
        if (!Array.isArray(g)) {
          if (state.filterAvail && !state.filterLoc) {
            const sh = book.statsHolding || {};
            const ss = book.statsSerials || {};
            return (sh.normalTotal || 0) > 0 || (book.baseDocumentType === 2 && (ss.validTotal || 0) > 0);
          }
          return true;
        }
        if (state.filterLoc && !g.some((x) => x.location === state.filterLoc)) return false;
        if (state.filterAvail) {
          const scope = state.filterLoc ? g.filter((x) => x.location === state.filterLoc) : g;
          if (!scope.some((x) => x.available > 0 || x.onsite > 0)) return false;
        }
      }
      return true;
    });
  }

  function renderItemsView(animate) {
    const list = visibleItems();
    const ol = $('resultList');
    const tbl = $('resultTable');
    const tbody = $('resultTbody');
    const isTable = state.view === 'table';
    const hlTerms = activeHighlightTerms();
    ol.classList.toggle('hidden', isTable);
    tbl.classList.toggle('hidden', !isTable);
    ol.innerHTML = '';
    tbody.innerHTML = '';

    updateResultsInfo(list.length);
    if (state.items.length && !list.length) {
      state.selectedId = null;
      if (!state.aiMode) syncDetailPane();
      showState('本页无匹配书目', '可翻页查看，或取消「仅看可借」/ 书库 / 语种筛选', false);
      return;
    }
    if (state.items.length) hideState();

    const baseIndex = (state.page - 1) * PAGE_SIZE;
    list.forEach((book, i) => {
      const idx = baseIndex + i + 1;
      const groups = getCachedHoldings(book.biblioId);
      if (isTable) {
        const tr = el('tr', state.selectedId === book.biblioId ? 'selected' : '');
        tr.dataset.id = String(book.biblioId);
        const titleCell = el('td', 't-title');
        titleCell.title = book.displayTitle || '';
        appendHighlighted(titleCell, book.displayTitle || '（无题名）', hlTerms);
        const authorText = firstAuthor(book.authors) || book.authors || '—';
        const authorCell = el('td');
        authorCell.title = book.authors || '';
        appendHighlighted(authorCell, authorText, hlTerms);
        const callCell = el('td', 'col-c');
        appendHighlighted(callCell, book.callNumber || '—', hlTerms);
        tr.append(
          el('td', 'col-n', String(idx)),
          titleCell,
          authorCell,
          el('td', 'col-y', publishYear(book) || '—'),
          buildTableLocCell(groups, book),
          callCell
        );
        tr.addEventListener('click', () => toggleSelectBook(book.biblioId));
        tbody.append(tr);
      } else {
        const li = el('li', 'row' + (state.selectedId === book.biblioId ? ' selected' : ''));
        li.dataset.id = String(book.biblioId);
        li.style.setProperty('--spine', CLC.spineColor(book.callNumber, book.primaryClass));
        const head = el('button', 'row-head');
        head.type = 'button';
        const main = el('div', 'row-main');
        const title = el('div', 'row-title');
        title.append(el('span', 'row-num', idx + '.'));
        appendHighlighted(title, book.displayTitle || '（无题名）', hlTerms);
        const metaText = [book.authors, book.publishers, publishYear(book)].filter(Boolean).join(' · ');
        const meta = el('div', 'row-meta');
        appendHighlighted(meta, metaText, hlTerms);
        const where = el('div', 'row-where');
        fillWhere(where, groups, book);
        main.append(title, meta, where);

        const side = el('div', 'row-side');
        if (book.callNumber) {
          const callBadge = el('div', 'row-call');
          appendHighlighted(callBadge, book.callNumber, hlTerms);
          side.append(callBadge);
        }
        const clsLabel = CLC.rootClassName(book.callNumber, book.primaryClass);
        if (clsLabel) side.append(el('div', 'row-clc', clsLabel));
        head.append(main, side);
        head.addEventListener('click', () => toggleSelectBook(book.biblioId));
        li.append(head);
        ol.append(li);
      }
    });

    if (list.length && state.selectedId != null && !list.some((b) => b.biblioId === state.selectedId)) {
      state.selectedId = null;
      if (!state.aiMode) syncDetailPane();
    }
  }

  function fillWhere(box, groups, book) {
    box.innerHTML = '';
    if (book && book.baseDocument && !/图书|连续/.test(book.baseDocument)) {
      box.append(el('span', 'eres-tag', book.baseDocument));
    }
    if (groups === undefined) {
      // Show quick availability hint immediately from statsHolding while detailed locations load
      const sh = (book && book.statsHolding) || {};
      if (sh.validTotal > 0) {
        const ok = (sh.normalTotal || 0) > 0;
        const s = el('span', 'loc' + (ok ? '' : ' out'));
        s.append(el('span', 'loc-dot'), el('span', 'loc-n', ok ? `可借 ${sh.normalTotal}/${sh.validTotal}` : `借完(${sh.validTotal})`));
        box.append(s, el('span', 'muted', '查询馆藏中…'));
        return;
      }
      box.append(el('span', 'muted', '查询馆藏中…'));
      return;
    }
    if (groups === null) {
      box.append(el('span', 'muted', '馆藏暂未获取'));
      return;
    }
    if (!groups.length) {
      box.append(el('span', 'muted', book && book.xEResources && book.xEResources.length ? '仅电子资源' : '暂无纸质馆藏'));
      return;
    }
    for (const g of groups.slice(0, 3)) {
      const ok = g.available > 0 || g.onsite > 0;
      const s = el('span', 'loc' + (ok ? '' : ' out'));
      s.append(el('span', 'loc-dot'), el('b', null, g.location));
      let n = `借完(${g.total})`;
      if (g.available) n = `可借 ${g.available}/${g.total}`;
      else if (g.onsite) n = `阅览 ${g.onsite}`;
      s.append(el('span', 'loc-n', n));
      if (g.shelves && g.shelves.length) s.append(el('span', 'loc-shelf', `架位 ${g.shelves[0]}`));
      box.append(s);
    }
    if (groups.length > 3) box.append(el('span', 'muted', `+${groups.length - 3}`));
  }

  function buildTableLocCell(groups, book) {
    const td = el('td', 'col-l');
    if (groups === undefined) {
      td.textContent = '…';
      td.className = 'col-l muted';
    } else if (!Array.isArray(groups) || !groups.length) {
      td.textContent = book.baseDocument && !/图书|连续/.test(book.baseDocument) ? '电子资源' : '无馆藏';
      td.className = 'col-l muted';
    } else {
      const g = groups[0];
      const ok = g.available > 0 || g.onsite > 0;
      td.innerHTML = '';
      const span = el('span', 'loc' + (ok ? '' : ' out'));
      span.append(el('span', 'loc-dot'), el('span', null, g.location));
      span.append(el('span', 'loc-n', g.available ? `可借${g.available}` : g.onsite ? `阅览${g.onsite}` : '借完'));
      td.append(span);
    }
    return td;
  }

  function updateRowWhere(biblioId, groups) {
    const book = state.items.find((b) => b.biblioId === biblioId);
    if (!book) return;
    if (state.view === 'table') {
      const tr = $('resultTbody').querySelector(`tr[data-id="${biblioId}"]`);
      if (tr) tr.replaceChild(buildTableLocCell(groups, book), tr.children[4]);
    } else {
      const li = $('resultList').querySelector(`li[data-id="${biblioId}"]`);
      if (li) fillWhere(li.querySelector('.row-where'), groups, book);
    }
  }

  // ---------- right column: shelf finder & tabbed detail ----------
  async function ensureBookHoldings(book) {
    if (!book || getCachedHoldings(book.biblioId) !== undefined) return;
    const seq = state.seq;
    const sh = book.statsHolding || {};
    const ss = book.statsSerials || {};
    let groups;
    if (!(sh.validTotal > 0 || ss.validTotal > 0)) groups = [];
    else {
      const r = await api.holdings({
        biblioId: book.biblioId,
        baseDocumentType: book.baseDocumentType,
        statsHolding: sh,
        statsSerials: ss,
      });
      groups = r.ok ? r.data : null;
    }
    if (groups !== null) state.holdings.set(book.biblioId, { groups, at: Date.now() });
    if (seq !== state.seq) return;
    updateRowWhere(book.biblioId, groups);
    if (!state.aiMode && state.selectedId === book.biblioId) renderDetail(book);
  }

  function toggleSelectBook(biblioId) {
    if (state.selectedId === biblioId) {
      closeDetail();
      return;
    }
    selectBook(biblioId);
  }

  function selectBook(biblioId) {
    const changed = state.selectedId !== biblioId;
    state.selectedId = biblioId;
    document.querySelectorAll('#resultList .row.selected, #resultTbody tr.selected').forEach((n) => n.classList.remove('selected'));
    const sel =
      state.view === 'table'
        ? $('resultTbody').querySelector(`tr[data-id="${biblioId}"]`)
        : $('resultList').querySelector(`li[data-id="${biblioId}"]`);
    if (sel) sel.classList.add('selected');
    const book = state.items.find((b) => b.biblioId === biblioId);
    if (!state.aiMode) {
      syncDetailPane();
      if (book) {
        if (changed && api.stats && api.stats.trackView) {
          const cached = getCachedHoldings(book.biblioId);
          const sh = book.statsHolding || {};
          const avail = Array.isArray(cached) ? cached.some((g) => g.available > 0 || g.onsite > 0) : (sh.normalTotal || 0) > 0;
          api.stats.trackView({
            biblioId: book.biblioId,
            title: book.displayTitle,
            authors: book.authors,
            callNumber: book.callNumber,
            primaryClass: book.primaryClass,
            source: 'catalog',
            available: avail,
          });
        }
        renderDetail(book, changed);
        if (getCachedHoldings(book.biblioId) === undefined) ensureBookHoldings(book);
      }
    }
  }

  function renderDetail(book, animate) {
    const pane = $('detailBody');
    if (animate) {
      pane.scrollTop = 0;
      pane.classList.remove('swap');
      void pane.offsetWidth;
      pane.classList.add('swap');
    }
    pane.innerHTML = '';
    const groups = getCachedHoldings(book.biblioId);
    const isSerial = book.baseDocumentType === 2;
    const hlTerms = activeHighlightTerms();

    const card = el('div', 'shelf-card');
    card.style.setProperty('--spine', CLC.spineColor(book.callNumber, book.primaryClass));
    const top = el('div', 'shelf-card-top');
    const pathBox = el('div', 'shelf-path');
    const clcChain = CLC.pathForCode(book.callNumber || book.primaryClass);
    for (const p of clcChain.slice(0, 3)) {
      const pt = el('button', 'path-tag', `${p.code} ${p.name}`);
      pt.type = 'button';
      pt.addEventListener('click', () => selectClass(p.code));
      pathBox.append(pt);
    }
    if (!clcChain.length) pathBox.append(el('span', 'path-tag', book.baseDocument || '馆藏文献'));
    const closeBtn = el('button', 'detail-close');
    closeBtn.type = 'button';
    closeBtn.title = '关闭书籍详情';
    closeBtn.setAttribute('aria-label', '关闭书籍详情');
    closeBtn.innerHTML =
      '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" aria-hidden="true"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg><span>关闭</span>';
    closeBtn.addEventListener('click', () => closeDetail());
    top.append(pathBox, closeBtn);
    card.append(top);

    const titleEl = el('div', 'detail-title');
    appendHighlighted(titleEl, book.displayTitle || '（无题名）', hlTerms);
    card.append(titleEl);

    const meta = [book.authors, book.publishers, publishYear(book)].filter(Boolean).join(' · ');
    if (meta) {
      const authorEl = el('div', 'detail-author');
      appendHighlighted(authorEl, meta, hlTerms);
      card.append(authorEl);
    }

    const callRow = el('div', 'shelf-call-row');
    const callBlock = el('div', 'call-block');
    const callEl = el('span', 'shelf-call');
    renderCallNumber(callEl, book.callNumber);
    callBlock.append(el('span', 'shelf-call-label', '索书号'), callEl);
    let verdictText = '查询馆藏中…';
    let verdictCls = 'ok';
    if (Array.isArray(groups) && groups.length) {
      const avail = groups.reduce((s, g) => s + g.available, 0);
      const onsite = groups.reduce((s, g) => s + g.onsite, 0);
      const total = groups.reduce((s, g) => s + g.total, 0);
      if (avail > 0) verdictText = `可借 ${avail} / 共 ${total} 册`;
      else if (onsite > 0) verdictText = `馆内阅览 ${onsite} ${isSerial ? '期' : '册'}`;
      else {
        verdictText = `全部借出（${total} 册）`;
        verdictCls = 'out';
      }
    } else if (groups === null) {
      verdictText = '暂未获取';
      verdictCls = 'out';
    } else if (Array.isArray(groups)) {
      verdictText = book.xEResources && book.xEResources.length ? '外部电子资源' : '暂无纸质复本';
      verdictCls = book.xEResources && book.xEResources.length ? 'ok' : 'out';
    }
    callRow.append(callBlock, el('span', 'shelf-verdict ' + verdictCls, verdictText));
    card.append(callRow);
    pane.append(card);

    // Tab bar: Holdings vs Bibliographic Info
    const tabs = el('div', 'detail-tabs');
    tabs.setAttribute('role', 'tablist');
    const totalCopies = Array.isArray(groups) ? groups.reduce((s, g) => s + g.total, 0) : null;
    const tHold = el('button', 'detail-tab' + (state.detailTab === 'holdings' ? ' active' : ''), isSerial ? `馆藏与卷期${totalCopies != null ? ` (${totalCopies})` : ''}` : `馆藏分布${totalCopies != null ? ` (${totalCopies})` : ''}`);
    tHold.type = 'button';
    tHold.setAttribute('role', 'tab');
    tHold.setAttribute('aria-selected', String(state.detailTab === 'holdings'));
    tHold.addEventListener('click', () => {
      state.detailTab = 'holdings';
      renderDetail(book);
    });
    const tInfo = el('button', 'detail-tab' + (state.detailTab === 'info' ? ' active' : ''), '书目与简介');
    tInfo.type = 'button';
    tInfo.setAttribute('role', 'tab');
    tInfo.setAttribute('aria-selected', String(state.detailTab === 'info'));
    tInfo.addEventListener('click', () => {
      state.detailTab = 'info';
      renderDetail(book);
    });
    tabs.append(tHold, tInfo);
    pane.append(tabs);

    const panel = el('div', 'detail-panel');
    if (state.detailTab === 'holdings') {
      if (groups === undefined) panel.append(el('p', 'muted', '加载中…'));
      else if (groups === null) panel.append(el('p', 'muted', '馆藏暂不可用'));
      else if (!groups.length) {
        panel.append(el('p', 'muted', book.xEResources && book.xEResources.length ? '外部电子资源' : '暂无纸质复本'));
      } else {
        for (const g of groups) panel.append(buildLocationGroup(book, g, isSerial));
      }
    } else {
      if (book.summary) {
        const sumEl = el('p', 'detail-summary');
        appendHighlighted(sumEl, book.summary, hlTerms);
        panel.append(sumEl);
      }
      panel.append(buildInfoList(book));
      if (book.xEResources && book.xEResources.length) {
        const xe = el('div', 'detail-links');
        for (const res of book.xEResources) {
          xe.append(el('span', 'eres-tag', `${res.xEResourceType || '电子资源'}`));
        }
        panel.append(xe);
      }
    }
    pane.append(panel);

    // Related exploration tags (unified quiet pill style)
    const links = el('div', 'detail-links');
    if (window.LibriAI && window.LibriAI.isEnabled() && book.displayTitle) {
      const aiSim = el('button', 'link-btn', '✦ 相似推荐');
      aiSim.type = 'button';
      aiSim.addEventListener('click', () => window.LibriAI.askSimilar(book));
      links.append(aiSim);
    }
    const author = firstAuthor(book.authors);
    if (author) {
      const b = el('button', 'link-btn', `同作者：${author}`);
      b.type = 'button';
      b.addEventListener('click', () => jumpToSearch('authors', author));
      links.append(b);
    }
    if (book.publishers) {
      const pub = String(book.publishers).split(/[;；,，]/)[0].trim();
      if (pub) {
        const b = el('button', 'link-btn', `同出版社：${pub}`);
        b.type = 'button';
        b.addEventListener('click', () => jumpToSearch('publisher', pub));
        links.append(b);
      }
    }
    const prefix = CLC.shelfPrefix(book.callNumber);
    if (prefix && !isSerial) {
      const b = el('button', 'link-btn', `同书架：${prefix}`);
      b.type = 'button';
      b.addEventListener('click', () => jumpToSearch('classNumber', prefix));
      links.append(b);
    }
    if (links.children.length) pane.append(links);
  }

  function jumpToSearch(scope, value) {
    if (state.aiMode && window.LibriAI) window.LibriAI.close();
    setSearchText(value);
    state.classCode = '';
    state.yearRange = '';
    state.yearBegin = '';
    state.yearEnd = '';
    state.yearDraftBegin = '';
    state.yearDraftEnd = '';
    blurYearInput(false);
    state.authorFilter = '';
    state.publisherFilter = '';
    state.filterLoc = '';
    state.filterLang = '';
    state.scope = SCOPES[scope] ? scope : 'all';
    renderClcTree();
    renderYearFacets();
    renderInput();
    submitSearch();
  }

  function buildLocationGroup(book, g, isSerial) {
    const wrap = el('div', 'loc-group');
    const head = el('div', 'loc-group-head');
    const title = el('div', 'loc-group-title');
    title.append(el('b', null, g.location));
    if (g.shelves && g.shelves.length) title.append(el('span', 'loc-shelf-tag', `架位 ${g.shelves.slice(0, 3).join('、')}`));
    const ok = g.available > 0 || g.onsite > 0;
    let cText = `借完 / ${g.total}`;
    if (g.available) cText = `可借 ${g.available} / ${g.total}`;
    else if (g.onsite) cText = `阅览 ${g.onsite}`;
    head.append(title, el('span', 'loc-group-count' + (ok ? '' : ' out'), cText));
    wrap.append(head);

    const guide = state.guide.get(g.location);
    if (guide) wrap.append(el('div', 'loc-guide-text', guide));

    let items = g.items || [];
    if (isSerial && items.length > 6) {
      const years = [...new Set(items.map((x) => x.year).filter(Boolean))].sort((a, b) => b - a);
      if (years.length >= 2) {
        const key = `${book.biblioId}|${g.location}`;
        const activeYear = state.yearFilter.has(key) ? state.yearFilter.get(key) : years[0];
        const yb = el('div', 'year-bar');
        const makeChip = (label, val) => {
          const btn = el('button', 'year-chip' + (activeYear === val ? ' active' : ''), label);
          btn.type = 'button';
          btn.addEventListener('click', () => {
            state.yearFilter.set(key, val);
            renderDetail(book);
          });
          return btn;
        };
        yb.append(makeChip('全部', 0));
        for (const y of years.slice(0, 8)) yb.append(makeChip(String(y), y));
        wrap.append(yb);
        if (activeYear) items = items.filter((x) => x.year === activeYear);
      }
    }

    const hasVol = items.some((i) => i.volume);
    const hasShelf = items.some((i) => i.shelf);
    const hasCall = isSerial && items.some((i) => i.callNumber);
    const hasCode = items.some((i) => i.barCode);
    const table = el('table', 'copies');
    const thead = document.createElement('thead');
    const tbody = document.createElement('tbody');
    const cols = []
      .concat(['#'])
      .concat(hasVol ? ['卷期'] : [])
      .concat(hasCall ? ['索书号'] : [])
      .concat(hasShelf ? ['架位号'] : [])
      .concat(hasCode ? ['条码号'] : [])
      .concat(['状态']);
    const trHead = el('tr');
    for (const c of cols) trHead.append(el('th', null, c));
    thead.append(trHead);
    table.append(thead, tbody);

    const limit = 30;
    items.slice(0, limit).forEach((it, idx) => {
      const tr = el('tr');
      tr.append(el('td', 'muted mono', String(idx + 1)));
      if (hasVol) tr.append(el('td', null, it.volume || '—'));
      if (hasCall) tr.append(el('td', 'mono', it.callNumber || '—'));
      if (hasShelf) tr.append(el('td', 'mono', it.shelf || '—'));
      if (hasCode) tr.append(el('td', 'mono', it.barCode || '—'));
      const st = it.available ? '可借' : it.onsite ? (it.current ? '现刊阅览' : '馆内阅览') : it.state || '不可借';
      const stCls = it.available ? 'ok' : it.onsite ? 'onsite' : 'out';
      const tdSt = el('td');
      tdSt.append(el('span', 'status-pill ' + stCls, st));
      tr.append(tdSt);
      tbody.append(tr);
    });
    if (items.length > limit) {
      const tr = el('tr');
      const td = el('td', 'muted', `共 ${items.length} 条记录，仅显示前 ${limit} 条`);
      td.colSpan = cols.length;
      tr.append(td);
      tbody.append(tr);
    }
    wrap.append(table);
    return wrap;
  }

  const INFO_KEYS = ['题名责任项', '出版发行项', '标准编号及获得方式', '载体形态项', '丛编项', '版本项', 'CLC 中国图书馆分类法'];
  function buildInfoList(book) {
    const dl = el('dl', 'info');
    let subjects = [];
    for (const d of book.displayContents || []) {
      if (!d.Item2) continue;
      if (d.Item1 === '论题名称主题') {
        subjects = subjects.concat(String(d.Item2).split(/[；;、]/).map((s) => s.trim()).filter(Boolean));
        continue;
      }
      if (INFO_KEYS.indexOf(d.Item1) < 0) continue;
      const label = d.Item1 === 'CLC 中国图书馆分类法' ? '中图分类' : d.Item1.replace(/项$/, '');
      dl.append(el('dt', null, label), el('dd', null, d.Item2.trim()));
    }
    const lg = CLC.langName(book.language);
    if (lg) dl.append(el('dt', null, '语种'), el('dd', null, lg));
    if (subjects.length) {
      const dd = el('dd');
      const wrap = el('div', 'subject-tags');
      for (const s of [...new Set(subjects)].slice(0, 8)) {
        const b = el('button', 'subj-tag', s);
        b.type = 'button';
        b.addEventListener('click', () => jumpToSearch('all', s));
        wrap.append(b);
      }
      dd.append(wrap);
      dl.append(el('dt', null, '主题标签'), dd);
    }
    return dl;
  }

  function publishYear(book) {
    if (book && book._match && book._match.pubYear) return String(book._match.pubYear);
    for (const d of book.displayContents || []) {
      if (d.Item1 === '出版发行项') {
        const m = /(\d{4})/.exec(d.Item2 || '');
        if (m) return m[1];
      }
    }
    return '';
  }

  function firstAuthor(authors) {
    const first = String(authors || '').split(/[,;，；、]/)[0] || '';
    const name = first
      .replace(/^\s*[(（\[【][^)）\]】]*[)）\]】]/, '')
      .replace(/(等)?(主编|编著|编写|编译|选编|整理|编|著|译|绘|撰|校|注)+\s*$/, '')
      .trim();
    return /[《》()（）]|编委|委员会|编辑部|出版社|研究/.test(name) || name.length < 2 || name.length > 12 ? '' : name;
  }

  // ---------- states ----------
  function showState(title, desc, showRetry, customBtnLabel, customAction) {
    $('stateBox').classList.remove('hidden');
    $('resultList').classList.add('hidden');
    $('resultTable').classList.add('hidden');
    $('stateTitle').textContent = title;
    $('stateDesc').textContent = desc || '';
    const b = $('stateBtn');
    const showBtn = !!(showRetry || customBtnLabel);
    b.classList.toggle('hidden', !showBtn);
    if (customBtnLabel && customAction) {
      b.textContent = customBtnLabel;
      b.onclick = customAction;
    } else if (showRetry) {
      b.textContent = '重试';
      b.onclick = () => (hasServerFilter() ? executeQuery(state.page) : loadHome());
    }
  }

  function hideState() {
    $('stateBox').classList.add('hidden');
  }

  function busy(on) {
    $('progress').classList.toggle('hidden', !on);
  }

  let nudgeTimer = null;
  let nudgeEndHandler = null;
  function clearNudge() {
    clearTimeout(nudgeTimer);
    nudgeTimer = null;
    const b = $('bar');
    if (b) {
      if (nudgeEndHandler) {
        b.removeEventListener('animationend', nudgeEndHandler);
        nudgeEndHandler = null;
      }
      b.classList.remove('nudge');
    }
  }

  function nudge() {
    const b = $('bar');
    clearNudge();
    void b.offsetWidth;
    b.classList.add('nudge');
    nudgeEndHandler = () => clearNudge();
    b.addEventListener('animationend', nudgeEndHandler, { once: true });
    nudgeTimer = setTimeout(nudgeEndHandler, 350);
  }

  // ---------- attract / clock / idle ----------
  function buildSlides() {
    const box = $('slides');
    const dots = $('dots');
    box.innerHTML = '';
    dots.innerHTML = '';
    const custom = state.cfg.slides || [];
    let srcs = [];
    if (custom.length) srcs = custom.map((name) => `slide://img/${encodeURIComponent(name)}`);
    else if (state.cfg.useBuiltinSlides !== false) srcs = BUILTIN_SLIDES.slice();
    srcs.forEach((src, i) => {
      const d = el('div', 'slide' + (i === 0 ? ' active' : ''));
      d.style.backgroundImage = `url("${src}")`;
      box.append(d);
      dots.append(el('span', 'dot' + (i === 0 ? ' active' : '')));
    });
    $('attract').classList.toggle('plain', !srcs.length);
    dots.classList.toggle('hidden', srcs.length < 2);
    state.slideIndex = 0;
  }

  function nextSlide() {
    const slides = $('slides').children;
    if (slides.length < 2) return;
    const dots = $('dots').children;
    slides[state.slideIndex].classList.remove('active');
    dots[state.slideIndex].classList.remove('active');
    state.slideIndex = (state.slideIndex + 1) % slides.length;
    slides[state.slideIndex].classList.add('active');
    dots[state.slideIndex].classList.add('active');
  }

  function updateClock() {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    $('clockTime').textContent = `${hh}:${mm}`;
    $('clockDate').textContent = `${now.getMonth() + 1}月${now.getDate()}日 ${WEEKDAYS[now.getDay()]}`;
  }

  function showAttract() {
    const needsReload =
      !state.homeReady ||
      hasAnyFilter() ||
      state.page !== 1 ||
      state.docType !== '1' ||
      state.sortMode !== 'recommend' ||
      !state.items.length;
    state.attract = true;
    resetSession();
    updateClock();
    $('attract').classList.remove('hidden', 'leaving');
    $('idleToast').classList.add('hidden');
    if (window.api && window.api.update && window.api.update.setIdle) {
      window.api.update.setIdle({ idle: true }).catch(() => {});
    }
    if (needsReload) loadHome();
  }

  function hideAttract() {
    state.attract = false;
    state.lastActive = Date.now();
    if (window.api && window.api.update && window.api.update.setIdle) {
      window.api.update.setIdle({ idle: false }).catch(() => {});
    }
    const a = $('attract');
    a.classList.add('leaving');
    setTimeout(() => {
      if (!state.attract) a.classList.add('hidden');
    }, 350);
  }

  function resetSession() {
    state.seq++;
    state.latest = false;
    state.scope = 'all';
    state.kwScope = 'all';
    setSearchText('', 0);
    state.kw = '';
    state.parsed = null;
    state.classCode = '';
    state.yearRange = '';
    state.yearBegin = '';
    state.yearEnd = '';
    state.yearDraftBegin = '';
    state.yearDraftEnd = '';
    blurYearInput(false);
    state.publisherFilter = '';
    state.authorFilter = '';
    state.filterLoc = '';
    state.filterLang = '';
    state.filterAvail = false;
    state.sortMode = 'recommend';
    state.view = 'list';
    state.detailTab = 'holdings';
    state.selectedId = null;
    state.aiBook = null;
    state.detailWidthPx = null;
    state.sidebarWidthPx = null;
    applyPanelWidths();
    state.history = [];
    state.yearFilter.clear();
    state.holdings.clear();
    state.expandedNodes = new Set(['I']);
    busy(false);
    if (window.LibriAI) {
      window.LibriAI.close();
      window.LibriAI.resetSession(false);
    }
    syncDetailPane(true);
    closeSuggest();
    setScopeMenu(false);
    setKeyboard(false);
    $('availOnlyBtn').classList.remove('active');
    window.LibriAdmin.close();
    if (kb) kb.reset();
    setType('1', true);
    renderClcTree();
    renderYearFacets();
    renderHistory();
    syncFilterState();
    renderInput();
    if (!state.attract) loadHome();
  }

  let slideTimer = 0;
  function idleTick() {
    if (state.attract) {
      updateClock();
      if (++slideTimer >= (state.cfg.slideSeconds || 8)) {
        slideTimer = 0;
        nextSlide();
      }
      return;
    }
    if (window.LibriAdmin.isOpen() && window.LibriAdmin.busy()) {
      state.lastActive = Date.now();
      return;
    }
    const idle = (Date.now() - state.lastActive) / 1000;
    const limit = Math.max(20, state.cfg.idleSeconds || 90);
    const toast = $('idleToast');
    if (idle >= limit) showAttract();
    else if (idle >= limit - IDLE_WARN_SECONDS) {
      toast.classList.remove('hidden');
      $('idleCount').textContent = Math.ceil(limit - idle);
    } else toast.classList.add('hidden');
  }

  function activity(e) {
    if (e && e.type === 'pointermove' && e.pointerType === 'mouse' && !e.buttons) return;
    state.lastActive = Date.now();
    $('idleToast').classList.add('hidden');
  }

  // ---------- events ----------
  function bind() {
    bindResizers();
    $('scopeBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      setScopeMenu(!state.scopeOpen);
    });
    document.querySelectorAll('.scope-opt').forEach((b) =>
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        if (kb) kb.reset();
        setScope(b.dataset.scope, false);
      })
    );
    document.querySelectorAll('.doc-type').forEach((b) => b.addEventListener('click', () => setType(b.dataset.type, false)));
    document.querySelectorAll('#sortBar .seg').forEach((b) => b.addEventListener('click', () => setSort(b.dataset.sort)));
    document.querySelectorAll('#viewBar .seg').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
    document.querySelectorAll('.side-head').forEach((h) =>
      h.addEventListener('click', () => {
        const sec = h.closest('.side-section');
        if (!sec) return;
        const open = sec.classList.toggle('open');
        h.setAttribute('aria-expanded', String(open));
      })
    );
    $('yearClearBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      clearYearFilter();
    });
    $('yearBeginInput').addEventListener('click', (e) => {
      e.stopPropagation();
      focusYearInput('begin');
    });
    $('yearEndInput').addEventListener('click', (e) => {
      e.stopPropagation();
      focusYearInput('end');
    });
    $('yearApplyBtn').addEventListener('click', () => applyCustomYearRange());
    $('availOnlyBtn').addEventListener('click', () => {
      state.filterAvail = !state.filterAvail;
      syncFilterState();
      renderItemsView();
    });
    $('resetFiltersBtn').addEventListener('click', () => resetFilters(true));
    $('homeBtn').addEventListener('click', () => toggleLatest());
    $('attractBtn').addEventListener('click', () => showAttract());
    $('attractAiBtn').addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      hideAttract();
      if (!state.homeReady || !state.items.length) loadHome();
      if (window.LibriAI && window.LibriAI.isEnabled()) window.LibriAI.open();
    });
    $('kbToggle').addEventListener('click', () => {
      if (state.yearInputFocus) blurYearInput(false);
      const next = !state.kbOpen;
      setKeyboard(next);
      if (next) openSuggest();
      else closeSuggest();
    });
    Keyboard.caret.bindPointer($('searchInput'), {
      getBeforeEl: () => $('inputText'),
      getComposingEl: () => $('composing'),
      getAfterEl: () => $('inputTextAfter'),
      getKb: () => (state.yearInputFocus ? null : kb),
      getCaret: () => state.caret,
      setCaret: (pos) => searchTarget.setCaret(pos),
      onPointerDown: () => blurYearInput(false),
      onActivate: () => {
        blurYearInput(false);
        setKeyboard(true);
        openSuggest();
      },
    });
    $('searchBtn').addEventListener('click', () => {
      blurYearInput(false);
      closeSuggest();
      kb._press('submit');
    });
    $('clearBtn').addEventListener('click', () => {
      if (kb) kb.reset();
      setSearchText('', 0);
      state.kw = '';
      state.parsed = null;
      if (state.sortMode === 'relevance') state.sortMode = 'recommend';
      renderInput();
      if (state.suggestOpen) refreshSuggest();
      executeQuery(1);
    });
    $('prevPage').addEventListener('click', () => {
      if (state.page > 1) executeQuery(state.page - 1);
    });
    $('nextPage').addEventListener('click', () => {
      if (state.page < state.pageTotal) executeQuery(state.page + 1);
    });
    $('attract').addEventListener('pointerdown', (e) => {
      e.preventDefault();
      hideAttract();
      if (!state.homeReady || !state.items.length) loadHome();
    });
    $('idleStay').addEventListener('click', () => activity());

    // Close popovers when tapping outside search bar / keyboard
    document.addEventListener('pointerdown', (e) => {
      if (state.scopeOpen && !e.target.closest('#scopeWrap')) setScopeMenu(false);
      if (state.suggestOpen && !e.target.closest('#searchWrap') && !e.target.closest('#kb')) closeSuggest();
      if (state.yearInputFocus && !e.target.closest('#yearCustom') && !e.target.closest('#kb')) blurYearInput(true);
    });

    for (const ev of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'scroll']) {
      window.addEventListener(ev, activity, { passive: true, capture: true });
    }
    window.addEventListener('keydown', (e) => {
      if (state.attract) {
        if (MOD_KEYS.has(e.key)) return;
        hideAttract();
        if (!state.homeReady || !state.items.length) loadHome();
        return;
      }
      if (window.LibriAdmin.isOpen()) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const k = String(e.key || '').toLowerCase();
        if (k === 'v' && api.clipboard && api.clipboard.readText) {
          e.preventDefault();
          api.clipboard.readText().then((raw) => {
            const text = String(raw || '').replace(/[\r\n]+/g, ' ').trim();
            if (!text) return;
            if (kb) kb.reset();
            if (state.aiMode && window.LibriAI && window.LibriAI.inputTarget) {
              window.LibriAI.inputTarget.insert(text);
            } else if (state.yearInputFocus) {
              const rangeMatch = text.match(/(\d{4})\D+(\d{4})/);
              if (rangeMatch) {
                state.yearDraftBegin = rangeMatch[1];
                state.yearDraftEnd = rangeMatch[2];
                syncYearCustomUI();
              } else {
                makeYearInputTarget(state.yearInputFocus).insert(text);
              }
            } else {
              searchTarget.insert(text);
              if (!state.suggestOpen) openSuggest();
            }
          });
          return;
        }
        if ((k === 'c' || k === 'x') && api.clipboard && api.clipboard.writeText) {
          const sel = window.getSelection && window.getSelection().toString();
          if (!sel) {
            let current = '';
            if (state.aiMode && window.LibriAI && window.LibriAI.state) current = window.LibriAI.state.text || '';
            else if (state.yearInputFocus) current = state.yearInputFocus === 'begin' ? state.yearDraftBegin : state.yearDraftEnd;
            else current = state.text || '';
            if (current) {
              e.preventDefault();
              api.clipboard.writeText(current);
              if (k === 'x') {
                if (kb) kb.reset();
                if (state.aiMode && window.LibriAI && window.LibriAI.inputTarget) window.LibriAI.inputTarget.clear();
                else if (state.yearInputFocus) makeYearInputTarget(state.yearInputFocus).clear();
                else searchTarget.clear();
              }
            }
          }
          return;
        }
        return;
      }
      if (e.altKey) return;
      if (state.aiMode) {
        if (e.key === 'Escape' && kb && !kb.composing() && window.LibriAI && !window.LibriAI.state.text) {
          if (state.kbOpen) setKeyboard(false);
          else if (state.aiBook) closeDetail();
          else window.LibriAI.close();
          e.preventDefault();
          return;
        }
        if (kb && kb.handleKey(e)) {
          e.preventDefault();
        }
        return;
      }
      if (state.scopeOpen && e.key === 'Escape') {
        setScopeMenu(false);
        e.preventDefault();
        return;
      }
      if (state.suggestOpen && state.suggestItems.length && !kb.composing()) {
        if (e.key === 'ArrowDown') {
          state.suggestIndex = (state.suggestIndex + 1) % state.suggestItems.length;
          renderSuggest();
          e.preventDefault();
          return;
        }
        if (e.key === 'ArrowUp') {
          state.suggestIndex = (state.suggestIndex - 1 + state.suggestItems.length) % state.suggestItems.length;
          renderSuggest();
          e.preventDefault();
          return;
        }
        if (e.key === 'Escape') {
          closeSuggest();
          e.preventDefault();
          return;
        }
      }
      if (state.yearInputFocus) {
        if (e.key === 'Escape') {
          blurYearInput(true);
          e.preventDefault();
          return;
        }
        if (e.key === 'Tab') {
          focusYearInput(state.yearInputFocus === 'begin' ? 'end' : 'begin');
          e.preventDefault();
          return;
        }
        if (kb && kb.handleKey(e)) {
          e.preventDefault();
        }
        return;
      }
      if (kb && kb.handleKey(e)) {
        if (!state.suggestOpen && e.key.length === 1) openSuggest();
        e.preventDefault();
      }
    });
    window.addEventListener('contextmenu', (e) => {
      if (e.target && e.target.closest('#admin input, #admin textarea')) return;
      e.preventDefault();
    });
    window.addEventListener('dragstart', (e) => e.preventDefault());
    window.addEventListener('wheel', (e) => e.ctrlKey && e.preventDefault(), { passive: false });

    const brand = $('brand');
    let holdTimer = null;
    let taps = [];
    brand.addEventListener('pointerdown', (e) => {
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => {
        brand.blur();
        window.LibriAdmin.open();
      }, 3000);
      const now = Date.now();
      taps = taps.filter((t) => now - t < 2500).concat(now);
      if (taps.length >= 5) {
        taps = [];
        clearTimeout(holdTimer);
        // Prevent the subsequent mousedown default action from pulling focus back to #brand
        // after renderLogin() focuses the password input.
        e.preventDefault();
        e.stopPropagation();
        brand.blur();
        window.LibriAdmin.open();
      }
    });
    brand.addEventListener('click', (e) => {
      if (window.LibriAdmin.isOpen()) {
        e.preventDefault();
        e.stopPropagation();
      }
    });
    for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) brand.addEventListener(ev, () => clearTimeout(holdTimer));

    api.onAdminOpen((action) => {
      if (state.attract) hideAttract();
      window.LibriAdmin.open(action);
    });
    api.onAttract(() => showAttract());
    window.addEventListener('error', (e) => api.log('error', `${e.message} @${e.filename}:${e.lineno}`));
    window.addEventListener('unhandledrejection', (e) =>
      api.log('error', 'rejection ' + (e.reason && e.reason.stack ? e.reason.stack : e.reason))
    );
  }

  window.LibriApp = {
    state,
    submitSearch,
    executeQuery,
    selectClass,
    loadHome,
    toggleLatest,
    resetFilters,
    showAttract,
    hideAttract,
    setScope,
    setType,
    setSort,
    setView,
    setKeyboard,
    closeDetail,
    openSuggest,
    closeSuggest,
    searchTarget,
    kb: () => kb,
  };
  init().catch((e) => api.log('error', 'init ' + (e.stack || e)));
})();
