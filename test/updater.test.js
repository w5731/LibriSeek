'use strict';
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const {
  AppUpdater,
  parseSemver,
  compareSemver,
  selectWindowsAsset,
  parseChecksums,
  parseLatestYml,
  extractDigestSha256,
  formatBytes,
  isSafeDownloadUrl,
  applyMirrorUrl,
} = require('../src/main/updater');

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, base: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function run() {
  // 1. Semver parsing & ordering
  assert.deepStrictEqual(parseSemver('v1.2.3-beta.1'), {
    major: 1,
    minor: 2,
    patch: 3,
    prerelease: ['beta', '1'],
    build: '',
    raw: '1.2.3-beta.1',
  });
  assert.strictEqual(parseSemver('not-a-version'), null);
  assert.strictEqual(compareSemver('1.0.1', '1.0.0'), 1);
  assert.strictEqual(compareSemver('v2.0.0', '1.9.9'), 1);
  assert.strictEqual(compareSemver('1.0.0', '1.0.0'), 0);
  assert.strictEqual(compareSemver('1.0.0', '1.0.1'), -1);
  assert.strictEqual(compareSemver('1.2.0', '1.2.0-beta.1'), 1);
  assert.strictEqual(compareSemver('1.2.0-beta.2', '1.2.0-beta.1'), 1);
  assert.strictEqual(compareSemver('1.2.0-alpha.1', '1.2.0-beta.1'), -1);

  // 2. Windows asset selection
  const assets = [
    { name: 'latest.yml', size: 300, browser_download_url: 'https://example.com/latest.yml' },
    { name: 'LibriSeek-Setup-1.1.0-x64.exe.blockmap', size: 900, browser_download_url: 'https://example.com/x64.blockmap' },
    { name: 'LibriSeek-1.1.0-win-x64.zip', size: 90000, browser_download_url: 'https://example.com/win-x64.zip' },
    { name: 'LibriSeek-Setup-1.1.0-ia32.exe', size: 70000, browser_download_url: 'https://example.com/ia32.exe' },
    { name: 'LibriSeek-Setup-1.1.0-x64.exe', size: 75000, browser_download_url: 'https://example.com/x64.exe' },
    { name: 'LibriSeek-Setup-1.1.0.exe', size: 145000, browser_download_url: 'https://example.com/universal.exe' },
  ];
  assert.strictEqual(selectWindowsAsset(assets, 'x64').name, 'LibriSeek-Setup-1.1.0-x64.exe');
  assert.strictEqual(selectWindowsAsset(assets, 'ia32').name, 'LibriSeek-Setup-1.1.0-ia32.exe');
  assert.strictEqual(
    selectWindowsAsset([assets[5], assets[2]], 'x64').name,
    'LibriSeek-Setup-1.1.0.exe'
  );
  assert.strictEqual(selectWindowsAsset([assets[3]], 'x64'), null);

  // 3. Checksums & digest helpers
  const sumText = [
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  LibriSeek-Setup-1.1.0-x64.exe',
    'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB *dist/LibriSeek-1.1.0-win-x64.zip',
  ].join('\n');
  const map = parseChecksums(sumText);
  assert.strictEqual(map['LibriSeek-Setup-1.1.0-x64.exe'], 'a'.repeat(64));
  assert.strictEqual(map['LibriSeek-1.1.0-win-x64.zip'], 'b'.repeat(64));
  assert.strictEqual(extractDigestSha256(`sha256:${'C'.repeat(64)}`), 'c'.repeat(64));
  assert.strictEqual(extractDigestSha256('md5:1234'), '');
  assert.strictEqual(formatBytes(1536), '1.5 KB');
  assert.strictEqual(formatBytes(2 * 1024 * 1024), '2.0 MB');
  assert.strictEqual(isSafeDownloadUrl('https://github.com/w5731/LibriSeek'), true);
  assert.strictEqual(isSafeDownloadUrl('http://127.0.0.1:8080/test.exe'), true);
  assert.strictEqual(isSafeDownloadUrl('http://example.com/test.exe'), false);
  assert.strictEqual(isSafeDownloadUrl('file:///C:/test.exe'), false);
  assert.strictEqual(
    applyMirrorUrl('https://github.com/w5731/LibriSeek/releases/download/v1.2.0/a.exe', 'https://ghfast.top/'),
    'https://ghfast.top/https://github.com/w5731/LibriSeek/releases/download/v1.2.0/a.exe'
  );
  assert.strictEqual(
    applyMirrorUrl('https://github.com/w5731/LibriSeek/releases/download/v1.2.0/a.exe', 'http://insecure.example.com'),
    'https://github.com/w5731/LibriSeek/releases/download/v1.2.0/a.exe'
  );

  // 3b. latest.yml parser
  const parsedYml = parseLatestYml([
    'version: 1.3.0',
    'files:',
    '  - url: LibriSeek-Setup-1.3.0-x64.exe',
    '    sha512: abc123==',
    '    size: 55500000',
    '  - url: LibriSeek-Setup-1.3.0-ia32.exe',
    '    sha512: def456==',
    '    size: 50000000',
    'path: LibriSeek-Setup-1.3.0-x64.exe',
    'sha512: abc123==',
    "releaseDate: '2026-12-29T10:00:00.000Z'",
  ].join('\n'));
  assert.strictEqual(parsedYml.version, '1.3.0');
  assert.strictEqual(parsedYml.files.length, 2);
  assert.strictEqual(parsedYml.files[0].url, 'LibriSeek-Setup-1.3.0-x64.exe');
  assert.strictEqual(parsedYml.files[0].sha512, 'abc123==');

  // 4. End-to-end loopback check + ETag 304 + 429 web/latest.yml fallback + SHA256/SHA512 verify + state persistence
  const payload = Buffer.from('FAKE-NSIS-INSTALLER-BYTES-FOR-TEST-1234567890');
  const payloadSha = crypto.createHash('sha256').update(payload).digest('hex');
  const payloadSha512 = crypto.createHash('sha512').update(payload).digest('base64');
  let mode = 'release';
  let webFallbackEnabled = false;
  let apiHits = 0;
  const { server, base } = await startMockServer((req, res) => {
    if (req.url === '/repos/w5731/LibriSeek/releases/latest') {
      apiHits++;
      if (mode === '404') {
        res.writeHead(404);
        res.end('{}');
        return;
      }
      if (mode === '429' || mode === '429-ia32') {
        res.writeHead(429);
        res.end('{}');
        return;
      }
      if (mode === 'etag' && req.headers['if-none-match'] === '"etag-v120"') {
        res.writeHead(304);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"etag-v120"' });
      res.end(
        JSON.stringify({
          tag_name: 'v1.2.0',
          name: 'LibriSeek v1.2.0',
          published_at: '2026-12-27T10:00:00Z',
          html_url: 'https://github.com/w5731/LibriSeek/releases/tag/v1.2.0',
          body: '- 新增自动检查更新',
          assets: [
            {
              name: 'LibriSeek-Setup-1.2.0-x64.exe',
              size: payload.length,
              browser_download_url: `${base}/dl/redirect`,
              digest: mode === 'badDigest' ? `sha256:${'0'.repeat(64)}` : '',
            },
            {
              name: 'SHA256SUMS.txt',
              size: 100,
              browser_download_url: `${base}/dl/sums`,
            },
          ],
        })
      );
      return;
    }
    if (req.url === '/w5731/LibriSeek/releases/latest') {
      if (!webFallbackEnabled) {
        res.writeHead(500);
        res.end();
        return;
      }
      res.writeHead(302, { Location: `${base}/w5731/LibriSeek/releases/tag/v1.3.0` });
      res.end();
      return;
    }
    if (req.url === '/w5731/LibriSeek/releases/download/v1.3.0/latest.yml') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(
        [
          'version: 1.3.0',
          'files:',
          '  - url: LibriSeek-Setup-1.3.0-x64.exe',
          `    sha512: ${payloadSha512}`,
          `    size: ${payload.length}`,
          'path: LibriSeek-Setup-1.3.0-x64.exe',
          `sha512: ${payloadSha512}`,
        ].join('\n')
      );
      return;
    }
    if (req.url === '/w5731/LibriSeek/releases/download/v1.3.0/LibriSeek-Setup-1.3.0-x64.exe') {
      res.writeHead(200, { 'Content-Length': payload.length });
      res.end(payload);
      return;
    }
    if (req.url === '/w5731/LibriSeek/releases/download/v1.3.0/LibriSeek-Setup-1.3.0-ia32.exe') {
      res.writeHead(200, { 'Content-Length': payload.length });
      res.end(payload);
      return;
    }
    if (req.url === '/w5731/LibriSeek/releases/download/v1.3.0/SHA256SUMS.txt') {
      if (mode === '429-ia32') {
        res.writeHead(200);
        res.end(`${payloadSha}  LibriSeek-Setup-1.3.0-ia32.exe\n`);
        return;
      }
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.url === '/dl/redirect') {
      res.writeHead(302, { Location: `${base}/dl/file` });
      res.end();
      return;
    }
    if (req.url === '/dl/file') {
      res.writeHead(200, { 'Content-Length': payload.length });
      res.end(payload);
      return;
    }
    if (req.url === '/dl/sums') {
      res.writeHead(200);
      res.end(`${payloadSha}  LibriSeek-Setup-1.2.0-x64.exe\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'libriseek-updater-'));
  try {
    const updater = new AppUpdater({
      repo: 'w5731/LibriSeek',
      apiBase: base,
      webBase: base,
      currentVersion: '1.0.0',
      downloadDir: tmpDir,
      arch: 'x64',
    });

    // 404 (no releases published yet)
    mode = '404';
    const empty = await updater.check();
    assert.strictEqual(empty.noRelease, true);
    assert.strictEqual(empty.hasUpdate, false);

    // 429 rate limit without web fallback must reject
    mode = '429';
    webFallbackEnabled = false;
    await assert.rejects(() => updater.check(), /过于频繁/);

    // Valid release + redirect download + SHA256SUMS verify
    mode = 'release';
    const info = await updater.check();
    assert.strictEqual(info.hasUpdate, true);
    assert.strictEqual(info.latestVersion, '1.2.0');
    assert.strictEqual(info.asset.name, 'LibriSeek-Setup-1.2.0-x64.exe');
    const events = [];
    const dl = await updater.download(info, (ev) => events.push(ev));
    assert.strictEqual(dl.verified, true);
    assert.strictEqual(dl.verifiedAlgo, 'SHA256');
    assert.strictEqual(dl.sha256, payloadSha);
    assert.strictEqual(fs.readFileSync(dl.filePath).toString(), payload.toString());
    assert(events.some((e) => e.phase === 'downloaded'));
    assert.strictEqual(updater.getState().status, 'downloaded');
    assert.strictEqual(updater.canAutoInstall('1.2.0'), true);

    // ETag 304 conditional check reuses cached release info cleanly
    mode = 'etag';
    const cachedInfo = await updater.check();
    assert.strictEqual(cachedInfo.latestVersion, '1.2.0');
    assert.strictEqual(updater.getState().status, 'downloaded');

    // Skip version disables auto-install until unskipped
    updater.skipVersion('1.2.0');
    assert.strictEqual(updater.isVersionSkipped('1.2.0'), true);
    assert.strictEqual(updater.canAutoInstall('1.2.0'), false);
    updater.skipVersion('');
    assert.strictEqual(updater.canAutoInstall('1.2.0'), true);

    // Persisted state restores downloaded installer across restarts & cleans up once upgraded
    const restored = new AppUpdater({
      repo: 'w5731/LibriSeek',
      apiBase: base,
      webBase: base,
      currentVersion: '1.0.0',
      downloadDir: tmpDir,
      arch: 'x64',
    });
    assert.strictEqual(restored.getState().status, 'downloaded');
    assert.strictEqual(restored.getState().downloadedVersion, '1.2.0');

    // 429 rate limit WITH GitHub web/latest.yml fallback resolves v1.3.0 & verifies SHA512!
    mode = '429';
    webFallbackEnabled = true;
    const fbInfo = await updater.check({ force: true });
    assert.strictEqual(fbInfo.hasUpdate, true);
    assert.strictEqual(fbInfo.latestVersion, '1.3.0');
    assert.strictEqual(fbInfo.source, 'latest.yml');
    const fbDl = await updater.download(fbInfo);
    assert.strictEqual(fbDl.verified, true);
    assert.strictEqual(fbDl.verifiedAlgo, 'SHA512');
    // Old 1.2.0 installer should have been cleaned up automatically
    assert(!fs.existsSync(path.join(tmpDir, 'LibriSeek-Setup-1.2.0-x64.exe')));
    assert(fs.existsSync(path.join(tmpDir, 'LibriSeek-Setup-1.3.0-x64.exe')));

    // 429 rate-limit fallback for ia32 resolves exact ia32 installer & SHA256 from SHA256SUMS.txt!
    const tmpDir32 = fs.mkdtempSync(path.join(os.tmpdir(), 'libriseek-updater32-'));
    try {
      const updater32 = new AppUpdater({
        repo: 'w5731/LibriSeek',
        apiBase: base,
        webBase: base,
        currentVersion: '1.0.0',
        downloadDir: tmpDir32,
        arch: 'ia32',
      });
      mode = '429-ia32';
      webFallbackEnabled = true;
      const info32 = await updater32.check({ force: true });
      assert.strictEqual(info32.asset.name, 'LibriSeek-Setup-1.3.0-ia32.exe');
      const dl32 = await updater32.download(info32);
      assert.strictEqual(dl32.verified, true);
      assert.strictEqual(dl32.verifiedAlgo, 'SHA256');
    } finally {
      fs.rmSync(tmpDir32, { recursive: true, force: true });
    }

    // After app upgrades to 1.3.0, old installer file is auto-cleaned on startup
    const upgraded = new AppUpdater({
      repo: 'w5731/LibriSeek',
      apiBase: base,
      webBase: base,
      currentVersion: '1.3.0',
      downloadDir: tmpDir,
      arch: 'x64',
    });
    assert.strictEqual(upgraded.getState().status, 'idle');
    assert(!fs.existsSync(path.join(tmpDir, 'LibriSeek-Setup-1.3.0-x64.exe')));

    // Digest mismatch must abort and delete temp file
    mode = 'badDigest';
    webFallbackEnabled = false;
    const badInfo = await updater.check({ force: true });
    await assert.rejects(() => updater.download(badInfo), /SHA256/);
    assert(!fs.existsSync(path.join(tmpDir, 'LibriSeek-Setup-1.2.0-x64.exe.part')));
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('UPDATER TESTS OK');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
