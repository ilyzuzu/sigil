'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { execFileSync } = require('child_process');
const { createServer, listenBoth, loadTls } = require('../index');

test('plain http and HTTPS on the same port with a certificate', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tls-'));
  const cert = path.join(dir, 'origin-cert.pem'), key = path.join(dir, 'origin-key.pem');
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  } catch { t.skip('openssl not available'); return; }
  assert.equal(loadTls({ tlsCert: path.join(dir, 'nope.pem'), tlsKey: key }), null);
  const tls = loadTls({ tlsCert: cert, tlsKey: key });
  assert.ok(tls);
  const server = listenBoth(createServer({ riotApiKey: 'RGAPI-x', accessCodes: ['c'] }, { log: () => {} }), tls);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const plain = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(plain.status, 200);
    const body = await new Promise((resolve, reject) => {
      https.get({ host: '127.0.0.1', port, path: '/health', rejectUnauthorized: false }, (res) => {
        let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, d }));
      }).on('error', reject);
    });
    assert.equal(body.status, 200);
    assert.match(body.d, /"ok":true/);
  } finally { server.close(); }
});

test('behind the Worker: the visitor address counts only with the shared secret', async () => {
  const server = createServer({ riotApiKey: 'RGAPI-x', accessCodes: ['c'], proxySecret: 'shh' }, { log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const wrong = (ip, secret) => fetch(`${base}/check`, { headers: { Authorization: 'Bearer nope', 'X-Sigil-Client-IP': ip, ...(secret ? { 'X-Sigil-Proxy': secret } : {}) } });
  try {
    for (let i = 0; i < 20; i++) await wrong('1.1.1.1', 'shh');
    assert.equal((await wrong('1.1.1.1', 'shh')).status, 429); // that visitor is blocked
    assert.equal((await wrong('2.2.2.2', 'shh')).status, 401); // another visitor isn't
    for (let i = 0; i < 20; i++) await wrong('3.3.3.3', 'fake');
    assert.equal((await wrong('4.4.4.4', 'fake')).status, 429); // without the secret the header is ignored
  } finally { server.close(); }
});

test('through the Tunnel: CF-Connecting-IP counts for loopback connections', async () => {
  const { isLoopback } = require('../index');
  assert.ok(isLoopback('127.0.0.1') && isLoopback('::1') && isLoopback('::ffff:127.0.0.1'));
  assert.ok(!isLoopback('135.181.246.173') && !isLoopback('::ffff:10.0.0.1'));
  const server = createServer({ riotApiKey: 'RGAPI-x', accessCodes: ['c'] }, { log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const wrong = (ip) => fetch(`${base}/check`, { headers: { Authorization: 'Bearer nope', 'CF-Connecting-IP': ip } });
  try {
    for (let i = 0; i < 20; i++) await wrong('5.5.5.5');
    assert.equal((await wrong('5.5.5.5')).status, 429);
    assert.equal((await wrong('6.6.6.6')).status, 401); // other tunnel visitors aren't blocked
  } finally { server.close(); }
});
