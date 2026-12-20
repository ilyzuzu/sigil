'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lam-web-'));
process.env.LAM_DATA_DIR = dir;
process.env.LAM_PORT = '47991';
const { Vault } = require('../src/vault');
const { server } = require('../src/server');

const base = 'http://127.0.0.1:47991';
let cookie = '';
async function req(p, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(base + p, { method, headers: { 'X-LAM': '1', 'Content-Type': 'application/json', Cookie: cookie, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const sc = res.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  return { status: res.status, json: await res.json().catch(() => null), res };
}

test.before(() => new Promise((r) => server.listen(47991, '127.0.0.1', r)));
test.after(() => server.close());

test('vault: encrypt/decrypt roundtrip, wrong password rejected, tamper detected', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lam-vault-'));
  const v = new Vault(d);
  assert.throws(() => v.create('short'), /8 characters/);
  v.create('correct horse');
  const blob = v.encryptString('hunter2');
  assert.ok(!blob.toString().includes('hunter2'));
  const v2 = new Vault(d);
  assert.throws(() => v2.unlock('wrong password'), /Wrong/);
  v2.unlock('correct horse');
  assert.equal(v2.decryptString(blob), 'hunter2');
  blob[blob.length - 1] ^= 1;
  assert.throws(() => v2.decryptString(blob));
});

test('server: rejects foreign hosts and requests without the CSRF header', async () => {
  const http = require('http');
  const status = await new Promise((resolve) => http.get({ host: '127.0.0.1', port: 47991, path: '/auth/status', headers: { Host: 'evil.example:47991' } }, (res) => resolve(res.statusCode)));
  assert.equal(status, 403);
  const r = await fetch(base + '/auth/create', { method: 'POST', body: '{"password":"xxxxxxxxx"}' });
  assert.equal(r.status, 403);
});

test('server: full flow — create vault, use api, lock, unlock', async () => {
  assert.deepEqual((await req('/auth/status')).json, { initialized: false, unlocked: false });
  assert.equal((await req('/api/accounts:list', { method: 'POST', body: [] })).status, 401);

  assert.equal((await req('/auth/create', { method: 'POST', body: { password: 'master-pass-1' } })).json.ok, true);
  assert.ok(cookie.startsWith('lam_session='));

  const saved = (await req('/api/accounts:save', { method: 'POST', body: [{ gameName: 'Me', tagLine: 'EUW', platform: 'euw1', username: 'u', password: 'secret-pw' }] })).json;
  assert.equal(saved.ok, true);
  assert.equal(saved.data.hasPassword, true);
  const raw = fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8');
  assert.ok(!raw.includes('secret-pw'));

  const list = (await req('/api/accounts:list', { method: 'POST', body: [] })).json.data;
  assert.equal(list.length, 1);
  assert.equal(list[0].password, undefined);
  const copy = (await req('/api/accounts:copy', { method: 'POST', body: [saved.data.id, 'password'] })).json.data;
  assert.equal(copy.value, 'secret-pw');

  // upload background
  const up = await fetch(base + '/upload-bg', { method: 'POST', headers: { 'X-LAM': '1', Cookie: cookie, 'X-Filename': 'bg.png', 'Content-Type': 'application/octet-stream' }, body: Buffer.from('png-bytes') });
  const file = (await up.json()).data.background.file;
  const bg = await fetch(base + '/bg/' + file, { headers: { Cookie: cookie } });
  assert.equal(bg.status, 200);
  assert.equal(await bg.text(), 'png-bytes');
  assert.equal(bg.headers.get('content-type'), 'image/png');

  // video background: served with byte ranges so it can seek and loop
  const upv = await fetch(base + '/upload-bg', { method: 'POST', headers: { 'X-LAM': '1', Cookie: cookie, 'X-Filename': 'clip.mp4', 'Content-Type': 'application/octet-stream' }, body: Buffer.from('0123456789') });
  const vfile = (await upv.json()).data.background.file;
  assert.match(vfile, /\.mp4$/);
  const part = await fetch(base + '/bg/' + vfile, { headers: { Cookie: cookie, Range: 'bytes=2-5' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-type'), 'video/mp4');
  assert.equal(part.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(await part.text(), '2345');

  // static files: index gets the web adapter injected; traversal blocked
  const html = await (await fetch(base + '/', { headers: { Cookie: cookie } })).text();
  assert.match(html, /web-api\.js/);
  assert.equal((await fetch(base + '/..%2Fstore.js')).status, 400);

  await req('/auth/lock', { method: 'POST', body: {} });
  assert.equal((await req('/api/accounts:list', { method: 'POST', body: [] })).status, 401);
  assert.equal((await req('/auth/unlock', { method: 'POST', body: { password: 'nope-nope' } })).json.ok, false);
  assert.equal((await req('/auth/unlock', { method: 'POST', body: { password: 'master-pass-1' } })).json.ok, true);
  const again = (await req('/api/accounts:copy', { method: 'POST', body: [saved.data.id, 'password'] })).json.data;
  assert.equal(again.value, 'secret-pw');
});
