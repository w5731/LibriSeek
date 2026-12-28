/* Minimalist AI Book Recommendation controller:
 * - Centered single-column ask canvas when empty (zero clutter, zero clipping with keyboard)
 * - Clean 2-column split (flat book list + live right-column Shelf Finder) on results
 */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const api = window.api;
  const CLC = window.LibriCLC;

  const QUICK_PROMPTS = [
    { label: '温暖治愈散文', prompt: '推荐几本适合睡前阅读的温暖散文或短篇小说' },
    { label: '类似《三体》的科幻', prompt: '看完了《三体》，馆里还有哪些好看的硬科幻小说？' },
    { label: '悬疑推理', prompt: '推荐几本逻辑严密、口碑好的悬疑推理小说' },
    { label: '好读的中国历史', prompt: '推荐几本生动好读的中国历史普及书' },
    { label: '物理与宇宙科普', prompt: '推荐几本通俗好读的物理或宇宙科普书' },
    { label: '心理学入门', prompt: '推荐几本通俗实用的心理学入门书' },
  ];

  const st = {
    open: false,
    enabled: true,
    engineLabel: '馆藏规则引擎',
    text: '',
    caret: 0,
    sessionId: null,
    messages: [],
    busy: false,
    activeReqId: null,
    selectedBiblioId: null,
    bookMap: new Map(),
  };

  let hooks = null;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function setAiText(nextText, nextCaret) {
    const str = String(nextText == null ? '' : nextText);
    st.text = str;
    st.caret = Keyboard.caret.clamp(str, nextCaret);
  }

  const inputTarget = {
    insert(s) {
      const res = Keyboard.caret.insert(st.text, st.caret, s, 120);
      st.text = res.text;
      st.caret = res.caret;
      renderComposer(true);
    },
    backspace() {
      const res = Keyboard.caret.backspace(st.text, st.caret);
      st.text = res.text;
      st.caret = res.caret;
      renderComposer(true);
    },
    deleteForward() {
      const res = Keyboard.caret.deleteForward(st.text, st.caret);
      st.text = res.text;
      st.caret = res.caret;
      renderComposer(true);
    },
    clear() {
      setAiText('', 0);
      renderComposer(true);
    },
    setCaret(pos) {
      const next = Keyboard.caret.clamp(st.text, pos);
      if (next !== st.caret) {
        st.caret = next;
        renderComposer(true);
      } else {
        Keyboard.caret.restartBlink($('aiCaret'));
      }
    },
    moveCaret(delta) {
      this.setCaret(st.caret + delta);
    },
    submit() {
      submitPrompt();
    },
    composeChanged() {
      renderComposer(true);
    },
  };

  async function init(appHooks) {
    hooks = appHooks;
    renderQuickChips();
    bindEvents();
    api.ai.onProgress(handleProgress);
    await refreshMeta();
  }

  async function refreshMeta() {
    const r = await api.ai.meta();
    if (!r || !r.ok) return;
    const d = r.data || {};
    st.enabled = d.enabled !== false;
    st.engineLabel = d.engineLabel || '馆藏规则引擎';
    $('aiEngineBadge').textContent = st.engineLabel;
    syncVisibilityByConfig();
  }

  function syncVisibilityByConfig() {
    const on = st.enabled;
    $('modeSwitch').classList.toggle('hidden', !on);
    $('attractAiBtn').classList.toggle('hidden', !on);
    if (!on && st.open) close();
  }

  function hasConversation() {
    return st.messages.length > 0;
  }

  function open(initialPrompt, anchorBook) {
    if (!st.enabled) return;
    if (!st.open) {
      st.open = true;
      hooks && hooks.onModeChange(true, hasConversation());
    }
    syncLayoutState();
    renderComposer();

    if (initialPrompt) {
      sendQuestion(initialPrompt, anchorBook || null);
      return;
    }

    if (hasConversation() && st.selectedBiblioId && st.bookMap.has(st.selectedBiblioId)) {
      const b = st.bookMap.get(st.selectedBiblioId);
      hooks && hooks.selectAiBook(b, b._holdings);
    } else {
      hooks && hooks.clearAiBook && hooks.clearAiBook();
    }
  }

  function close() {
    if (!st.open) return;
    st.open = false;
    if (hooks) {
      hooks.setKeyboard(false);
      hooks.onModeChange(false, false);
    }
  }

  function clearSelection() {
    st.selectedBiblioId = null;
    document.querySelectorAll('#aiThread .ai-book-card.selected').forEach((card) => {
      card.classList.remove('selected');
    });
  }

  function resetSession(keepOpen) {
    if (st.activeReqId) {
      api.ai.cancel(st.activeReqId);
      st.activeReqId = null;
    }
    st.busy = false;
    setAiText('', 0);
    st.sessionId = null;
    st.messages = [];
    st.selectedBiblioId = null;
    st.bookMap.clear();
    hooks && hooks.clearAiBook && hooks.clearAiBook();
    renderThread();
    syncLayoutState();
    renderComposer();
    if (keepOpen && st.open && hooks) {
      hooks.onLayoutChange(false);
    }
  }

  function askSimilar(book) {
    if (!book || !st.enabled) return;
    const title = String(book.displayTitle || '').trim();
    open(`喜欢《${title}》，推荐风格相似的本馆好书`, {
      biblioId: book.biblioId,
      baseDocumentType: book.baseDocumentType,
      displayTitle: book.displayTitle,
      authors: book.authors,
      callNumber: book.callNumber,
      primaryClass: book.primaryClass,
      summary: book.summary,
      displayContents: book.displayContents,
    });
  }

  function syncLayoutState() {
    const empty = !hasConversation();
    $('aiStudio').classList.toggle('is-empty', empty);
    $('aiToolbar').classList.toggle('hidden', empty);
    $('aiWelcome').classList.toggle('hidden', !empty);
    $('aiWelcomeExtras').classList.toggle('hidden', !empty);
    $('aiThread').classList.toggle('hidden', empty);
    $('aiPlaceholder').textContent = empty
      ? '输入主题、书名，或想看的风格…'
      : '继续追问，或换个方向…';
    if (st.open && hooks && hooks.onLayoutChange) {
      hooks.onLayoutChange(!empty);
    }
    updateEmptyKbLift();
  }

  function updateEmptyKbLift(kbOpen) {
    const studio = $('aiStudio');
    if (!studio) return;
    const isOpen = kbOpen != null ? !!kbOpen : studio.classList.contains('kb-open');
    if (!isOpen || !st.open || hasConversation()) {
      studio.style.setProperty('--ai-kb-lift', '0px');
      studio.classList.remove('kb-crowds-chips');
      return;
    }
    const stage = $('aiStage');
    const kbEl = $('kb');
    const comp = $('aiComposer');
    const extras = $('aiWelcomeExtras');
    if (!stage || !kbEl || !comp) return;
    const kbBottom = parseFloat(getComputedStyle(kbEl).bottom) || 0;
    const kbTop = window.innerHeight - kbEl.offsetHeight - kbBottom;
    const stageRect = stage.getBoundingClientRect();
    const curPadTop = parseFloat(getComputedStyle(stage).paddingTop) || 0;
    const u = Math.min(window.innerWidth * 0.01, window.innerHeight * 0.0178);
    const basePadTop = u * 10;
    const contentToCompBottom = comp.getBoundingClientRect().bottom - stageRect.top - curPadTop;
    const naturalCompBottom = stageRect.top + basePadTop + contentToCompBottom;
    const safeGap = 16;
    const overlap = Math.max(0, Math.ceil(naturalCompBottom + safeGap - kbTop));
    studio.style.setProperty('--ai-kb-lift', `${overlap}px`);
    if (extras) {
      const contentToExtrasBottom = extras.getBoundingClientRect().bottom - stageRect.top - curPadTop;
      const actualPadTop = Math.max(u * 2, basePadTop - overlap);
      const finalExtrasBottom = stageRect.top + actualPadTop + contentToExtrasBottom;
      studio.classList.toggle('kb-crowds-chips', finalExtrasBottom > kbTop - 8);
    } else {
      studio.classList.remove('kb-crowds-chips');
    }
  }

  function syncKeyboard(kbOpen) {
    const active = !!(st.open && kbOpen);
    $('aiStudio').classList.toggle('kb-open', active);
    const btn = $('aiKbBtn');
    if (btn) {
      btn.classList.toggle('active', !!kbOpen);
      btn.setAttribute('aria-expanded', String(!!kbOpen));
    }
    const txt = $('aiKbText');
    if (txt) txt.textContent = kbOpen ? '收起' : '键盘';
    $('aiComposer').classList.toggle('focused', active);
    updateEmptyKbLift(active);
  }

  function renderComposer(restartBlink) {
    const kb = hooks && hooks.getKb ? hooks.getKb() : null;
    const compose = st.open && kb ? kb.composing() : '';
    const parts = Keyboard.caret.split(st.text, st.caret);
    st.caret = parts.caret;
    $('aiInputText').textContent = parts.before;
    $('aiComposing').textContent = compose;
    $('aiInputTextAfter').textContent = parts.after;
    $('aiPlaceholder').classList.toggle('hidden', !!(st.text || compose));
    $('aiInputClear').classList.toggle('hidden', !(st.text || compose) || st.busy);
    const inner = $('aiInputInner');
    const caretEl = $('aiCaret');
    if (!(st.text || compose) && inner) inner.scrollLeft = 0;
    else Keyboard.caret.scrollIntoView(inner, caretEl);
    if (restartBlink) Keyboard.caret.restartBlink(caretEl);
    const sendBtn = $('aiSendBtn');
    if (st.busy) {
      sendBtn.textContent = '停止';
      sendBtn.classList.add('stopping');
    } else {
      sendBtn.textContent = hasConversation() ? '发送' : '推荐';
      sendBtn.classList.remove('stopping');
    }
  }

  function renderQuickChips() {
    const box = $('aiStarterGrid');
    box.innerHTML = '';
    for (const item of QUICK_PROMPTS) {
      const b = el('button', 'ai-quick-chip', item.label);
      b.type = 'button';
      b.addEventListener('click', () => sendQuestion(item.prompt));
      box.append(b);
    }
  }

  function submitPrompt() {
    if (st.busy) {
      cancelCurrent();
      return;
    }
    const kb = hooks && hooks.getKb ? hooks.getKb() : null;
    if (kb && kb.composing()) kb._commitCompose(true);
    const q = st.text.trim().replace(/\s+/g, ' ');
    if (!q) {
      const comp = $('aiComposer');
      clearTimeout(comp._nudgeTimer);
      comp._nudgeTimer = null;
      if (comp._nudgeEnd) {
        comp.removeEventListener('animationend', comp._nudgeEnd);
        comp._nudgeEnd = null;
      }
      comp.classList.remove('nudge');
      void comp.offsetWidth;
      comp.classList.add('nudge');
      comp._nudgeEnd = () => {
        clearTimeout(comp._nudgeTimer);
        comp._nudgeTimer = null;
        if (comp._nudgeEnd) {
          comp.removeEventListener('animationend', comp._nudgeEnd);
          comp._nudgeEnd = null;
        }
        comp.classList.remove('nudge');
      };
      comp.addEventListener('animationend', comp._nudgeEnd, { once: true });
      comp._nudgeTimer = setTimeout(comp._nudgeEnd, 350);
      return;
    }
    setAiText('', 0);
    if (kb) kb.reset();
    if (hooks) hooks.setKeyboard(false);
    renderComposer();
    sendQuestion(q);
  }

  function cancelCurrent() {
    if (!st.busy || !st.activeReqId) return;
    api.ai.cancel(st.activeReqId);
    const last = st.messages[st.messages.length - 1];
    if (last && last.role === 'assistant' && last.status === 'streaming') {
      last.status = 'done';
      if (Array.isArray(last.trace)) {
        last.trace.forEach((step) => {
          if (step && step.status === 'running') {
            step.status = 'warn';
            step.result = '已中止';
          }
        });
      }
      if (!last.content) last.content = '已停止，可随时输入新的需求。';
    }
    st.busy = false;
    st.activeReqId = null;
    renderThread();
    renderComposer();
  }

  async function sendQuestion(promptText, anchorBook) {
    const clean = String(promptText || '').trim();
    if (!clean) return;
    if (st.busy && st.activeReqId) {
      await api.ai.cancel(st.activeReqId);
    }
    if (hooks) hooks.setKeyboard(false);

    clearSelection();
    hooks && hooks.clearAiBook && hooks.clearAiBook();

    if (!st.sessionId) {
      st.sessionId = `sess_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    }
    const reqId = `ai_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    st.activeReqId = reqId;
    st.busy = true;

    const userTurn = { id: reqId + '_u', role: 'user', content: clean };
    const botTurn = {
      id: reqId + '_b',
      reqId,
      role: 'assistant',
      content: '',
      books: [],
      followUps: [],
      trace: [],
      traceOpen: false,
      status: 'streaming',
      stageLabel: '思考中…',
    };
    st.messages.push(userTurn, botTurn);
    syncLayoutState();
    renderComposer();
    renderThread();
    scrollTurnIntoView(userTurn.id);

    const historyPayload = st.messages.slice(0, -1).map((m) => ({
      role: m.role,
      content: m.content,
      books:
        m.role === 'assistant' && Array.isArray(m.books)
          ? m.books.map((b) => ({
              biblioId: b.biblioId,
              displayTitle: b.displayTitle,
              authors: b.authors,
              callNumber: b.callNumber,
            }))
          : undefined,
    }));

    const r = await api.ai.ask({
      sessionId: st.sessionId,
      requestId: reqId,
      messages: historyPayload,
      prefs: {},
      anchorBook: anchorBook || null,
    });

    if (st.activeReqId !== reqId) return;
    st.busy = false;
    st.activeReqId = null;

    if (!r || !r.ok) {
      botTurn.status = 'error';
      botTurn.content = (r && r.message) || '馆藏检索暂时繁忙，请重试。';
      botTurn.followUps = ['重试'];
      botTurn.retryPrompt = clean;
      renderThread();
      renderComposer();
      scrollTurnIntoView(userTurn.id);
      return;
    }

    const data = r.data || {};
    if (data.canceled) return;

    botTurn.status = 'done';
    botTurn.content = data.reply || botTurn.content;
    botTurn.books = Array.isArray(data.books) ? data.books : [];
    botTurn.followUps = Array.isArray(data.followUps) ? data.followUps : [];
    if (Array.isArray(data.trace) && data.trace.length) {
      botTurn.trace = data.trace;
    }

    for (const b of botTurn.books) {
      st.bookMap.set(b.biblioId, b);
    }

    renderThread();
    renderComposer();
    scrollTurnIntoView(userTurn.id);
  }

  function handleProgress(ev) {
    if (!ev || ev.requestId !== st.activeReqId) return;
    const botTurn = st.messages.find((m) => m.reqId === ev.requestId);
    if (!botTurn) return;

    if (ev.type === 'stage') {
      botTurn.stageLabel = typeof ev.label === 'string' ? ev.label : '';
      const turnEl = document.querySelector(`[data-turn-id="${botTurn.id}"]`);
      const slot = turnEl && turnEl.querySelector('.ai-trace-slot');
      if (slot) renderTraceSlot(slot, botTurn);
    } else if (ev.type === 'trace' && ev.step) {
      if (!Array.isArray(botTurn.trace)) botTurn.trace = [];
      const idx = botTurn.trace.findIndex((s) => s.id === ev.step.id);
      if (idx >= 0) botTurn.trace[idx] = ev.step;
      else botTurn.trace.push(ev.step);
      const turnEl = document.querySelector(`[data-turn-id="${botTurn.id}"]`);
      const slot = turnEl && turnEl.querySelector('.ai-trace-slot');
      if (slot) renderTraceSlot(slot, botTurn);
    } else if (ev.type === 'delta') {
      botTurn.content = typeof ev.text === 'string' ? ev.text : botTurn.content + (ev.delta || '');
      const proseEl = document.querySelector(`[data-turn-id="${botTurn.id}"] .ai-prose`);
      if (proseEl) renderFormattedProse(proseEl, botTurn.content, []);
    }
  }

  function selectRecommendedBook(book, userInitiated) {
    if (!book) return;
    st.selectedBiblioId = book.biblioId;
    document.querySelectorAll('#aiThread .ai-book-card').forEach((card) => {
      card.classList.toggle('selected', Number(card.dataset.id) === book.biblioId);
    });
    if (userInitiated && api.stats && api.stats.trackView) {
      const sh = book.statsHolding || {};
      const ss = book.statsSerials || {};
      const groups = Array.isArray(book._holdings) ? book._holdings : null;
      const avail = groups
        ? groups.some((g) => g.available > 0 || g.onsite > 0)
        : (sh.normalTotal || 0) > 0 || (book.baseDocumentType === 2 && (ss.validTotal || 0) > 0);
      api.stats.trackView({
        biblioId: book.biblioId,
        title: book.displayTitle,
        authors: book.authors,
        callNumber: book.callNumber,
        primaryClass: book.primaryClass,
        source: 'ai',
        available: avail,
      });
    }
    if (hooks && hooks.selectAiBook) {
      hooks.selectAiBook(book, book._holdings, userInitiated);
    }
  }

  function renderFormattedProse(container, text, turnBooks) {
    container.innerHTML = '';
    const raw = String(text || '').trim();
    if (!raw) return;

    const booksByNorm = new Map();
    for (const b of turnBooks || []) {
      const t = String(b.displayTitle || '').split(/[:：（(]/)[0].trim();
      if (t) booksByNorm.set(t, b);
    }

    const tokenRe = /(\*\*([^*]+)\*\*|《([^《》]+)》)/g;
    let last = 0;
    let m;
    while ((m = tokenRe.exec(raw)) !== null) {
      if (m.index > last) container.append(document.createTextNode(raw.slice(last, m.index)));
      if (m[2]) {
        const inner = m[2];
        const matched = findBookByCite(inner.replace(/[《》]/g, ''), booksByNorm, turnBooks);
        if (matched) {
          const btn = el('button', 'ai-cite-btn', inner.startsWith('《') ? inner : `《${inner}》`);
          btn.type = 'button';
          btn.addEventListener('click', () => selectRecommendedBook(matched, true));
          container.append(btn);
        } else {
          container.append(el('strong', null, inner));
        }
      } else if (m[3]) {
        const matched = findBookByCite(m[3], booksByNorm, turnBooks);
        if (matched) {
          const btn = el('button', 'ai-cite-btn', `《${m[3]}》`);
          btn.type = 'button';
          btn.addEventListener('click', () => selectRecommendedBook(matched, true));
          container.append(btn);
        } else {
          container.append(el('span', 'ai-cite', `《${m[3]}》`));
        }
      }
      last = m.index + m[0].length;
    }
    if (last < raw.length) container.append(document.createTextNode(raw.slice(last)));
  }

  function findBookByCite(citeTitle, booksByNorm, turnBooks) {
    if (!citeTitle || !Array.isArray(turnBooks) || !turnBooks.length) return null;
    if (booksByNorm.has(citeTitle)) return booksByNorm.get(citeTitle);
    const low = citeTitle.toLowerCase();
    return (
      turnBooks.find((b) => String(b.displayTitle || '').toLowerCase().startsWith(low)) ||
      turnBooks.find((b) => String(b.displayTitle || '').toLowerCase().includes(low)) ||
      null
    );
  }

  function renderThread() {
    const box = $('aiThread');
    box.innerHTML = '';
    const lastIdx = st.messages.length - 1;
    st.messages.forEach((msg, idx) => {
      if (msg.role === 'user') {
        const wrap = el('div', 'ai-turn ai-turn-user');
        wrap.dataset.turnId = msg.id;
        wrap.append(el('div', 'ai-user-bubble', msg.content));
        box.append(wrap);
      } else {
        box.append(buildAssistantTurn(msg, idx === lastIdx));
      }
    });
  }

  const TRACE_ICONS = {
    web: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><line x1="3" y1="12" x2="21" y2="12"/><path d="M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>',
    catalog: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="16.5" y1="16.5" x2="21" y2="21"/></svg>',
    holdings: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>',
    think: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/></svg>',
    fallback: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
    check: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
    chev: '<svg class="ai-trace-chev" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 6 15 12 9 18"/></svg>',
  };

  function formatDuration(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
    if (ms < 1000) return `${ms} ms`;
    return `${(ms / 1000).toFixed(1)}s`;
  }

  function summarizeTraceKinds(steps) {
    const shortName = { web: '联网搜索', catalog: '检索馆藏', holdings: '核验在架', think: '深度思考', fallback: '引擎切换' };
    const seen = [];
    for (const s of steps) {
      const label = shortName[s.kind] || s.title;
      if (label && seen.indexOf(label) < 0) seen.push(label);
    }
    return seen.slice(0, 4).join(' · ');
  }

  function renderTraceSlot(slot, msg) {
    slot.innerHTML = '';
    const steps = Array.isArray(msg.trace) ? msg.trace : [];
    const isStreaming = msg.status === 'streaming';

    if (!isStreaming && !steps.length) {
      slot.classList.add('hidden');
      return;
    }
    if (isStreaming && !steps.length && !msg.stageLabel) {
      slot.classList.add('hidden');
      return;
    }
    slot.classList.remove('hidden');

    // Before any tool step begins during streaming, show a lightweight non-collapsible live status pill
    if (isStreaming && !steps.length) {
      const pill = el('div', 'ai-trace-live');
      pill.append(el('span', 'ai-pulse-dot'), el('span', 'ai-stage-text', msg.stageLabel || '思考中…'));
      slot.append(pill);
      return;
    }

    const totalMs = steps.reduce((sum, s) => sum + (typeof s.ms === 'number' && s.ms > 0 ? s.ms : 0), 0);
    const hasRunning = isStreaming && steps.some((s) => s.status === 'running');
    const isLiveBusy = isStreaming && (hasRunning || !!msg.stageLabel);
    const wrap = el('div', 'ai-trace' + (msg.traceOpen ? ' open' : '') + (isLiveBusy ? ' is-running' : ''));

    const toggle = el('button', 'ai-trace-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(!!msg.traceOpen));

    const left = el('span', 'ai-trace-toggle-left');
    if (isLiveBusy) {
      left.append(el('span', 'ai-pulse-dot'));
      const liveText = msg.stageLabel || (steps[steps.length - 1] && steps[steps.length - 1].title + '…') || '处理中…';
      left.append(el('span', 'ai-trace-summary', liveText));
    } else {
      const ico = el('span', 'ai-trace-done-ico');
      ico.innerHTML = TRACE_ICONS.check;
      const kinds = summarizeTraceKinds(steps);
      const summary = kinds ? `已执行 ${steps.length} 个步骤 · ${kinds}` : `已执行 ${steps.length} 个步骤`;
      left.append(ico, el('span', 'ai-trace-summary', summary));
    }

    const right = el('span', 'ai-trace-toggle-right');
    if (isLiveBusy) {
      right.append(el('span', 'ai-trace-count', `${steps.length} 步`));
    } else if (totalMs > 0) {
      right.append(el('span', 'ai-trace-total-ms', formatDuration(totalMs)));
    }
    const chevWrap = el('span', 'ai-trace-chev-wrap');
    chevWrap.innerHTML = TRACE_ICONS.chev;
    right.append(chevWrap);

    toggle.append(left, right);
    toggle.addEventListener('click', () => {
      msg.traceOpen = !msg.traceOpen;
      wrap.classList.toggle('open', msg.traceOpen);
      toggle.setAttribute('aria-expanded', String(msg.traceOpen));
    });
    wrap.append(toggle);

    const body = el('div', 'ai-trace-body');
    const inner = el('div', 'ai-trace-body-inner');
    const list = el('ol', 'ai-trace-list');

    steps.forEach((step) => {
      const stCls = step.status === 'running' ? 'is-running' : step.status === 'warn' ? 'is-warn' : 'is-done';
      const li = el('li', 'ai-trace-step ' + stCls);

      const node = el('span', 'ai-trace-node');
      if (step.status === 'running') {
        node.append(el('span', 'ai-pulse-dot'));
      } else {
        node.innerHTML = TRACE_ICONS[step.kind] || TRACE_ICONS.catalog;
      }

      const content = el('div', 'ai-trace-content');
      const head = el('div', 'ai-trace-head');
      head.append(el('span', 'ai-trace-title', step.title || '执行步骤'));
      if (step.result) {
        head.append(el('span', 'ai-trace-badge', step.result));
      } else if (step.status === 'running') {
        head.append(el('span', 'ai-trace-badge running', '执行中…'));
      }
      if (typeof step.ms === 'number' && step.ms > 0) {
        head.append(el('span', 'ai-trace-ms', formatDuration(step.ms)));
      }
      content.append(head);

      if (step.args) {
        content.append(el('div', 'ai-trace-args', step.args));
      }
      if (Array.isArray(step.items) && step.items.length) {
        const sub = el('ul', 'ai-trace-items');
        for (const it of step.items) {
          sub.append(el('li', null, it));
        }
        content.append(sub);
      }

      li.append(node, content);
      list.append(li);
    });

    inner.append(list);
    body.append(inner);
    wrap.append(body);
    slot.append(wrap);
  }

  function buildAssistantTurn(msg, isLatest) {
    const wrap = el('article', 'ai-turn ai-turn-bot');
    wrap.dataset.turnId = msg.id;

    const traceSlot = el('div', 'ai-trace-slot');
    renderTraceSlot(traceSlot, msg);
    wrap.append(traceSlot);

    const prose = el('div', 'ai-prose' + (msg.status === 'error' ? ' is-error' : ''));
    renderFormattedProse(prose, msg.content, msg.books);
    if (msg.content || msg.status === 'streaming') wrap.append(prose);

    if (Array.isArray(msg.books) && msg.books.length) {
      const list = el('div', 'ai-book-list');
      msg.books.forEach((book, idx) => list.append(buildBookRow(book, idx)));
      wrap.append(list);
    }

    if (isLatest && msg.status !== 'streaming' && Array.isArray(msg.followUps) && msg.followUps.length) {
      const fWrap = el('div', 'ai-followups');
      msg.followUps.forEach((fText, idx) => {
        const isRefresh = /换一批/.test(fText);
        const btn = el('button', 'ai-followup-chip' + (isRefresh ? ' refresh' : ''), isRefresh ? `↻ ${fText}` : fText);
        btn.type = 'button';
        btn.addEventListener('click', () => {
          if (msg.status === 'error' && msg.retryPrompt && idx === 0) sendQuestion(msg.retryPrompt);
          else sendQuestion(fText);
        });
        fWrap.append(btn);
      });
      wrap.append(fWrap);
    }

    return wrap;
  }

  function buildBookRow(book, idx) {
    const info = book._ai || {};
    const isSel = st.selectedBiblioId === book.biblioId;
    const card = el('div', 'ai-book-card' + (isSel ? ' selected' : ''));
    card.dataset.id = String(book.biblioId);
    card.style.setProperty('--spine', CLC.spineColor(book.callNumber, book.primaryClass));

    // Line 1: Index + Title (+ DocType badge for periodicals/non-books) + Call Number
    const top = el('div', 'ai-card-top');
    const title = el('div', 'ai-card-title');
    title.append(el('span', 'row-num', `${idx + 1}.`), document.createTextNode(book.displayTitle || '（无题名）'));
    const isSerial = book.baseDocumentType === 2 || !!info.isSerial;
    const docBadge = isSerial ? '期刊' : info.docTypeLabel && info.docTypeLabel !== '图书' ? info.docTypeLabel : '';
    if (docBadge) title.append(el('span', 'ai-doc-badge', docBadge));
    top.append(title);
    if (book.callNumber) top.append(el('span', 'row-call', book.callNumber));
    card.append(top);

    // Line 2: Author · Year · Pages · Live Shelf Availability (single clean horizontal strip)
    const meta = el('div', 'ai-card-meta');
    const brief = [
      String(book.authors || '').split(/[;；]/)[0].trim(),
      info.pubYear ? String(info.pubYear) : '',
      info.pages ? `${info.pages}页` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    if (brief) meta.append(el('span', null, brief));
    appendPrimaryHolding(meta, book._holdings, book, info);
    card.append(meta);

    // Line 3: Concise 1-sentence reason (no box, no pills)
    if (info.reason) {
      card.append(el('div', 'ai-card-reason', info.reason));
    }

    card.addEventListener('click', () => {
      if (st.selectedBiblioId === book.biblioId) {
        clearSelection();
        hooks && hooks.clearAiBook && hooks.clearAiBook();
        return;
      }
      selectRecommendedBook(book, true);
    });
    return card;
  }

  function appendPrimaryHolding(container, groups, book, info) {
    const isSerial = book.baseDocumentType === 2 || !!info.isSerial;
    if (Array.isArray(groups) && groups.length) {
      const g = groups[0];
      const ok = g.available > 0 || g.onsite > 0;
      const s = el('span', 'loc' + (ok ? '' : ' out'));
      s.append(el('span', 'loc-dot'), el('b', null, g.location));
      const n =
        g.available > 0
          ? `可借 ${g.available}/${g.total}`
          : g.onsite > 0
          ? `阅览 ${g.onsite}${isSerial ? '期' : '册'}`
          : '借完';
      s.append(el('span', 'loc-n', n));
      container.append(s);
      return;
    }
    const sh = book.statsHolding || {};
    const ss = book.statsSerials || {};
    const valid = info.validTotal || (Number(sh.validTotal) || 0) + (Number(ss.validTotal) || 0);
    const avail = info.availCount || Number(sh.normalTotal) || 0;
    const onsite = info.onsiteCount || (isSerial ? Number(ss.validTotal) || 0 : 0);
    if (valid > 0) {
      const ok = avail > 0 || onsite > 0;
      const s = el('span', 'loc' + (ok ? '' : ' out'));
      const label = avail > 0 ? `可借 ${avail}/${valid}` : onsite > 0 ? `阅览 ${onsite}${isSerial ? '期' : '册'}` : '借完';
      s.append(el('span', 'loc-dot'), el('span', 'loc-n', label));
      container.append(s);
    }
  }

  function scrollTurnIntoView(turnId) {
    const sc = $('aiThread');
    if (!sc) return;
    requestAnimationFrame(() => {
      const target = turnId ? sc.querySelector(`[data-turn-id="${turnId}"]`) : null;
      if (target) sc.scrollTop = Math.max(0, target.offsetTop - 10);
      else sc.scrollTop = sc.scrollHeight;
    });
  }

  function bindEvents() {
    $('modeCatalogBtn').addEventListener('click', () => close());
    $('aiToggleBtn').addEventListener('click', () => open());
    $('aiClearChatBtn').addEventListener('click', () => resetSession(true));

    Keyboard.caret.bindPointer($('aiInput'), {
      getBeforeEl: () => $('aiInputText'),
      getComposingEl: () => $('aiComposing'),
      getAfterEl: () => $('aiInputTextAfter'),
      getKb: () => (hooks && hooks.getKb ? hooks.getKb() : null),
      getCaret: () => st.caret,
      setCaret: (pos) => inputTarget.setCaret(pos),
      onActivate: () => hooks && hooks.setKeyboard(true),
    });
    $('aiKbBtn').addEventListener('click', () => hooks && hooks.setKeyboard(!hooks.isKbOpen()));
    $('aiInputClear').addEventListener('click', () => {
      const kb = hooks && hooks.getKb ? hooks.getKb() : null;
      if (kb) kb.reset();
      setAiText('', 0);
      renderComposer(true);
    });
    $('aiSendBtn').addEventListener('click', () => submitPrompt());
    window.addEventListener('resize', () => updateEmptyKbLift());
    const kbEl = $('kb');
    if (kbEl && typeof ResizeObserver === 'function') {
      new ResizeObserver(() => updateEmptyKbLift()).observe(kbEl);
    }
  }

  window.LibriAI = {
    init,
    open,
    close,
    clearSelection,
    resetSession,
    refreshMeta,
    askSimilar,
    syncKeyboard,
    inputTarget,
    isOpen: () => st.open,
    isEnabled: () => st.enabled,
    hasConversation,
    state: st,
  };
})();
