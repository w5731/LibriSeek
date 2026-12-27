'use strict';
// Lightweight, dependency-free Web Search client for LibriSeek AI Agent.
// Supports:
//   - bing_rss : Built-in zero-key Bing China RSS feed (mainland China accessible)
//   - bocha    : Bocha AI Web Search API (https://api.bochaai.com/v1/web-search)
//   - tavily   : Tavily Search API (https://api.tavily.com/search)
//   - zhipu    : Zhipu BigModel Web Search API (https://open.bigmodel.cn/api/paas/v4/web_search)
//   - serper   : Serper Google Search API (https://google.serper.dev/search)
//   - searxng  : Self-hosted / campus SearXNG JSON API (<base>/search?format=json)

const http = require('http');
const https = require('https');
const { URL } = require('url');

const searchHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 4, maxFreeSockets: 2 });
const searchHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 4, maxFreeSockets: 2 });

const VALID_PROVIDERS = new Set(['auto', 'bing_rss', 'bocha', 'tavily', 'zhipu', 'serper', 'searxng']);
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 80;

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&amp;/g, '&');
}

function cleanSnippet(str, maxLen = 170) {
  const s = decodeXmlEntities(str)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  return s.length > maxLen ? s.slice(0, maxLen - 1) + '…' : s;
}

function extractXmlTag(block, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = re.exec(block);
  return m ? m[1] : '';
}

function parseBingRss(xmlText, limit) {
  const raw = String(xmlText || '');
  if (!/<rss\b/i.test(raw) && !/<channel\b/i.test(raw)) {
    throw new Error('内置搜索未返回有效 RSS 结果（可能网络受限或被拦截），建议在设置中配置博查/Tavily/智谱搜索 API');
  }
  const items = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRe.exec(raw)) !== null && items.length < limit) {
    const block = m[1];
    const title = cleanSnippet(extractXmlTag(block, 'title'), 80);
    const snippet = cleanSnippet(extractXmlTag(block, 'description'), 170);
    const url = decodeXmlEntities(extractXmlTag(block, 'link')).trim();
    const pubDate = cleanSnippet(extractXmlTag(block, 'pubDate'), 32);
    if (!title && !snippet) continue;
    const rec = { title, snippet };
    if (url) rec.url = url;
    if (pubDate) rec.date = pubDate;
    items.push(rec);
  }
  return { answer: '', results: items };
}

function httpRequest(targetUrl, { method = 'GET', headers = {}, body = null, timeoutMs = 5500, signal, redirectsLeft = 1 }) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(targetUrl);
    } catch (_) {
      return reject(new Error('联网搜索接口地址格式无效'));
    }
    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : http;
    const payload = body == null ? null : Buffer.from(body, 'utf8');
    const reqHeaders = Object.assign(
      {
        'User-Agent': 'LibriSeek/1.0 (+https://fsdfz.library)',
        Accept: 'application/json, application/rss+xml, application/xml, text/xml;q=0.9',
      },
      headers
    );
    if (payload) reqHeaders['Content-Length'] = payload.length;

    const req = lib.request(
      url,
      {
        method,
        agent: isHttps ? searchHttpsAgent : searchHttpAgent,
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        if (
          redirectsLeft > 0 &&
          [301, 302, 303, 307, 308].includes(res.statusCode) &&
          res.headers.location
        ) {
          res.resume();
          let nextUrl;
          try {
            nextUrl = new URL(res.headers.location, url).toString();
          } catch (_) {
            return reject(new Error('搜索重定向地址无效'));
          }
          httpRequest(nextUrl, {
            method: res.statusCode === 303 ? 'GET' : method,
            headers,
            body: res.statusCode === 303 ? null : body,
            timeoutMs,
            signal,
            redirectsLeft: redirectsLeft - 1,
          }).then(resolve, reject);
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            text: Buffer.concat(chunks).toString('utf8'),
          });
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
    req.on('timeout', () => req.destroy(new Error('联网搜索超时')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function resolveProvider(cfg) {
  const c = cfg || {};
  const explicit = String(c.aiWebSearchProvider || 'auto').trim().toLowerCase();
  if (explicit && explicit !== 'auto' && VALID_PROVIDERS.has(explicit)) return explicit;

  const base = String(c.aiWebSearchApiBase || '').trim().toLowerCase();
  const key = String(c.aiWebSearchApiKey || '').trim();
  if (base) {
    if (base.includes('bochaai')) return 'bocha';
    if (base.includes('tavily')) return 'tavily';
    if (base.includes('bigmodel')) return 'zhipu';
    if (base.includes('serper')) return 'serper';
    if (base.includes('bing.com')) return 'bing_rss';
    return 'searxng';
  }
  if (key) {
    if (/^tvly-/i.test(key)) return 'tavily';
    return 'bocha';
  }
  return 'bing_rss';
}

function providerLabel(provider) {
  const map = {
    bing_rss: '内置必应中文（免 Key）',
    bocha: '博查 AI 搜索',
    tavily: 'Tavily 搜索',
    zhipu: '智谱联网搜索',
    serper: 'Serper 搜索',
    searxng: '自建 SearXNG',
  };
  return map[provider] || provider;
}

class WebSearchClient {
  constructor() {
    this.cache = new Map(); // cacheKey -> { at, data }
  }

  clearCache() {
    this.cache.clear();
  }

  _getCached(key) {
    const hit = this.cache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > CACHE_TTL_MS) {
      this.cache.delete(key);
      return null;
    }
    return hit.data;
  }

  _setCached(key, data) {
    this.cache.delete(key);
    this.cache.set(key, { at: Date.now(), data });
    if (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      this.cache.delete(oldest);
    }
  }

  async search({ query, freshness = 'noLimit', maxResults = 5, cfg = {}, signal, timeoutMs = 5500 }) {
    const q = String(query || '').trim().slice(0, 80);
    if (!q) throw new Error('搜索关键词不能为空');
    const limit = Math.max(1, Math.min(8, Number(maxResults) || 5));
    const safeFreshness = ['noLimit', 'oneYear', 'oneMonth', 'oneWeek', 'oneDay'].includes(freshness)
      ? freshness
      : 'noLimit';
    const provider = resolveProvider(cfg);
    const base = String(cfg.aiWebSearchApiBase || '').trim().replace(/\/+$/, '');
    const apiKey = String(cfg.aiWebSearchApiKey || '').trim();

    const cacheKey = `${provider}|${base}|${q}|${safeFreshness}|${limit}`;
    const cached = this._getCached(cacheKey);
    if (cached) return cached;

    let parsed;
    if (provider === 'bing_rss') {
      const endpoint = base
        ? `${base}${base.includes('?') ? '&' : '?'}q=${encodeURIComponent(q)}&format=rss`
        : `https://cn.bing.com/search?format=rss&mkt=zh-CN&setlang=zh-Hans&q=${encodeURIComponent(q)}`;
      const res = await httpRequest(endpoint, { method: 'GET', timeoutMs, signal });
      if (res.status !== 200) throw new Error(`必应搜索返回 HTTP ${res.status}`);
      parsed = parseBingRss(res.text, limit);
    } else if (provider === 'bocha') {
      if (!apiKey) throw new Error('博查 AI 搜索需要填写联网搜索 API Key');
      const endpoint = base || 'https://api.bochaai.com/v1/web-search';
      const res = await httpRequest(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ query: q, summary: true, count: limit, freshness: safeFreshness }),
        timeoutMs,
        signal,
      });
      if (res.status !== 200) throw new Error(`博查搜索返回 HTTP ${res.status}: ${res.text.slice(0, 140)}`);
      const json = JSON.parse(res.text);
      const list = (json && json.data && json.data.webPages && json.data.webPages.value) || [];
      parsed = {
        answer: '',
        results: list.slice(0, limit).map((it) => {
          const rec = {
            title: cleanSnippet(it.name || it.title, 80),
            snippet: cleanSnippet(it.summary || it.snippet, 175),
          };
          if (it.siteName) rec.site = String(it.siteName).slice(0, 24);
          if (it.datePublished) rec.date = String(it.datePublished).slice(0, 10);
          if (it.url) rec.url = String(it.url);
          return rec;
        }),
      };
    } else if (provider === 'tavily') {
      if (!apiKey) throw new Error('Tavily 搜索需要填写联网搜索 API Key');
      const endpoint = base || 'https://api.tavily.com/search';
      const res = await httpRequest(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          query: q,
          search_depth: 'basic',
          max_results: limit,
          include_answer: true,
        }),
        timeoutMs,
        signal,
      });
      if (res.status !== 200) throw new Error(`Tavily 搜索返回 HTTP ${res.status}: ${res.text.slice(0, 140)}`);
      const json = JSON.parse(res.text);
      const list = (json && json.results) || [];
      parsed = {
        answer: cleanSnippet(json && json.answer, 240),
        results: list.slice(0, limit).map((it) => {
          const rec = {
            title: cleanSnippet(it.title, 80),
            snippet: cleanSnippet(it.content, 175),
          };
          if (it.url) rec.url = String(it.url);
          return rec;
        }),
      };
    } else if (provider === 'zhipu') {
      const effectiveKey =
        apiKey || (/bigmodel\.cn/i.test(String(cfg.aiApiBase || '')) ? String(cfg.aiApiKey || '').trim() : '');
      if (!effectiveKey) throw new Error('智谱联网搜索需要填写 API Key');
      const endpoint = base || 'https://open.bigmodel.cn/api/paas/v4/web_search';
      const res = await httpRequest(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${effectiveKey}` },
        body: JSON.stringify({
          search_query: q,
          search_engine: 'search_std',
          count: limit,
          search_recency_filter: safeFreshness,
        }),
        timeoutMs,
        signal,
      });
      if (res.status !== 200) throw new Error(`智谱搜索返回 HTTP ${res.status}: ${res.text.slice(0, 140)}`);
      const json = JSON.parse(res.text);
      const list = (json && json.search_result) || [];
      parsed = {
        answer: '',
        results: list.slice(0, limit).map((it) => {
          const rec = {
            title: cleanSnippet(it.title, 80),
            snippet: cleanSnippet(it.content, 175),
          };
          if (it.media) rec.site = String(it.media).slice(0, 24);
          if (it.publish_date) rec.date = String(it.publish_date).slice(0, 10);
          if (it.link) rec.url = String(it.link);
          return rec;
        }),
      };
    } else if (provider === 'serper') {
      if (!apiKey) throw new Error('Serper 搜索需要填写联网搜索 API Key');
      const endpoint = base || 'https://google.serper.dev/search';
      const res = await httpRequest(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-KEY': apiKey },
        body: JSON.stringify({ q, gl: 'cn', hl: 'zh-cn', num: limit }),
        timeoutMs,
        signal,
      });
      if (res.status !== 200) throw new Error(`Serper 搜索返回 HTTP ${res.status}: ${res.text.slice(0, 140)}`);
      const json = JSON.parse(res.text);
      const ab = json && json.answerBox;
      const ans = ab ? ab.answer || ab.snippet || '' : '';
      const list = (json && json.organic) || [];
      parsed = {
        answer: cleanSnippet(ans, 240),
        results: list.slice(0, limit).map((it) => {
          const rec = {
            title: cleanSnippet(it.title, 80),
            snippet: cleanSnippet(it.snippet, 175),
          };
          if (it.date) rec.date = String(it.date).slice(0, 16);
          if (it.link) rec.url = String(it.link);
          return rec;
        }),
      };
    } else if (provider === 'searxng') {
      if (!base) throw new Error('SearXNG 需要填写服务地址（如 http://127.0.0.1:8080/search）');
      const searchUrl = /\/search(?:\?|$)/i.test(base) ? base : `${base}/search`;
      const endpoint = `${searchUrl}${searchUrl.includes('?') ? '&' : '?'}q=${encodeURIComponent(q)}&format=json&language=zh-CN`;
      const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
      const res = await httpRequest(endpoint, { method: 'GET', headers, timeoutMs, signal });
      if (res.status !== 200) throw new Error(`SearXNG 返回 HTTP ${res.status}: ${res.text.slice(0, 140)}`);
      const json = JSON.parse(res.text);
      const list = (json && json.results) || [];
      parsed = {
        answer: '',
        results: list.slice(0, limit).map((it) => {
          const rec = {
            title: cleanSnippet(it.title, 80),
            snippet: cleanSnippet(it.content || it.snippet, 175),
          };
          if (it.publishedDate) rec.date = String(it.publishedDate).slice(0, 10);
          if (it.url) rec.url = String(it.url);
          return rec;
        }),
      };
    } else {
      throw new Error(`不支持的联网搜索引擎: ${provider}`);
    }

    const data = {
      provider,
      providerLabel: providerLabel(provider),
      query: q,
      answer: parsed.answer || '',
      results: (parsed.results || []).filter((r) => r.title || r.snippet),
    };
    if (data.results.length || data.answer) {
      this._setCached(cacheKey, data);
    }
    return data;
  }

  async test(cfg) {
    const t0 = Date.now();
    const res = await this.search({
      query: '诺贝尔文学奖 2024',
      maxResults: 3,
      cfg,
      timeoutMs: 8000,
    });
    return {
      provider: res.provider,
      providerLabel: res.providerLabel,
      count: res.results.length,
      sampleTitle: (res.results[0] && res.results[0].title) || res.answer || '响应正常',
      ms: Date.now() - t0,
    };
  }
}

module.exports = {
  WebSearchClient,
  VALID_PROVIDERS,
  resolveProvider,
  providerLabel,
  parseBingRss,
  decodeXmlEntities,
};
