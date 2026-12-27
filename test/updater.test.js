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
  extractDigestSha256,
  formatBytes,
  isSafeDownloadUrl,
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

  // 4. End-to-end loopback check + redirect + SHA256SUMS download verification
  const payload = Buffer.from('FAKE-NSIS-INSTALLER-BYTES-FOR-TEST-1234567890');
  const payloadSha = crypto.createHash('sha256').update(payload).digest('hex');
  let mode = 'release';
  const { server, base } = await startMockServer((req, res) => {
    if (req.url === '/repos/w5731/LibriSeek/releases/latest') {
      if (mode === '404') {
        res.writeHead(404);
        res.end('{}');
        return;
      }
      if (mode === '429') {
        res.writeHead(429);
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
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
      currentVersion: '1.0.0',
      downloadDir: tmpDir,
      arch: 'x64',
    });

    // 404 (no releases published yet)
    mode = '404';
    const empty = await updater.check();
    assert.strictEqual(empty.noRelease, true);
    assert.strictEqual(empty.hasUpdate, false);

    // 429 rate limit
    mode = '429';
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
    assert.strictEqual(dl.sha256, payloadSha);
    assert.strictEqual(fs.readFileSync(dl.filePath).toString(), payload.toString());
    assert(events.some((e) => e.phase === 'downloaded'));
    assert.strictEqual(updater.getState().status, 'downloaded');

    // Digest mismatch must abort and delete temp file
    mode = 'badDigest';
    const badInfo = await updater.check();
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
