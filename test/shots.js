'use strict';
// Wide-screen UI walkthrough: drives the renderer through key flows and saves screenshots.
// Usage: electron . --shot=<outDir> --data-dir=<tmp>
const fs = require('fs');
const path = require('path');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function run(win, outDir, done) {
  fs.mkdirSync(outDir, { recursive: true });
  const wc = win.webContents;
  const results = [];
  const js = (code) => wc.executeJavaScript(code, true);
  const shot = async (name) => {
    await sleep(450);
    const img = await wc.capturePage();
    fs.writeFileSync(path.join(outDir, name + '.png'), img.toPNG());
  };
  const check = async (name, code) => {
    let ok = false;
    let err = '';
    try {
      ok = !!(await js(code));
    } catch (e) {
      err = e.message;
    }
    results.push(`${ok ? 'PASS' : 'FAIL'} ${name}${err ? ' ' + err : ''}`);
  };
  const waitFor = async (code, ms) => {
    const end = Date.now() + (ms || 30000);
    while (Date.now() < end) {
      if (await js(code).catch(() => false)) return true;
      await sleep(200);
    }
    return false;
  };
  const tap = (selector, text) =>
    js(`(() => { const b=[...document.querySelectorAll(${JSON.stringify(selector)})].find(x=>x.textContent.trim()===${JSON.stringify(text)}); if(!b) throw new Error('no key ${text}'); b.click(); return true; })()`);
  const typePinyin = async (letters) => {
    for (const ch of letters) await tap('#kb .key', ch);
  };
  const rowsReady = `document.querySelectorAll('#resultList .row').length>0 && !document.querySelector('#resultList .row-where .muted')`;

  try {
    await new Promise((r) => (wc.isLoading() ? wc.once('did-finish-load', r) : r()));
    await sleep(1600);
    await shot('01-attract');
    await check('attract visible', `!document.getElementById('attract').classList.contains('hidden')`);
    await check('builtin slides loaded', `document.querySelectorAll('#slides .slide').length===3`);

    // Enter wide-screen 3-column home
    await js(`document.getElementById('attract').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))`);
    await waitFor(rowsReady, 20000);
    await sleep(300);
    await shot('02-home-3col');
    await check('CLC tree populated', `document.querySelectorAll('#clcTree .tree-row').length>=20`);
    await check('latest arrivals loaded', `document.querySelectorAll('#resultList .row').length>=8`);
    await check('detail preview auto-loaded', `!!document.querySelector('#detailBody .shelf-call')`);
    await check('homeBtn NOT highlighted by default', `!document.getElementById('homeBtn').classList.contains('active') && document.getElementById('homeBtn').getAttribute('aria-pressed')==='false'`);
    await check('default scope is all and sort is recommend', `LibriApp.state.scope==='all' && LibriApp.state.sortMode==='recommend' && document.querySelector('#sortBar .seg[data-sort="recommend"]').classList.contains('active') && document.querySelector('#sortBar .seg[data-sort="relevance"]').classList.contains('hidden')`);
    await check('tablist aria-selected synced', `document.querySelector('.doc-type[data-type="1"]').getAttribute('aria-selected')==='true'`);

    // Scroll detail pane on book 1, then click book 2 and verify scroll resets to 0
    await check('detail scroll resets on book switch', `(() => {
      const p = document.getElementById('detailBody');
      p.scrollTop = 120;
      const rows = document.querySelectorAll('#resultList .row-head');
      if (rows.length < 2) return false;
      rows[1].click();
      const ok = p.scrollTop === 0;
      rows[0].click();
      return ok;
    })()`);

    // Primary filter: click "最新到馆" -> highlights and syncs 1y year facet; click again -> cancels highlight
    await js(`document.getElementById('homeBtn').click()`);
    await waitFor(`document.getElementById('homeBtn').classList.contains('active') && !document.getElementById('resetFiltersBtn').classList.contains('hidden') && document.querySelectorAll('#resultList .row').length>=8`, 20000);
    await check('homeBtn highlighted and synced with 1y when toggled ON', `document.getElementById('homeBtn').classList.contains('active') && document.getElementById('homeBtn').getAttribute('aria-pressed')==='true' && LibriApp.state.latest===true && LibriApp.state.yearRange==='1y'`);
    await shot('02b-latest-on');

    // Secondary filter I24 combines with primary "最新到馆"
    await js(`[...document.querySelectorAll('#clcTree .tree-btn')].find(x=>x.textContent.includes('中国文学')).click()`);
    await sleep(250);
    await js(`[...document.querySelectorAll('#clcTree .tree-btn')].find(x=>x.textContent.includes('中国小说')).click()`);
    await waitFor(`document.querySelector('#clcTree .tree-row.active').textContent.includes('I24') && document.querySelectorAll('#resultList .row').length>0`, 20000);
    await sleep(300);
    await shot('03-tree-filter');
    await check('secondary I24 combines with latest', `document.getElementById('homeBtn').classList.contains('active') && document.querySelector('#clcTree .tree-row.active').textContent.includes('I24')`);

    // Click "最新到馆" again -> cancels latest while KEEPING secondary I24
    await js(`document.getElementById('homeBtn').click()`);
    await waitFor(`!document.getElementById('homeBtn').classList.contains('active') && document.querySelectorAll('#resultList .row').length>0`, 20000);
    await check('second click cancels latest and keeps I24', `!document.getElementById('homeBtn').classList.contains('active') && LibriApp.state.latest===false && LibriApp.state.yearRange==='' && LibriApp.state.classCode==='I24'`);

    // Turn latest ON again, then search 三体 -> mutually exclusive primary clears latest, keeps secondary
    await js(`LibriApp.resetFilters(true)`);
    await waitFor(`LibriApp.state.mode==='home' && document.querySelectorAll('#resultList .row').length>=8`, 20000);
    await js(`document.getElementById('homeBtn').click()`);
    await waitFor(`LibriApp.state.latest===true && document.querySelectorAll('#resultList .row').length>=8`, 20000);
    await js(`document.getElementById('searchInput').click()`);
    await sleep(250);
    await check('baidu suggest dropdown opened on click', `!document.getElementById('suggestMenu').classList.contains('hidden') && document.querySelectorAll('#suggestMenu .suggest-hot').length>=4`);
    await typePinyin('santi');
    await sleep(350);
    await shot('04-kb-pinyin');
    await check('floating kb compact width', `document.getElementById('kb').getBoundingClientRect().width < 1100`);
    await check('pinyin 三体 first', `document.querySelector('#kb .cand.first').textContent==='三体'`);
    await check('candPrev disabled at start', `(() => { const prev=document.querySelector('#kb .cand-nav'); return prev.classList.contains('hidden') || prev.disabled === true; })()`);

    // Dock left test
    await js(`document.querySelector('#kb .kb-tool-btn[title=靠左]').click()`);
    await sleep(250);
    await shot('05-kb-dock-left');
    await check('kb docked left', `document.getElementById('kb').getBoundingClientRect().left < 80`);

    // T9 nine-key pinyin test
    await js(`LibriApp.kb().setDock('center'); LibriApp.kb().reset(); LibriApp.kb().setMode('t9');`);
    await sleep(200);
    await check('T9 split/pick disabled when empty', `document.querySelector('#kb .t9-key').disabled===true && [...document.querySelectorAll('#kb .t9-side .key')].find(b=>b.textContent==='选首词').disabled===true`);
    await js(`for (const d of ['7','2','6','8','4']) { [...document.querySelectorAll('#kb .t9-key')].find(x=>x.querySelector('.t9-d').textContent===d).click(); }`);
    await sleep(250);
    await shot('06-kb-t9');
    await check('T9 72684 gives 三体', `[...document.querySelectorAll('#kb .cand')].slice(0,5).some(b=>b.textContent==='三体')`);
    await check('T9 split/pick enabled with input', `document.querySelector('#kb .t9-key').disabled===false && [...document.querySelectorAll('#kb .t9-side .key')].find(b=>b.textContent==='选首词').disabled===false`);

    // Pick 三体 and search (must cancel mutually exclusive "最新到馆", rank 《三体》 #1, highlight <mark>, reveal 最相关)
    await js(`document.querySelector('#kb .cand.first').click(); LibriApp.submitSearch();`);
    await waitFor(rowsReady, 20000);
    await sleep(400);
    await shot('07-results-list');
    await check('search cancels latest (primary mutex)', `LibriApp.state.latest===false && !document.getElementById('homeBtn').classList.contains('active') && LibriApp.state.kw==='三体'`);
    await check('canonical 三体 ranked #1 with highlight', `document.querySelector('#resultList .row-title').textContent.includes('三体') && document.querySelectorAll('#resultList mark.hl').length>=3`);
    await check('relevance sort button visible on search', `!document.querySelector('#sortBar .seg[data-sort="relevance"]').classList.contains('hidden')`);
    await check('kb closed after submit', `document.getElementById('kb').classList.contains('kb-closed')`);
    await check('dynamic location facets shown', `document.querySelectorAll('#locFacets .facet-item').length>=2`);

    // Switch sort modes on cached pool: available -> relevance -> year_desc
    await js(`document.querySelector('#sortBar .seg[data-sort="available"]').click()`);
    await waitFor(`LibriApp.state.sortMode==='available' && document.querySelectorAll('#resultList .row').length>0`, 5000);
    await check('sort available works instantly', `LibriApp.state.sortMode==='available' && document.querySelector('#sortBar .seg[data-sort="available"]').classList.contains('active')`);
    await js(`document.querySelector('#sortBar .seg[data-sort="relevance"]').click()`);
    await waitFor(`LibriApp.state.sortMode==='relevance' && document.querySelectorAll('#resultList .row').length>0`, 5000);
    await check('sort relevance works', `LibriApp.state.sortMode==='relevance'`);

    // Space-separated multi-term Baidu-style query: "刘慈欣 三体"
    await js(`LibriApp.state.text='刘慈欣 三体'; LibriApp.submitSearch();`);
    await waitFor(rowsReady, 20000);
    await sleep(300);
    await shot('07b-smart-multi');
    await check('space query 刘慈欣 三体 matches top book', `document.querySelectorAll('#resultList .row').length>=4 && document.getElementById('resultsInfo').textContent.includes('分词')`);

    // Clicking "最新到馆" while keyword active must clear search kw (primary mutex)
    await js(`document.getElementById('homeBtn').click()`);
    await waitFor(`LibriApp.state.latest===true && LibriApp.state.kw==='' && document.querySelectorAll('#resultList .row').length>=8`, 20000);
    await check('latest cancels search kw (primary mutex)', `LibriApp.state.latest===true && LibriApp.state.kw==='' && document.getElementById('inputText').textContent===''`);

    // Restore 三体 search for subsequent table/detail checks
    await js(`LibriApp.state.text='三体'; LibriApp.submitSearch();`);
    await waitFor(rowsReady, 20000);
    await sleep(300);

    // Switch to compact table view
    await js(`document.querySelector('#viewBar .seg[data-view=table]').click()`);
    await sleep(300);
    await shot('08-results-table');
    await check('table rows rendered', `document.querySelectorAll('#resultTbody tr').length>=5`);
    await js(`document.querySelector('#viewBar .seg[data-view=list]').click()`);

    // Switch detail tab to biblio info + subject tags
    await js(`const t=[...document.querySelectorAll('#resultList .row')].find(r=>/黑暗森林/.test(r.textContent)) || document.querySelector('#resultList .row'); t.querySelector('.row-head').click();`);
    await sleep(300);
    await js(`document.querySelectorAll('#detailBody .detail-tab')[1].click()`);
    await sleep(250);
    await shot('09-detail-biblio');
    await check('biblio info visible', `!!document.querySelector('#detailBody .info')`);
    await check('no zoom trigger button', `!document.querySelector('#detailBody .zoom-trigger')`);

    // Handwriting square pad
    await js(`LibriApp.setKeyboard(true); LibriApp.kb().setMode('hw');`);
    await sleep(300);
    await check('hw undo/clear disabled when empty', `(() => { const bs=[...document.querySelectorAll('#kb .hw-side .key')]; return bs[0].disabled===true && bs[1].disabled===true; })()`);
    await js(`(() => {
      const c = document.querySelector('#kb canvas'); const r = c.getBoundingClientRect();
      const y = r.top + r.height/2; const fire=(t,x)=>c.dispatchEvent(new PointerEvent(t,{bubbles:true,clientX:x,clientY:y,pointerId:1}));
      c.setPointerCapture = () => {};
      fire('pointerdown', r.left + r.width*0.18);
      for (let i=1;i<=20;i++) fire('pointermove', r.left + r.width*(0.18+i*0.032));
      fire('pointerup', r.left + r.width*0.82);
      return true; })()`);
    await sleep(500);
    await shot('11-kb-handwriting');
    await check('hw undo/clear enabled after stroke', `(() => { const bs=[...document.querySelectorAll('#kb .hw-side .key')]; return bs[0].disabled===false && bs[1].disabled===false; })()`);
    await check('handwriting candidate 一', `[...document.querySelectorAll('#kb .cand')].slice(0,5).some(b=>b.textContent==='一')`);
    await js(`LibriApp.setKeyboard(false)`);

    // Combined filter: q="中国" + tree K + year 5y
    await js(`LibriApp.state.text='中国'; LibriApp.state.kw='中国'; LibriApp.state.kwScope='all'; LibriApp.state.classCode='K'; LibriApp.state.yearRange='5y'; LibriApp.executeQuery(1);`);
    await waitFor(rowsReady, 20000);
    await sleep(300);
    await shot('12-combined-filter');
    await check('combined filter reset button shown', `!document.getElementById('resetFiltersBtn').classList.contains('hidden')`);

    // Periodical test
    await js(`document.querySelector('.doc-type[data-type="2"]').click(); LibriApp.state.classCode=''; LibriApp.state.yearRange=''; LibriApp.state.kw='读者'; LibriApp.state.kwScope='all'; LibriApp.state.text='读者'; LibriApp.executeQuery(1);`);
    await waitFor(rowsReady, 20000);
    await sleep(300);
    await shot('13-periodical');
    await check('periodical results ok', `document.querySelectorAll('#resultList .row').length>0`);

    // Idle toast & reset
    await js(`LibriApp.state.lastActive = Date.now() - (LibriApp.state.cfg.idleSeconds - 5) * 1000`);
    await sleep(1300);
    await check('idle notice shown', `!document.getElementById('idleToast').classList.contains('hidden')`);
    await js(`LibriApp.state.lastActive = Date.now() - 10000 * 1000`);
    await sleep(1300);
    await check('auto returned to attract', `LibriApp.state.attract && LibriApp.state.kw==='' && LibriApp.state.classCode===''`);

    // Reveal UI from attract, then check header settings button is hidden & ALL 5 keyboard modes
    await js(`LibriApp.hideAttract()`);
    await sleep(420);
    await check('public settings button removed', `!document.getElementById('settingsBtn')`);

    // Check ALL 5 keyboard modes have ZERO toolbar overflow at 1920x1080
    await js(`LibriApp.setKeyboard(true); LibriApp.kb().setDock('center');`);
    for (const m of ['py', 't9', 'hw', 'en', 'num']) {
      await js(`LibriApp.kb().setMode(${JSON.stringify(m)})`);
      await sleep(220);
      await check(`kb mode ${m} no overflow`, `(() => {
        const kb = document.getElementById('kb');
        const kr = kb.getBoundingClientRect();
        const top = kb.querySelector('.kb-top');
        const tools = kb.querySelector('.kb-tools').getBoundingClientRect();
        return top.scrollWidth <= top.clientWidth + 1 && tools.right <= kr.right + 1 && kb.scrollWidth <= kb.clientWidth + 1;
      })()`);
      if (m === 'num') await shot('17-kb-num');
    }
    await js(`LibriApp.setKeyboard(false)`);

    // Admin login via hidden 5-tap brand gesture
    await js(`for (let i=0;i<5;i++) document.getElementById('brand').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));`);
    await sleep(350);
    await shot('14-admin-login');
    await check('admin login requires password', `!!document.querySelector('.admin-pwd') && !document.querySelector('.admin-page')`);
    await js(`document.querySelector('.admin-pwd').value='123456'; document.querySelector('.admin-login [data-a=ok]').click()`);
    await waitFor(`!!document.querySelector('.admin-page')`, 5000);
    await sleep(300);
    await shot('15-admin-settings');
    await check('settings opened', `!!document.querySelector('.admin-page')`);
    // Check new AI settings tab & testAi button in admin
    await js(`document.querySelector('.admin-nav-item[data-tab="ai"]').click()`);
    await sleep(250);
    await js(`document.querySelector('.admin-pane[data-pane="ai"] [data-a="testAi"]').click()`);
    await waitFor(`document.querySelector('.admin-ai-test').classList.contains('ok')`, 12000);
    await shot('23-admin-ai-tab');
    await check('admin AI tab & testAi ok', `document.querySelector('.admin-ai-test').classList.contains('ok') && document.querySelectorAll('[data-aipreset]').length>=5`);
    await js(`document.querySelector('.admin-nav-item[data-tab="display"]').click()`);
    await sleep(150);
    await check('admin kb toggle button works', `(() => {
      const btn = document.querySelector('.admin-head [data-a=toggleKb]');
      if (!btn) return false;
      btn.click();
      const opened = !document.querySelector('.admin-kb').classList.contains('hidden');
      btn.click();
      const closed = document.querySelector('.admin-kb').classList.contains('hidden');
      return opened && closed;
    })()`);
    await check('admin dirty dot on edit', `(() => {
      const inp = document.querySelector('.admin-pane [data-k=slideTitle]');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return document.querySelector('.admin-head [data-a=save]').classList.contains('dirty');
    })()`);
    await js(`LibriAdmin.close()`);

    // Removing sole secondary author filter via sidebar item returns to default home with homeBtn NOT highlighted
    await js(`LibriApp.resetFilters(true)`);
    await waitFor(`LibriApp.state.mode==='home' && document.querySelectorAll('#resultList .row').length>=8`, 20000);
    await js(`LibriApp.state.authorFilter='测试不存在作者'; LibriApp.executeQuery(1);`);
    await waitFor(`LibriApp.state.mode==='results' && !!document.querySelector('#authorFacets .facet-item.active')`, 20000);
    await js(`document.querySelector('#authorFacets .facet-item.active').click()`);
    await waitFor(`LibriApp.state.mode==='home' && !document.getElementById('homeBtn').classList.contains('active')`, 20000);
    await check('removing sole author filter returns home', `LibriApp.state.mode==='home' && !document.getElementById('homeBtn').classList.contains('active')`);

    // ---------- Minimalist AI Book Recommendation end-to-end checks ----------
    await js(`document.getElementById('aiToggleBtn').click()`);
    await sleep(320);
    await shot('19-ai-welcome');
    await check('AI minimalist single-col welcome opened without pref pills', `LibriAI.isOpen() && document.getElementById('aiStudio').classList.contains('is-empty') && document.getElementById('detailPane').classList.contains('is-closed') && !document.getElementById('aiPrefStrip') && !document.getElementById('aiWelcomePrefs') && document.querySelectorAll('#aiStarterGrid .ai-quick-chip').length===6`);

    // Tap AI input -> keyboard opens with submit label "推荐" & welcome hero + composer stay cleanly above keyboard (zero clipping/overlap!)
    await js(`document.getElementById('aiInput').click()`);
    await sleep(320);
    await typePinyin('santi');
    await sleep(250);
    await shot('20-ai-kb-lifted');
    await check('AI welcome hero & composer unobstructed above keyboard', `(() => {
      const hero = document.getElementById('aiWelcome').getBoundingClientRect();
      const comp = document.getElementById('aiComposer').getBoundingClientRect();
      const kb = document.getElementById('kb').getBoundingClientRect();
      const sub = document.querySelector('#kb .kb-submit').textContent.trim();
      return sub === '推荐' && hero.top >= 40 && comp.bottom <= kb.top - 4;
    })()`);
    await js(`document.getElementById('aiInputClear').click(); LibriApp.setKeyboard(false);`);
    await sleep(220);

    // Click quick chip #1 -> stays single-col with detailPane hidden until a book is clicked
    await js(`document.querySelectorAll('#aiStarterGrid .ai-quick-chip')[0].click()`);
    await waitFor(`!LibriAI.state.busy && document.querySelectorAll('#aiThread .ai-book-card').length>=3`, 25000);
    await sleep(350);
    await check('AI results keep detailPane hidden when no book is selected', `(() => {
      const studio = document.getElementById('aiStudio');
      const detail = document.getElementById('detailPane');
      const cards = document.querySelectorAll('#aiThread .ai-book-card');
      const sel = document.querySelector('#aiThread .ai-book-card.selected');
      return !studio.classList.contains('is-empty') && detail.classList.contains('is-closed') && cards.length >= 3 && !sel;
    })()`);

    // Click 1st recommended book card -> opens right-column detail with close button
    await js(`document.querySelector('#aiThread .ai-book-card').click()`);
    await sleep(350);
    await shot('21-ai-results-2col');
    await check('clicking AI book card opens right shelf finder with close button', `(() => {
      const detail = document.getElementById('detailPane');
      const sel = document.querySelector('#aiThread .ai-book-card.selected');
      const call = document.querySelector('#detailBody .shelf-call');
      const closeBtn = document.querySelector('#detailBody .detail-close');
      return !detail.classList.contains('is-closed') && !!sel && !!call && call.textContent.trim().length >= 2 && !!closeBtn;
    })()`);

    // Click close button -> hides detailPane and clears selection
    await js(`document.querySelector('#detailBody .detail-close').click()`);
    await sleep(350);
    await check('clicking detail close button hides detailPane and clears selection', `document.getElementById('detailPane').classList.contains('is-closed') && !document.querySelector('#aiThread .ai-book-card.selected')`);

    // Click 2nd recommended book card -> updates right-column detail
    await js(`(() => {
      const cards = document.querySelectorAll('#aiThread .ai-book-card');
      if (cards.length > 1) cards[1].click();
    })()`);
    await sleep(320);
    await check('clicking 2nd AI book card updates right detail', `(() => {
      const cards = document.querySelectorAll('#aiThread .ai-book-card');
      return cards.length > 1 && cards[1].classList.contains('selected') && !document.getElementById('detailPane').classList.contains('is-closed');
    })()`);

    // Follow-up refresh chip multi-turn test -> clears previous book selection during/after refresh
    await js(`document.querySelector('#aiThread .ai-followup-chip.refresh').click()`);
    await waitFor(`!LibriAI.state.busy && document.querySelectorAll('#aiThread .ai-turn-bot').length===2`, 25000);
    await sleep(350);
    await shot('22-ai-followup');
    await check('AI multi-turn refresh avoids repeating identical top book and hides stale detail', `(() => {
      const bots = document.querySelectorAll('#aiThread .ai-turn-bot');
      if (bots.length < 2) return false;
      const id1 = bots[0].querySelector('.ai-book-card')?.dataset.id;
      const id2 = bots[1].querySelector('.ai-book-card')?.dataset.id;
      return id1 && id2 && id1 !== id2 && document.getElementById('detailPane').classList.contains('is-closed');
    })()`);

    // Return to catalog mode via top switcher
    await js(`document.getElementById('modeCatalogBtn').click()`);
    await sleep(250);
    await check('returned to catalog mode via top switch', `!LibriAI.isOpen() && !document.getElementById('catalogMain').classList.contains('hidden')`);

    // 1366x768 wide screen laptop check
    win.setFullScreen(false);
    await sleep(350);
    win.setContentSize(1366, 768);
    await sleep(500);
    await js(`LibriApp.loadHome()`);
    await waitFor(rowsReady, 20000);
    await sleep(300);
    await shot('16-wide-1366');
    await js(`LibriApp.setKeyboard(true); LibriApp.kb().setMode('num');`);
    await sleep(260);
    await check('kb num 1366 no overflow', `(() => {
      const kb = document.getElementById('kb');
      const kr = kb.getBoundingClientRect();
      const top = kb.querySelector('.kb-top');
      const tools = kb.querySelector('.kb-tools').getBoundingClientRect();
      return top.scrollWidth <= top.clientWidth + 1 && tools.right <= kr.right + 1;
    })()`);
    await shot('18-kb-num-1366');

    // Check AI workspace at 1366x768 resolution
    await js(`LibriApp.setKeyboard(false); document.getElementById('aiToggleBtn').click();`);
    await sleep(350);
    await shot('24-ai-wide-1366');
    await check('AI studio 1366 no overflow', `(() => {
      const st = document.getElementById('aiStudio');
      return st.scrollWidth <= st.clientWidth + 1;
    })()`);
    await js(`LibriAI.close()`);
  } catch (e) {
    results.push('FAIL exception ' + (e.stack || e.message));
  }
  fs.writeFileSync(path.join(outDir, 'results.txt'), results.join('\n') + '\n');
  done();
}

module.exports = { run };
