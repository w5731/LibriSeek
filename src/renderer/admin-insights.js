/* Admin insights panes: Data Statistics Dashboard & AI Conversation Audit Workbench. */
(function () {
  'use strict';
  const api = window.api;
  const CLC = window.LibriCLC;

  const SCOPE_LABELS = {
    all: '全部',
    title: '书名',
    authors: '作者',
    standardNumber: 'ISBN',
    classNumber: '索书号',
    publisher: '出版社',
    seriesTitle: '丛书',
  };

  const FLAG_META = {
    sensitive: { label: '含敏感词', cls: 'danger' },
    error: { label: '回复失败', cls: 'danger' },
    fallback: { label: '触发回退', cls: 'warn' },
    no_books: { label: '无馆藏命中', cls: 'warn' },
    canceled: { label: '已中止', cls: 'muted' },
  };

  const REVIEW_META = {
    pending: { label: '待审', cls: 'pending' },
    ok: { label: '正常', cls: 'ok' },
    flagged: { label: '已标记', cls: 'flagged' },
  };

  const ENGINE_LABELS = {
    llm_agent: '大模型',
    llm_rag: '两阶段大模型',
    semantic_opac: '本地规则',
    error: '调用失败',
    canceled: '已中止',
  };

  function h(html) {
    const t = document.createElement('template');
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function escRegex(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function highlightWords(text, words) {
    const raw = String(text == null ? '' : text);
    const list = (Array.isArray(words) ? words : []).filter(Boolean);
    if (!list.length) return esc(raw);
    const re = new RegExp(`(${list.map(escRegex).join('|')})`, 'gi');
    let out = '';
    let last = 0;
    let m;
    while ((m = re.exec(raw)) !== null) {
      if (m.index > last) out += esc(raw.slice(last, m.index));
      out += `<mark class="audit-hl">${esc(m[0])}</mark>`;
      last = m.index + m[0].length;
      if (m[0].length === 0) break;
    }
    if (last < raw.length) out += esc(raw.slice(last));
    return out;
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function formatShortTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const now = new Date();
    const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const isYest = d.getFullYear() === yest.getFullYear() && d.getMonth() === yest.getMonth() && d.getDate() === yest.getDate();
    const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    if (sameDay) return `今天 ${hm}`;
    if (isYest) return `昨天 ${hm}`;
    if (d.getFullYear() === now.getFullYear()) return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function formatFullTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function formatClock(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function formatMs(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—';
    if (ms < 1000) return `${Math.round(ms)} ms`;
    return `${(ms / 1000).toFixed(1)}s`;
  }

  function clcName(code) {
    if (!code) return '未分类';
    if (CLC && CLC.rootClassName) {
      const name = CLC.rootClassName(code, code);
      if (name) return `${code} ${name}`;
    }
    return code;
  }

  function clcColor(code) {
    if (CLC && CLC.spineColor) return CLC.spineColor(code, code);
    return '#0f5c48';
  }

  function formatEngineTag(engines, models) {
    const eng = Array.isArray(engines) ? engines : [];
    const mods = Array.isArray(models) ? models.filter(Boolean) : [];
    if (eng.includes('llm_agent') || eng.includes('llm_rag')) {
      return mods[0] || '大模型';
    }
    if (eng.includes('semantic_opac')) return '本地规则';
    if (eng.includes('error')) return '调用失败';
    if (eng.includes('canceled')) return '已中止';
    return '本地规则';
  }

  // ---------- Main Controller ----------
  function createController(ctx) {
    const st = {
      range: '7d',
      statsData: null,
      auditFilter: 'all',
      auditEngine: 'all',
      auditQuery: '',
      auditItems: [],
      auditTotal: 0,
      auditCounts: { all: 0, pending: 0, attention: 0, flagged: 0, ok: 0 },
      selectedSessionId: null,
      selectedSession: null,
      searchTimer: null,
      loadingStats: false,
      loadingAudit: false,
    };

    function updateNavBadge(pending, attention) {
      const badge = ctx.page.querySelector('.admin-nav-badge[data-badge="audit"]');
      if (!badge) return;
      const count = pending || 0;
      if (count > 0) {
        badge.textContent = count > 99 ? '99+' : String(count);
        badge.classList.remove('hidden');
        badge.classList.toggle('is-warn', (attention || 0) > 0);
      } else {
        badge.classList.add('hidden');
      }
    }

    // ==================== STATS PANE ====================
    async function loadStats() {
      const pane = ctx.page.querySelector('.admin-pane[data-pane="stats"]');
      if (!pane || st.loadingStats) return;
      st.loadingStats = true;
      try {
        const r = await api.admin.statsGet(ctx.getToken(), { range: st.range });
        if (!r || !r.ok) {
          ctx.toast((r && r.message) || '加载统计数据失败', true);
          return;
        }
        st.statsData = r.data;
        updateNavBadge(r.data.totalPendingAudit, r.data.totalAttentionAudit);
        renderStatsPane(pane, r.data);
      } finally {
        st.loadingStats = false;
      }
    }

    function renderStatsPane(pane, data) {
      const k = data.kpis || {};
      const rangeLabels = [
        ['today', '今天'],
        ['7d', '近 7 天'],
        ['30d', '近 30 天'],
        ['all', '全部'],
      ];
      const rangeText = data.range === 'today' ? data.endDate : `${data.startDate} 至 ${data.endDate}`;
      const issueCnt = (k.aiFallbackCount || 0) + (k.aiErrorCount || 0);
      const totalSessionsInRange = k.aiSessionCount || 0;
      const reviewedPct = totalSessionsInRange ? Math.round(((k.aiReviewedCount || 0) / totalSessionsInRange) * 100) : 0;

      pane.innerHTML = '';
      const wrap = h(`
        <div class="ins-wrap">
          <div class="ins-bar">
            <div class="ins-bar-left">
              <div class="ins-seg" role="tablist" aria-label="统计周期">
                ${rangeLabels.map(([id, label]) => `<button class="ins-seg-btn${st.range === id ? ' active' : ''}" data-range="${id}" type="button" role="tab" aria-selected="${st.range === id}">${label}</button>`).join('')}
              </div>
              <span class="ins-date-span">${esc(rangeText)}</span>
            </div>
            <div class="ins-bar-right">
              <button class="btn small" data-sact="refresh" type="button">刷新</button>
              <button class="btn small" data-sact="export" type="button">导出 CSV</button>
              <button class="btn small danger-ghost" data-sact="clear" type="button">清空检索统计</button>
            </div>
          </div>

          <div class="ins-kpi-grid">
            <div class="ins-kpi">
              <div class="ins-kpi-label">馆藏检索</div>
              <div class="ins-kpi-val"><span>${k.searchCount || 0}</span><small>次</small></div>
              <div class="ins-kpi-sub">${k.zeroResultCount ? `零结果 ${k.zeroResultCount} 次（${k.zeroResultRate}%）` : '暂无零结果检索'}</div>
            </div>
            <div class="ins-kpi">
              <div class="ins-kpi-label">书目查看</div>
              <div class="ins-kpi-val"><span>${k.bookViewCount || 0}</span><small>次</small></div>
              <div class="ins-kpi-sub">目录 ${k.catalogViewCount || 0} · 荐书 ${k.aiViewCount || 0}</div>
            </div>
            <div class="ins-kpi">
              <div class="ins-kpi-label">AI 荐书对话</div>
              <div class="ins-kpi-val"><span>${k.aiTurnCount || 0}</span><small>轮</small></div>
              <div class="ins-kpi-sub">
                <span>${k.aiSessionCount || 0} 段会话</span>
                ${k.aiPendingCount ? `<button class="ins-inline-link" data-sact="gotoPending" type="button">待审 ${k.aiPendingCount}</button>` : '<span>· 均已审查</span>'}
              </div>
            </div>
            <div class="ins-kpi">
              <div class="ins-kpi-label">AI 平均耗时</div>
              <div class="ins-kpi-val"><span>${esc(formatMs(k.aiAvgMs))}</span></div>
              <div class="ins-kpi-sub">推书 ${k.aiBookRecCount || 0} 本 · 联网 ${k.aiWebSearchCount || 0} 次${issueCnt ? ` · 异常/回退 ${issueCnt}` : ''}</div>
            </div>
          </div>

          <div class="ins-charts-row">
            <section class="ins-card ins-trend-card">
              <div class="ins-card-head">
                <div>
                  <h3>${data.range === 'today' ? '今日分时段使用量' : '每日使用趋势'}</h3>
                </div>
                <div class="ins-legend">
                  <span><i class="lg-dot lg-search"></i>检索</span>
                  <span><i class="lg-dot lg-view"></i>查看</span>
                  <span><i class="lg-dot lg-ai"></i>对话</span>
                </div>
              </div>
              <div class="ins-trend-box"></div>
            </section>

            <section class="ins-card ins-side-card">
              <div class="ins-card-head">
                <h3>活跃时段分布</h3>
                <span class="ins-card-note">${data.peakCount > 0 ? `高峰 ${pad2(data.peakHour)}:00（${data.peakCount} 次）` : '暂无数据'}</span>
              </div>
              <div class="ins-hourly-box"></div>

              <div class="ins-divider"></div>
              <div class="ins-card-head compact">
                <h3>AI 响应构成</h3>
                <span class="ins-card-note">${k.aiTurnCount || 0} 轮</span>
              </div>
              <div class="ins-engine-box"></div>
            </section>
          </div>

          <div class="ins-rank-row">
            <section class="ins-card">
              <div class="ins-card-head">
                <h3>热门搜索词</h3>
                <span class="ins-card-note">Top 10</span>
              </div>
              <div class="ins-rank-list" data-slot="topQueries"></div>
            </section>

            <section class="ins-card">
              <div class="ins-card-head">
                <h3>零结果搜索词</h3>
                <span class="ins-card-note">缺书参考</span>
              </div>
              <div class="ins-rank-list" data-slot="zeroQueries"></div>
            </section>

            <section class="ins-card">
              <div class="ins-card-head">
                <h3>热门查看图书</h3>
                <span class="ins-card-note">Top 10</span>
              </div>
              <div class="ins-rank-list" data-slot="topBooks"></div>
            </section>
          </div>

          <div class="ins-bottom-row">
            <section class="ins-card">
              <div class="ins-card-head">
                <h3>中图法分类热度</h3>
                <span class="ins-card-note">检索与查看汇总</span>
              </div>
              <div class="ins-clc-list"></div>
            </section>

            <section class="ins-card">
              <div class="ins-card-head">
                <h3>检索范围与审查进度</h3>
                <button class="ins-inline-link" data-sact="gotoAudit" type="button">打开对话审查</button>
              </div>
              <div class="ins-scope-grid"></div>
              <div class="ins-divider"></div>
              <div class="ins-review-prog">
                <div class="ins-review-prog-head">
                  <span>本周期会话审查进度</span>
                  <b>${k.aiReviewedCount || 0} / ${totalSessionsInRange}（${reviewedPct}%）</b>
                </div>
                <div class="ins-prog-track"><div class="ins-prog-fill" style="width:${reviewedPct}%"></div></div>
                <div class="ins-review-prog-meta">
                  <span>待审 ${k.aiPendingCount || 0}</span>
                  <span>已标记异常 ${k.aiFlaggedCount || 0}</span>
                  <span>每会话均 ${k.avgTurnsPerSession || 0} 轮</span>
                </div>
              </div>
            </section>
          </div>
        </div>
      `);
      pane.append(wrap);

      renderTrendChart(wrap.querySelector('.ins-trend-box'), data.trend || []);
      renderHourlyChart(wrap.querySelector('.ins-hourly-box'), data.hourly || [], data.peakHour);
      renderEngineBar(wrap.querySelector('.ins-engine-box'), data.engineBreakdown || {});
      renderTopQueries(wrap.querySelector('[data-slot="topQueries"]'), data.topQueries || []);
      renderZeroQueries(wrap.querySelector('[data-slot="zeroQueries"]'), data.zeroQueries || []);
      renderTopBooks(wrap.querySelector('[data-slot="topBooks"]'), data.topBooks || []);
      renderClcList(wrap.querySelector('.ins-clc-list'), data.clcDistribution || []);
      renderScopeGrid(wrap.querySelector('.ins-scope-grid'), data.scopeBreakdown || {});

      wrap.querySelectorAll('[data-range]').forEach((btn) =>
        btn.addEventListener('click', () => {
          st.range = btn.dataset.range;
          loadStats();
        })
      );
      wrap.querySelectorAll('[data-sact]').forEach((btn) =>
        btn.addEventListener('click', () => handleStatsAction(btn.dataset.sact))
      );
    }

    async function handleStatsAction(action) {
      if (action === 'refresh') return loadStats();
      if (action === 'gotoPending') {
        st.auditFilter = 'pending';
        ctx.switchTab('audit');
        return;
      }
      if (action === 'gotoAudit') {
        ctx.switchTab('audit');
        return;
      }
      if (action === 'export') {
        const r = await api.admin.statsExport(ctx.getToken(), st.range);
        if (!r || !r.ok) return ctx.toast((r && r.message) || '导出失败', true);
        if (!r.data.canceled) ctx.toast('统计报表已导出');
        return;
      }
      if (action === 'clear') {
        const ok = await ctx.confirm('确定清空检索与书目查看统计记录吗？AI 对话记录将不受影响。');
        if (!ok) return;
        const r = await api.admin.statsClear(ctx.getToken());
        if (!r || !r.ok) return ctx.toast((r && r.message) || '清空失败', true);
        ctx.toast('已清空检索统计记录');
        loadStats();
      }
    }

    function renderTrendChart(box, rows) {
      const hasAny = rows.some((r) => (r.search || 0) + (r.view || 0) + (r.ai || 0) > 0);
      if (!rows.length || !hasAny) {
        box.innerHTML = '<div class="ins-empty">所选时段暂无使用记录</div>';
        return;
      }
      const W = 680;
      const H = 198;
      const padL = 34;
      const padR = 12;
      const padT = 14;
      const padB = 26;
      const plotW = W - padL - padR;
      const plotH = H - padT - padB;

      const maxVal = Math.max(4, ...rows.map((r) => (r.search || 0) + (r.view || 0) + (r.ai || 0)));
      const niceMax = maxVal <= 4 ? 4 : maxVal <= 8 ? 8 : maxVal <= 12 ? 12 : maxVal <= 20 ? 20 : Math.ceil(maxVal / 20) * 20;
      const stepX = plotW / rows.length;
      const barW = Math.max(6, Math.min(28, stepX * 0.56));
      const labelStep = rows.length > 18 ? Math.ceil(rows.length / 8) : rows.length > 10 ? 2 : 1;

      const gridLines = [];
      const ticks = 4;
      for (let i = 0; i <= ticks; i++) {
        const val = Math.round((niceMax / ticks) * i);
        const y = padT + plotH - (val / niceMax) * plotH;
        gridLines.push(
          `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" class="chart-grid" />`,
          `<text x="${padL - 7}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" class="chart-axis">${val}</text>`
        );
      }

      const bars = rows.map((r, idx) => {
        const cx = padL + idx * stepX + stepX / 2;
        const x = cx - barW / 2;
        const sH = ((r.search || 0) / niceMax) * plotH;
        const vH = ((r.view || 0) / niceMax) * plotH;
        const aH = ((r.ai || 0) / niceMax) * plotH;
        const yS = padT + plotH - sH;
        const yV = yS - vH;
        const yA = yV - aH;
        const showLbl = idx % labelStep === 0 || idx === rows.length - 1;
        return `
          <g class="chart-col" data-idx="${idx}">
            <rect x="${(padL + idx * stepX).toFixed(1)}" y="${padT}" width="${stepX.toFixed(1)}" height="${plotH}" class="chart-hit" />
            ${sH > 0 ? `<rect x="${x.toFixed(1)}" y="${yS.toFixed(1)}" width="${barW.toFixed(1)}" height="${sH.toFixed(1)}" rx="2" class="bar-search" />` : ''}
            ${vH > 0 ? `<rect x="${x.toFixed(1)}" y="${yV.toFixed(1)}" width="${barW.toFixed(1)}" height="${vH.toFixed(1)}" rx="2" class="bar-view" />` : ''}
            ${aH > 0 ? `<rect x="${x.toFixed(1)}" y="${yA.toFixed(1)}" width="${barW.toFixed(1)}" height="${aH.toFixed(1)}" rx="2" class="bar-ai" />` : ''}
            ${showLbl ? `<text x="${cx.toFixed(1)}" y="${H - 6}" text-anchor="middle" class="chart-axis">${esc(r.label)}</text>` : ''}
          </g>
        `;
      });

      box.innerHTML = `
        <div class="chart-rel">
          <svg viewBox="0 0 ${W} ${H}" class="ins-svg" preserveAspectRatio="none" role="img" aria-label="使用趋势柱状图">
            ${gridLines.join('')}
            ${bars.join('')}
          </svg>
          <div class="chart-tip hidden"></div>
        </div>
      `;

      const rel = box.querySelector('.chart-rel');
      const tip = box.querySelector('.chart-tip');
      box.querySelectorAll('.chart-col').forEach((g) => {
        const idx = Number(g.dataset.idx);
        const row = rows[idx];
        const showTip = (e) => {
          g.classList.add('hover');
          const tot = (row.search || 0) + (row.view || 0) + (row.ai || 0);
          tip.innerHTML = `<b>${esc(row.key)}</b><span>共 ${tot} 次 · 检索 ${row.search || 0} · 查看 ${row.view || 0} · 对话 ${row.ai || 0}</span>`;
          tip.classList.remove('hidden');
          const rect = rel.getBoundingClientRect();
          const tipW = tip.offsetWidth || 180;
          const rawLeft = e.clientX - rect.left - tipW / 2;
          const left = Math.max(6, Math.min(rect.width - tipW - 6, rawLeft));
          tip.style.left = `${left}px`;
        };
        g.addEventListener('pointerenter', showTip);
        g.addEventListener('pointermove', showTip);
        g.addEventListener('pointerleave', () => {
          g.classList.remove('hover');
          tip.classList.add('hidden');
        });
      });
    }

    function renderHourlyChart(box, hourly, peakHour) {
      const activeHours = hourly.filter((h) => h.total > 0);
      if (!activeHours.length) {
        box.innerHTML = '<div class="ins-empty compact">暂无时段记录</div>';
        return;
      }
      const minH = Math.min(7, activeHours[0].hour);
      const maxH = Math.max(22, activeHours[activeHours.length - 1].hour);
      const slice = hourly.slice(minH, maxH + 1);
      const maxVal = Math.max(1, ...slice.map((x) => x.total));

      box.innerHTML = `
        <div class="hourly-bars">
          ${slice
            .map((x) => {
              const pct = x.total > 0 ? Math.max(8, Math.round((x.total / maxVal) * 100)) : 2;
              const isPeak = peakHour === x.hour && x.total > 0;
              const showLbl = x.hour % 3 === 0 || x.hour === minH || x.hour === maxH;
              return `
                <div class="h-col${isPeak ? ' peak' : ''}${x.total === 0 ? ' zero' : ''}" title="${pad2(x.hour)}:00–${pad2(x.hour + 1)}:00：共 ${x.total} 次（检索 ${x.search} / 查看 ${x.view} / 对话 ${x.ai}）">
                  <div class="h-bar-wrap"><div class="h-bar" style="height:${pct}%"></div></div>
                  <span class="h-lbl">${showLbl ? pad2(x.hour) : ''}</span>
                </div>
              `;
            })
            .join('')}
        </div>
      `;
    }

    function renderEngineBar(box, eb) {
      const items = [
        { key: 'llm_agent', label: '大模型', cls: 'eng-llm', val: eb.llm_agent || 0 },
        { key: 'llm_rag', label: '两阶段', cls: 'eng-rag', val: eb.llm_rag || 0 },
        { key: 'semantic_opac', label: '本地规则', cls: 'eng-local', val: eb.semantic_opac || 0 },
        { key: 'issue', label: '失败/中止', cls: 'eng-err', val: (eb.error || 0) + (eb.canceled || 0) },
      ];
      const total = items.reduce((s, i) => s + i.val, 0);
      if (!total) {
        box.innerHTML = '<div class="ins-empty compact">暂无 AI 对话数据</div>';
        return;
      }
      box.innerHTML = `
        <div class="eng-track">
          ${items
            .filter((i) => i.val > 0)
            .map((i) => `<div class="eng-seg ${i.cls}" style="width:${(i.val / total) * 100}%" title="${i.label} ${i.val} 轮"></div>`)
            .join('')}
        </div>
        <div class="eng-legend">
          ${items
            .filter((i) => i.val > 0)
            .map((i) => `<span><i class="lg-dot ${i.cls}"></i>${i.label} <b>${i.val}</b></span>`)
            .join('')}
        </div>
      `;
    }

    function renderTopQueries(box, list) {
      if (!list.length) {
        box.innerHTML = '<div class="ins-empty compact">暂无检索词记录</div>';
        return;
      }
      const max = Math.max(1, list[0].count);
      box.innerHTML = list
        .map(
          (row, idx) => `
          <div class="rank-row">
            <div class="rank-fill" style="width:${Math.round((row.count / max) * 100)}%"></div>
            <span class="rank-num${idx < 3 ? ' is-top' : ''}">${idx + 1}</span>
            <span class="rank-main" title="${esc(row.query)}">${esc(row.query)}</span>
            <span class="rank-sub">均 ${row.avgTotal} 条</span>
            <span class="rank-cnt">${row.count}</span>
          </div>
        `
        )
        .join('');
    }

    function renderZeroQueries(box, list) {
      if (!list.length) {
        box.innerHTML = '<div class="ins-empty compact">暂无零结果检索词</div>';
        return;
      }
      const max = Math.max(1, list[0].count);
      box.innerHTML = list
        .map(
          (row, idx) => `
          <div class="rank-row warn">
            <div class="rank-fill" style="width:${Math.round((row.count / max) * 100)}%"></div>
            <span class="rank-num${idx < 3 ? ' is-top' : ''}">${idx + 1}</span>
            <span class="rank-main" title="${esc(row.query)}">${esc(row.query)}</span>
            <span class="rank-cnt warn">${row.count} 次</span>
          </div>
        `
        )
        .join('');
    }

    function renderTopBooks(box, list) {
      if (!list.length) {
        box.innerHTML = '<div class="ins-empty compact">暂无书目查看记录</div>';
        return;
      }
      const max = Math.max(1, list[0].count);
      box.innerHTML = list
        .map(
          (row, idx) => `
          <div class="rank-row">
            <div class="rank-fill" style="width:${Math.round((row.count / max) * 100)}%"></div>
            <span class="rank-num${idx < 3 ? ' is-top' : ''}">${idx + 1}</span>
            <span class="rank-main" title="${esc(row.title)}">${esc(row.title)}</span>
            ${row.callNumber ? `<span class="rank-call">${esc(row.callNumber)}</span>` : ''}
            <span class="rank-cnt">${row.count}</span>
          </div>
        `
        )
        .join('');
    }

    function renderClcList(box, list) {
      if (!list.length) {
        box.innerHTML = '<div class="ins-empty compact">暂无分类热度数据</div>';
        return;
      }
      const total = list.reduce((s, x) => s + x.count, 0) || 1;
      const max = Math.max(1, list[0].count);
      box.innerHTML = list
        .map((row) => {
          const pct = Math.round((row.count / total) * 100);
          const barW = Math.max(6, Math.round((row.count / max) * 100));
          const col = clcColor(row.code);
          return `
            <div class="clc-bar-row">
              <span class="clc-bar-name" title="${esc(clcName(row.code))}">${esc(clcName(row.code))}</span>
              <div class="clc-bar-track"><div class="clc-bar-fill" style="width:${barW}%;background:${col}"></div></div>
              <span class="clc-bar-val">${row.count} <small>(${pct}%)</small></span>
            </div>
          `;
        })
        .join('');
    }

    function renderScopeGrid(box, sb) {
      const entries = Object.keys(SCOPE_LABELS).map((k) => ({ key: k, label: SCOPE_LABELS[k], count: sb[k] || 0 }));
      box.innerHTML = entries
        .map(
          (e) => `
          <div class="scope-stat-chip${e.count > 0 ? ' active' : ''}">
            <span>${esc(e.label)}</span>
            <b>${e.count}</b>
          </div>
        `
        )
        .join('');
    }

    // ==================== AUDIT PANE ====================
    function ensureAuditShell(pane) {
      if (pane.querySelector('.audit-shell')) return;
      pane.innerHTML = '';
      const shell = h(`
        <div class="audit-shell">
          <div class="audit-toolbar">
            <div class="ins-seg audit-filters" role="tablist" aria-label="审查状态筛选">
              <button class="ins-seg-btn" data-af="all" type="button" role="tab">全部 <em data-cnt="all">0</em></button>
              <button class="ins-seg-btn" data-af="pending" type="button" role="tab">待审 <em data-cnt="pending">0</em></button>
              <button class="ins-seg-btn" data-af="attention" type="button" role="tab">需留意 <em data-cnt="attention">0</em></button>
              <button class="ins-seg-btn" data-af="flagged" type="button" role="tab">已标记 <em data-cnt="flagged">0</em></button>
              <button class="ins-seg-btn" data-af="ok" type="button" role="tab">正常 <em data-cnt="ok">0</em></button>
            </div>
            <div class="audit-tools">
              <div class="audit-search-wrap">
                <input class="audit-search" type="text" placeholder="搜索提问、回复、书名或备注">
                <button class="audit-search-clear hidden" type="button" aria-label="清空搜索">×</button>
              </div>
              <select class="audit-engine-sel" aria-label="按引擎筛选">
                <option value="all">全部引擎</option>
                <option value="llm">外部大模型</option>
                <option value="local">本地规则</option>
                <option value="issue">含回退或异常</option>
              </select>
              <button class="btn small" data-aact="refresh" type="button">刷新</button>
              <button class="btn small" data-aact="export" type="button">导出 CSV</button>
              <button class="btn small danger-ghost" data-aact="clear" type="button">清空记录</button>
            </div>
          </div>

          <div class="audit-split">
            <div class="audit-list-pane">
              <div class="audit-list-head">
                <span class="audit-list-meta">共 0 段会话</span>
              </div>
              <div class="audit-list"></div>
            </div>
            <div class="audit-detail-pane"></div>
          </div>
        </div>
      `);
      pane.append(shell);

      shell.querySelectorAll('[data-af]').forEach((btn) =>
        btn.addEventListener('click', () => {
          st.auditFilter = btn.dataset.af;
          loadAuditList();
        })
      );

      const searchInput = shell.querySelector('.audit-search');
      const clearBtn = shell.querySelector('.audit-search-clear');
      ctx.wireInput(searchInput, () => loadAuditList());
      searchInput.addEventListener('input', () => {
        st.auditQuery = searchInput.value.trim();
        clearBtn.classList.toggle('hidden', !searchInput.value);
        clearTimeout(st.searchTimer);
        st.searchTimer = setTimeout(() => loadAuditList(), 180);
      });
      clearBtn.addEventListener('click', () => {
        searchInput.value = '';
        st.auditQuery = '';
        clearBtn.classList.add('hidden');
        loadAuditList();
      });

      const engSel = shell.querySelector('.audit-engine-sel');
      engSel.addEventListener('change', () => {
        st.auditEngine = engSel.value;
        loadAuditList();
      });

      shell.querySelectorAll('[data-aact]').forEach((btn) =>
        btn.addEventListener('click', () => handleAuditAction(btn.dataset.aact))
      );
    }

    async function loadAuditList(keepSelection) {
      const pane = ctx.page.querySelector('.admin-pane[data-pane="audit"]');
      if (!pane) return;
      ensureAuditShell(pane);
      if (st.loadingAudit) return;
      st.loadingAudit = true;
      try {
        const r = await api.admin.auditList(ctx.getToken(), {
          filter: st.auditFilter,
          engine: st.auditEngine,
          query: st.auditQuery,
          limit: 120,
        });
        if (!r || !r.ok) {
          ctx.toast((r && r.message) || '加载对话记录失败', true);
          return;
        }
        const d = r.data || {};
        st.auditItems = Array.isArray(d.items) ? d.items : [];
        st.auditTotal = d.total || 0;
        st.auditCounts = d.counts || { all: 0, pending: 0, attention: 0, flagged: 0, ok: 0 };
        updateNavBadge(st.auditCounts.pending, st.auditCounts.attention);
        syncAuditToolbar(pane);
        renderAuditList(pane);

        const stillExists = st.selectedSessionId && st.auditItems.some((x) => x.id === st.selectedSessionId);
        if (stillExists && keepSelection) {
          await loadAuditDetail(st.selectedSessionId);
        } else if (st.auditItems.length) {
          await loadAuditDetail(stillExists ? st.selectedSessionId : st.auditItems[0].id);
        } else {
          st.selectedSessionId = null;
          st.selectedSession = null;
          renderAuditDetailEmpty(pane.querySelector('.audit-detail-pane'));
        }
      } finally {
        st.loadingAudit = false;
      }
    }

    function syncAuditToolbar(pane) {
      pane.querySelectorAll('[data-af]').forEach((btn) => {
        const on = btn.dataset.af === st.auditFilter;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-selected', String(on));
      });
      for (const k of ['all', 'pending', 'attention', 'flagged', 'ok']) {
        const em = pane.querySelector(`[data-cnt="${k}"]`);
        if (em) em.textContent = String(st.auditCounts[k] || 0);
      }
      const meta = pane.querySelector('.audit-list-meta');
      if (meta) {
        meta.textContent =
          st.auditTotal > st.auditItems.length
            ? `显示最近 ${st.auditItems.length} / 共 ${st.auditTotal} 段会话`
            : `共 ${st.auditTotal} 段会话`;
      }
    }

    function renderAuditList(pane) {
      const box = pane.querySelector('.audit-list');
      box.innerHTML = '';
      if (!st.auditItems.length) {
        box.innerHTML = `<div class="ins-empty">${st.auditQuery || st.auditFilter !== 'all' || st.auditEngine !== 'all' ? '没有匹配的对话记录' : '暂无 AI 对话记录'}</div>`;
        return;
      }
      for (const item of st.auditItems) {
        const rev = REVIEW_META[(item.review && item.review.status) || 'pending'] || REVIEW_META.pending;
        const selected = item.id === st.selectedSessionId;
        const flags = (item.autoFlags || []).slice(0, 2);
        const engLabel = formatEngineTag(item.engines, item.models);
        const card = h(`
          <button class="audit-item${selected ? ' selected' : ''}" data-sid="${esc(item.id)}" type="button">
            <div class="audit-item-top">
              <span class="audit-item-time">${esc(formatShortTime(item.updatedAt || item.startedAt))}</span>
              <span class="audit-badge ${rev.cls}">${rev.label}</span>
            </div>
            <div class="audit-item-prompt">${esc(item.firstPrompt || '（无提问内容）')}</div>
            <div class="audit-item-meta">
              <span>${item.turnCount} 轮</span>
              <span>推 ${item.bookCount} 本</span>
              <span class="audit-item-eng" title="${esc(engLabel)}">${esc(engLabel)}</span>
              ${item.review && item.review.note ? '<span class="audit-note-tag">有备注</span>' : ''}
            </div>
            ${
              flags.length
                ? `<div class="audit-item-flags">${flags
                    .map((f) => {
                      const fm = FLAG_META[f] || { label: f, cls: 'muted' };
                      return `<span class="audit-flag ${fm.cls}">${fm.label}</span>`;
                    })
                    .join('')}</div>`
                : ''
            }
          </button>
        `);
        card.addEventListener('click', () => loadAuditDetail(item.id));
        box.append(card);
      }
    }

    async function loadAuditDetail(sessionId) {
      const pane = ctx.page.querySelector('.admin-pane[data-pane="audit"]');
      if (!pane) return;
      st.selectedSessionId = sessionId;
      pane.querySelectorAll('.audit-item').forEach((el) => {
        el.classList.toggle('selected', el.dataset.sid === sessionId);
      });
      const r = await api.admin.auditGet(ctx.getToken(), sessionId);
      if (!r || !r.ok || !r.data) {
        renderAuditDetailEmpty(pane.querySelector('.audit-detail-pane'));
        return;
      }
      st.selectedSession = r.data;
      renderAuditDetail(pane.querySelector('.audit-detail-pane'), r.data);
    }

    function renderAuditDetailEmpty(box) {
      box.innerHTML = '<div class="audit-detail-empty">选择左侧对话查看完整记录与工具检索过程</div>';
    }

    function renderAuditDetail(box, sess) {
      const revStatus = (sess.review && sess.review.status) || 'pending';
      const revNote = (sess.review && sess.review.note) || '';
      const revTime = sess.review && sess.review.reviewedAt ? formatShortTime(sess.review.reviewedAt) : '';
      const flags = Array.isArray(sess.autoFlags) ? sess.autoFlags : [];
      const curIdx = st.auditItems.findIndex((x) => x.id === sess.id);
      const hasPrev = curIdx > 0;
      const hasNext = curIdx >= 0 && curIdx < st.auditItems.length - 1;
      const nextPending = st.auditItems.find((x, i) => i !== curIdx && (!x.review || x.review.status === 'pending'));

      box.innerHTML = '';
      const detail = h(`
        <div class="audit-detail">
          <div class="audit-detail-head">
            <div class="audit-detail-info">
              <div class="audit-detail-meta">
                <span>${esc(formatFullTime(sess.startedAt))}</span>
                <span>共 ${sess.turnCount || (sess.turns || []).length} 轮</span>
                <span>推书 ${sess.bookCount || 0} 本</span>
                <span>总耗时 ${esc(formatMs(sess.totalDurationMs))}</span>
                ${revTime ? `<span>审查于 ${esc(revTime)}</span>` : ''}
              </div>
              ${
                flags.length
                  ? `<div class="audit-detail-flags">${flags
                      .map((f) => {
                        const fm = FLAG_META[f] || { label: f, cls: 'muted' };
                        return `<span class="audit-flag ${fm.cls}">${fm.label}</span>`;
                      })
                      .join('')}</div>`
                  : ''
              }
            </div>

            <div class="audit-review-bar">
              <div class="audit-status-btns" role="group" aria-label="设置审查结果">
                <button class="audit-st-btn ok${revStatus === 'ok' ? ' active' : ''}" data-setst="ok" type="button">正常</button>
                <button class="audit-st-btn flagged${revStatus === 'flagged' ? ' active' : ''}" data-setst="flagged" type="button">标记异常</button>
                <button class="audit-st-btn pending${revStatus === 'pending' ? ' active' : ''}" data-setst="pending" type="button">待审</button>
              </div>
              <div class="audit-nav-btns">
                <button class="btn tiny" data-nav="prev" type="button"${hasPrev ? '' : ' disabled'}>上一条</button>
                <button class="btn tiny" data-nav="next" type="button"${hasNext ? '' : ' disabled'}>下一条</button>
                <button class="btn tiny" data-nav="nextPending" type="button"${nextPending ? '' : ' disabled'}>下一条待审</button>
                <button class="btn tiny danger" data-nav="del" type="button">删除</button>
              </div>
            </div>

            <div class="audit-note-row">
              <input class="audit-note-input" type="text" maxlength="300" value="${esc(revNote)}" placeholder="添加审查备注（如：缺此书可采编、已核查）">
              <button class="btn tiny" data-save-note="1" type="button">保存备注</button>
            </div>
          </div>

          <div class="audit-transcript"></div>
        </div>
      `);
      box.append(detail);

      const noteInput = detail.querySelector('.audit-note-input');
      const saveNote = async () => {
        const nextNote = noteInput.value.trim();
        const r = await api.admin.auditReview(ctx.getToken(), sess.id, { note: nextNote });
        if (!r || !r.ok) return ctx.toast((r && r.message) || '保存备注失败', true);
        st.selectedSession = r.data;
        const item = st.auditItems.find((x) => x.id === sess.id);
        if (item) item.review = r.data.review;
        renderAuditList(ctx.page.querySelector('.admin-pane[data-pane="audit"]'));
        ctx.toast('审查备注已保存');
      };
      ctx.wireInput(noteInput, saveNote);
      detail.querySelector('[data-save-note]').addEventListener('click', saveNote);

      detail.querySelectorAll('[data-setst]').forEach((btn) =>
        btn.addEventListener('click', async () => {
          const nextSt = btn.dataset.setst;
          const r = await api.admin.auditReview(ctx.getToken(), sess.id, { status: nextSt, note: noteInput.value.trim() });
          if (!r || !r.ok) return ctx.toast((r && r.message) || '更新状态失败', true);
          const labels = { ok: '已标为正常', flagged: '已标记异常', pending: '已恢复待审' };
          ctx.toast(labels[nextSt] || '已更新');
          await loadAuditList(true);
        })
      );

      detail.querySelector('[data-nav="prev"]').addEventListener('click', () => {
        if (hasPrev) loadAuditDetail(st.auditItems[curIdx - 1].id);
      });
      detail.querySelector('[data-nav="next"]').addEventListener('click', () => {
        if (hasNext) loadAuditDetail(st.auditItems[curIdx + 1].id);
      });
      detail.querySelector('[data-nav="nextPending"]').addEventListener('click', () => {
        if (nextPending) loadAuditDetail(nextPending.id);
      });
      detail.querySelector('[data-nav="del"]').addEventListener('click', async () => {
        if (!(await ctx.confirm('确定删除这条 AI 对话记录吗？删除后无法恢复。'))) return;
        const r = await api.admin.auditDelete(ctx.getToken(), sess.id);
        if (!r || !r.ok) return ctx.toast((r && r.message) || '删除失败', true);
        st.selectedSessionId = null;
        ctx.toast('已删除对话记录');
        await loadAuditList(false);
      });

      const transcript = detail.querySelector('.audit-transcript');
      (sess.turns || []).forEach((turn, idx) => {
        transcript.append(buildTurnBlock(turn, idx));
      });
    }

    function buildTurnBlock(turn, idx) {
      const engLabel = ENGINE_LABELS[turn.engineUsed] || turn.engineUsed || '本地规则';
      const modelSuffix = turn.model && (turn.engineUsed === 'llm_agent' || turn.engineUsed === 'llm_rag') ? ` · ${turn.model}` : '';
      const turnFlags = Array.isArray(turn.autoFlags) ? turn.autoFlags : [];
      const trace = Array.isArray(turn.trace) ? turn.trace : [];
      const books = Array.isArray(turn.books) ? turn.books : [];
      const followUps = Array.isArray(turn.followUps) ? turn.followUps : [];

      const block = h(`
        <article class="audit-turn">
          <div class="audit-turn-head">
            <span class="audit-turn-idx">第 ${idx + 1} 轮</span>
            <span class="audit-turn-time">${esc(formatClock(turn.at))}</span>
            <span class="audit-turn-eng">${esc(engLabel + modelSuffix)}</span>
            ${turn.durationMs ? `<span class="audit-turn-ms">${esc(formatMs(turn.durationMs))}</span>` : ''}
            ${turn.usedWebSearch ? '<span class="audit-flag info">联网搜索</span>' : ''}
            ${turnFlags
              .map((f) => {
                const fm = FLAG_META[f] || { label: f, cls: 'muted' };
                return `<span class="audit-flag ${fm.cls}">${fm.label}</span>`;
              })
              .join('')}
          </div>

          <div class="audit-q-row">
            <span class="audit-role-tag user">读者</span>
            <div class="audit-q-text">${highlightWords(turn.userText || '（空提问）', turn.matchedWords)}</div>
          </div>

          <div class="audit-a-row">
            <span class="audit-role-tag bot">回复</span>
            <div class="audit-a-body">
              ${
                trace.length
                  ? `<details class="audit-trace">
                      <summary>检索与工具过程（${trace.length} 步）</summary>
                      <ol class="audit-trace-list">
                        ${trace
                          .map(
                            (s) => `
                            <li class="${s.status === 'warn' ? 'is-warn' : ''}">
                              <div class="at-head">
                                <b>${esc(s.title || s.kind)}</b>
                                ${s.result ? `<span class="at-res">${esc(s.result)}</span>` : ''}
                                ${s.ms ? `<span class="at-ms">${esc(formatMs(s.ms))}</span>` : ''}
                              </div>
                              ${s.args ? `<div class="at-args">${esc(s.args)}</div>` : ''}
                              ${
                                Array.isArray(s.items) && s.items.length
                                  ? `<ul class="at-items">${s.items.map((it) => `<li>${esc(it)}</li>`).join('')}</ul>`
                                  : ''
                              }
                            </li>
                          `
                          )
                          .join('')}
                      </ol>
                    </details>`
                  : ''
              }

              ${
                turn.status === 'error'
                  ? `<div class="audit-a-error">调用失败：${esc(turn.errorMessage || '服务异常')}</div>`
                  : turn.status === 'canceled'
                  ? `<div class="audit-a-muted">${turn.reply ? highlightWords(turn.reply, turn.matchedWords) + ' ' : ''}（读者中途停止生成）</div>`
                  : `<div class="audit-a-text">${highlightWords(turn.reply || '（无正文）', turn.matchedWords)}</div>`
              }

              ${
                books.length
                  ? `<div class="audit-books">
                      ${books
                        .map((b, bi) => {
                          const loc = Array.isArray(b.locations) && b.locations.length ? b.locations[0] : '';
                          const stock =
                            b.validTotal > 0 ? (b.availCount > 0 ? `可借 ${b.availCount}/${b.validTotal}` : `借完 (${b.validTotal})`) : '';
                          return `
                            <div class="audit-book">
                              <div class="audit-book-top">
                                <span class="audit-book-title">${bi + 1}. ${esc(b.displayTitle)}</span>
                                ${b.callNumber ? `<span class="audit-book-call">${esc(b.callNumber)}</span>` : ''}
                              </div>
                              <div class="audit-book-meta">
                                ${b.authors ? `<span>${esc(b.authors)}</span>` : ''}
                                ${loc ? `<span>${esc(loc)}</span>` : ''}
                                ${stock ? `<span class="${b.availCount > 0 ? 'ok' : 'out'}">${stock}</span>` : ''}
                              </div>
                              ${b.reason ? `<div class="audit-book-reason">${esc(b.reason)}</div>` : ''}
                            </div>
                          `;
                        })
                        .join('')}
                    </div>`
                  : ''
              }

              ${
                followUps.length
                  ? `<div class="audit-fups">${followUps.map((f) => `<span>${esc(f)}</span>`).join('')}</div>`
                  : ''
              }
            </div>
          </div>
        </article>
      `);
      return block;
    }

    async function handleAuditAction(action) {
      if (action === 'refresh') return loadAuditList(true);
      if (action === 'export') {
        const r = await api.admin.auditExport(ctx.getToken(), {
          filter: st.auditFilter,
          engine: st.auditEngine,
          query: st.auditQuery,
        });
        if (!r || !r.ok) return ctx.toast((r && r.message) || '导出失败', true);
        if (!r.data.canceled) ctx.toast('对话记录已导出');
        return;
      }
      if (action === 'clear') {
        if (!st.auditCounts.all) return ctx.toast('当前没有可清空的记录');
        const ok = await ctx.confirm(`确定清空全部 ${st.auditCounts.all} 段 AI 对话记录吗？清空后无法恢复。`);
        if (!ok) return;
        const r = await api.admin.auditClear(ctx.getToken(), { onlyReviewed: false });
        if (!r || !r.ok) return ctx.toast((r && r.message) || '清空失败', true);
        st.selectedSessionId = null;
        ctx.toast('已清空对话记录');
        await loadAuditList(false);
      }
    }

    return {
      onTabEnter(tabId) {
        if (tabId === 'stats') loadStats();
        else if (tabId === 'audit') loadAuditList(true);
      },
      async refreshBadge() {
        const r = await api.admin.auditList(ctx.getToken(), { limit: 1 });
        if (r && r.ok && r.data && r.data.counts) {
          updateNavBadge(r.data.counts.pending, r.data.counts.attention);
        }
      },
    };
  }

  window.LibriAdminInsights = { createController };
})();
