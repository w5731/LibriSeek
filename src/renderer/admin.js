/* Admin panel: password gate and tabbed settings. */
(function () {
  'use strict';
  const api = window.api;
  let root = null;
  let ime = null;
  let onSaved = null;
  let onPreviewAttract = null;
  let onClearCache = null;
  let token = null;
  let kb = null;
  let cfg = null;
  let pending = null;
  let lastTouch = 0;
  let cleanupLogin = null;
  let cleanupUpdate = null;

  function teardownUpdate() {
    if (cleanupUpdate) {
      cleanupUpdate();
      cleanupUpdate = null;
    }
  }

  function teardownLogin() {
    if (cleanupLogin) {
      cleanupLogin();
      cleanupLogin = null;
    }
  }

  function h(html) {
    const t = document.createElement('template');
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function inputTarget(input, onSubmit) {
    const edit = (fn) => {
      const wasRo = input.readOnly;
      if (wasRo) input.readOnly = false;
      fn();
      if (wasRo) input.readOnly = true;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    return {
      insert(s) {
        edit(() => {
          const st = input.selectionStart == null ? input.value.length : input.selectionStart;
          const en = input.selectionEnd == null ? st : input.selectionEnd;
          input.setRangeText(s, st, en, 'end');
        });
      },
      backspace() {
        edit(() => {
          const st = input.selectionStart;
          const en = input.selectionEnd;
          if (st !== en) input.setRangeText('', st, en, 'end');
          else if (st > 0) input.setRangeText('', st - 1, st, 'end');
        });
      },
      clear() {
        edit(() => {
          input.value = '';
        });
      },
      submit() {
        if (input.tagName === 'TEXTAREA') this.insert('\n');
        else if (onSubmit) onSubmit();
      },
    };
  }

  function attachKeyboard(container, input, modes, onSubmit, submitLabel, onHide) {
    container.innerHTML = '';
    const k = new Keyboard(container, { ime, modes, allowDock: false, onHide: onHide || null, submitLabel: submitLabel || '确定' });
    k.setTarget(inputTarget(input, onSubmit));
    return k;
  }

  function open(action) {
    pending = action || null;
    root = document.getElementById('admin');
    if (api.update && api.update.setIdle) api.update.setIdle({ adminOpen: true }).catch(() => {});
    const alreadyLogin = !root.classList.contains('hidden') && !token && !!root.querySelector('.admin-pwd');
    root.classList.remove('hidden');
    if (token) {
      teardownLogin();
      renderSettings();
    } else if (alreadyLogin) {
      const desc = root.querySelector('.admin-desc');
      if (desc) desc.textContent = pending === 'quit' ? '退出程序需要管理员密码' : '请输入管理员密码进入终端设置';
      const inp = root.querySelector('.admin-pwd');
      if (inp) {
        inp.readOnly = false;
        inp.focus();
      }
    } else {
      renderLogin();
    }
  }

  function close() {
    teardownLogin();
    teardownUpdate();
    if (api.update && api.update.setIdle) api.update.setIdle({ adminOpen: false }).catch(() => {});
    if (!root) return;
    root.classList.add('hidden');
    root.innerHTML = '';
    kb = null;
    if (token) api.admin.logout();
    token = null;
    pending = null;
  }

  // Prevent Windows system touch keyboard (TabTip.exe) from auto-popping on touch focus
  // while keeping native physical keyboard typing, Chinese IME, Ctrl+C/V/X/A/Z, selection,
  // and right-click context menu 100% functional.
  function guardTouchOsKeyboard(input, onEnterSubmit) {
    input.readOnly = false;
    input.removeAttribute('readonly');
    input.setAttribute('inputmode', 'none');
    input.setAttribute('virtualkeyboardpolicy', 'manual');
    input.setAttribute('autocomplete', 'off');
    let unlockTimer = null;
    const unlock = () => {
      clearTimeout(unlockTimer);
      unlockTimer = null;
      input.readOnly = false;
    };
    input.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch' || e.pointerType === 'pen') {
        lastTouch = Date.now();
        // Momentarily mark readOnly during touch focus so Windows UIA skips launching TabTip.exe,
        // then immediately restore full native editability once focus settles.
        input.readOnly = true;
        clearTimeout(unlockTimer);
        unlockTimer = setTimeout(unlock, 120);
      } else {
        unlock();
      }
    });
    input.addEventListener('blur', unlock);
    if (onEnterSubmit) {
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing && input.tagName !== 'TEXTAREA') {
          e.preventDefault();
          onEnterSubmit();
        }
      });
    }
  }

  function renderLogin(message) {
    teardownLogin();
    root.innerHTML = '';
    const box = h(`
      <div class="admin-login">
        <div class="admin-login-card">
          <div class="admin-title">管理员验证</div>
          <div class="admin-desc">${pending === 'quit' ? '退出程序需要管理员密码' : '请输入管理员密码进入终端设置'}</div>
          <input type="password" class="admin-pwd" inputmode="none" virtualkeyboardpolicy="manual" autocomplete="off" maxlength="32" placeholder="管理员密码">
          <div class="admin-msg">${esc(message || '')}</div>
          <div class="admin-login-actions">
            <button class="btn ghost" data-a="cancel" type="button">取消</button>
            <button class="btn primary" data-a="ok" type="button">确定</button>
          </div>
        </div>
        <div class="admin-kb kb"></div>
      </div>`);
    root.append(box);
    const input = box.querySelector('.admin-pwd');
    const cancelBtn = box.querySelector('[data-a=cancel]');
    const okBtn = box.querySelector('[data-a=ok]');
    const target = inputTarget(input, () => submit());
    let busy = false;
    const focusPwd = () => {
      if (!input.isConnected) return;
      input.readOnly = false;
      if (document.activeElement !== input) input.focus({ preventScroll: true });
    };
    const submit = async () => {
      if (busy) return;
      busy = true;
      okBtn.disabled = true;
      try {
        const r = await api.admin.login(input.value);
        if (!r.ok) {
          input.value = '';
          renderLogin('密码错误，请重试');
          return;
        }
        token = r.data;
        teardownLogin();
        if (pending === 'quit') {
          await api.admin.action(token, 'quit');
          return;
        }
        renderSettings();
      } finally {
        busy = false;
        if (okBtn.isConnected) okBtn.disabled = false;
      }
    };
    guardTouchOsKeyboard(input, submit);
    cancelBtn.addEventListener('click', close);
    okBtn.addEventListener('click', submit);
    // Keep focus pinned to password input even when clicking modal backdrop/card or tapping extra times
    box.addEventListener('mousedown', (e) => {
      if (!e.target.closest('.admin-pwd, [data-a=cancel], [data-a=ok]')) {
        e.preventDefault();
        focusPwd();
      }
    });
    const onWinKeyDown = (e) => {
      if (!input.isConnected) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
        return;
      }
      if (document.activeElement === input) {
        if (input.readOnly && !e.ctrlKey && !e.metaKey && !e.altKey) {
          input.readOnly = false;
        }
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      if (e.key === 'Enter') {
        if (document.activeElement !== cancelBtn) {
          e.preventDefault();
          submit();
        }
        return;
      }
      if (e.key === 'Backspace') {
        e.preventDefault();
        focusPwd();
        target.backspace();
        return;
      }
      if (e.key && e.key.length === 1) {
        e.preventDefault();
        focusPwd();
        target.insert(e.key);
      }
    };
    const onWinFocus = () => {
      if (input.isConnected && document.activeElement !== cancelBtn) focusPwd();
    };
    window.addEventListener('keydown', onWinKeyDown, true);
    window.addEventListener('focus', onWinFocus);
    const rafId = requestAnimationFrame(focusPwd);
    const tmrId = setTimeout(focusPwd, 80);
    cleanupLogin = () => {
      window.removeEventListener('keydown', onWinKeyDown, true);
      window.removeEventListener('focus', onWinFocus);
      cancelAnimationFrame(rafId);
      clearTimeout(tmrId);
    };
    kb = attachKeyboard(box.querySelector('.admin-kb'), input, ['num', 'en'], submit, '确定');
    focusPwd();
  }

  const TOGGLES = [
    ['alwaysOnTop', '始终置顶', '窗口保持最前'],
    ['fullscreen', '全屏锁定', 'Kiosk 全屏并拦截快捷键'],
    ['autoStart', '开机自启', '登录系统自动启动'],
    ['watchdog', '崩溃重启', '异常退出自动拉起'],
    ['preventSleep', '屏幕常亮', '阻止自动息屏'],
    ['autoCheckUpdate', '自动检查更新', '启动与定时自动检测 GitHub 新版本'],
    ['disableGpu', '软件渲染', '显卡异常时开启（重启生效）'],
  ];

  const NAV_GROUPS = [
    {
      title: '数据与审查',
      items: [
        ['stats', '数据统计'],
        ['audit', '对话审查', 'audit'],
      ],
    },
    {
      title: '终端设置',
      items: [
        ['display', '待机轮播'],
        ['guide', '馆藏指引'],
        ['api', '图书馆接口'],
        ['ai', 'AI 荐书助手'],
        ['kiosk', '保活与系统', 'update'],
        ['maintain', '密码与退出'],
      ],
    },
  ];

  const AI_PRESETS = [
    { label: '本地规则引擎（免 Key）', base: '', model: '' },
    { label: 'DeepSeek', base: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    { label: '通义千问（百炼）', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
    { label: '硅基流动', base: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-72B-Instruct' },
    { label: '智谱 GLM', base: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
    { label: '本地 Ollama（内网免 Key）', base: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
  ];

  const WEB_SEARCH_PRESETS = [
    { label: '内置必应中文（免 Key）', provider: 'bing_rss', base: '' },
    { label: '博查 AI 搜索', provider: 'bocha', base: 'https://api.bochaai.com/v1/web-search' },
    { label: 'Tavily', provider: 'tavily', base: 'https://api.tavily.com/search' },
    { label: '智谱联网搜索', provider: 'zhipu', base: 'https://open.bigmodel.cn/api/paas/v4/web_search' },
    { label: 'Serper', provider: 'serper', base: 'https://google.serper.dev/search' },
    { label: '自建 SearXNG', provider: 'searxng', base: 'http://127.0.0.1:8080/search' },
  ];

  async function renderSettings() {
    const r = await api.getConfig();
    cfg = r.data;
    const info = await api.info();
    const knownLocs = (window.LibriCLC && window.LibriCLC.KNOWN_LOCATIONS) || [];
    root.innerHTML = '';

    const page = h(`
      <div class="admin-page">
        <div class="admin-head">
          <div class="admin-title">终端管理设置</div>
          <div class="admin-head-actions">
            <button class="btn ghost" data-a="toggleKb" type="button" aria-pressed="false">屏幕键盘</button>
            <button class="btn ghost" data-a="preview" type="button">预览轮播</button>
            <button class="btn ghost" data-a="close" type="button">返回查询</button>
            <button class="btn primary" data-a="save" type="button">保存设置</button>
          </div>
        </div>
        <div class="admin-shell">
          <nav class="admin-nav" role="tablist" aria-label="管理分组">
            ${NAV_GROUPS.map(
              (grp, gIdx) => `
              <div class="admin-nav-group${gIdx > 0 ? ' with-sep' : ''}">
                <div class="admin-nav-group-title">${grp.title}</div>
                ${grp.items
                  .map(([id, label, badgeKey], iIdx) => {
                    const isFirst = gIdx === 0 && iIdx === 0;
                    const badge = badgeKey ? `<span class="admin-nav-badge hidden" data-badge="${badgeKey}">0</span>` : '';
                    return `<button class="admin-nav-item${isFirst ? ' active' : ''}" data-tab="${id}" type="button" role="tab" aria-selected="${isFirst}"><span>${label}</span>${badge}</button>`;
                  })
                  .join('')}
              </div>`
            ).join('')}
          </nav>
          <div class="admin-main">
            <div class="admin-pane admin-pane-wide" data-pane="stats"></div>
            <div class="admin-pane admin-pane-audit hidden" data-pane="audit"></div>

            <div class="admin-pane hidden" data-pane="display">
              ${cfg.usingDefaultAdminPassword ? '<div class="admin-warn">默认密码 123456，请及时修改</div>' : ''}
              <section class="admin-sec">
                <h3>馆徽与应用图标</h3>
                <div class="admin-icon-row">
                  <div class="admin-icon-preview" aria-label="当前图标预览"></div>
                  <div class="admin-icon-meta">
                    <div class="admin-icon-ops">
                      <button class="btn small primary" data-a="setIcon" type="button">更换图标</button>
                      <button class="btn small" data-a="resetIcon" type="button">恢复默认</button>
                    </div>
                    <div class="admin-note">支持 PNG / SVG / ICO / JPG / WebP，建议透明背景方形图；更换后实时生效于顶栏、待机屏与系统托盘。</div>
                  </div>
                </div>
              </section>
              <section class="admin-sec">
                <h3>馆名与待机文案</h3>
                <div class="admin-row">
                  <label>图书馆名称<input data-k="libraryName" value="${esc(cfg.libraryName)}"></label>
                  <label>校训副标（可留空）<input data-k="libraryMotto" value="${esc(cfg.libraryMotto || '')}"></label>
                </div>
                <label>轮播主标题<input data-k="slideTitle" value="${esc(cfg.slideTitle)}"></label>
                <label>轮播副标题<input data-k="slideSubtitle" value="${esc(cfg.slideSubtitle)}"></label>
                <div class="admin-row">
                  <label>无人操作多少秒后返回待机<input data-k="idleSeconds" data-num="1" value="${esc(cfg.idleSeconds)}"></label>
                  <label>每张图片停留秒数<input data-k="slideSeconds" data-num="1" value="${esc(cfg.slideSeconds)}"></label>
                </div>
                <div class="admin-row-switches">
                  <label class="switch"><input type="checkbox" data-k="clockOnAttract" ${cfg.clockOnAttract !== false ? 'checked' : ''}><span class="sw"></span><span class="sw-text"><b>显示时钟</b><small>待机页右上角</small></span></label>
                  <label class="switch"><input type="checkbox" data-k="useBuiltinSlides" ${cfg.useBuiltinSlides !== false ? 'checked' : ''}><span class="sw"></span><span class="sw-text"><b>内置轮播图</b><small>无自定义图时启用</small></span></label>
                </div>
              </section>
              <section class="admin-sec">
                <h3>轮播图片</h3>
                <div class="admin-slides-head">
                  <span>建议 1920×1080 横图</span>
                  <button class="btn small" data-a="addSlides" type="button">添加图片</button>
                </div>
                <div class="admin-slide-list"></div>
              </section>
            </div>

            <div class="admin-pane hidden" data-pane="guide">
              <section class="admin-sec">
                <h3>书库指引</h3>
                <div class="admin-note">每行一条：书库名=位置说明</div>
                <textarea data-k="locationGuide" rows="8" placeholder="高中综合书库=二楼东侧">${esc(cfg.locationGuide)}</textarea>
                <div class="admin-note">常用书库：</div>
                <div class="admin-chips">
                  ${knownLocs.map((loc) => `<button class="btn tiny" data-addloc="${esc(loc)}" type="button">+ ${esc(loc)}</button>`).join('')}
                </div>
              </section>
            </div>

            <div class="admin-pane hidden" data-pane="api">
              <section class="admin-sec">
                <h3>妙思 OpenAPI 连接</h3>
                <label>服务器地址<input data-k="apiBase" placeholder="如 http://your-opac-server" value="${esc(cfg.apiBase)}"></label>
                <div class="admin-row">
                  <label>接口用户名<input data-k="apiUser" value="${esc(cfg.apiUser)}"></label>
                  <label>接口密码<input data-k="apiPassword" type="password" placeholder="${cfg.apiPasswordSet ? '已设置，不修改请留空' : '未设置'}"></label>
                </div>
                <div class="admin-row">
                  <label>Client ID<input data-k="apiClientId" placeholder="由馆方接口提供" value="${esc(cfg.apiClientId || '')}"></label>
                  <label>Client Secret<input data-k="apiClientSecret" type="password" placeholder="${cfg.apiClientSecretSet ? '已设置，不修改请留空' : '未设置'}"></label>
                </div>
                <div class="admin-inline">
                  <button class="btn small" data-a="testApi" type="button">测试连接</button>
                  <span class="admin-test"></span>
                </div>
              </section>
            </div>

            <div class="admin-pane hidden" data-pane="ai">
              <section class="admin-sec">
                <h3>AI 荐书设置</h3>
                <label class="switch">
                  <input type="checkbox" data-k="aiEnabled" ${cfg.aiEnabled !== false ? 'checked' : ''}>
                  <span class="sw"></span>
                  <span class="sw-text">
                    <b>启用 AI 荐书</b>
                    <small>开启后顶栏显示「AI 荐书」入口</small>
                  </span>
                </label>
                <div class="admin-note">
                  • <b>留空接口地址</b>：使用内置本地规则与中图法匹配引擎（免 Key、断外网可用）。<br>
                  • <b>填入大模型接口</b>：启用支持 Function Calling（工具调用）的 AI 选书顾问——问候闲聊秒回，找书时自主并行检索本馆真实馆藏与在架状态并流式推荐；不支持工具的模型或断网时自动平滑回退。
                </div>
                <div class="admin-chips">
                  ${AI_PRESETS.map((p, idx) => `<button class="btn tiny" data-aipreset="${idx}" type="button">${esc(p.label)}</button>`).join('')}
                </div>
                <label>OpenAI 兼容接口地址<input data-k="aiApiBase" placeholder="留空为本地规则引擎；如 https://api.deepseek.com/v1 或 http://127.0.0.1:11434/v1" value="${esc(cfg.aiApiBase || '')}"></label>
                <div class="admin-row">
                  <label>模型名称（Model）<input data-k="aiModel" placeholder="如 deepseek-chat / qwen-plus" value="${esc(cfg.aiModel || '')}"></label>
                  <label>API Key<input data-k="aiApiKey" type="password" placeholder="${cfg.aiApiKeySet ? '已设置，不修改请留空' : '本地规则或 Ollama 可留空'}"></label>
                  <label style="flex:0 0 11em">单次最多调用工具<input data-k="aiMaxToolRounds" data-num="1" value="${esc(cfg.aiMaxToolRounds || 3)}" title="一次回复最多允许模型连续调用工具的轮数（1~10）"></label>
                </div>
                <label>自定义导读要求（可选）<textarea data-k="aiSystemPrompt" rows="2" placeholder="例如：面向高中生，语言简练直接">${esc(cfg.aiSystemPrompt || '')}</textarea></label>
                <div class="admin-inline">
                  <button class="btn small" data-a="testAi" type="button">测试连接</button>
                  <span class="admin-ai-test"></span>
                </div>
              </section>
              <section class="admin-sec">
                <h3>联网搜索工具（Agent 按需调用）</h3>
                <label class="switch">
                  <input type="checkbox" data-k="aiWebSearchEnabled" ${cfg.aiWebSearchEnabled !== false ? 'checked' : ''}>
                  <span class="sw"></span>
                  <span class="sw-text">
                    <b>启用联网搜索工具（web_search）</b>
                    <small>接入外部大模型时按需联网查新书、奖项、书评或模糊书名，再核验本馆馆藏</small>
                  </span>
                </label>
                <div class="admin-chips">
                  ${WEB_SEARCH_PRESETS.map((p, idx) => `<button class="btn tiny" data-webpreset="${idx}" type="button">${esc(p.label)}</button>`).join('')}
                </div>
                <div class="admin-row">
                  <label>搜索引擎
                    <select data-k="aiWebSearchProvider">
                      <option value="auto"${(cfg.aiWebSearchProvider || 'auto') === 'auto' ? ' selected' : ''}>自动识别（默认免 Key 必应）</option>
                      <option value="bing_rss"${cfg.aiWebSearchProvider === 'bing_rss' ? ' selected' : ''}>内置必应中文（免 Key）</option>
                      <option value="bocha"${cfg.aiWebSearchProvider === 'bocha' ? ' selected' : ''}>博查 AI 搜索（国内推荐）</option>
                      <option value="tavily"${cfg.aiWebSearchProvider === 'tavily' ? ' selected' : ''}>Tavily 搜索</option>
                      <option value="zhipu"${cfg.aiWebSearchProvider === 'zhipu' ? ' selected' : ''}>智谱联网搜索</option>
                      <option value="serper"${cfg.aiWebSearchProvider === 'serper' ? ' selected' : ''}>Serper（Google）</option>
                      <option value="searxng"${cfg.aiWebSearchProvider === 'searxng' ? ' selected' : ''}>自建 SearXNG（免 Key）</option>
                    </select>
                  </label>
                  <label>联网搜索 API Key<input data-k="aiWebSearchApiKey" type="password" placeholder="${cfg.aiWebSearchApiKeySet ? '已设置，不修改请留空' : '内置必应或 SearXNG 可留空'}"></label>
                </div>
                <label>自定义搜索接口地址（可选）<input data-k="aiWebSearchApiBase" placeholder="留空使用对应引擎默认地址；自建 SearXNG 请填 http://.../search" value="${esc(cfg.aiWebSearchApiBase || '')}"></label>
                <div class="admin-inline">
                  <button class="btn small" data-a="testWebSearch" type="button">测试联网搜索</button>
                  <span class="admin-web-test"></span>
                </div>
              </section>
            </div>

            <div class="admin-pane hidden" data-pane="kiosk">
              <section class="admin-sec">
                <h3>保活与运行策略</h3>
                ${TOGGLES.map(([k, t, d]) => `<label class="switch"><input type="checkbox" data-k="${k}" ${cfg[k] ? 'checked' : ''}><span class="sw"></span><span class="sw-text"><b>${t}</b><small>${d}</small></span></label>`).join('')}
              </section>
              <section class="admin-sec">
                <h3>软件更新（GitHub Releases）</h3>
                <div class="admin-update-bar">
                  <div class="admin-update-meta">
                    <div>当前版本：<b>v${esc(info.version)}</b> <span class="admin-update-arch">(${esc(info.arch)})</span> <span class="admin-update-checked muted"></span></div>
                    <div class="admin-update-status" role="status" aria-live="polite">点击「检查更新」获取最新版本</div>
                  </div>
                  <div class="admin-inline">
                    <button class="btn small" data-a="checkUpdate" type="button">检查更新</button>
                    <button class="btn small primary hidden" data-a="downloadUpdate" type="button">下载更新</button>
                    <button class="btn small primary hidden" data-a="installUpdateSilent" type="button">一键静默更新</button>
                    <button class="btn small hidden" data-a="installUpdate" type="button">向导安装</button>
                    <button class="btn small ghost hidden" data-a="skipUpdate" type="button">忽略此版本</button>
                    <button class="btn small ghost" data-a="openRelease" type="button">发布页面</button>
                  </div>
                </div>
                <div class="admin-update-progress hidden"><div class="admin-update-progress-fill"></div></div>
                <div class="admin-update-notes hidden"></div>
                <div class="admin-row" style="margin-top: 12px;">
                  <label>自动更新策略
                    <select data-k="autoUpdateMode">
                      <option value="silent" ${(cfg.autoUpdateMode || 'silent') === 'silent' ? 'selected' : ''}>自动下载并在待机空闲时静默更新（推荐）</option>
                      <option value="download" ${cfg.autoUpdateMode === 'download' ? 'selected' : ''}>自动后台下载，等待管理员确认安装</option>
                      <option value="notify" ${cfg.autoUpdateMode === 'notify' ? 'selected' : ''}>仅自动检查并提示新版本</option>
                    </select>
                  </label>
                  <label>定时检查频率
                    <select data-k="updateCheckIntervalHours">
                      <option value="1" ${Number(cfg.updateCheckIntervalHours) === 1 ? 'selected' : ''}>每 1 小时</option>
                      <option value="3" ${Number(cfg.updateCheckIntervalHours) === 3 ? 'selected' : ''}>每 3 小时</option>
                      <option value="6" ${(Number(cfg.updateCheckIntervalHours) || 6) === 6 ? 'selected' : ''}>每 6 小时（默认）</option>
                      <option value="12" ${Number(cfg.updateCheckIntervalHours) === 12 ? 'selected' : ''}>每 12 小时</option>
                      <option value="24" ${Number(cfg.updateCheckIntervalHours) === 24 ? 'selected' : ''}>每 24 小时</option>
                    </select>
                  </label>
                </div>
                <label>GitHub 下载加速代理（可选）<input data-k="updateMirror" placeholder="留空直连 GitHub，例如 https://ghfast.top" value="${esc(cfg.updateMirror || '')}"></label>
                <label class="switch"><input type="checkbox" data-k="updateIncludePrerelease" ${cfg.updateIncludePrerelease ? 'checked' : ''}><span class="sw"></span><span class="sw-text"><b>接收预发布测试版</b><small>勾选后也会检测 beta / rc 预发布版本</small></span></label>
              </section>
              <section class="admin-sec">
                <h3>运行信息</h3>
                <div class="admin-note">
                  版本 ${esc(info.version)} · Electron ${esc(info.electron)} · ${esc(info.arch)}<br>
                  数据目录：${esc(info.dataDir)}<br>
                  打开设置入口：长按左上角馆名 3 秒 / 连续点击 5 次 / Ctrl+Shift+Alt+S / 托盘菜单
                </div>
              </section>
            </div>

            <div class="admin-pane hidden" data-pane="maintain">
              ${cfg.usingDefaultAdminPassword ? '<div class="admin-warn">默认密码 123456，请及时修改</div>' : ''}
              <section class="admin-sec">
                <h3>修改管理员密码</h3>
                <div class="admin-row">
                  <label>新密码（至少 4 位）<input type="password" class="pwd1" maxlength="32"></label>
                  <label>再次输入<input type="password" class="pwd2" maxlength="32"></label>
                </div>
                <div class="admin-inline">
                  <button class="btn small primary" data-a="password" type="button">更新密码</button>
                  <span class="admin-pwd-msg"></span>
                </div>
              </section>
              <section class="admin-sec">
                <h3>终端维护</h3>
                <div class="admin-actions">
                  <button class="btn" data-a="clearCache" type="button">刷新书目缓存</button>
                  <button class="btn" data-a="desktop" type="button">临时返回桌面 10 分钟</button>
                  <button class="btn" data-a="openLogs" type="button">打开日志目录</button>
                  <button class="btn" data-a="restart" type="button">重启程序</button>
                  <button class="btn danger" data-a="quit" type="button">退出程序</button>
                </div>
              </section>
            </div>
          </div>
        </div>
        <div class="admin-kb kb kb-dock-center kb-closed"></div>
        <div class="admin-toast" role="status" aria-live="polite"></div>
      </div>`);
    root.append(page);
    renderIconPreview(page);
    renderSlides(page);

    const kbBox = page.querySelector('.admin-kb');
    const kbBtn = page.querySelector('[data-a=toggleKb]');
    const saveBtn = page.querySelector('[data-a=save]');
    let lastInput = null;
    let kbModesKey = '';
    const setKbVisible = (show, input) => {
      const wasClosed = kbBox.classList.contains('kb-closed');
      kbBtn.classList.toggle('active', !!show);
      kbBtn.setAttribute('aria-pressed', String(!!show));
      page.classList.toggle('kb-open', !!show);
      if (!show) {
        kbBox.classList.add('kb-closed');
        return;
      }
      if (input) {
        lastInput = input;
        const numeric = input.dataset.num;
        const isPwd = input.type === 'password';
        const isAscii = isPwd || ['apiBase', 'apiUser', 'apiClientId', 'aiApiBase', 'aiModel', 'aiWebSearchApiBase', 'updateMirror'].includes(input.dataset.k);
        const modes = numeric ? ['num'] : isAscii ? ['en', 'num'] : ['py', 't9', 'hw', 'en', 'num'];
        const nextKey = modes.join(',');
        const onSubmit = () => {
          setKbVisible(false);
          input.blur();
        };
        if (kb && kbModesKey === nextKey && kbBox.childElementCount > 0) {
          kb.setTarget(inputTarget(input, onSubmit));
        } else {
          kbModesKey = nextKey;
          kb = attachKeyboard(kbBox, input, modes, onSubmit, '完成', () => setKbVisible(false));
        }
      }
      if (wasClosed) void kbBox.offsetHeight;
      kbBox.classList.remove('kb-closed');
      if (input) {
        setTimeout(() => input.scrollIntoView({ block: 'center', behavior: 'smooth' }), 90);
      }
    };
    let isDirty = false;
    const markDirty = (dirty) => {
      isDirty = !!dirty;
      saveBtn.classList.toggle('dirty', isDirty);
      saveBtn.title = isDirty ? '有未保存的更改' : '';
    };
    page._setKbVisible = setKbVisible;
    page._markDirty = markDirty;
    page._isDirty = () => isDirty;
    page._getLastInput = () => lastInput;

    const mainArea = page.querySelector('.admin-main');
    const wireAdminInput = (input, onEnter) => {
      if (!input || input._adminWired) return;
      input._adminWired = true;
      const closeKb = () => {
        if (onEnter) onEnter();
        setKbVisible(false);
        input.blur();
      };
      guardTouchOsKeyboard(input, closeKb);
      input.addEventListener('pointerdown', () => {
        lastInput = input;
        if (!kbBox.classList.contains('kb-closed')) {
          setKbVisible(true, input);
        }
      });
      input.addEventListener('focus', () => {
        lastInput = input;
        const kbOpen = !kbBox.classList.contains('kb-closed');
        if (kbOpen || Date.now() - lastTouch <= 1500) {
          setKbVisible(true, input);
        }
      });
    };

    let insights = null;
    const switchTab = (id) => {
      page.querySelectorAll('.admin-nav-item').forEach((b) => {
        const on = b.dataset.tab === id;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', String(on));
      });
      page.querySelectorAll('.admin-pane').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== id));
      mainArea.classList.toggle('admin-main-fixed', id === 'audit');
      setKbVisible(false);
      lastInput = null;
      if (insights) insights.onTabEnter(id);
    };

    if (window.LibriAdminInsights) {
      insights = window.LibriAdminInsights.createController({
        page,
        getToken: () => token,
        toast: (text, bad) => toast(page, text, bad),
        confirm: (text) => confirmBox(page, text),
        switchTab,
        wireInput: wireAdminInput,
      });
    }

    // Tab switching
    page.querySelectorAll('.admin-nav-item').forEach((btn) =>
      btn.addEventListener('click', () => switchTab(btn.dataset.tab))
    );

    // Quick-insert location guide templates
    const guideArea = page.querySelector('[data-k=locationGuide]');
    page.querySelectorAll('[data-addloc]').forEach((btn) =>
      btn.addEventListener('click', () => {
        const loc = btn.dataset.addloc;
        const lines = guideArea.value.split(/\r?\n/).filter((l) => l.trim());
        if (lines.some((l) => l.startsWith(loc + '=') || l.startsWith(loc + '＝'))) return toast(page, `「${loc}」已在列表中`);
        lines.push(`${loc}=`);
        guideArea.value = lines.join('\n');
        guideArea.dispatchEvent(new Event('input', { bubbles: true }));
        guideArea.focus();
      })
    );

    // Quick-fill AI provider presets
    page.querySelectorAll('[data-aipreset]').forEach((btn) =>
      btn.addEventListener('click', () => {
        const p = AI_PRESETS[Number(btn.dataset.aipreset)];
        if (!p) return;
        const baseInput = page.querySelector('[data-k=aiApiBase]');
        const modelInput = page.querySelector('[data-k=aiModel]');
        baseInput.value = p.base;
        if (p.model) modelInput.value = p.model;
        baseInput.dispatchEvent(new Event('input', { bubbles: true }));
        toast(page, `已填入「${p.label}」预设参数，请点击右上角保存设置`);
      })
    );

    // Quick-fill Web Search presets
    page.querySelectorAll('[data-webpreset]').forEach((btn) =>
      btn.addEventListener('click', () => {
        const p = WEB_SEARCH_PRESETS[Number(btn.dataset.webpreset)];
        if (!p) return;
        const provSel = page.querySelector('[data-k=aiWebSearchProvider]');
        const baseInput = page.querySelector('[data-k=aiWebSearchApiBase]');
        provSel.value = p.provider;
        baseInput.value = p.base;
        provSel.dispatchEvent(new Event('change', { bubbles: true }));
        toast(page, `已切换至「${p.label}」，请点击右上角保存设置`);
      })
    );

    // Unsaved changes indicator + live preview for builtin slides toggle
    page.querySelectorAll('[data-k]').forEach((el) => {
      const evName = el.type === 'checkbox' || el.tagName === 'SELECT' ? 'change' : 'input';
      el.addEventListener(evName, () => {
        markDirty(true);
        if (el.dataset.k === 'useBuiltinSlides') {
          cfg.useBuiltinSlides = el.checked;
          renderSlides(page);
        }
      });
    });

    // Guard against Windows OS touch keyboard on touch taps while keeping full native keyboard/IME/paste/copy.
    page.querySelectorAll('input:not([type=checkbox]), textarea').forEach((input) => wireAdminInput(input));
    mainArea.addEventListener('pointerdown', (e) => {
      if (e.button === 0 && !e.target.closest('input, textarea')) setKbVisible(false);
    });

    page.querySelectorAll('[data-a]').forEach((b) => b.addEventListener('click', () => act(b.dataset.a, page)));
    if (pending === 'kiosk') switchTab('kiosk');
    else if (insights) insights.onTabEnter('stats');

    teardownUpdate();
    if (api.update) {
      const offProg = api.update.onProgress((ev) => renderUpdateProgress(page, ev));
      const offAvail = api.update.onAvailable((st) => renderUpdateState(page, st));
      const offState = api.update.onState ? api.update.onState((st) => renderUpdateState(page, st)) : null;
      cleanupUpdate = () => {
        offProg && offProg();
        offAvail && offAvail();
        offState && offState();
      };
      api.update.state().then((r) => {
        if (r && r.ok && r.data) renderUpdateState(page, r.data);
      }).catch(() => {});
    }
  }

  function formatBytesUi(bytes) {
    const n = Number(bytes || 0);
    if (!n || n <= 0) return '0 B';
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  function formatCheckedAt(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `· 上次检查 ${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function renderUpdateProgress(page, ev) {
    if (!page || !page.isConnected || !ev) return;
    const bar = page.querySelector('.admin-update-progress');
    const fill = page.querySelector('.admin-update-progress-fill');
    const status = page.querySelector('.admin-update-status');
    if (!bar || !fill || !status) return;
    if (ev.phase === 'downloading') {
      bar.classList.remove('hidden');
      const pct = ev.percent >= 0 ? ev.percent : 20;
      fill.style.width = `${pct}%`;
      status.className = 'admin-update-status';
      status.textContent = ev.total
        ? `正在下载安装包… ${pct}%（${formatBytesUi(ev.received)} / ${formatBytesUi(ev.total)}）`
        : `正在下载安装包… ${formatBytesUi(ev.received)}`;
    } else if (ev.phase === 'downloaded') {
      bar.classList.remove('hidden');
      fill.style.width = '100%';
      status.className = 'admin-update-status ok';
      const algo = ev.verifiedAlgo || 'SHA256';
      status.textContent = ev.verified
        ? `安装包下载完成（${algo} 校验通过），可一键静默更新或等待待机自动更新`
        : '安装包下载完成，点击「一键静默更新」或「向导安装」升级';
    }
  }

  function renderUpdateState(page, st) {
    if (!page || !page.isConnected || !st) return;
    page._lastUpdateState = st;
    const status = page.querySelector('.admin-update-status');
    const checkedEl = page.querySelector('.admin-update-checked');
    const notesBox = page.querySelector('.admin-update-notes');
    const dlBtn = page.querySelector('[data-a=downloadUpdate]');
    const silentBtn = page.querySelector('[data-a=installUpdateSilent]');
    const instBtn = page.querySelector('[data-a=installUpdate]');
    const skipBtn = page.querySelector('[data-a=skipUpdate]');
    const progBar = page.querySelector('.admin-update-progress');
    const progFill = page.querySelector('.admin-update-progress-fill');
    const badge = page.querySelector('[data-badge=update]');
    const latest = st.latest;
    const targetVersion = (latest && latest.latestVersion) || st.downloadedVersion || '';
    const hasUpdate = !!((latest && latest.hasUpdate) || (st.status === 'downloaded' && st.downloadedPath && targetVersion));
    const isSkipped = !!(targetVersion && st.skippedVersion && st.skippedVersion === targetVersion);
    if (checkedEl) checkedEl.textContent = formatCheckedAt(st.checkedAt);
    if (badge) {
      badge.classList.toggle('hidden', !(hasUpdate && !isSkipped));
      if (hasUpdate && !isSkipped) badge.textContent = st.status === 'downloaded' ? '就绪' : '新';
    }
    if (!status || !dlBtn || !instBtn || !silentBtn) return;
    dlBtn.classList.add('hidden');
    silentBtn.classList.add('hidden');
    instBtn.classList.add('hidden');
    if (skipBtn) skipBtn.classList.add('hidden');
    status.className = 'admin-update-status';
    if (st.status === 'checking') {
      status.textContent = '正在检查 GitHub Releases…';
    } else if (st.status === 'downloading') {
      status.textContent = '正在后台下载安装包…';
      if (progBar) progBar.classList.remove('hidden');
    } else if (st.status === 'downloaded' && st.downloadedPath) {
      status.classList.add('ok');
      const vStr = targetVersion;
      const autoHint =
        cfg.autoCheckUpdate && cfg.autoUpdateMode === 'silent' && !isSkipped
          ? '（待机空闲时将自动静默升级）'
          : isSkipped
          ? '（已忽略自动更新）'
          : '';
      status.textContent = `已下载新版本 v${vStr}${st.downloadedVerified ? '（校验通过）' : ''}${autoHint}`;
      silentBtn.classList.remove('hidden');
      instBtn.classList.remove('hidden');
      if (skipBtn && vStr) {
        skipBtn.textContent = isSkipped ? '取消忽略' : '忽略此版本';
        skipBtn.classList.remove('hidden');
      }
      if (progBar && progFill) {
        progBar.classList.remove('hidden');
        progFill.style.width = '100%';
      }
    } else if (hasUpdate) {
      status.classList.add('ok');
      const sizeText = latest.asset && latest.asset.size ? ` · ${formatBytesUi(latest.asset.size)}` : '';
      const skipTag = isSkipped ? '（已忽略自动更新）' : '';
      status.textContent = latest.asset
        ? `发现新版本 ${latest.tagName || 'v' + latest.latestVersion}（${latest.asset.name}${sizeText}）${skipTag}`
        : `发现新版本 ${latest.tagName || 'v' + latest.latestVersion}（未匹配到当前架构安装包，请前往发布页面查看）`;
      if (latest.asset) dlBtn.classList.remove('hidden');
      if (skipBtn) {
        skipBtn.textContent = isSkipped ? '取消忽略' : '忽略此版本';
        skipBtn.classList.remove('hidden');
      }
    } else if (st.status === 'upToDate' && latest) {
      status.textContent = latest.noRelease
        ? '当前仓库暂未发布 Release 版本'
        : `已是最新版本（${latest.tagName || 'v' + latest.latestVersion}）`;
    } else if (st.status === 'error' && st.lastError) {
      status.classList.add('bad');
      status.textContent = `更新失败：${st.lastError}`;
    } else {
      status.textContent = '点击「检查更新」获取最新版本';
    }
    if (notesBox) {
      const notes = latest && latest.notes ? latest.notes.trim() : '';
      if (hasUpdate && notes) {
        notesBox.textContent = notes;
        notesBox.classList.remove('hidden');
      } else {
        notesBox.textContent = '';
        notesBox.classList.add('hidden');
      }
    }
  }

  function collect(page) {
    const patch = {};
    page.querySelectorAll('[data-k]').forEach((el) => {
      const k = el.dataset.k;
      if (el.type === 'checkbox') patch[k] = el.checked;
      else if (el.dataset.num || k === 'updateCheckIntervalHours') patch[k] = Math.max(1, parseInt(el.value, 10) || cfg[k]);
      else patch[k] = el.value.trim();
    });
    patch.idleSeconds = Math.min(3600, Math.max(20, patch.idleSeconds));
    patch.slideSeconds = Math.min(120, Math.max(3, patch.slideSeconds));
    patch.updateCheckIntervalHours = Math.min(168, Math.max(1, patch.updateCheckIntervalHours || 6));
    if (patch.aiMaxToolRounds != null) patch.aiMaxToolRounds = Math.min(10, Math.max(1, patch.aiMaxToolRounds));
    return patch;
  }

  function toast(page, text, bad) {
    const t = page.querySelector('.admin-toast');
    clearTimeout(t._h);
    t.textContent = text;
    t.classList.toggle('bad', !!bad);
    t.classList.add('show');
    t._h = setTimeout(() => t.classList.remove('show'), 2600);
  }

  async function act(a, page) {
    if (a === 'close') {
      if (page._isDirty && page._isDirty() && !(await confirmBox(page, '有未保存的设置，确定放弃修改并返回吗？'))) return;
      return close();
    }
    if (a === 'toggleKb') {
      const kbBox = page.querySelector('.admin-kb');
      if (!kbBox.classList.contains('kb-closed')) {
        page._setKbVisible(false);
        return;
      }
      const pane = page.querySelector('.admin-pane:not(.hidden)');
      const last = page._getLastInput();
      const target = last && pane && pane.contains(last) ? last : pane && pane.querySelector('input:not([type=checkbox]), textarea');
      if (!target) return toast(page, '当前页无输入框');
      target.focus();
      page._setKbVisible(true, target);
      return;
    }
    if (a === 'preview') {
      const r = await api.admin.save(token, collect(page));
      if (!r.ok) return toast(page, r.message, true);
      cfg = r.data;
      page._markDirty(false);
      onSaved && onSaved(cfg);
      onPreviewAttract && onPreviewAttract();
      return;
    }
    if (a === 'save') {
      const prevGpu = cfg.disableGpu;
      const r = await api.admin.save(token, collect(page));
      if (!r.ok) return toast(page, r.message, true);
      cfg = r.data;
      page._markDirty(false);
      if (page._lastUpdateState) renderUpdateState(page, page._lastUpdateState);
      onSaved && onSaved(cfg);
      toast(page, prevGpu !== cfg.disableGpu ? '设置已保存（渲染模式需重启生效）' : '设置已保存');
      return;
    }
    if (a === 'testApi') {
      const btn = page.querySelector('[data-a=testApi]');
      const out = page.querySelector('.admin-test');
      if (btn.disabled) return;
      btn.disabled = true;
      out.textContent = '正在连接…';
      out.className = 'admin-test';
      try {
        const p = collect(page);
        const r = await api.admin.testApi(token, {
          apiBase: p.apiBase,
          apiUser: p.apiUser,
          apiPassword: p.apiPassword,
          apiClientId: p.apiClientId,
          apiClientSecret: p.apiClientSecret,
        });
        out.textContent = r.ok ? `连接成功 · 馆藏书目 ${r.data.total} 条（${r.data.ms} ms）` : `连接失败：${r.message}`;
        out.classList.add(r.ok ? 'ok' : 'bad');
      } finally {
        btn.disabled = false;
      }
      return;
    }
    if (a === 'testAi') {
      const btn = page.querySelector('[data-a=testAi]');
      const out = page.querySelector('.admin-ai-test');
      if (btn.disabled) return;
      btn.disabled = true;
      out.textContent = '正在检测 AI 引擎…';
      out.className = 'admin-ai-test';
      try {
        const p = collect(page);
        const r = await api.admin.testAi(token, {
          aiApiBase: p.aiApiBase,
          aiApiKey: p.aiApiKey,
          aiModel: p.aiModel,
        });
        out.textContent = r.ok
          ? `就绪 · ${r.data.model}（${r.data.ms} ms）— ${r.data.reply}`
          : `检测失败：${r.message}`;
        out.classList.add(r.ok ? 'ok' : 'bad');
      } finally {
        btn.disabled = false;
      }
      return;
    }
    if (a === 'testWebSearch') {
      const btn = page.querySelector('[data-a=testWebSearch]');
      const out = page.querySelector('.admin-web-test');
      if (btn.disabled) return;
      btn.disabled = true;
      out.textContent = '正在测试联网搜索…';
      out.className = 'admin-web-test';
      try {
        const p = collect(page);
        const r = await api.admin.testWebSearch(token, {
          aiWebSearchProvider: p.aiWebSearchProvider,
          aiWebSearchApiBase: p.aiWebSearchApiBase,
          aiWebSearchApiKey: p.aiWebSearchApiKey,
          aiApiBase: p.aiApiBase,
          aiApiKey: p.aiApiKey,
        });
        out.textContent = r.ok
          ? `就绪 · ${r.data.providerLabel}（${r.data.ms} ms，命中 ${r.data.count} 条）`
          : `测试失败：${r.message}`;
        out.classList.add(r.ok ? 'ok' : 'bad');
      } finally {
        btn.disabled = false;
      }
      return;
    }
    if (a === 'password') {
      const p1 = page.querySelector('.pwd1').value;
      const p2 = page.querySelector('.pwd2').value;
      const msg = page.querySelector('.admin-pwd-msg');
      msg.className = 'admin-pwd-msg';
      if (p1.length < 4) {
        msg.textContent = '新密码至少 4 位';
        msg.classList.add('bad');
        return;
      }
      if (p1 !== p2) {
        msg.textContent = '两次输入的密码不一致';
        msg.classList.add('bad');
        return;
      }
      const r = await api.admin.password(token, p1);
      msg.textContent = r.ok ? '密码已更新' : r.message;
      msg.classList.add(r.ok ? 'ok' : 'bad');
      if (r.ok) {
        page.querySelector('.pwd1').value = '';
        page.querySelector('.pwd2').value = '';
        page.querySelectorAll('.admin-warn').forEach((w) => w.remove());
      }
      return;
    }
    if (a === 'setIcon') {
      const r = await api.admin.setIcon(token);
      if (!r.ok) return toast(page, r.message || '更换图标失败', true);
      if (r.data && !r.data.canceled && r.data.config) {
        cfg = Object.assign({}, cfg, r.data.config);
        renderIconPreview(page);
        onSaved && onSaved(Object.assign({}, cfg));
        toast(page, '图标已更新');
      }
      return;
    }
    if (a === 'resetIcon') {
      const r = await api.admin.resetIcon(token);
      if (!r.ok) return toast(page, r.message || '恢复默认图标失败', true);
      cfg = Object.assign({}, cfg, r.data);
      renderIconPreview(page);
      onSaved && onSaved(Object.assign({}, cfg));
      toast(page, '已恢复默认图标');
      return;
    }
    if (a === 'addSlides') {
      const r = await api.admin.addSlides(token);
      if (r.ok) {
        cfg.slides = r.data;
        renderSlides(page);
        onSaved && onSaved(Object.assign({}, cfg));
      }
      return;
    }
    if (a === 'checkUpdate') {
      const btn = page.querySelector('[data-a=checkUpdate]');
      if (!api.update || btn.disabled) return;
      btn.disabled = true;
      const status = page.querySelector('.admin-update-status');
      if (status) {
        status.className = 'admin-update-status';
        status.textContent = '正在检查 GitHub Releases…';
      }
      try {
        const r = await api.update.check(token);
        if (!r.ok) {
          if (status) {
            status.className = 'admin-update-status bad';
            status.textContent = `检查失败：${r.message}`;
          }
          return;
        }
        renderUpdateState(page, r.data.state);
      } finally {
        btn.disabled = false;
      }
      return;
    }
    if (a === 'downloadUpdate') {
      const btn = page.querySelector('[data-a=downloadUpdate]');
      if (!api.update || btn.disabled) return;
      btn.disabled = true;
      try {
        const r = await api.update.download(token);
        if (!r.ok) {
          const status = page.querySelector('.admin-update-status');
          if (status) {
            status.className = 'admin-update-status bad';
            status.textContent = `下载失败：${r.message}`;
          }
          return;
        }
        renderUpdateState(page, r.data.state);
        toast(page, r.data.result && r.data.result.verified ? '下载完成，SHA256 校验通过' : '安装包下载完成');
      } finally {
        btn.disabled = false;
      }
      return;
    }
    if (a === 'installUpdateSilent') {
      if (!api.update) return;
      if (!(await confirmBox(page, '即将退出当前程序并自动静默升级，升级完成后将自动重新启动，是否继续？'))) return;
      const r = await api.update.install(token, { silent: true });
      if (!r.ok) return toast(page, r.message || '启动静默更新失败', true);
      toast(page, '正在静默更新并准备重启…');
      return;
    }
    if (a === 'installUpdate') {
      if (!api.update) return;
      if (!(await confirmBox(page, '即将退出当前程序并启动安装向导完成更新，是否继续？'))) return;
      const r = await api.update.install(token, { silent: false });
      if (!r.ok) return toast(page, r.message || '启动安装程序失败', true);
      toast(page, '正在启动安装程序…');
      return;
    }
    if (a === 'skipUpdate') {
      if (!api.update || !api.update.skipVersion) return;
      const st = page._lastUpdateState;
      const ver = (st && st.latest && st.latest.latestVersion) || (st && st.downloadedVersion) || '';
      if (!ver) return;
      const nextSkip = st.skippedVersion === ver ? '' : ver;
      const r = await api.update.skipVersion(token, nextSkip);
      if (!r.ok) return toast(page, r.message || '操作失败', true);
      renderUpdateState(page, r.data);
      toast(page, nextSkip ? `已忽略版本 v${ver}` : '已取消忽略，可重新接收更新');
      return;
    }
    if (a === 'openRelease') {
      if (!api.update) return;
      const r = await api.update.openRelease(token);
      if (!r.ok) return toast(page, r.message || '打开页面失败', true);
      toast(page, '已在浏览器打开发布页面');
      return;
    }
    if (a === 'clearCache') {
      await api.admin.action(token, 'clearCache');
      onClearCache && onClearCache();
      toast(page, '已刷新书目缓存');
      return;
    }
    if (['desktop', 'openLogs', 'restart', 'quit'].includes(a)) {
      if ((a === 'quit' || a === 'restart') && !(await confirmBox(page, a === 'quit' ? '确定退出查询程序吗？' : '确定重启查询程序吗？'))) return;
      await api.admin.action(token, a, 10);
      if (a === 'desktop') close();
    }
  }

  function confirmBox(page, text) {
    return new Promise((resolve) => {
      const m = h(
        `<div class="admin-confirm" role="alertdialog" aria-modal="true"><div class="admin-confirm-card"><div>${esc(text)}</div><div class="admin-login-actions"><button class="btn ghost" type="button">取消</button><button class="btn danger" type="button">确定</button></div></div></div>`
      );
      const [no, yes] = m.querySelectorAll('button');
      const finish = (val) => {
        window.removeEventListener('keydown', onKey);
        m.remove();
        resolve(val);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') finish(false);
      };
      no.onclick = () => finish(false);
      yes.onclick = () => finish(true);
      window.addEventListener('keydown', onKey);
      page.append(m);
      no.focus();
    });
  }

  const DEFAULT_BRAND_SVG = `<svg viewBox="0 0 40 40" aria-hidden="true">
    <circle cx="20" cy="20" r="18" fill="none" stroke="currentColor" stroke-width="1.6" opacity="0.85"/>
    <path d="M20 7.4l1.6 3.8 4.1.3-3.1 2.7 1 4L20 16l-3.6 2.2 1-4-3.1-2.7 4.1-.3z" fill="#F2C97D"/>
    <path d="M11 22.2c3-1.1 6-.8 9 1 3-1.8 6-2.1 9-1v7.8c-3-1-6-.7-9 1-3-1.7-6-2-9-1z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>
    <line x1="20" y1="23.2" x2="20" y2="31" stroke="currentColor" stroke-width="1.4"/>
  </svg>`;

  function renderIconPreview(page) {
    const box = page.querySelector('.admin-icon-preview');
    const resetBtn = page.querySelector('[data-a=resetIcon]');
    if (!box) return;
    box.innerHTML = '';
    if (cfg && cfg.customIcon) {
      const img = document.createElement('img');
      img.alt = '自定义图标';
      img.src = `slide://icon/${encodeURIComponent(cfg.customIcon)}`;
      img.onerror = () => {
        box.innerHTML = DEFAULT_BRAND_SVG;
      };
      box.append(img);
    } else {
      box.innerHTML = DEFAULT_BRAND_SVG;
    }
    if (resetBtn) resetBtn.disabled = !(cfg && cfg.customIcon);
  }

  function renderSlides(page) {
    const list = page.querySelector('.admin-slide-list');
    list.innerHTML = '';
    const slides = cfg.slides || [];
    if (!slides.length) {
      if (cfg.useBuiltinSlides !== false) {
        ['slide-1.jpg', 'slide-2.jpg', 'slide-3.jpg'].forEach((f, idx) => {
          const item = h(`<div class="admin-slide"><div class="admin-slide-img"></div><div class="admin-slide-label">内置图 ${idx + 1}</div></div>`);
          item.querySelector('.admin-slide-img').style.backgroundImage = `url("assets/slides/${f}")`;
          list.append(item);
        });
      } else {
        list.append(h('<div class="admin-note">当前无轮播图片，待机页将显示深色纯文字画面。</div>'));
      }
      return;
    }
    slides.forEach((name, i) => {
      const item = h(
        `<div class="admin-slide"><div class="admin-slide-img"></div><div class="admin-slide-ops"><button class="btn tiny" data-op="up" type="button" aria-label="前移"${i === 0 ? ' disabled' : ''}>←</button><button class="btn tiny" data-op="down" type="button" aria-label="后移"${i === slides.length - 1 ? ' disabled' : ''}>→</button><button class="btn tiny danger" data-op="del" type="button" aria-label="删除图片">删除</button></div></div>`
      );
      item.querySelector('.admin-slide-img').style.backgroundImage = `url("slide://img/${encodeURIComponent(name)}")`;
      item.querySelectorAll('[data-op]').forEach((b) =>
        b.addEventListener('click', async () => {
          const next = slides.slice();
          const op = b.dataset.op;
          if (op === 'del') next.splice(i, 1);
          else {
            const j = op === 'up' ? i - 1 : i + 1;
            if (j < 0 || j >= next.length) return;
            [next[i], next[j]] = [next[j], next[i]];
          }
          const r = await api.admin.setSlides(token, next);
          if (r.ok) {
            cfg.slides = r.data;
            renderSlides(page);
            onSaved && onSaved(Object.assign({}, cfg));
          }
        })
      );
      list.append(item);
    });
  }

  window.LibriAdmin = {
    init(o) {
      ime = o.ime;
      onSaved = o.onSaved;
      onPreviewAttract = o.onPreviewAttract;
      onClearCache = o.onClearCache;
    },
    open,
    close,
    isOpen: () => !!root && !root.classList.contains('hidden'),
    busy: () => !!token,
  };
})();
