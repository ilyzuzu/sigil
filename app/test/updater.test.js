'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { releaseNotes } = require('../src/updater');

test('release notes from latest.yml markdown', () => {
  assert.deepStrictEqual(releaseNotes('# 0.4.8\n- **New** window\n\n* Skip a version\n'), ['New window', 'Skip a version']);
});

test('release notes from GitHub HTML and lists of versions', () => {
  assert.deepStrictEqual(releaseNotes('<ul><li>One &amp; two</li><li>Three</li></ul>'), ['One & two', 'Three']);
  assert.deepStrictEqual(releaseNotes([{ version: '0.4.8', note: '- A' }, { version: '0.4.9', note: '- B' }]), ['A', 'B']);
  assert.deepStrictEqual(releaseNotes(null), []);
});

test('portable update swaps the new .exe in and keeps the old one aside', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const http = require('http');
  const { downloadAndSwap } = require('../src/updater');
  const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(1_200_000, 1)]);
  const srv = http.createServer((req, res) => {
    if (req.url === '/Sigil-Portable-0.4.9.exe') { res.end(exe); return; }
    if (req.url === '/junk.exe') { res.end('not an exe'); return; }
    res.statusCode = 404; res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-upd-'));
  const file = path.join(dir, 'Sigil-Portable-0.4.8.exe');
  try {
    fs.writeFileSync(file, 'old');
    await downloadAndSwap(`${base}/Sigil-Portable-0.4.9.exe`, file);
    assert.ok(fs.readFileSync(file).equals(exe));
    assert.strictEqual(fs.readFileSync(`${file}.old`, 'utf8'), 'old');
    await assert.rejects(downloadAndSwap(`${base}/junk.exe`, file), /damaged/);
    await assert.rejects(downloadAndSwap(`${base}/missing.exe`, file), /HTTP 404/);
    assert.ok(fs.readFileSync(file).equals(exe)); // a failed download leaves the app alone
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
