/* Ergonomic floating dockable touchscreen keyboard:
 * - Full Pinyin (26-key), T9 9-key Pinyin, Handwriting (square 米字格), English, Number
 * - Left / Center / Right dock switching for wide lobby touchscreens
 * - Big candidate paging buttons, long-press backspace repeat, crisp SVG icons
 */
(function () {
  'use strict';

  const ICONS = {
    back: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 6H9l-6 6 6 6h12a1 1 0 0 0 1-1V7a1 1 0 0 0-1-1z"/><line x1="17" y1="9" x2="11" y2="15"/><line x1="11" y1="9" x2="17" y2="15"/></svg>',
    shift: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4l8 8h-5v8H9v-8H4z"/></svg>',
    search: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><line x1="16.5" y1="16.5" x2="21" y2="21"/></svg>',
    hide: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
    chevDown: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
    close: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>',
    left: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="5" width="18" height="14" rx="2"/><rect x="5" y="12" width="7" height="5" rx="1" fill="currentColor" stroke="none"/></svg>',
    center: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="5" width="18" height="14" rx="2"/><rect x="8.5" y="12" width="7" height="5" rx="1" fill="currentColor" stroke="none"/></svg>',
    right: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="5" width="18" height="14" rx="2"/><rect x="12" y="12" width="7" height="5" rx="1" fill="currentColor" stroke="none"/></svg>',
  };

  const LAYOUTS = {
    py: [
      ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
      ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'],
      [{ k: 'clear', label: '清空', wide: 1.45 }, 'z', 'x', 'c', 'v', 'b', 'n', 'm', { k: 'back', icon: 'back', wide: 1.65 }],
    ],
    en: [
      ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
      ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
      ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', '/'],
      [{ k: 'shift', icon: 'shift', wide: 1.4 }, 'z', 'x', 'c', 'v', 'b', 'n', 'm', '.', '-', { k: 'back', icon: 'back', wide: 1.4 }],
    ],
    num: [
      ['1', '2', '3', { k: 'back', icon: 'back' }],
      ['4', '5', '6', '-'],
      ['7', '8', '9', 'X'],
      [{ k: 'clear', label: '清空' }, '0', '.', '/'],
    ],
  };

  const T9_KEYS = [
    { d: '1', sub: '分词' }, { d: '2', sub: 'ABC' }, { d: '3', sub: 'DEF' },
    { d: '4', sub: 'GHI' }, { d: '5', sub: 'JKL' }, { d: '6', sub: 'MNO' },
    { d: '7', sub: 'PQRS' }, { d: '8', sub: 'TUV' }, { d: '9', sub: 'WXYZ' },
  ];

  const MODE_LABELS = { py: '全拼', t9: '九宫格', hw: '手写', en: '英文', num: '数字' };
  const HW_SYMS = ['·', '：', '《', '》', '，', '—'];

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function Keyboard(root, opts) {
    this.root = root;
    this.ime = opts.ime;
    this.modes = opts.modes || ['py', 't9', 'hw', 'en', 'num'];
    this.mode = this.modes[0];
    this.dock = opts.dock || 'center';
    this.allowDock = opts.allowDock !== false;
    this.onHide = opts.onHide || null;
    this.target = null;
    this.compose = '';
    this.t9Locked = '';
    this.t9Syls = [];
    this.cands = [];
    this.assoc = null;
    this.caps = false;
    this.strokes = [];
    this.submitLabel = opts.submitLabel || '检索';
    this.repeatTimer = null;
    this.repeatInt = null;
    this._build();
  }

  Keyboard.prototype._build = function () {
    const r = this.root;
    r.innerHTML = '';
    r.classList.add('kb-dock-' + this.dock);

    // Top toolbar: mode switcher + dock position + close button
    this.toolbar = el('div', 'kb-top');
    const modeTabs = el('div', 'kb-modes');
    modeTabs.setAttribute('role', 'tablist');
    modeTabs.setAttribute('aria-label', '输入模式');
    this.modeBtns = {};
    for (const m of this.modes) {
      const b = el('button', 'kb-mode', MODE_LABELS[m]);
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', 'false');
      b.addEventListener('click', () => this.setMode(m));
      this.modeBtns[m] = b;
      modeTabs.append(b);
    }
    const tools = el('div', 'kb-tools');
    if (this.allowDock) {
      const dockGroup = el('div', 'kb-dock-group');
      dockGroup.setAttribute('role', 'group');
      dockGroup.setAttribute('aria-label', '键盘停靠位置');
      this.dockBtns = {};
      for (const [pos, title] of [['left', '靠左'], ['center', '居中'], ['right', '靠右']]) {
        const b = el('button', 'kb-tool-btn', '');
        b.type = 'button';
        b.title = title;
        b.setAttribute('aria-label', `键盘${title}`);
        b.setAttribute('aria-pressed', 'false');
        b.innerHTML = ICONS[pos];
        b.addEventListener('click', () => this.setDock(pos));
        this.dockBtns[pos] = b;
        dockGroup.append(b);
      }
      tools.append(dockGroup);
    }
    if (this.onHide) {
      const hideBtn = el('button', 'kb-hide-btn');
      hideBtn.type = 'button';
      hideBtn.setAttribute('aria-label', '收起键盘');
      hideBtn.innerHTML = ICONS.hide + '<span>收起</span>';
      hideBtn.addEventListener('click', () => this.onHide());
      tools.append(hideBtn);
    }
    this.toolbar.append(modeTabs, tools);

    // Unified minimal candidate stage (single clean surface, no nested boxes)
    this.candStage = el('div', 'cand-stage');

    // Minimal frameless pinyin segmentation line (shown cleanly inside top of candStage when composing)
    this.pyStrip = el('div', 'py-strip hidden');
    this.pyScroll = el('div', 'py-scroll');
    this.pyTokens = el('div', 'py-tokens');
    this.pyScroll.append(this.pyTokens);
    this.pyActions = el('div', 'py-actions');
    this.pyUnsplitBtn = el('button', 'py-link-btn hidden', '还原');
    this.pyUnsplitBtn.type = 'button';
    this.pyUnsplitBtn.title = '清除手动分词符';
    this.pyUnsplitBtn.addEventListener('click', () => this._clearManualSplits());
    this.pyClearBtn = el('button', 'py-clear-btn');
    this.pyClearBtn.type = 'button';
    this.pyClearBtn.title = '清空当前拼音';
    this.pyClearBtn.setAttribute('aria-label', '清空拼音');
    this.pyClearBtn.innerHTML = ICONS.close;
    this.pyClearBtn.addEventListener('click', () => {
      this.compose = '';
      this.t9Locked = '';
      this.t9Syls = [];
      this.assoc = null;
      this._updateCompose();
    });
    this.pyActions.append(this.pyUnsplitBtn, this.pyClearBtn);
    this.pyStrip.append(this.pyScroll, this.pyActions);

    // Clean spacious candidate strip
    this.candBar = el('div', 'cand-bar');
    this.candPinyin = el('div', 'cand-pinyin hidden');
    this.candPrev = el('button', 'cand-nav hidden', '‹');
    this.candPrev.type = 'button';
    this.candPrev.setAttribute('aria-label', '上一页候选词');
    this.candList = el('div', 'cand-list');
    this.candNext = el('button', 'cand-nav hidden', '›');
    this.candNext.type = 'button';
    this.candNext.setAttribute('aria-label', '下一页候选词');
    this.candMore = el('button', 'cand-more hidden');
    this.candMore.type = 'button';
    this.candMore.title = '展开全部候选';
    this.candMore.setAttribute('aria-label', '展开全部候选');
    this.candMore.setAttribute('aria-expanded', 'false');
    this.candMore.innerHTML = ICONS.chevDown;
    this.candBar.append(this.candPinyin, this.candPrev, this.candList, this.candNext, this.candMore);
    this.candStage.append(this.pyStrip, this.candBar);

    this.candPanel = el('div', 'cand-panel hidden');
    this._panelRenderedCount = 0;
    this._panelWords = [];
    this.candPanel.addEventListener('scroll', () => this._maybeLoadMorePanel(), { passive: true });

    // Keyboard body
    this.body = el('div', 'kb-body');
    this.keys = el('div', 'keys');

    // T9 workspace (syllable sidebar + 3x3 grid + side actions)
    this.t9Wrap = el('div', 't9-wrap hidden');
    this.t9SylBox = el('div', 't9-syls');
    const t9Grid = el('div', 't9-grid');
    this.t9SplitBtn = null;
    for (const item of T9_KEYS) {
      const b = el('button', 'key t9-key');
      b.type = 'button';
      b.append(el('span', 't9-d', item.d), el('span', 't9-sub', item.sub));
      if (item.d === '1') this.t9SplitBtn = b;
      this._wirePress(b, () => this._pressT9(item.d));
      t9Grid.append(b);
    }
    const t9Side = el('div', 't9-side');
    const t9Back = el('button', 'key fn');
    t9Back.type = 'button';
    t9Back.title = '长按连删';
    t9Back.setAttribute('aria-label', '退格');
    t9Back.innerHTML = ICONS.back;
    this._wireBackspace(t9Back);
    const t9Clear = el('button', 'key fn', '清空');
    t9Clear.type = 'button';
    this._wirePress(t9Clear, () => this._press('clear'));
    const t9Space = el('button', 'key fn', '选首词');
    t9Space.type = 'button';
    this.t9PickBtn = t9Space;
    this._wirePress(t9Space, () => this._press('space'));
    t9Side.append(t9Back, t9Clear, t9Space);
    this.t9Wrap.append(this.t9SylBox, t9Grid, t9Side);

    // Handwriting workspace (clean punctuation + true square 米字格 + actions)
    this.hw = el('div', 'hw hidden');
    const hwLeft = el('div', 'hw-left');
    this.hwTipEl = el('div', 'hw-tip', '支持连笔书写');
    hwLeft.append(this.hwTipEl);
    const syms = el('div', 'hw-syms');
    for (const s of HW_SYMS) {
      const b = el('button', 'key fn hw-sym', s);
      b.type = 'button';
      this._wirePress(b, () => {
        if (!this.target) return;
        this.target.insert(s);
        this.target.changed && this.target.changed();
      });
      syms.append(b);
    }
    hwLeft.append(syms);
    const padWrap = el('div', 'hw-pad-wrap');
    const canvas = document.createElement('canvas');
    const hint = el('div', 'hw-hint', '在此书写');
    padWrap.append(canvas, hint);
    const hwSide = el('div', 'hw-side');
    const hwUndo = el('button', 'key fn', '撤销一笔');
    hwUndo.type = 'button';
    this.hwUndoBtn = hwUndo;
    hwUndo.addEventListener('click', () => {
      this.strokes.pop();
      this._redraw();
      this._recognize();
    });
    const hwClear = el('button', 'key fn', '重写');
    hwClear.type = 'button';
    this.hwClearBtn = hwClear;
    hwClear.addEventListener('click', () => {
      this._clearPad();
      this._renderCands();
    });
    const hwBack = el('button', 'key fn');
    hwBack.type = 'button';
    hwBack.setAttribute('aria-label', '退格');
    hwBack.innerHTML = ICONS.back + '<span>退格</span>';
    hwBack.addEventListener('click', () => {
      if (this.strokes.length) {
        this._clearPad();
        this._renderCands();
      } else this._press('back');
    });
    hwSide.append(hwUndo, hwClear, hwBack);
    this.hw.append(hwLeft, padWrap, hwSide);
    this.body.append(this.keys, this.t9Wrap, this.hw);

    // Bottom action row
    this.bottom = el('div', 'kb-bottom');
    this.sepBtn = el('button', 'key fn kb-sep');
    this.sepBtn.type = 'button';
    this.sepBtn.title = "插入 ' 手动分隔拼音（也可直接点击上方拼音切分）";
    this.sepBtn.setAttribute('aria-label', '分词分隔符');
    this.sepBtn.append(el('span', 'kb-sep-mark', "'"), el('span', 'kb-sep-sub', '分词'));
    this._wirePress(this.sepBtn, () => this._press('sep'));
    this.spaceBtn = el('button', 'key kb-space', '空格');
    this.spaceBtn.type = 'button';
    this._wirePress(this.spaceBtn, () => this._press('space'));
    this.submitBtn = el('button', 'key kb-submit');
    this.submitBtn.type = 'button';
    this.submitBtn.innerHTML = `<span>${this.submitLabel}</span>`;
    this._wirePress(this.submitBtn, () => this._press('submit'));
    this.bottom.append(this.sepBtn, this.spaceBtn, this.submitBtn);

    r.append(this.toolbar, this.candStage, this.candPanel, this.body, this.bottom);

    this.candList.addEventListener('scroll', () => this._updateCandNav(), { passive: true });
    this.candPrev.addEventListener('click', () => {
      this.candList.scrollBy({ left: -Math.max(180, this.candList.clientWidth * 0.72), behavior: 'smooth' });
    });
    this.candNext.addEventListener('click', () => {
      this.candList.scrollBy({ left: Math.max(180, this.candList.clientWidth * 0.72), behavior: 'smooth' });
    });
    this.candMore.addEventListener('click', () => this._togglePanel());
    this.canvas = canvas;
    this.hwHint = hint;
    this._bindCanvas();
    r.addEventListener('mousedown', (e) => e.preventDefault());
    this.setDock(this.dock);
    this.setMode(this.mode);
  };

  Keyboard.prototype._wirePress = function (btn, fn) {
    btn.addEventListener('pointerdown', () => btn.classList.add('pressed'));
    const clear = () => btn.classList.remove('pressed');
    btn.addEventListener('pointerup', clear);
    btn.addEventListener('pointerleave', clear);
    btn.addEventListener('pointercancel', clear);
    btn.addEventListener('click', fn);
  };

  Keyboard.prototype._stopRepeat = function () {
    clearTimeout(this.repeatTimer);
    clearInterval(this.repeatInt);
    this.repeatTimer = null;
    this.repeatInt = null;
  };

  Keyboard.prototype._wireBackspace = function (btn) {
    let repeated = false;
    btn.addEventListener('pointerdown', () => {
      btn.classList.add('pressed');
      repeated = false;
      this._stopRepeat();
      this.repeatTimer = setTimeout(() => {
        repeated = true;
        this.repeatInt = setInterval(() => this._press('back'), 75);
      }, 420);
    });
    const end = () => {
      btn.classList.remove('pressed');
      this._stopRepeat();
    };
    btn.addEventListener('pointerup', end);
    btn.addEventListener('pointerleave', end);
    btn.addEventListener('pointercancel', end);
    btn.addEventListener('click', () => {
      if (!repeated) this._press('back');
    });
  };

  Keyboard.prototype.setDock = function (pos) {
    if (!['left', 'center', 'right'].includes(pos)) return;
    this.dock = pos;
    this.root.classList.remove('kb-dock-left', 'kb-dock-center', 'kb-dock-right');
    this.root.classList.add('kb-dock-' + pos);
    if (this.dockBtns) {
      for (const k in this.dockBtns) {
        const on = k === pos;
        this.dockBtns[k].classList.toggle('active', on);
        this.dockBtns[k].setAttribute('aria-pressed', String(on));
      }
    }
  };

  Keyboard.prototype.setTarget = function (t) {
    this._commitCompose(false);
    this.target = t;
    this._clearPad();
    this._renderCands();
  };

  Keyboard.prototype.setSubmitLabel = function (label) {
    this.submitLabel = label || '检索';
    if (this.submitBtn) {
      this.submitBtn.innerHTML = '';
      this.submitBtn.append(el('span', null, this.submitLabel));
    }
  };

  Keyboard.prototype.setMode = function (m) {
    if (this.modes.indexOf(m) < 0) return;
    this._commitCompose(false);
    this._clearPad();
    this.t9Locked = '';
    this.t9Syls = [];
    this.mode = m;
    for (const k in this.modeBtns) {
      const on = k === m;
      this.modeBtns[k].classList.toggle('active', on);
      this.modeBtns[k].setAttribute('aria-selected', String(on));
    }
    this.root.dataset.mode = m;
    const usesCands = m === 'py' || m === 't9' || m === 'hw';
    this.root.classList.toggle('no-cands', !usesCands);
    this.sepBtn.classList.toggle('hidden', m !== 'py');
    this.keys.classList.toggle('hidden', m === 'hw' || m === 't9');
    this.t9Wrap.classList.toggle('hidden', m !== 't9');
    this.hw.classList.toggle('hidden', m !== 'hw');
    if (m === 't9') this._renderT9Syls();
    else if (m === 'hw') requestAnimationFrame(() => this._sizeCanvas());
    else this._renderKeys();
    this._renderCands();
  };

  Keyboard.prototype._renderKeys = function () {
    const layout = LAYOUTS[this.mode];
    if (!layout) return;
    this.keys.innerHTML = '';
    this.keys.dataset.layout = this.mode;
    for (const row of layout) {
      const rowEl = el('div', 'key-row');
      for (const item of row) {
        const k = typeof item === 'string' ? { k: item } : item;
        const isChar = k.k.length === 1;
        const b = el('button', 'key' + (isChar ? '' : ' fn') + (k.k === 'shift' && this.caps ? ' on' : ''));
        b.type = 'button';
        if (k.icon && ICONS[k.icon]) b.innerHTML = ICONS[k.icon];
        else {
          let label = k.label || k.k;
          if (isChar && this.mode === 'en' && /[a-z]/.test(k.k)) label = this.caps ? k.k.toUpperCase() : k.k;
          b.textContent = label;
        }
        if (k.wide) b.style.flexGrow = k.wide;
        if (k.k === 'back') this._wireBackspace(b);
        else this._wirePress(b, () => this._press(k.k));
        rowEl.append(b);
      }
      this.keys.append(rowEl);
    }
  };

  Keyboard.prototype._pressT9 = function (d) {
    if (d === '1') {
      if (this.compose) this._pick(0);
      return;
    }
    if (this.compose.length < 24) this.compose += d;
    this.assoc = null;
    this._updateCompose();
  };

  Keyboard.prototype._renderT9Syls = function () {
    this.t9SylBox.innerHTML = '';
    if (!this.compose) {
      this.t9SylBox.append(el('div', 't9-hint', '拼音筛选'));
      return;
    }
    for (const syl of this.t9Syls) {
      const b = el('button', 't9-syl' + (this.t9Locked === syl ? ' active' : ''), syl);
      b.type = 'button';
      b.addEventListener('click', () => {
        this.t9Locked = this.t9Locked === syl ? '' : syl;
        this._updateCompose();
      });
      this.t9SylBox.append(b);
    }
    if (!this.t9Syls.length) this.t9SylBox.append(el('div', 't9-hint', '无匹配'));
  };

  Keyboard.prototype._press = function (k) {
    const t = this.target;
    if (!t) return;
    if (k === 'back') {
      if (this.compose) {
        this.compose = this.compose.slice(0, -1);
        if (!this.compose) this.t9Locked = '';
        this._updateCompose();
      } else t.backspace();
      this.assoc = null;
    } else if (k === 'clear') {
      this.compose = '';
      this.t9Locked = '';
      this.t9Syls = [];
      this.assoc = null;
      this._updateCompose();
      t.clear();
    } else if (k === 'space') {
      if (this.compose && this.cands.length) this._pick(0);
      else if (this.compose && this.mode === 'py') {
        t.insert(this.compose.replace(/'/g, ''));
        this.compose = '';
        this._updateCompose();
      } else t.insert(' ');
    } else if (k === 'submit') {
      if (this.mode === 'hw' && this._hwRecTimer) {
        clearTimeout(this._hwRecTimer);
        this._hwRecTimer = null;
        this._recognize();
      }
      if (this.mode === 'hw' && this.strokes.length && this.cands.length) this._pick(0);
      this._commitCompose(true);
      this.assoc = null;
      this._renderCands();
      t.submit();
    } else if (k === 'shift') {
      this.caps = !this.caps;
      this._renderKeys();
    } else if (k === 'sep') {
      if (this.compose && !this.compose.endsWith("'")) {
        this.compose += "'";
        this._updateCompose();
      }
    } else if (this.mode === 'py' && /^[a-z]$/.test(k)) {
      if (this.compose.length < 64) this.compose += k;
      this.assoc = null;
      this._updateCompose();
    } else {
      t.insert(this.mode === 'en' && this.caps ? k.toUpperCase() : k);
      this.assoc = null;
      this._renderCands();
    }
    t.changed && t.changed();
  };

  Keyboard.prototype.handleKey = function (e) {
    const key = e.key;
    if (key === 'Backspace') this._press('back');
    else if (key === 'Enter') this._press('submit');
    else if (key === ' ') this._press('space');
    else if (key === 'Escape') {
      if (this.compose) {
        this.compose = '';
        this.t9Locked = '';
        this.t9Syls = [];
        this.assoc = null;
        this._updateCompose();
      } else if (this.strokes.length) {
        this._clearPad();
        this._renderCands();
      } else {
        this._press('clear');
      }
    } else if (key === 'Delete') {
      if (!this.compose && this.target && this.target.deleteForward) {
        this.target.deleteForward();
        this.assoc = null;
        this._renderCands();
        this.target.changed && this.target.changed();
      }
    } else if (key === 'ArrowLeft') {
      if (!this.compose && this.target && this.target.moveCaret) {
        this.target.moveCaret(-1);
        this.assoc = null;
        this._renderCands();
      } else if (!this.compose) return false;
    } else if (key === 'ArrowRight') {
      if (!this.compose && this.target && this.target.moveCaret) {
        this.target.moveCaret(1);
        this.assoc = null;
        this._renderCands();
      } else if (!this.compose) return false;
    } else if (key === 'Home') {
      if (!this.compose && this.target && this.target.setCaret) {
        this.target.setCaret(0);
        this.assoc = null;
        this._renderCands();
      } else if (!this.compose) return false;
    } else if (key === 'End') {
      if (!this.compose && this.target && this.target.setCaret) {
        this.target.setCaret(Infinity);
        this.assoc = null;
        this._renderCands();
      } else if (!this.compose) return false;
    } else if (this.mode === 'py' && this.compose && (key === '=' || key === 'PageDown')) {
      this.candList.scrollBy({ left: Math.max(180, this.candList.clientWidth * 0.72), behavior: 'smooth' });
    } else if (this.mode === 'py' && this.compose && (key === '-' || key === 'PageUp')) {
      this.candList.scrollBy({ left: -Math.max(180, this.candList.clientWidth * 0.72), behavior: 'smooth' });
    } else if (this.mode === 'py' && this.compose && /^[1-9]$/.test(key)) {
      this._pick(Number(key) - 1);
    } else if (key.length === 1) {
      if (this.mode === 'py' && /^[a-zA-Z']$/.test(key)) this._press(key === "'" ? 'sep' : key.toLowerCase());
      else if (this.mode === 't9' && /^[2-9]$/.test(key)) this._pressT9(key);
      else {
        this.target.insert(key);
        this.target.changed && this.target.changed();
      }
    } else return false;
    return true;
  };

  Keyboard.prototype.composing = function () {
    if (this.mode === 't9' && this.t9Locked) return this.t9Locked + '·' + this.compose;
    if (this.mode === 'py' && this.compose && this.ime && typeof this.ime.describeSegmentation === 'function') {
      const info = this.ime.describeSegmentation(this.compose);
      if (info && info.formatted) {
        return info.formatted + (this.compose.endsWith("'") ? "'" : '');
      }
    }
    return this.compose;
  };

  Keyboard.prototype._updateCompose = function () {
    if (this.mode === 't9') {
      const res = this.compose ? this.ime.t9Candidates(this.compose, this.t9Locked, 160) : { syllables: [], candidates: [] };
      this.t9Syls = res.syllables;
      this.cands = res.candidates;
      this._renderT9Syls();
    } else {
      this.cands = this.compose ? this.ime.candidates(this.compose, 500) : [];
    }
    this._renderCands();
    this._syncActionStates();
    if (this.target && this.target.composeChanged) this.target.composeChanged(this.composing());
  };

  // Toggle a manual ' split at a given letter boundary index (1..cleanLetters.length-1) in compose
  Keyboard.prototype._toggleManualSplit = function (letterBoundary) {
    if (this.mode !== 'py' || !this.compose) return;
    const raw = this.compose;
    // Build list of manual split positions (indexed by count of preceding letters)
    const letters = [];
    const splits = new Set();
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === "'") {
        if (letters.length > 0) splits.add(letters.length);
      } else {
        letters.push(raw[i]);
      }
    }
    if (letterBoundary <= 0 || letterBoundary >= letters.length) return;
    if (splits.has(letterBoundary)) splits.delete(letterBoundary);
    else splits.add(letterBoundary);

    let rebuilt = '';
    for (let i = 0; i < letters.length; i++) {
      if (i > 0 && splits.has(i)) rebuilt += "'";
      rebuilt += letters[i];
    }
    if (raw.endsWith("'") && !rebuilt.endsWith("'")) rebuilt += "'";
    this.compose = rebuilt;
    this.assoc = null;
    this._updateCompose();
    this.target && this.target.changed && this.target.changed();
  };

  Keyboard.prototype._clearManualSplits = function () {
    if (!this.compose || !this.compose.includes("'")) return;
    this.compose = this.compose.replace(/'+/g, '');
    this._updateCompose();
    this.target && this.target.changed && this.target.changed();
  };

  Keyboard.prototype._applyCorrection = function () {
    const top = this.cands && this.cands[0];
    if (!top || !top.corrected || this.mode !== 'py') return;
    this.compose = top.correctedDisplay || top.corrected;
    this._updateCompose();
    this.target && this.target.changed && this.target.changed();
  };

  Keyboard.prototype._commitCompose = function (useCandidate) {
    if (!this.compose) return;
    if (useCandidate && (this.mode === 'py' || this.mode === 't9')) {
      let guard = 0;
      while (this.compose && guard++ < 20) {
        const c =
          this.mode === 't9'
            ? this.ime.t9Candidates(this.compose, this.t9Locked, 1).candidates[0]
            : this.ime.candidates(this.compose, 1)[0];
        if (!c) {
          if (this.mode === 'py') this.target && this.target.insert(this.compose.replace(/'/g, ''));
          this.compose = '';
          this.t9Locked = '';
          break;
        }
        this.target && this.target.insert(c.word);
        this.compose = this.compose.slice(c.consumed).replace(/^'+/, '');
        this.t9Locked = '';
      }
    } else if (this.mode === 'py') {
      this.target && this.target.insert(this.compose.replace(/'/g, ''));
    }
    this.compose = '';
    this.t9Locked = '';
    this.t9Syls = [];
    this._updateCompose();
  };

  Keyboard.prototype._pickRaw = function () {
    if (!this.compose || !this.target) return;
    this.target.insert(this.compose.replace(/'/g, ''));
    this.compose = '';
    this.cands = [];
    this.assoc = null;
    this._hidePanel();
    this._renderCands();
    if (this.target.composeChanged) this.target.composeChanged('');
    this.target.changed && this.target.changed();
  };

  Keyboard.prototype._pick = function (i) {
    if (this.assoc) {
      const w = this.assoc[i];
      if (w == null) return;
      this.target.insert(w);
      this.assoc = this.ime.associate(w, 16);
      this._renderCands();
      this.target.changed && this.target.changed();
      return;
    }
    const c = this.cands[i];
    if (!c) return;
    this.target.insert(c.word);
    if (this.mode === 'hw') {
      this._clearPad();
      this.assoc = this.ime.associate(c.word, 16);
      this.cands = [];
    } else if (this.mode === 't9') {
      this.compose = this.compose.slice(c.consumed);
      this.t9Locked = '';
      const res = this.compose ? this.ime.t9Candidates(this.compose, '', 160) : { syllables: [], candidates: [] };
      this.t9Syls = res.syllables;
      this.cands = res.candidates;
      this._renderT9Syls();
      this.assoc = this.compose ? null : this.ime.associate(c.word, 16);
    } else {
      this.compose = this.compose.slice(c.consumed).replace(/^'+/, '');
      this.cands = this.compose ? this.ime.candidates(this.compose, 500) : [];
      this.assoc = this.compose ? null : this.ime.associate(c.word, 16);
    }
    this._hidePanel();
    this._renderCands();
    if (this.target.composeChanged) this.target.composeChanged(this.composing());
    this.target.changed && this.target.changed();
  };

  Keyboard.prototype._renderPyStrip = function (showAssoc) {
    const isPyCompose = this.mode === 'py' && !!this.compose && !showAssoc;
    const isT9Compose = this.mode === 't9' && !!this.compose && !showAssoc;
    const showStrip = isPyCompose || isT9Compose;

    this.pyStrip.classList.toggle('hidden', !showStrip);
    this.root.classList.toggle('has-py-strip', showStrip);
    this.pyTokens.innerHTML = '';
    this.pyUnsplitBtn.classList.add('hidden');

    if (!showStrip) return;

    if (isT9Compose) {
      this.pyTokens.append(el('span', 'py-t9-code', this.composing()));
      return;
    }

    // Build clean minimal character flow (tight letters, natural space between syllables, clean jade ' for manual splits)
    const raw = this.compose;
    const segInfo =
      this.ime && typeof this.ime.describeSegmentation === 'function'
        ? this.ime.describeSegmentation(raw)
        : null;

    const letters = [];
    const manualSplits = new Set();
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === "'") {
        if (letters.length > 0) manualSplits.add(letters.length);
      } else {
        letters.push(raw[i]);
      }
    }
    const autoSplits = new Set();
    if (segInfo && segInfo.tokens && segInfo.tokens.length) {
      let acc = 0;
      for (let t = 0; t < segInfo.tokens.length - 1; t++) {
        acc += segInfo.tokens[t].t.length;
        autoSplits.add(acc);
      }
    }

    for (let i = 0; i < letters.length; i++) {
      if (i > 0) {
        const isManual = manualSplits.has(i);
        const isAuto = !isManual && autoSplits.has(i);
        if (isManual || isAuto) {
          const gap = el('button', 'py-gap ' + (isManual ? 'manual' : 'auto'), isManual ? "'" : '');
          gap.type = 'button';
          gap.dataset.pos = String(i);
          gap.title = isManual ? '点击取消分词' : "点击插入 ' 分词";
          gap.setAttribute('aria-label', isManual ? '取消分词' : '插入分词');
          gap.addEventListener('click', () => this._toggleManualSplit(i));
          this.pyTokens.append(gap);
        }
      }
      const chSpan = el('span', 'py-ch', letters[i]);
      chSpan.dataset.idx = String(i);
      chSpan.title = '轻点字母即可手动分词';
      chSpan.addEventListener('click', (ev) => {
        if (letters.length < 2) return;
        const rect = chSpan.getBoundingClientRect();
        const isRightHalf = ev.clientX >= rect.left + rect.width / 2;
        const boundary = isRightHalf ? i + 1 : i;
        if (boundary > 0 && boundary < letters.length) {
          this._toggleManualSplit(boundary);
        } else if (i === 0 && letters.length > 1) {
          this._toggleManualSplit(1);
        } else if (i === letters.length - 1 && i > 0) {
          this._toggleManualSplit(i);
        }
      });
      this.pyTokens.append(chSpan);
    }
    if (raw.endsWith("'")) {
      const trail = el('button', 'py-gap manual trailing', "'");
      trail.type = 'button';
      trail.title = '点击删除末尾分隔符';
      trail.addEventListener('click', () => {
        this.compose = this.compose.replace(/'+$/, '');
        this._updateCompose();
      });
      this.pyTokens.append(trail);
    }

    if (manualSplits.size > 0 || raw.endsWith("'")) {
      this.pyUnsplitBtn.classList.remove('hidden');
    }
    requestAnimationFrame(() => {
      if (this.pyScroll) this.pyScroll.scrollLeft = this.pyScroll.scrollWidth;
    });
  };

  Keyboard.prototype._renderCands = function () {
    const showAssoc = !this.compose && !this.strokes.length && this.assoc && this.assoc.length;
    const words = showAssoc ? this.assoc : this.cands.map((c) => c.word);
    this._renderPyStrip(showAssoc);

    this.candPinyin.innerHTML = '';
    this.candPinyin.classList.add('hidden');
    this.candList.innerHTML = '';

    if (!words.length && !this.compose && this.mode === 'hw') {
      this.candList.append(el('div', 'cand-hint', '支持楷书或连笔书写'));
    } else if (!words.length && !this.compose && this.mode === 'py') {
      this.candList.append(el('div', 'cand-hint', '拼音检索'));
    }

    const barLimit = 60;
    words.slice(0, barLimit).forEach((w, i) => {
      const b = el('button', 'cand' + (i === 0 && !showAssoc ? ' first' : ''), w);
      b.type = 'button';
      b.addEventListener('click', () => this._pick(i));
      this.candList.append(b);
    });

    if (this.mode === 'py' && this.compose) {
      const raw = this.compose.replace(/'/g, '');
      if (raw) {
        const b = el('button', 'cand raw', raw);
        b.type = 'button';
        b.title = `直接输入 "${raw}"`;
        b.addEventListener('click', () => this._pickRaw());
        this.candList.append(b);
      }
    }

    this.candList.scrollLeft = 0;
    const showPaging = words.length > 5;
    this.candPrev.classList.toggle('hidden', !showPaging);
    this.candNext.classList.toggle('hidden', !showPaging);
    this.candMore.classList.toggle('hidden', words.length <= 5);
    this.candBar.classList.toggle('assoc', !!showAssoc);
    this._hidePanel();
    this._syncActionStates();
    if (showPaging) requestAnimationFrame(() => this._updateCandNav());
  };

  Keyboard.prototype._updateCandNav = function () {
    const elList = this.candList;
    if (!elList) return;
    const maxScroll = Math.max(0, elList.scrollWidth - elList.clientWidth);
    const atStart = elList.scrollLeft <= 1;
    const atEnd = maxScroll <= 1 || elList.scrollLeft >= maxScroll - 1;
    this.candPrev.disabled = atStart;
    this.candNext.disabled = atEnd;
    this.candList.classList.toggle('fade-left', !atStart);
    this.candList.classList.toggle('fade-right', !atEnd);
  };

  Keyboard.prototype._syncActionStates = function () {
    const hasStrokes = this.strokes.length > 0;
    if (this.hwUndoBtn) this.hwUndoBtn.disabled = !hasStrokes;
    if (this.hwClearBtn) this.hwClearBtn.disabled = !hasStrokes;
    const hasCompose = !!this.compose;
    if (this.t9SplitBtn) this.t9SplitBtn.disabled = !hasCompose;
    if (this.t9PickBtn) this.t9PickBtn.disabled = !hasCompose;
    if (this.sepBtn) this.sepBtn.disabled = !hasCompose || this.compose.endsWith("'");
    if (this.spaceBtn) this.spaceBtn.textContent = '空格';
  };

  Keyboard.prototype._appendPanelBatch = function (batchSize) {
    const total = this._panelWords.length;
    const start = this._panelRenderedCount;
    const end = Math.min(total, start + batchSize);
    if (start >= end) return;
    const frag = document.createDocumentFragment();
    for (let i = start; i < end; i++) {
      const w = this._panelWords[i];
      const b = el('button', 'cand' + (i === 0 ? ' first' : ''), w);
      b.type = 'button';
      b.addEventListener('click', () => this._pick(i));
      frag.append(b);
    }
    this.candPanelGrid.append(frag);
    this._panelRenderedCount = end;
  };

  Keyboard.prototype._maybeLoadMorePanel = function () {
    if (this.candPanel.classList.contains('hidden')) return;
    if (this._panelRenderedCount >= this._panelWords.length) return;
    if (this.candPanel.scrollTop + this.candPanel.clientHeight >= this.candPanel.scrollHeight - 120) {
      this._appendPanelBatch(120);
    }
  };

  Keyboard.prototype._togglePanel = function () {
    if (!this.candPanel.classList.contains('hidden')) return this._hidePanel();
    const showAssoc = !this.compose && !this.strokes.length && this.assoc;
    const words = showAssoc ? this.assoc : this.cands.map((c) => c.word);
    this._panelWords = words;
    this._panelRenderedCount = 0;
    this.candPanel.innerHTML = '';
    const head = el('div', 'cand-panel-head');
    head.append(el('span', 'cand-panel-count', `全部 ${words.length} 项`));
    this.candPanelGrid = el('div', 'cand-panel-grid');
    this.candPanel.append(head, this.candPanelGrid);
    this._appendPanelBatch(140);
    this.candPanel.scrollTop = 0;
    if (this.candStage && this.candStage.offsetHeight > 0) {
      this.candPanel.style.top = `${this.candStage.offsetTop + this.candStage.offsetHeight + 6}px`;
    } else {
      this.candPanel.style.top = '';
    }
    this.candPanel.classList.remove('hidden');
    this.candMore.classList.add('open');
    this.candMore.title = '收起候选';
    this.candMore.setAttribute('aria-expanded', 'true');
  };

  Keyboard.prototype._hidePanel = function () {
    this.candPanel.classList.add('hidden');
    this.candMore.classList.remove('open');
    this.candMore.title = '展开全部候选';
    this.candMore.setAttribute('aria-expanded', 'false');
  };

  Keyboard.prototype.reset = function () {
    this.compose = '';
    this.t9Locked = '';
    this.t9Syls = [];
    this.cands = [];
    this.assoc = null;
    this._clearPad();
    if (this.modes[0] !== this.mode) this.setMode(this.modes[0]);
    this._renderCands();
  };

  // ---------- handwriting ----------
  Keyboard.prototype._sizeCanvas = function () {
    const c = this.canvas;
    const rect = c.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(rect.width * dpr);
    c.height = Math.round(rect.height * dpr);
    this.ctx = c.getContext('2d');
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this._redraw();
  };

  Keyboard.prototype._bindCanvas = function () {
    const c = this.canvas;
    let cur = null;
    this._hwRecTimer = null;
    const pt = (e) => {
      const r = c.getBoundingClientRect();
      const x = Math.max(0, Math.min(r.width, e.clientX - r.left));
      const y = Math.max(0, Math.min(r.height, e.clientY - r.top));
      return [x, y];
    };
    c.addEventListener('pointerdown', (e) => {
      if (!this.ctx) this._sizeCanvas();
      clearTimeout(this._hwRecTimer);
      this._hwRecTimer = null;
      try {
        c.setPointerCapture(e.pointerId);
      } catch (_) {}
      cur = [pt(e)];
      this.strokes.push(cur);
      this.hwHint.classList.add('hidden');
      this.assoc = null;
      this._redraw();
    });
    c.addEventListener('pointermove', (e) => {
      if (!cur) return;
      const p = pt(e);
      const last = cur[cur.length - 1];
      if (Math.abs(p[0] - last[0]) + Math.abs(p[1] - last[1]) < 2) return;
      cur.push(p);
      this._redraw();
    });
    const end = () => {
      if (!cur) return;
      if (cur.length === 1) cur.push([cur[0][0] + 1, cur[0][1] + 1]);
      cur = null;
      clearTimeout(this._hwRecTimer);
      this._hwRecTimer = setTimeout(() => {
        this._hwRecTimer = null;
        this._recognize();
      }, 28);
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    new ResizeObserver(() => {
      if (this.mode === 'hw') this._sizeCanvas();
    }).observe(c);
  };

  Keyboard.prototype._drawStroke = function (pts) {
    const ctx = this.ctx;
    if (!ctx || pts.length < 2) return;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#1b2621';
    let prevX = pts[0][0];
    let prevY = pts[0][1];
    let prevW = 6.2;
    for (let i = 1; i < pts.length; i++) {
      const p = pts[i];
      const mx = i < pts.length - 1 ? (p[0] + pts[i + 1][0]) / 2 : p[0];
      const my = i < pts.length - 1 ? (p[1] + pts[i + 1][1]) / 2 : p[1];
      const segDist = Math.hypot(p[0] - prevX, p[1] - prevY);
      const targetW = Math.max(4.8, Math.min(7.4, 7.2 - segDist * 0.08));
      const w = prevW * 0.65 + targetW * 0.35;
      ctx.lineWidth = w;
      ctx.beginPath();
      ctx.moveTo(prevX, prevY);
      ctx.quadraticCurveTo(p[0], p[1], mx, my);
      ctx.stroke();
      prevX = mx;
      prevY = my;
      prevW = w;
    }
  };

  Keyboard.prototype._redraw = function () {
    const ctx = this.ctx;
    if (!ctx) return;
    const r = this.canvas.getBoundingClientRect();
    ctx.clearRect(0, 0, r.width, r.height);
    ctx.save();
    ctx.strokeStyle = 'rgba(36, 58, 46, 0.16)';
    ctx.lineWidth = 1;
    ctx.setLineDash([7, 7]);
    ctx.beginPath();
    ctx.moveTo(r.width / 2, 0);
    ctx.lineTo(r.width / 2, r.height);
    ctx.moveTo(0, r.height / 2);
    ctx.lineTo(r.width, r.height / 2);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(36, 58, 46, 0.09)';
    ctx.setLineDash([5, 9]);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(r.width, r.height);
    ctx.moveTo(r.width, 0);
    ctx.lineTo(0, r.height);
    ctx.stroke();
    ctx.restore();
    for (const s of this.strokes) this._drawStroke(s);
    this._syncActionStates();
  };

  Keyboard.prototype._clearPad = function () {
    clearTimeout(this._hwRecTimer);
    this._hwRecTimer = null;
    this.strokes = [];
    if (this.hwHint) this.hwHint.classList.remove('hidden');
    if (this.hwTipEl) this.hwTipEl.textContent = '支持连笔书写';
    if (this.mode === 'hw') this.cands = [];
    this._redraw();
  };

  Keyboard.prototype._recognize = function () {
    if (!this.strokes.length) {
      this.cands = [];
      if (this.hwTipEl) this.hwTipEl.textContent = '支持连笔书写';
      this._renderCands();
      return;
    }
    const m = Keyboard.matcher();
    if (!m) return;
    if (m instanceof window.HandwritingRecognizer) {
      const matches = m.match(this.strokes, 32);
      if (this.hwTipEl) {
        this.hwTipEl.textContent = matches.length && matches[0].isCursive ? '已启用连笔识别' : '支持连笔书写';
      }
      this.cands = matches.map((x) => ({ word: x.character, consumed: 0 }));
      this._renderCands();
      return;
    }
    const analyzed = new HanziLookup.AnalyzedCharacter(this.strokes);
    m.match(analyzed, 24, (matches) => {
      this.cands = matches.map((x) => ({ word: x.character, consumed: 0 }));
      this._renderCands();
    });
  };

  let matcher = null;
  Keyboard.matcher = function () {
    if (!matcher) {
      if (!window.HANZI_MMAH) return null;
      if (window.HandwritingRecognizer) {
        const freqMap = window.PINYIN_DICT
          ? window.HandwritingRecognizer.buildFreqMapFromDict(window.PINYIN_DICT)
          : null;
        matcher = new window.HandwritingRecognizer(window.HANZI_MMAH, { freqMap });
      } else if (window.HanziLookup) {
        const d = window.HANZI_MMAH;
        HanziLookup.data.mmah = { chars: d.chars, substrokes: HanziLookup.decodeCompact(d.substrokes) };
        matcher = new HanziLookup.Matcher('mmah');
      }
    }
    return matcher;
  };

  function clampCaret(text, caret) {
    const len = Array.from(String(text || '')).length;
    if (typeof caret !== 'number' || Number.isNaN(caret)) return len;
    if (caret <= 0) return 0;
    if (caret >= len) return len;
    return Math.trunc(caret);
  }

  function splitAtCaret(text, caret) {
    const chars = Array.from(String(text || ''));
    const pos = clampCaret(text, caret);
    return {
      before: chars.slice(0, pos).join(''),
      after: chars.slice(pos).join(''),
      caret: pos,
      length: chars.length,
    };
  }

  function insertAtCaret(text, caret, chunk, maxLen) {
    const chars = Array.from(String(text || ''));
    const pos = clampCaret(text, caret);
    const add = Array.from(String(chunk || ''));
    const limit = typeof maxLen === 'number' && maxLen > 0 ? maxLen : Infinity;
    const room = Math.max(0, limit - chars.length);
    const inserted = add.slice(0, room);
    const next = chars.slice(0, pos).concat(inserted, chars.slice(pos)).join('');
    return { text: next, caret: pos + inserted.length };
  }

  function backspaceAtCaret(text, caret) {
    const chars = Array.from(String(text || ''));
    const pos = clampCaret(text, caret);
    if (pos <= 0) return { text: chars.join(''), caret: 0 };
    chars.splice(pos - 1, 1);
    return { text: chars.join(''), caret: pos - 1 };
  }

  function deleteForwardAtCaret(text, caret) {
    const chars = Array.from(String(text || ''));
    const pos = clampCaret(text, caret);
    if (pos >= chars.length) return { text: chars.join(''), caret: pos };
    chars.splice(pos, 1);
    return { text: chars.join(''), caret: pos };
  }

  function hitTestTextSpan(spanEl, clientX) {
    if (!spanEl) return { found: false, index: 0, count: 0 };
    const node = spanEl.firstChild;
    if (!node || node.nodeType !== Node.TEXT_NODE || !node.nodeValue) {
      return { found: false, index: 0, count: 0 };
    }
    const chars = Array.from(node.nodeValue);
    const range = document.createRange();
    let utf16 = 0;
    for (let i = 0; i < chars.length; i++) {
      const len = chars[i].length;
      range.setStart(node, utf16);
      range.setEnd(node, utf16 + len);
      const rect = range.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) {
        const mid = (rect.left + rect.right) / 2;
        if (clientX <= mid) {
          return { found: true, index: i, count: chars.length };
        }
      }
      utf16 += len;
    }
    return { found: false, index: chars.length, count: chars.length };
  }

  function hitTestCaret(beforeEl, composingEl, afterEl, clientX) {
    const b = hitTestTextSpan(beforeEl, clientX);
    if (b.found) return { zone: 'before', index: b.index };
    if (composingEl && composingEl.textContent) {
      const cRect = composingEl.getBoundingClientRect();
      if (cRect.width > 0) {
        if (clientX <= cRect.left) return { zone: 'before', index: b.count };
        if (clientX <= cRect.right) return { zone: 'composing', index: b.count };
      }
    }
    const a = hitTestTextSpan(afterEl, clientX);
    if (a.found) return { zone: 'after', index: a.index };
    return { zone: 'after', index: a.count };
  }

  function scrollCaretIntoView(innerEl, caretEl) {
    if (!innerEl || !caretEl) return;
    const innerRect = innerEl.getBoundingClientRect();
    if (!innerRect.width) return;
    const caretRect = caretEl.getBoundingClientRect();
    const pad = 16;
    if (caretRect.right > innerRect.right - pad) {
      innerEl.scrollLeft += caretRect.right - (innerRect.right - pad);
    } else if (caretRect.left < innerRect.left + pad) {
      innerEl.scrollLeft -= (innerRect.left + pad) - caretRect.left;
    }
  }

  function restartCaretBlink(caretEl) {
    if (!caretEl) return;
    caretEl.style.animation = 'none';
    void caretEl.offsetWidth;
    caretEl.style.animation = '';
  }

  function bindCaretPointer(inputEl, opts) {
    if (!inputEl) return;
    let dragging = false;
    let dragPointerId = null;
    let handledPointerDown = false;

    const applyClientX = (clientX) => {
      const hit = hitTestCaret(
        opts.getBeforeEl(),
        opts.getComposingEl(),
        opts.getAfterEl(),
        clientX
      );
      if (hit.zone === 'composing') return;
      const kb = opts.getKb ? opts.getKb() : null;
      if (kb && kb.composing()) {
        kb._commitCompose(true);
      }
      if (hit.zone === 'before') {
        opts.setCaret(hit.index);
      } else {
        opts.setCaret(opts.getCaret() + hit.index);
      }
      if (kb) {
        kb.assoc = null;
        kb._renderCands();
      }
    };

    inputEl.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      opts.onPointerDown && opts.onPointerDown(e);
      dragging = true;
      dragPointerId = e.pointerId;
      handledPointerDown = true;
      try {
        inputEl.setPointerCapture(e.pointerId);
      } catch (_) {}
      applyClientX(e.clientX);
    });

    inputEl.addEventListener('pointermove', (e) => {
      if (!dragging || e.pointerId !== dragPointerId) return;
      applyClientX(e.clientX);
    });

    const endDrag = (e) => {
      if (!dragging || e.pointerId !== dragPointerId) return;
      dragging = false;
      dragPointerId = null;
      try {
        inputEl.releasePointerCapture(e.pointerId);
      } catch (_) {}
    };
    inputEl.addEventListener('pointerup', endDrag);
    inputEl.addEventListener('pointercancel', endDrag);

    inputEl.addEventListener('click', (e) => {
      if (!handledPointerDown && (e.clientX !== 0 || e.clientY !== 0)) {
        opts.onPointerDown && opts.onPointerDown(e);
        applyClientX(e.clientX);
      }
      handledPointerDown = false;
      opts.onActivate && opts.onActivate(e);
    });
  }

  Keyboard.caret = {
    clamp: clampCaret,
    split: splitAtCaret,
    insert: insertAtCaret,
    backspace: backspaceAtCaret,
    deleteForward: deleteForwardAtCaret,
    hitTest: hitTestCaret,
    scrollIntoView: scrollCaretIntoView,
    restartBlink: restartCaretBlink,
    bindPointer: bindCaretPointer,
  };

  window.Keyboard = Keyboard;
})();
