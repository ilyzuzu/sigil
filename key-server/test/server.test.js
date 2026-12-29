'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createServer, loadConfig, updateInfo, makeStamp, readStamp, signingKey, refusal } = require('../index');

// A made-up key for tests (seed = 32 bytes of 7); sigil-rs/src/tracker.rs has the same test vector.
const TEST_SEED = Buffer.alloc(32, 7);
const testKey = () => crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), TEST_SEED]), format: 'der', type: 'pkcs8' });
const TEST_PEM = testKey().export({ type: 'pkcs8', format: 'pem' });
const TEST_PUUID = 'Test_PUUID-abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_xyz12';
const TEST_STAMP = `${TEST_PUUID}.1766275200._3eI22JZagbKZARQTEVn7CGA0lpYw1p-2EqrU_iw34Fsy_g_K1Z8CH_jeCyB_2THR_V-2iDYXDjOwa7CImseAw`;

async function start(fetchImpl) {
  const calls = [];
  const fake = fetchImpl || (async (url, opts) => {
    calls.push({ url, key: opts.headers['X-Riot-Token'] });
    return new Response(JSON.stringify({ hello: 'riot' }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const server = createServer({ riotApiKey: 'RGAPI-secret', accessCodes: ['code-1', 'code-2'] }, { fetchImpl: fake, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (p, code) => fetch(base + p, { headers: code ? { Authorization: `Bearer ${code}` } : {} });
  return { server, get, calls };
}

test('forwards allowed calls with the key and never returns it', async () => {
  const { server, get, calls } = await start();
  try {
    const r = await get('/riot/euw1/lol/spectator/v5/active-games/by-summoner/abc', 'code-2');
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.equal(text, '{"hello":"riot"}');
    assert.ok(!text.includes('RGAPI'));
    assert.deepEqual(calls, [{ url: 'https://euw1.api.riotgames.com/lol/spectator/v5/active-games/by-summoner/abc', key: 'RGAPI-secret' }]);

    const ids = await get('/riot/europe/lol/match/v5/matches/by-puuid/abc/ids?start=0&count=10', 'code-1');
    assert.equal(ids.status, 200);
    assert.equal(calls[1].url, 'https://europe.api.riotgames.com/lol/match/v5/matches/by-puuid/abc/ids?start=0&count=10');
    const acc = await get('/riot/americas/riot/account/v1/accounts/by-riot-id/Faker%20Jr/KR1', 'code-1');
    assert.equal(acc.status, 200);
    for (const t of ['challenger', 'grandmaster', 'master']) {
      assert.equal((await get(`/riot/kr/lol/league/v4/${t}leagues/by-queue/RANKED_SOLO_5x5`, 'code-1')).status, 200);
    }
    assert.equal((await get('/riot/kr/lol/league/v4/masterleagues/by-queue/RANKED_TFT', 'code-1')).status, 403);
  } finally { server.close(); }
});

test('rejects missing/wrong codes, unknown hosts and other endpoints', async () => {
  const { server, get, calls } = await start();
  try {
    assert.equal((await get('/health')).status, 200);
    assert.equal((await get('/check')).status, 401);
    assert.equal((await get('/check', 'nope')).status, 401);
    assert.equal((await get('/check', 'code-1')).status, 200);
    const bad = await get('/riot/euw1/lol/summoner/v4/summoners/by-puuid/x', 'wrong');
    assert.equal(bad.status, 401);
    assert.equal(bad.headers.get('x-lam-proxy'), '1');
    assert.equal((await get('/riot/evil.example.com/lol/summoner/v4/summoners/by-puuid/x', 'code-1')).status, 404);
    assert.equal((await get('/riot/euw1/lol/champion-mastery/v4/champion-masteries/by-puuid/x', 'code-1')).status, 403);
    assert.equal((await get('/riot/euw1/lol/summoner/v4/summoners/by-puuid/x?api_key=1', 'code-1')).status, 403);
    assert.equal(calls.length, 0);
  } finally { server.close(); }
});

test('blocks an address after 20 wrong codes', async () => {
  const { server, get } = await start();
  try {
    for (let i = 0; i < 20; i++) await get('/check', 'guess' + i);
    assert.equal((await get('/check', 'code-1')).status, 429);
  } finally { server.close(); }
});

test('passes Riot errors and Retry-After through', async () => {
  const { server, get } = await start(async () => new Response('{"status":{"status_code":429}}', { status: 429, headers: { 'retry-after': '7' } }));
  try {
    const r = await get('/riot/kr/lol/league/v4/entries/by-puuid/x', 'code-1');
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('retry-after'), '7');
    assert.equal(r.headers.get('x-lam-proxy'), null);
  } finally { server.close(); }
});

test('config: env vars override config.json; SERVER_PORT works', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lamks-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ riotApiKey: 'RGAPI-file', accessCodes: ['a', 'b'], port: 3000 }));
  const { accounts, usersFile, tlsCert, tlsKey, proxySecret, overlayDir, boxUrl, ...rest } = loadConfig({}, dir);
  assert.equal(proxySecret, null);
  assert.equal(tlsCert, path.join(dir, 'origin-cert.pem'));
  assert.deepEqual(rest, { riotApiKey: 'RGAPI-file', accessCodes: ['a', 'b'], port: 3000, host: '0.0.0.0', updatesDir: path.join(dir, 'updates'), verifyKey: null, minRustVersion: null, warnings: [] });
  assert.equal(usersFile, path.join(dir, 'users.json'));
  assert.equal(accounts.freeSlots, 3);
  assert.equal(accounts.requireAccount, false);
  const c = loadConfig({ RIOT_API_KEY: 'RGAPI-env', ACCESS_CODES: 'x, y', SERVER_PORT: '25565' }, dir);
  assert.equal(c.riotApiKey, 'RGAPI-env');
  assert.deepEqual(c.accessCodes, ['x', 'y']);
  assert.equal(c.port, 25565);
  assert.throws(() => createServer({ riotApiKey: '', accessCodes: ['a'] }), /RIOT_API_KEY/);
});

test('Sigil folder: config.json and updates/ next to index.js, the old place still works with a warning', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-root-'));
  const sigil = path.join(root, 'Sigil');
  fs.mkdirSync(sigil);
  // index.js already moved into Sigil/, config.json and updates/ still in the root
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ riotApiKey: 'RGAPI-old-place', accessCodes: ['a'] }));
  fs.mkdirSync(path.join(root, 'updates'));
  let c = loadConfig({}, sigil, root);
  assert.equal(c.riotApiKey, 'RGAPI-old-place');
  assert.equal(c.updatesDir, path.join(root, 'updates'));
  assert.equal(c.warnings.length, 2);
  assert.match(c.warnings[0], /config\.json/);
  // after the move, the Sigil folder wins and there's nothing to warn about
  fs.writeFileSync(path.join(sigil, 'config.json'), JSON.stringify({ riotApiKey: 'RGAPI-sigil', accessCodes: ['a'] }));
  fs.mkdirSync(path.join(sigil, 'updates'));
  c = loadConfig({}, sigil, root);
  assert.equal(c.riotApiKey, 'RGAPI-sigil');
  assert.equal(c.updatesDir, path.join(sigil, 'updates'));
  assert.deepEqual(c.warnings, []);
  // started from inside the folder: no fallback
  assert.deepEqual(loadConfig({}, sigil, sigil).warnings, []);
});

test('update check: versions on offer and files that are listed but missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-upd-'));
  assert.deepEqual(updateInfo(dir), { app: null, rust: null, missing: [] });
  fs.writeFileSync(path.join(dir, 'latest.yml'), [
    'version: 0.6.0', 'files:', '  - url: Sigil-Setup-0.6.0.exe', '    sha512: abc', '    size: 10', 'path: Sigil-Setup-0.6.0.exe', 'sha512: abc', "releaseDate: '2026-12-20T18:00:00.000Z'", '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'sigil-rust.json'), JSON.stringify({ version: '0.6.0', file: 'Sigil-Rust-0.6.0-Windows.zip', notes: [] }));
  fs.writeFileSync(path.join(dir, 'Sigil-Setup-0.6.0.exe'), 'x');
  assert.deepEqual(updateInfo(dir), { app: '0.6.0', rust: '0.6.0', missing: ['Sigil-Portable-0.6.0.exe', 'Sigil-Rust-0.6.0-Windows.zip'] });
  fs.writeFileSync(path.join(dir, 'Sigil-Portable-0.6.0.exe'), 'x');
  fs.writeFileSync(path.join(dir, 'Sigil-Rust-0.6.0-Windows.zip'), 'x');
  assert.deepEqual(updateInfo(dir).missing, []);
});

test('serves update files from the updates folder, with byte ranges, and nothing else', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-'));
  const updates = path.join(dir, 'updates');
  fs.mkdirSync(updates);
  fs.writeFileSync(path.join(updates, 'latest.yml'), 'version: 0.4.7\n');
  fs.writeFileSync(path.join(updates, 'Sigil-Setup-0.4.7.exe'), '0123456789');
  fs.writeFileSync(path.join(dir, 'config.json'), '{"riotApiKey":"RGAPI-secret"}');
  const server = createServer({ riotApiKey: 'RGAPI-secret', accessCodes: ['c'], updatesDir: updates }, { fetchImpl: async () => { throw new Error('no'); }, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const health = await (await fetch(`${base}/health`)).json();
    assert.deepEqual(health.updates, { app: '0.4.7', rust: null });
    const yml = await fetch(`${base}/updates/latest.yml`);
    assert.equal(yml.status, 200);
    assert.equal(await yml.text(), 'version: 0.4.7\n');
    assert.match(yml.headers.get('content-type'), /yaml/);
    const exe = await fetch(`${base}/updates/Sigil-Setup-0.4.7.exe`);
    assert.equal(await exe.text(), '0123456789');
    const part = await fetch(`${base}/updates/Sigil-Setup-0.4.7.exe`, { headers: { Range: 'bytes=2-4' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), 'bytes 2-4/10');
    assert.equal(await part.text(), '234');
    const tail = await fetch(`${base}/updates/Sigil-Setup-0.4.7.exe`, { headers: { Range: 'bytes=-3' } });
    assert.equal(await tail.text(), '789');
    assert.equal((await fetch(`${base}/updates/Sigil-Setup-0.4.7.exe`, { headers: { Range: 'bytes=20-' } })).status, 416);
    assert.equal((await fetch(`${base}/updates/Sigil-Setup-0.4.7.exe`, { method: 'HEAD' })).headers.get('content-length'), '10');
    for (const p of ['/updates/..%2Fconfig.json', '/updates/../config.json', '/updates/.hidden', '/updates/nope.exe', '/updates/']) {
      const r = await fetch(base + p);
      assert.ok(r.status === 404 || r.status === 401, p);
      assert.ok(!(await r.text()).includes('RGAPI'));
    }
    assert.equal((await fetch(`${base}/riot/euw1/x`, { method: 'HEAD' })).status, 405);
  } finally { server.close(); }
});

// ---- Verify (stream tracker) ----
async function startVerify({ icon = 8, status = 200, throws = false, verifyKey = TEST_PEM, ...extra } = {}) {
  const calls = [];
  const logs = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, key: opts.headers['X-Riot-Token'] });
    if (throws) throw new Error('offline');
    return new Response(JSON.stringify({ puuid: 'x', profileIconId: icon, summonerLevel: 30 }), { status, headers: { 'content-type': 'application/json' } });
  };
  const server = createServer({ riotApiKey: 'RGAPI-secret', accessCodes: ['code-1'], verifyKey, ...extra }, { fetchImpl, log: (m) => logs.push(m) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (p, headers = {}) => fetch(base + p, { headers: { Authorization: 'Bearer code-1', ...headers } });
  return { server, get, calls, logs, base };
}

test('stamps: the same signature as the Rust test vector, and bound to one account', () => {
  const key = testKey();
  const pub = crypto.createPublicKey(key);
  assert.equal(pub.export({ format: 'jwk' }).x, '6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw');
  assert.equal(makeStamp(key, TEST_PUUID, 1766275200), TEST_STAMP); // Ed25519 signatures are always the same for the same input
  assert.equal(readStamp(pub, TEST_STAMP), TEST_PUUID);
  // another account, another time, a changed signature or another key: not valid
  assert.equal(readStamp(pub, `X${TEST_STAMP.slice(1)}`), null);
  assert.equal(readStamp(pub, TEST_STAMP.replace('.1766275200.', '.1766275201.')), null);
  assert.equal(readStamp(pub, `${TEST_STAMP.slice(0, -3)}AAA`), null);
  assert.equal(readStamp(crypto.generateKeyPairSync('ed25519').publicKey, TEST_STAMP), null);
  for (const s of ['', 'nope', `${TEST_PUUID}.1.`, null]) assert.equal(readStamp(pub, s), null);
  assert.equal(signingKey(null).key, null);
  assert.match(signingKey('not a key').problem, /can't be read/);
  assert.match(signingKey(crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' })).problem, /not an Ed25519/);
  assert.equal(signingKey(TEST_PEM).keyId, '6kpsY-KcUgq-');
});

test('Verify: signs a stamp only when Riot shows the Ancient Golem', async () => {
  const pub = crypto.createPublicKey(testKey());
  let v = await startVerify({ icon: 8 });
  try {
    const r = await v.get(`/verify?platform=euw1&puuid=${TEST_PUUID}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-sigil-verify'), '1');
    const body = await r.json();
    assert.equal(body.ok, true);
    assert.equal(body.iconId, 8);
    assert.equal(readStamp(pub, body.stamp), TEST_PUUID);
    assert.ok(!JSON.stringify(body).includes('RGAPI'));
    assert.deepEqual(v.calls, [{ url: `https://euw1.api.riotgames.com/lol/summoner/v4/summoners/by-puuid/${TEST_PUUID}`, key: 'RGAPI-secret' }]);
    const health = await (await fetch(`${v.base}/health`)).json();
    assert.equal(health.verify, true);
    assert.equal(health.verifyKeyId, '6kpsY-KcUgq-');
    assert.equal(health.minRustVersion, undefined);
  } finally { v.server.close(); }

  v = await startVerify({ icon: 29 });
  try {
    const r = await v.get(`/verify?platform=kr&puuid=${TEST_PUUID}`);
    assert.equal(r.headers.get('x-sigil-verify'), '1');
    assert.deepEqual(await r.json(), { ok: false, iconId: 29 });
    // needs the access code, and bad input never reaches Riot
    assert.equal((await fetch(`${v.base}/verify?platform=kr&puuid=${TEST_PUUID}`)).status, 401);
    assert.equal((await v.get(`/verify?platform=europe&puuid=${TEST_PUUID}`)).status, 400);
    assert.equal((await v.get('/verify?platform=euw1&puuid=short')).status, 400);
    assert.equal((await v.get(`/verify?platform=euw1&puuid=${TEST_PUUID}%2F..`)).status, 400);
    assert.equal(v.calls.length, 1);
  } finally { v.server.close(); }
});

test('Verify: Riot errors, a missing key, and 15 tries per 10 minutes', async () => {
  let v = await startVerify({ status: 404 });
  try {
    const r = await v.get(`/verify?platform=euw1&puuid=${TEST_PUUID}`);
    assert.equal(r.status, 404);
    assert.equal(r.headers.get('x-sigil-verify'), '1');
    assert.match((await r.json()).error, /can’t find this account/);
  } finally { v.server.close(); }
  v = await startVerify({ throws: true });
  try {
    const r = await v.get(`/verify?platform=euw1&puuid=${TEST_PUUID}`);
    assert.equal(r.status, 502);
    assert.equal(r.headers.get('x-sigil-verify'), '1');
  } finally { v.server.close(); }
  v = await startVerify({ verifyKey: null });
  try {
    const r = await v.get(`/verify?platform=euw1&puuid=${TEST_PUUID}`);
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('x-sigil-verify'), '1');
    assert.equal((await (await fetch(`${v.base}/health`)).json()).verify, false);
    assert.ok(v.logs.some((l) => /verify-key\.pem is missing/.test(l)));
    assert.equal(v.calls.length, 0);
  } finally { v.server.close(); }
  v = await startVerify({ icon: 1 });
  try {
    for (let i = 0; i < 15; i++) assert.equal((await v.get(`/verify?platform=euw1&puuid=${TEST_PUUID}`)).status, 200);
    const r = await v.get(`/verify?platform=euw1&puuid=${TEST_PUUID}`);
    assert.equal(r.status, 429);
    assert.match((await r.json()).error, /Too many Verify tries/);
    assert.equal(v.calls.length, 15);
    assert.equal((await v.get('/check')).status, 200, 'other calls are not limited by it');
  } finally { v.server.close(); }
});

test('minRustVersion: only new enough Sigil-Rust may use the server, and updates stay open', async () => {
  assert.equal(refusal('anything', null), null);
  assert.equal(refusal(undefined, ''), null);
  assert.equal(refusal('rust/0.6.2', '0.6.2'), null);
  assert.equal(refusal('rust/0.7.0', '0.6.2'), null);
  assert.equal(refusal('rust/1.0.0', '0.6.2'), null);
  assert.match(refusal('rust/0.6.1', '0.6.2'), /too old/);
  assert.match(refusal(undefined, '0.6.2'), /too old/);
  assert.match(refusal('electron/0.6.2', '0.6.2'), /Switch to Sigil-Rust/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-gate-'));
  fs.writeFileSync(path.join(dir, 'latest.yml'), 'version: 0.6.2\n');
  const v = await startVerify({ minRustVersion: '0.6.2', updatesDir: dir });
  try {
    const old = await v.get('/check');
    assert.equal(old.status, 426);
    assert.match((await old.json()).error, /too old/);
    assert.equal((await v.get('/check', { 'X-Sigil-App': 'rust/0.6.2' })).status, 200);
    const el = await v.get('/riot/euw1/lol/league/v4/entries/by-puuid/x', { 'X-Sigil-App': 'electron/0.6.2' });
    assert.equal(el.status, 426);
    assert.match((await el.json()).error, /Sigil-Rust/);
    assert.equal((await v.get(`/verify?platform=euw1&puuid=${TEST_PUUID}`, { 'X-Sigil-App': 'rust/0.6.1' })).status, 426);
    assert.equal((await v.get(`/verify?platform=euw1&puuid=${TEST_PUUID}`, { 'X-Sigil-App': 'rust/0.6.2' })).status, 200);
    assert.equal(v.calls.length, 1);
    assert.equal((await fetch(`${v.base}/updates/latest.yml`)).status, 200);
    assert.equal((await (await fetch(`${v.base}/health`)).json()).minRustVersion, '0.6.2');
    assert.equal((await fetch(`${v.base}/check`, { headers: { Authorization: 'Bearer wrong', 'X-Sigil-App': 'rust/0.6.2' } })).status, 401);
  } finally { v.server.close(); }
});

test('key files are never served from the updates folder', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-pem-'));
  fs.writeFileSync(path.join(dir, 'verify-key.pem'), TEST_PEM);
  fs.writeFileSync(path.join(dir, 'other.PEM'), TEST_PEM);
  const v = await startVerify({ updatesDir: dir });
  try {
    for (const name of ['verify-key.pem', 'other.PEM']) {
      const r = await fetch(`${v.base}/updates/${name}`);
      assert.equal(r.status, 404);
      assert.ok(!(await r.text()).includes('PRIVATE'));
    }
  } finally { v.server.close(); }
});

test('config: verify-key.pem next to index.js, VERIFY_KEY and minRustVersion', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-key-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ riotApiKey: 'RGAPI-x', accessCodes: ['a'], minRustVersion: '0.6.2' }));
  assert.equal(loadConfig({}, dir).verifyKey, null);
  fs.writeFileSync(path.join(dir, 'verify-key.pem'), TEST_PEM);
  const c = loadConfig({}, dir);
  assert.equal(c.verifyKey, TEST_PEM.trim());
  assert.equal(c.minRustVersion, '0.6.2');
  assert.deepEqual(c.warnings, []);
  assert.equal(signingKey(c.verifyKey).keyId, '6kpsY-KcUgq-');
  // an environment variable with the line breaks written as \n works too
  const env = loadConfig({ VERIFY_KEY: TEST_PEM.trim().replace(/\n/g, '\\n'), MIN_RUST_VERSION: '0.7.0' }, dir);
  assert.equal(env.verifyKey, TEST_PEM.trim());
  assert.equal(env.minRustVersion, '0.7.0');
});