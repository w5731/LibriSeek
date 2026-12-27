'use strict';
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  AiLibrarian,
  analyzeConversation,
  enrichBookMeta,
  extractCoreTopicTerms,
  safeVisiblePrefix,
  isGenericRefreshFollowUp,
  normalizeFollowUps,
  FOLLOW_UP_PROMPT_LINES,
  LLM_TOOLS,
  WEB_SEARCH_TOOL,
} = require('../src/main/ai-librarian');
const { WebSearchClient, resolveProvider, parseBingRss } = require('../src/main/web-search');
const { Config } = require('../src/main/config');

async function runTests() {
  // 1. Natural-language mood, constraint & similarity parsing
  {
    const a1 = analyzeConversation(
      [{ role: 'user', content: '高三学习压力有点大，推荐几本睡前温暖治愈、不要太厚的散文' }],
      { availOnly: true }
    );
    assert.strictEqual(a1.domainMatches[0].domain.id, 'healing_essay');
    assert.strictEqual(a1.prefs.lengthPref, 'short');
    assert(!a1.topicTerms.includes('压力'), 'mood word 压力 should not pollute literal title terms');

    const a2 = analyzeConversation(
      [{ role: 'user', content: '我已经看完了《三体》，还有什么脑洞大开的硬科幻小说？' }],
      { availOnly: true }
    );
    assert.strictEqual(a2.domainMatches[0].domain.id, 'scifi_cosmos');
    assert.strictEqual(a2.wantsSimilar, true);
    assert(a2.excludeTitlesNorm.has('三体'));

    // Multi-turn inheritance on "换一批" & foreign preference pivot
    const a3 = analyzeConversation(
      [
        { role: 'user', content: '推荐几本逻辑严密的悬疑推理小说' },
        {
          role: 'assistant',
          content: '为您挑选了以下推理佳作：',
          books: [
            { biblioId: 101, displayTitle: '白夜行' },
            { biblioId: 102, displayTitle: '无人生还' },
          ],
        },
        { role: 'user', content: '换一批，看看外国作家的同类经典' },
      ],
      { availOnly: true }
    );
    assert.strictEqual(a3.isRefresh, true);
    assert.strictEqual(a3.prefs.originPref, 'foreign');
    assert.strictEqual(a3.domainMatches[0].domain.id, 'mystery_detective');
    assert(a3.excludeIds.has(101) && a3.excludeIds.has(102));

    // Open-domain topic + CLC hint recognition
    const a4 = analyzeConversation(
      [{ role: 'user', content: '有没有讲故宫文物或者考古鉴赏的书？' }],
      { availOnly: true }
    );
    assert(a4.clcHints.includes('K87'), 'should detect K87 archaeology/relics CLC');
    assert(extractCoreTopicTerms('有没有讲故宫文物或者考古鉴赏的书？').includes('故宫'));
  }

  // 2. MARC metadata enrichment (pages, year, foreign author, fallback blurb, curated notes)
  {
    const meta = enrichBookMeta({
      biblioId: 500,
      displayTitle: '人间草木: 插图珍藏本',
      authors: '汪曾祺著',
      callNumber: 'I267/WZ16',
      statsHolding: { validTotal: 5, normalTotal: 4 },
      displayContents: [
        { Item1: '出版发行项', Item2: '北京 : 北京十月文艺出版社, 2019' },
        { Item1: '载体形态项', Item2: '244页, 图 ; 21cm' },
        { Item1: '论题名称主题', Item2: '散文集；中国；当代' },
      ],
    });
    assert.strictEqual(meta.baseTitle, '人间草木');
    assert.strictEqual(meta.firstAuthor, '汪曾祺');
    assert.strictEqual(meta.pubYear, 2019);
    assert.strictEqual(meta.pages, 244);
    assert.strictEqual(meta.availCount, 4);
    assert.strictEqual(meta.isForeign, false);
    assert(meta.curatedNote.includes('汪曾祺'), 'should attach curated literary note');

    const foreignMeta = enrichBookMeta({
      biblioId: 501,
      displayTitle: '火星救援',
      authors: '(美)安迪·威尔著 ; 陈灼译',
      callNumber: 'I712.45/WE',
      statsHolding: { validTotal: 2, normalTotal: 2 },
      displayContents: [{ Item1: '一般性附注', Item2: '本书讲述了宇航员马克·沃特尼在火星独自求生的硬核故事。' }],
    });
    assert.strictEqual(foreignMeta.isForeign, true);
    assert.strictEqual(foreignMeta.nationality, '美');
    assert(foreignMeta.blurb.includes('火星'));
  }

  // 3. Grounded filtering (anti-exam-drill, edition dedupe, similarity exclusion, holdings)
  {
    const mockCatalog = [
      {
        biblioId: 1,
        baseDocumentType: 1,
        displayTitle: '高中物理必修一必刷题',
        authors: '王后雄主编',
        callNumber: 'G634.7/WH',
        statsHolding: { validTotal: 6, normalTotal: 6 },
        displayContents: [{ Item1: '载体形态项', Item2: '180页' }],
      },
      {
        biblioId: 2,
        baseDocumentType: 1,
        displayTitle: '上帝掷骰子吗: 量子物理史话',
        authors: '曹天元著',
        callNumber: 'O413.1-49/CT',
        statsHolding: { validTotal: 4, normalTotal: 3 },
        displayContents: [
          { Item1: '出版发行项', Item2: '北京联合出版公司, 2019' },
          { Item1: '载体形态项', Item2: '352页' },
        ],
      },
      {
        biblioId: 3,
        baseDocumentType: 1,
        displayTitle: '上帝掷骰子吗 (2011旧版)',
        authors: '曹天元著',
        callNumber: 'O413.1-49/CT',
        statsHolding: { validTotal: 1, normalTotal: 0 },
        displayContents: [{ Item1: '出版发行项', Item2: '辽宁教育出版社, 2011' }],
      },
      {
        biblioId: 4,
        baseDocumentType: 1,
        displayTitle: '时间简史',
        authors: '(英)史蒂芬·霍金著',
        callNumber: 'P159-49/HJ',
        statsHolding: { validTotal: 5, normalTotal: 2 },
        displayContents: [
          { Item1: '出版发行项', Item2: '湖南科学技术出版社, 2018' },
          { Item1: '载体形态项', Item2: '245页' },
        ],
      },
      {
        biblioId: 5,
        baseDocumentType: 1,
        displayTitle: '别闹了，费曼先生',
        authors: '(美)理查德·费曼著',
        callNumber: 'K837.126.1/FM',
        statsHolding: { validTotal: 3, normalTotal: 3 },
        displayContents: [{ Item1: '载体形态项', Item2: '380页' }],
      },
    ];

    const mockOpac = {
      async query() {
        return { list: mockCatalog, paging: { total: mockCatalog.length } };
      },
      async holdings(b) {
        return [{ location: '高中综合书库', total: 3, available: 2, onsite: 0, shelves: ['08A'], items: [] }];
      },
    };

    const ai = new AiLibrarian(mockOpac, () => ({ aiEnabled: true, aiApiBase: '' }));
    const stages = [];
    const localTraceEvents = [];
    let streamed = '';
    const res = await ai.ask(
      {
        requestId: 't1',
        messages: [{ role: 'user', content: '想看有趣的量子物理和宇宙科普书，不要枯燥公式' }],
        prefs: { availOnly: true },
      },
      (ev) => {
        if (ev.type === 'stage') stages.push(ev.stage);
        if (ev.type === 'trace') localTraceEvents.push(ev.step);
        if (ev.type === 'delta') streamed = ev.text;
      }
    );

    assert(stages.includes('intent') && stages.includes('recall') && stages.includes('holdings'));
    assert(localTraceEvents.length >= 3, 'local rule engine should emit live trace events');
    assert(Array.isArray(res.trace) && res.trace.some((s) => s.kind === 'think') && res.trace.some((s) => s.kind === 'catalog') && res.trace.some((s) => s.kind === 'holdings'));
    assert(streamed.length > 20, 'should progressively stream commentary');
    assert.strictEqual(res.books.length, 3);
    assert(!res.books.some((b) => b.biblioId === 1), 'exam workbook must be filtered out');
    assert(!res.books.some((b) => b.biblioId === 3), 'duplicate inferior edition must be deduplicated');
    assert(res.books.every((b) => Array.isArray(b._holdings) && b._holdings[0].location === '高中综合书库'));

    // 7. Follow-up suggestion prompt spec & anti-refresh-synonym normalization
    {
      const sampleAgent = new AiLibrarian(mockOpac, () => ({ aiEnabled: true }));
      const sysPrompt = sampleAgent._buildAgentSystemPrompt({}, false);
      assert(Array.isArray(FOLLOW_UP_PROMPT_LINES) && FOLLOW_UP_PROMPT_LINES.length >= 4);
      assert(sysPrompt.includes('followUps（后续建议）规范'), 'agent prompt should include followUps rules');
      assert(sysPrompt.includes('换一批') && sysPrompt.includes('再来一批'), 'agent prompt should ban refresh synonyms');

      for (const bad of ['换一批', '↻ 换一批', '再来一批', '再来几本', '换一组', '换一换', '重新推荐', '更多推荐', '还有吗', '还有别的吗', '其他推荐', '别的推荐', '看看别的', '换个书单', '1. 再来一批！']) {
        assert.strictEqual(isGenericRefreshFollowUp(bad), true, `should block refresh synonym: ${bad}`);
      }
      for (const good of ['想读更薄一点的', '偏青少年成长方向', '看外国同类作品', '其他诺奖得主', '更多心理科普', '还有更入门的吗', '像《三体》的书', '换个题材看看']) {
        assert.strictEqual(isGenericRefreshFollowUp(good), false, `should keep valid follow-up: ${good}`);
      }

      const norm1 = normalizeFollowUps(['想读更薄一点的', '偏青少年成长方向', '再来一批'], {
        includeRefresh: true,
        fallbackList: ['长篇经典', '外国作家'],
        maxTotal: 4,
      });
      assert.deepStrictEqual(norm1, ['换一批', '想读更薄一点的', '偏青少年成长方向']);

      const norm2 = normalizeFollowUps(['换一批', '再来一批', '还有吗'], {
        includeRefresh: true,
        fallbackList: ['更短薄易读', '外国作家', '偏科普风格'],
        maxTotal: 4,
      });
      assert.deepStrictEqual(norm2, ['换一批', '更短薄易读', '外国作家', '偏科普风格']);

      const norm3 = normalizeFollowUps(['天体物理', '天体物理！', '费曼传记'], {
        includeRefresh: true,
        maxTotal: 4,
      });
      assert.deepStrictEqual(norm3, ['换一批', '天体物理', '费曼传记']);

      const aRefresh = analyzeConversation(
        [
          { role: 'user', content: '推荐心理学入门书' },
          { role: 'assistant', content: '为你推荐：', books: [{ biblioId: 201, displayTitle: '自控力' }] },
          { role: 'user', content: '再来一批' },
        ],
        { availOnly: true }
      );
      assert.strictEqual(aRefresh.isRefresh, true, '再来一批 should be recognized as refresh turn');
    }

    // 4. Native Function-Calling LLM Agent (direct chat + search_library_catalog + get_book_holdings + tool-less downgrade + HTTP 500 fallback)
    assert.strictEqual(safeVisiblePrefix('你好世界', '---PICKS---'), '你好世界');
    assert.strictEqual(safeVisiblePrefix('推荐给你\n---PIC', '---PICKS---'), '推荐给你\n');
    assert.strictEqual(safeVisiblePrefix('推荐给你\n---PICKS---\n{"picks":[]}', '---PICKS---'), '推荐给你\n');
    assert(LLM_TOOLS.some((t) => t.function.name === 'search_library_catalog'));
    assert(LLM_TOOLS.some((t) => t.function.name === 'get_book_holdings'));

    let opacQueryCount = 0;
    let opacHoldingsCalls = [];
    const plannedQueriesSeen = [];
    const trackingOpac = {
      async query(q) {
        opacQueryCount++;
        plannedQueriesSeen.push(q);
        return mockOpac.query(q);
      },
      async holdings(b) {
        opacHoldingsCalls.push(b.biblioId);
        return mockOpac.holdings(b);
      },
    };

    const sseServer = http.createServer((req, resp) => {
      if (req.url.includes('/fail/')) {
        resp.writeHead(500);
        resp.end('upstream error');
        return;
      }
      const bodyChunks = [];
      req.on('data', (c) => bodyChunks.push(c));
      req.on('end', () => {
        const bodyText = Buffer.concat(bodyChunks).toString('utf8');
        const bodyJson = JSON.parse(bodyText);

        // Endpoint simulating an older model that rejects `tools` -> triggers automatic downgrade to 2-stage RAG
        if (req.url.includes('/no-tools/')) {
          if (bodyJson.tools) {
            resp.writeHead(400, { 'Content-Type': 'application/json' });
            resp.end(JSON.stringify({ error: { message: 'tools parameter is not supported by this model' } }));
            return;
          }
          resp.writeHead(200, { 'Content-Type': 'text/event-stream' });
          if (bodyText.includes('OPAC检索规划助手')) {
            const planJson = '{"titles":["上帝掷骰子吗","时间简史"],"authors":["费曼"],"keywords":["量子"],"clc":["O4-49"]}';
            resp.write(`data: ${JSON.stringify({ choices: [{ delta: { content: planJson } }] })}\n\n`);
            resp.write('data: [DONE]\n\n');
            resp.end();
            return;
          }
          const chunks = [
            '降级两阶段推荐：《上帝掷骰子吗》与《时间简史》。\n',
            '---PICKS---\n',
            '{"picks":[{"biblioId":2,"reason":"量子史话"},{"biblioId":4,"reason":"黑洞科普"}],"followUps":["天体物理","费曼传记"]}',
          ];
          for (const c of chunks) {
            resp.write(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`);
          }
          resp.write('data: [DONE]\n\n');
          resp.end();
          return;
        }

        // Native Function Calling endpoint
        resp.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const msgs = bodyJson.messages || [];
        const lastMsg = msgs[msgs.length - 1] || {};
        const lastUserMsg = [...msgs].reverse().find((m) => m.role === 'user');

        // 4a. Pure greeting -> direct reply with ZERO tool calls, deliberately splitting a 3-byte UTF-8 char across TCP chunks!
        if (lastMsg.role === 'user' && lastMsg.content === '你好') {
          const line1 = Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: '你好！规划开局之年，' } }] })}\n\n`, 'utf8');
          const splitAt = line1.indexOf(Buffer.from('开', 'utf8')) + 1; // split right inside 3-byte UTF-8 '开'
          resp.write(line1.subarray(0, splitAt));
          setTimeout(() => {
            resp.write(line1.subarray(splitAt));
            resp.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '我是图书馆 AI 选书顾问，想看什么类型的书随时告诉我。' } }] })}\n\n`);
            resp.write('data: [DONE]\n\n');
            resp.end();
          }, 10);
          return;
        }

        // 4b. Follow-up asking for shelf location -> calls get_book_holdings
        if (lastMsg.role === 'user' && lastMsg.content.includes('在哪个书库')) {
          resp.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_hold_1',
                        type: 'function',
                        function: { name: 'get_book_holdings', arguments: '{"biblio_ids":[2]}' },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`
          );
          resp.write('data: [DONE]\n\n');
          resp.end();
          return;
        }
        if (lastMsg.role === 'tool' && lastMsg.tool_call_id === 'call_hold_1') {
          const toolData = JSON.parse(lastMsg.content);
          const loc = toolData.holdings[0].locations[0].location;
          resp.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: `《上帝掷骰子吗》目前在${loc}，有2册可借。` } }],
            })}\n\n`
          );
          resp.write('data: [DONE]\n\n');
          resp.end();
          return;
        }

        // 4c. Book recommendation -> Turn 1 streams optional reasoning + chunked tool call for search_library_catalog
        if (lastMsg.role === 'user' && lastUserMsg && lastUserMsg.content.includes('物理科普')) {
          resp.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '读者想看物理科普，优先查馆内《上帝掷骰子吗》与《时间简史》。' } }] })}\n\n`);
          const tcChunks = [
            { index: 0, id: 'call_search_1', type: 'function', function: { name: 'search_library_catalog', arguments: '{"titles":["上帝掷' } },
            { index: 0, function: { arguments: '骰子吗","时间简史"],"clc":["O4-49"]}' } },
          ];
          for (const tc of tcChunks) {
            resp.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [tc] } }] })}\n\n`);
          }
          resp.write('data: [DONE]\n\n');
          resp.end();
          return;
        }

        // Turn 2 after search_library_catalog returns -> streams prose + ---PICKS--- JSON
        if (lastMsg.role === 'tool' && lastMsg.tool_call_id === 'call_search_1') {
          const chunks = [
            '为你精选两本物理科普经典：先读《上帝掷骰子吗》，',
            '再读《时间简史》。\n',
            '---PIC',
            'KS---\n',
            '{"picks":[{"biblioId":2,"reason":"武侠般精彩的量子史话。"},{"biblioId":999999,"reason":"不存在的ID必须被丢弃"},{"biblioId":4,"reason":"探索黑洞与时间起源。"}],"followUps":["天体物理","费曼传记","再来一批"]}',
          ];
          for (const c of chunks) {
            resp.write(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`);
          }
          resp.write('data: [DONE]\n\n');
          resp.end();
          return;
        }

        resp.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '请问想看什么书？' } }] })}\n\n`);
        resp.write('data: [DONE]\n\n');
        resp.end();
      });
    });
    await new Promise((r) => sseServer.listen(0, '127.0.0.1', r));
    const port = sseServer.address().port;

    try {
      const aiAgent = new AiLibrarian(trackingOpac, () => ({
        aiEnabled: true,
        aiApiBase: `http://127.0.0.1:${port}/v1`,
        aiModel: 'test-llm',
      }));

      // 4a. Pure greeting: 0 OPAC queries, 0 holdings calls, 0 book cards, 0 trace steps, direct fast reply!
      opacQueryCount = 0;
      opacHoldingsCalls = [];
      const greetTraceEvents = [];
      const greetRes = await aiAgent.ask(
        {
          requestId: 't_greet',
          messages: [{ role: 'user', content: '你好' }],
        },
        (ev) => {
          if (ev.type === 'trace') greetTraceEvents.push(ev.step);
        }
      );
      assert.strictEqual(greetRes.engineUsed, 'llm_agent');
      assert.strictEqual(opacQueryCount, 0, 'greeting must not trigger OPAC queries');
      assert.strictEqual(opacHoldingsCalls.length, 0, 'greeting must not trigger holdings calls');
      assert.strictEqual(greetRes.books.length, 0, 'greeting must not force book cards');
      assert.strictEqual(greetTraceEvents.length, 0, 'pure greeting must not emit trace steps');
      assert(Array.isArray(greetRes.trace) && greetRes.trace.length === 0, 'pure greeting trace should be empty');
      assert(greetRes.reply.includes('你好'));
      assert(greetRes.reply.includes('规划开局之年') && !greetRes.reply.includes('\uFFFD'), 'split UTF-8 char across SSE chunks must decode cleanly');

      // 4b. Tool-calling recommendation: calls search_library_catalog, streams prose, strips hallucinated ID, fetches holdings ONLY for chosen 2 books!
      opacQueryCount = 0;
      opacHoldingsCalls = [];
      let llmVisibleStream = '';
      const llmTraceEvents = [];
      const llmRes = await aiAgent.ask(
        {
          requestId: 't_llm_agent',
          messages: [{ role: 'user', content: '物理科普推荐' }],
        },
        (ev) => {
          if (ev.type === 'trace') llmTraceEvents.push(ev.step);
          if (ev.type === 'delta') {
            assert(!ev.text.includes('---PIC'), 'delimiter must never leak into streamed UI text');
            llmVisibleStream = ev.text;
          }
        }
      );
      assert.strictEqual(llmRes.engineUsed, 'llm_agent');
      assert(llmTraceEvents.some((s) => s.kind === 'catalog' && s.status === 'running'), 'should stream live running catalog trace');
      assert(Array.isArray(llmRes.trace) && llmRes.trace.some((s) => s.kind === 'think' && s.status === 'done'), 'should record reasoning think trace');
      const catStep = llmRes.trace.find((s) => s.kind === 'catalog');
      const holdStep = llmRes.trace.find((s) => s.kind === 'holdings');
      assert(catStep && catStep.status === 'done' && catStep.items.length > 0 && typeof catStep.ms === 'number');
      assert(holdStep && holdStep.status === 'done' && typeof holdStep.ms === 'number');
      assert(plannedQueriesSeen.some((q) => q.title === '上帝掷骰子吗'), 'search_library_catalog should drive OPAC recall');
      assert(llmVisibleStream.includes('上帝掷骰子吗'));
      assert(!llmRes.books.some((b) => b.biblioId === 999999), 'hallucinated biblioId must be stripped');
      assert.strictEqual(llmRes.books.length, 2);
      assert(llmRes.books.some((b) => b.biblioId === 2) && llmRes.books.some((b) => b.biblioId === 4));
      assert.deepStrictEqual(llmRes.followUps, ['换一批', '天体物理', '费曼传记'], 'agent should filter out refresh synonym 再来一批');
      assert.strictEqual(opacHoldingsCalls.length, 2, 'holdings should be fetched ONLY for the 2 chosen books');

      // 4c. Follow-up using get_book_holdings from cached book in Turn 1
      const holdRes = await aiAgent.ask({
        requestId: 't_hold',
        messages: [
          { role: 'user', content: '物理科普推荐' },
          { role: 'assistant', content: llmRes.reply, books: llmRes.books.map((b) => ({ biblioId: b.biblioId, displayTitle: b.displayTitle })) },
          { role: 'user', content: '第1本在哪个书库？' },
        ],
      });
      assert.strictEqual(holdRes.engineUsed, 'llm_agent');
      assert(holdRes.reply.includes('高中综合书库'), 'get_book_holdings should provide exact shelf room');
      assert(Array.isArray(holdRes.trace) && holdRes.trace.some((s) => s.kind === 'holdings' && s.status === 'done'));

      // 4d. Automatic downgrade when model rejects `tools` -> 2-stage grounded RAG succeeds!
      const aiNoTools = new AiLibrarian(trackingOpac, () => ({
        aiEnabled: true,
        aiApiBase: `http://127.0.0.1:${port}/no-tools/v1`,
        aiModel: 'legacy-no-tools-llm',
      }));
      const noToolsRes = await aiNoTools.ask({
        requestId: 't_notools',
        messages: [{ role: 'user', content: '物理科普推荐' }],
      });
      assert.strictEqual(noToolsRes.engineUsed, 'llm_rag', 'should automatically downgrade to 2-stage RAG');
      assert(noToolsRes.books.some((b) => b.biblioId === 2));
      assert(Array.isArray(noToolsRes.trace) && noToolsRes.trace.some((s) => s.kind === 'fallback' && s.status === 'warn'));

      // 4e. Automatic seamless fallback when LLM endpoint fails (HTTP 500) -> local rule engine
      const aiFallback = new AiLibrarian(mockOpac, () => ({
        aiEnabled: true,
        aiApiBase: `http://127.0.0.1:${port}/fail/v1`,
        aiModel: 'test-llm',
      }));
      const fbRes = await aiFallback.ask({
        requestId: 't_fb',
        messages: [{ role: 'user', content: '物理科普推荐' }],
      });
      assert.strictEqual(fbRes.engineUsed, 'semantic_opac');
      assert(fbRes.books.length >= 2, 'must seamlessly fall back to built-in engine on LLM failure');
      assert(Array.isArray(fbRes.trace) && fbRes.trace.some((s) => s.kind === 'fallback' && s.status === 'warn'));
    } finally {
      sseServer.close();
    }
  }

  // 5. WebSearchClient multi-provider parsing, caching, and Agent web_search tool (strict max-1 cap + OPAC verification)
  {
    assert.strictEqual(WEB_SEARCH_TOOL.function.name, 'web_search');
    assert.strictEqual(resolveProvider({}), 'bing_rss');
    assert.strictEqual(resolveProvider({ aiWebSearchApiKey: 'tvly-abc' }), 'tavily');
    assert.strictEqual(resolveProvider({ aiWebSearchApiKey: 'sk-abc' }), 'bocha');
    assert.strictEqual(resolveProvider({ aiWebSearchApiBase: 'https://open.bigmodel.cn/api/paas/v4/web_search' }), 'zhipu');
    assert.strictEqual(resolveProvider({ aiWebSearchApiBase: 'http://127.0.0.1:8080/search' }), 'searxng');

    const rssParsed = parseBingRss(
      '<?xml version="1.0"?><rss><channel><item><title><![CDATA[2024诺贝尔文学奖 &amp; 韩江]]></title><description>韩国作家韩江凭&lt;b&gt;《素食者》&lt;/b&gt;等作品获奖</description><link>https://example.com/1</link></item></channel></rss>',
      5
    );
    assert.strictEqual(rssParsed.results.length, 1);
    assert.strictEqual(rssParsed.results[0].title, '2024诺贝尔文学奖 & 韩江');
    assert(rssParsed.results[0].snippet.includes('《素食者》') && !rssParsed.results[0].snippet.includes('<b>'));
    assert.throws(() => parseBingRss('<html><body>Please verify you are human</body></html>', 5), /RSS/);

    let searchHits = 0;
    const seenToolNamesByRound = [];
    const mockServer = http.createServer((req, resp) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');

        // Mock Bocha web search endpoint
        if (req.url.startsWith('/bocha')) {
          searchHits++;
          resp.writeHead(200, { 'Content-Type': 'application/json' });
          resp.end(
            JSON.stringify({
              code: 200,
              data: {
                webPages: {
                  value: [
                    {
                      name: '2024年诺贝尔文学奖揭晓：韩国作家韩江获奖',
                      summary: '代表作包括《素食者》《少年来了》《白》等。',
                      siteName: '新华社',
                      datePublished: '2024-10-10',
                      url: 'https://example.com/nobel',
                    },
                  ],
                },
              },
            })
          );
          return;
        }

        // Mock Tavily endpoint
        if (req.url.startsWith('/tavily')) {
          resp.writeHead(200, { 'Content-Type': 'application/json' });
          resp.end(JSON.stringify({ answer: '韩江获2024年诺奖', results: [{ title: '韩江', content: '代表作《素食者》' }] }));
          return;
        }

        // Mock LLM endpoint that runs: Round 0 web_search -> Round 1 search_library_catalog -> Round 2 final reply
        const body = JSON.parse(raw);
        const toolNames = (body.tools || []).map((t) => t.function.name);
        seenToolNamesByRound.push({ toolNames, toolChoice: body.tool_choice });

        resp.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const msgs = body.messages || [];
        const last = msgs[msgs.length - 1] || {};
        if (last.role === 'user' && last.content.includes('诺贝尔文学奖')) {
          resp.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_web_1',
                        type: 'function',
                        function: { name: 'web_search', arguments: '{"query":"2024 诺贝尔文学奖 得主 代表作","freshness":"oneYear"}' },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`
          );
          resp.write('data: [DONE]\n\n');
          resp.end();
          return;
        }
        if (last.role === 'tool' && last.tool_call_id === 'call_web_1') {
          const webRes = JSON.parse(last.content);
          assert.strictEqual(webRes.ok, true);
          assert(webRes.results[0].title.includes('韩江'));
          resp.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_cat_after_web',
                        type: 'function',
                        function: { name: 'search_library_catalog', arguments: '{"authors":["韩江"],"titles":["素食者"]}' },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`
          );
          resp.write('data: [DONE]\n\n');
          resp.end();
          return;
        }
        if (last.role === 'tool' && last.tool_call_id === 'call_cat_after_web') {
          resp.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    content:
                      '2024年诺贝尔文学奖得主是韩国作家韩江，本馆收藏了她的代表作《素食者》：\n---PICKS---\n{"picks":[{"biblioId":88,"reason":"韩江诺奖代表作，犀利而诗意。"}],"followUps":["其他诺奖得主","韩国文学"]}',
                  },
                },
              ],
            })}\n\n`
          );
          resp.write('data: [DONE]\n\n');
          resp.end();
          return;
        }
        resp.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '你好！' } }] })}\n\n`);
        resp.write('data: [DONE]\n\n');
        resp.end();
      });
    });
    await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
    const port = mockServer.address().port;

    try {
      // Direct WebSearchClient test + cache verification
      const ws = new WebSearchClient();
      const b1 = await ws.search({
        query: '诺贝尔文学奖',
        cfg: { aiWebSearchProvider: 'bocha', aiWebSearchApiBase: `http://127.0.0.1:${port}/bocha`, aiWebSearchApiKey: 'sk-test' },
      });
      assert.strictEqual(b1.results[0].site, '新华社');
      const b2 = await ws.search({
        query: '诺贝尔文学奖',
        cfg: { aiWebSearchProvider: 'bocha', aiWebSearchApiBase: `http://127.0.0.1:${port}/bocha`, aiWebSearchApiKey: 'sk-test' },
      });
      assert.strictEqual(searchHits, 1, 'identical web_search query should hit TTL cache');
      assert.strictEqual(b2.results.length, 1);

      const tav = await ws.search({
        query: '韩江',
        cfg: { aiWebSearchProvider: 'tavily', aiWebSearchApiBase: `http://127.0.0.1:${port}/tavily`, aiWebSearchApiKey: 'tvly-test' },
      });
      assert(tav.answer.includes('韩江'));

      // Full Agent loop: Round 0 web_search -> Round 1 web_search removed from tools + OPAC lookup -> Round 2 grounded reply
      const hanOpac = {
        async query() {
          return {
            list: [
              {
                biblioId: 88,
                baseDocumentType: 1,
                displayTitle: '素食者',
                authors: '(韩)韩江著 ; 千日译',
                callNumber: 'I312.645/HJ',
                statsHolding: { validTotal: 2, normalTotal: 2 },
                displayContents: [{ Item1: '出版发行项', Item2: '四川文艺出版社, 2021' }],
              },
            ],
            paging: { total: 1 },
          };
        },
        async holdings() {
          return [{ location: '高中综合书库', total: 2, available: 2, onsite: 0, shelves: ['03B'], items: [] }];
        },
      };

      const aiWeb = new AiLibrarian(hanOpac, () => ({
        aiEnabled: true,
        aiApiBase: `http://127.0.0.1:${port}/v1`,
        aiModel: 'test-llm',
        aiMaxToolRounds: 2,
        aiWebSearchEnabled: true,
        aiWebSearchProvider: 'bocha',
        aiWebSearchApiBase: `http://127.0.0.1:${port}/bocha`,
        aiWebSearchApiKey: 'sk-test',
      }));
      const webStages = [];
      const webTraceEvents = [];
      const webRes = await aiWeb.ask(
        {
          requestId: 't_web_agent',
          messages: [{ role: 'user', content: '2024年诺贝尔文学奖得主是谁，馆里有她的书吗？' }],
        },
        (ev) => {
          if (ev.type === 'stage') webStages.push(ev.stage);
          if (ev.type === 'trace') webTraceEvents.push(ev.step);
        }
      );
      assert.strictEqual(webRes.engineUsed, 'llm_agent');
      assert(webStages.includes('web_search'), 'should emit web_search stage');
      assert(webTraceEvents.some((s) => s.kind === 'web' && s.status === 'running'), 'should stream live web trace');
      assert(Array.isArray(webRes.trace));
      const webStep = webRes.trace.find((s) => s.kind === 'web');
      assert(webStep && webStep.status === 'done' && webStep.items.length > 0, 'web trace should contain matched results');
      assert(webRes.trace.some((s) => s.kind === 'catalog' && s.status === 'done'));
      assert(webRes.trace.some((s) => s.kind === 'holdings' && s.status === 'done'));
      assert(seenToolNamesByRound[0].toolNames.includes('web_search'), 'Round 0 should expose web_search');
      assert(seenToolNamesByRound[1].toolNames.includes('web_search'), 'Round 1 should keep web_search available within aiMaxToolRounds');
      assert.strictEqual(seenToolNamesByRound[2].toolChoice, 'none', 'Round 2 must enforce aiMaxToolRounds=2 with tool_choice=none');
      assert.strictEqual(webRes.books.length, 1);
      assert.strictEqual(webRes.books[0].biblioId, 88);

      // When aiWebSearchEnabled is false, web_search tool must not be exposed at all
      seenToolNamesByRound.length = 0;
      const aiNoWeb = new AiLibrarian(hanOpac, () => ({
        aiEnabled: true,
        aiApiBase: `http://127.0.0.1:${port}/v1`,
        aiModel: 'test-llm',
        aiWebSearchEnabled: false,
      }));
      await aiNoWeb.ask({ requestId: 't_noweb', messages: [{ role: 'user', content: '你好' }] });
      assert(!seenToolNamesByRound[0].toolNames.includes('web_search'), 'disabled web search must omit web_search tool');
    } finally {
      mockServer.close();
    }
  }

  // 6. Config secret protection for aiApiKey & aiWebSearchApiKey
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'libriseek-cfg-'));
    try {
      const cfg = new Config(tmpDir);
      assert.strictEqual(cfg.get('apiBase'), '', 'default apiBase must be empty for open-source safety');
      assert.strictEqual(cfg.get('apiUser'), '', 'default apiUser must be empty for open-source safety');
      assert.strictEqual(cfg.get('apiPassword'), '', 'default apiPassword must be empty for open-source safety');
      assert.strictEqual(cfg.get('apiClientId'), '', 'default apiClientId must be empty for open-source safety');
      assert.strictEqual(cfg.get('apiClientSecret'), '', 'default apiClientSecret must be empty for open-source safety');
      assert.strictEqual(cfg.get('aiEnabled'), true);
      assert.strictEqual(cfg.get('aiWebSearchEnabled'), true);
      assert.strictEqual(cfg.get('aiMaxToolRounds'), 3);
      cfg.update({
        apiClientId: 'test-client-id',
        apiClientSecret: 'test-client-secret',
        aiApiBase: 'https://api.deepseek.com/v1/',
        aiApiKey: 'sk-secret-test-key',
        aiModel: 'deepseek-chat',
        aiMaxToolRounds: 5,
        aiWebSearchProvider: 'bocha',
        aiWebSearchApiBase: 'https://api.bochaai.com/v1/web-search/',
        aiWebSearchApiKey: 'sk-web-secret-key',
      });
      const pub = cfg.publicView();
      assert.strictEqual(pub.apiClientId, 'test-client-id');
      assert.strictEqual(pub.apiClientSecret, undefined, 'apiClientSecret must never leak in publicView');
      assert.strictEqual(pub.apiClientSecretSet, true);
      assert.strictEqual(pub.aiMaxToolRounds, 5);
      cfg.update({ aiMaxToolRounds: 99 });
      assert.strictEqual(cfg.get('aiMaxToolRounds'), 10, 'aiMaxToolRounds should clamp to 10');
      cfg.update({ aiMaxToolRounds: 0 });
      assert.strictEqual(cfg.get('aiMaxToolRounds'), 1, 'aiMaxToolRounds should clamp to 1');
      assert.strictEqual(pub.aiApiBase, 'https://api.deepseek.com/v1');
      assert.strictEqual(pub.aiApiKey, undefined, 'aiApiKey must never leak in publicView');
      assert.strictEqual(pub.aiApiKeySet, true);
      assert.strictEqual(pub.aiWebSearchProvider, 'bocha');
      assert.strictEqual(pub.aiWebSearchApiBase, 'https://api.bochaai.com/v1/web-search');
      assert.strictEqual(pub.aiWebSearchApiKey, undefined, 'aiWebSearchApiKey must never leak in publicView');
      assert.strictEqual(pub.aiWebSearchApiKeySet, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 8. Full catalog document types support (books + periodicals/magazines) in AI search
  {
    const aAll = analyzeConversation([{ role: 'user', content: '推荐几本物理科普读物' }], { availOnly: true });
    assert.strictEqual(aAll.docTypeFilter, '', 'general AI search should not restrict to docType=1');
    assert.strictEqual(aAll.wantsSerial, false);

    const aSerial = analyzeConversation([{ role: 'user', content: '馆里有哪些好看的科普期刊或杂志？' }], { availOnly: true });
    assert.strictEqual(aSerial.wantsSerial, true);
    assert.strictEqual(aSerial.docTypeFilter, '2', 'explicit periodical query should target docType=2');

    const aBookOnly = analyzeConversation([{ role: 'user', content: '只要图书，不要期刊，推荐中国历史' }], { availOnly: true });
    assert.strictEqual(aBookOnly.docTypeFilter, '1', 'explicit book-only query should target docType=1');

    const mixedCatalog = [
      {
        biblioId: 901,
        baseDocumentType: 2,
        displayTitle: '中国国家地理',
        authors: '中国科学院地理科学与资源研究所主办',
        callNumber: 'K92/ZG',
        statsHolding: { validTotal: 0, normalTotal: 0 },
        statsSerials: { validTotal: 24 },
        displayContents: [{ Item1: '出版发行项', Item2: '北京 : 中国国家地理杂志社, 2024' }],
      },
      {
        biblioId: 902,
        baseDocumentType: 2,
        displayTitle: '科幻世界',
        authors: '科幻世界杂志社',
        callNumber: 'I247.5/KH',
        statsHolding: { validTotal: 3, normalTotal: 0 },
        statsSerials: { validTotal: 12 },
        displayContents: [{ Item1: '出版发行项', Item2: '成都 : 科幻世界杂志社, 2024' }],
      },
      {
        biblioId: 903,
        baseDocumentType: 1,
        displayTitle: '地理学与生活',
        authors: '(美)阿瑟·格蒂斯著',
        callNumber: 'K90/GD',
        statsHolding: { validTotal: 3, normalTotal: 2 },
        displayContents: [{ Item1: '出版发行项', Item2: '世界图书出版公司, 2020' }],
      },
    ];

    const seenQueries = [];
    const mixedOpac = {
      async query(q) {
        seenQueries.push(q);
        let list = mixedCatalog;
        if (q.docType === '1') list = mixedCatalog.filter((x) => x.baseDocumentType === 1);
        else if (q.docType === '2') list = mixedCatalog.filter((x) => x.baseDocumentType === 2);
        return { list, paging: { total: list.length } };
      },
      async holdings(b) {
        if (b.baseDocumentType === 2) {
          return [{ location: '期刊阅览室', total: 12, available: 0, onsite: 12, shelves: [], items: [] }];
        }
        return [{ location: '高中综合书库', total: 3, available: 2, onsite: 0, shelves: ['05A'], items: [] }];
      },
    };

    const aiMixed = new AiLibrarian(mixedOpac, () => ({ aiEnabled: true, aiApiBase: '' }));

    // General query searches ALL document types (no hardcoded docType: '1') and can return both books and periodicals
    seenQueries.length = 0;
    const generalRes = await aiMixed.ask({
      requestId: 't_mixed_all',
      messages: [{ role: 'user', content: '想看地理和自然风光相关的内容' }],
    });
    assert(seenQueries.length > 0 && seenQueries.every((q) => !q.docType), 'default AI recall must omit docType to cover all catalog types');
    const serialPick = generalRes.books.find((b) => b.biblioId === 901);
    assert(serialPick, 'general AI search should be able to return periodicals alongside books');
    assert.strictEqual(serialPick._ai.isSerial, true);
    assert.strictEqual(serialPick._ai.docTypeLabel, '期刊');
    assert.strictEqual(serialPick._ai.onsiteCount, 24);

    // Explicit periodical query returns periodicals with onsite commentary
    seenQueries.length = 0;
    const serialRes = await aiMixed.ask({
      requestId: 't_mixed_serial',
      messages: [{ role: 'user', content: '推荐几本馆里的杂志期刊' }],
    });
    assert(seenQueries.some((q) => q.docType === '2'), 'periodical query should pass docType=2');
    assert(serialRes.books.length >= 2 && serialRes.books.every((b) => b.baseDocumentType === 2));
    assert(serialRes.reply.includes('期刊') && serialRes.reply.includes('阅览'), `reply should reflect periodicals: ${serialRes.reply}`);

    // LLM search_library_catalog tool defaults to all types and supports doc_type='serial' / 'book'
    const searchTool = LLM_TOOLS.find((t) => t.function.name === 'search_library_catalog');
    assert(searchTool.function.parameters.properties.doc_type, 'search_library_catalog tool should expose doc_type');

    seenQueries.length = 0;
    const toolCtx = { verifiedBookPool: new Map(), excludeIds: new Set(), excludeTitlesNorm: new Set(), anchorId: null };
    const toolAll = await aiMixed._executeCatalogSearchTool({ titles: ['中国国家地理'] }, toolCtx);
    assert(seenQueries.every((q) => !q.docType), 'tool default search must cover all document types');
    assert(toolAll.books.some((b) => b.biblioId === 901 && b.docType === '期刊' && b.avail.includes('阅览24期')));

    seenQueries.length = 0;
    const toolSerial = await aiMixed._executeCatalogSearchTool({ doc_type: 'serial' }, toolCtx);
    assert(seenQueries.some((q) => q.docType === '2'), 'tool doc_type=serial must query docType=2');
    assert(toolSerial.books.every((b) => b.docType === '期刊'));

    // testConnection (local rule engine) should also query all document types
    seenQueries.length = 0;
    const tc = await aiMixed.testConnection({});
    assert.strictEqual(tc.opacTotal, 3);
    assert(!seenQueries[0].docType, 'testConnection should query all document types');
  }

  console.log('AI LIBRARIAN TESTS OK');
}

runTests().catch((e) => {
  console.error(e);
  process.exit(1);
});
