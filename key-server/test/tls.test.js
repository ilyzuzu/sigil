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
