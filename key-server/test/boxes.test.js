'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createServer } = require('../index');

const TOKEN = 'AbCdEfGh12345678';
const KEY = 'k'.repeat(32);

function overlayDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-'));
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'overlay.html'), '<html>box</html>');
  fs.writeFileSync(path.join(dir, 'assets', 'emblem-gold.webp'), 'RIFFxxxx');
  return dir;
}

async function start(extra = {}) {
  const server = createServer({ riotApiKey: 'RGAPI-x', accessCodes: ['c'], overlayDir: overlayDir(), boxUrl: 'https://tracker.example', ...extra }, { log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

const push = (base, body, { key = KEY, code = 'c', token = TOKEN } = {}) => fetch(`${base}/box-push/${token}`, {
  method: 'POST', headers: { Authorization: `Bearer ${code}`, 'X-Sigil-Box-Key': key, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

test('Sigil pushes a box and OBS reads it from the server', async () => {
  const { server, base } = await start();
  try {
    const health = await (await fetch(`${base}/health`)).json();
    assert.deepEqual(health.boxes, { url: 'https://tracker.example' });
    assert.equal((await fetch(`${base}/api/overlay/${TOKEN}`)).status, 404); // nothing sent yet
    const page = await fetch(`${base}/box/${TOKEN}`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /box/);
    assert.equal((await fetch(`${base}/box/short`)).status, 404);

    assert.equal((await push(base, { style: {}, state: {} }, { code: 'wrong' })).status, 401);
    assert.equal((await push(base, { style: {}, state: {} }, { key: 'short' })).status, 400);
    assert.equal((await push(base, { style: { a: 1 }, state: { status: 'ok' } })).status, 200);
    const data = await (await fetch(`${base}/api/overlay/${TOKEN}`)).json();
    assert.deepEqual(data, { style: { a: 1 }, state: { status: 'ok' } });

    // another install can't take the box over
    assert.equal((await push(base, { style: {}, state: { status: 'evil' } }, { key: 'x'.repeat(32) })).status, 403);
    assert.equal((await (await fetch(`${base}/api/overlay/${TOKEN}`)).json()).state.status, 'ok');

    const art = await fetch(`${base}/assets/emblem-gold.webp`);
    assert.equal(art.status, 200);
    assert.equal(art.headers.get('content-type'), 'image/webp');
    assert.equal((await fetch(`${base}/assets/..%2Foverlay.html`)).status, 404);
    assert.equal((await fetch(`${base}/assets/nope.webp`)).status, 404);

    const big = await push(base, { style: {}, state: { x: 'y'.repeat(70 * 1024) } });
    assert.equal(big.status, 413);
  } finally { server.close(); }
});

test('without the overlay files the box routes are off', async () => {
  const { server, base } = await start({ overlayDir: path.join(os.tmpdir(), 'no-such-overlay-dir') });
  try {
    assert.equal((await fetch(`${base}/health`).then((r) => r.json())).boxes, undefined);
    assert.equal((await push(base, { style: {}, state: {} })).status, 404);
    assert.equal((await fetch(`${base}/box/${TOKEN}`)).status, 404);
  } finally { server.close(); }
});

test('a box without news for 10 minutes is gone', () => {
  const { createBoxes } = require('../boxes');
  let t = 0;
  const b = createBoxes({ dir: overlayDir(), now: () => t });
  assert.deepEqual(b.push(TOKEN, KEY, { state: {} }), [200, { ok: true }]);
  let got = null;
  const ask = () => { got = null; b.handlePublic(`/api/overlay/${TOKEN}`, (s) => { got = s; }, (s) => { got = s; }); return got; };
  t = 9 * 60 * 1000; assert.equal(ask(), 200);
  t = 11 * 60 * 1000; assert.equal(ask(), 404);
});

test('the bare address shows a small page, not the server details', async () => {
  const { server, base } = await start();
  try {
    const r = await fetch(`${base}/`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/html/);
    const t = await r.text();
    assert.match(t, /Sigil/);
    assert.doesNotMatch(t, /verifyKeyId|version/);
    assert.equal((await (await fetch(`${base}/health`)).json()).ok, true);
  } finally { server.close(); }
});
