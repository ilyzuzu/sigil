'use strict';
// Cloudflare Tunnel for Sigil's key server: makes https://api.sigilapp.net reach
// this server without an open port or plain http on the way. Started from
// launch.js with `require('./tunnel')`. It needs the tunnel's token in
// config.json as "tunnelToken" (or the env var TUNNEL_TOKEN); without one it
// does nothing.
//
// The first start downloads cloudflared (Cloudflare's official build, from
// github.com/cloudflare/cloudflared) into bin/ next to this file. If cloudflared
// stops, it is started again after a short wait. The key server itself keeps
// running either way.

const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawn } = require('child_process');

const DIR = __dirname;
const BIN = path.join(DIR, 'bin', 'cloudflared');
const ARCH = { x64: 'amd64', arm64: 'arm64', arm: 'arm' }[process.arch] || 'amd64';
const URL = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${ARCH}`;
const log = (m) => console.log(`[tunnel] ${m}`);

function token() {
  if (process.env.TUNNEL_TOKEN) return process.env.TUNNEL_TOKEN.trim();
  try { return String(JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8')).tunnelToken || '').trim(); } catch { return ''; }
}

function download(url, dest, hops = 0) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'sigil-key-server' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hops < 5) {
        res.resume();
        return resolve(download(new globalThis.URL(res.headers.location, url).toString(), dest, hops + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      const tmp = `${dest}.part`;
      const out = fs.createWriteStream(tmp, { mode: 0o755 });
      res.pipe(out);
      out.on('finish', () => out.close(() => { fs.renameSync(tmp, dest); fs.chmodSync(dest, 0o755); resolve(); }));
      out.on('error', reject);
    }).on('error', reject);
  });
}

async function start() {
  const t = token();
  if (!t) { log('no tunnelToken in config.json, so the tunnel is off.'); return; }
  if (!fs.existsSync(BIN)) {
    fs.mkdirSync(path.dirname(BIN), { recursive: true });
    log(`downloading cloudflared (${ARCH}) from GitHub...`);
    try { await download(URL, BIN); } catch (e) { log(`couldn't download cloudflared (${e.message}). Upload it as bin/cloudflared, then restart.`); return; }
  }
  let delay = 5_000;
  const run = () => {
    const child = spawn(BIN, ['tunnel', '--no-autoupdate', 'run'], { env: { ...process.env, TUNNEL_TOKEN: t }, stdio: ['ignore', 'pipe', 'pipe'] });
    const started = Date.now();
    const relay = (buf) => {
      for (const line of String(buf).split('\n')) {
        // cloudflared is chatty; keep the lines that matter
        if (/Registered tunnel connection|ERR|error|failed|Unauthorized/i.test(line)) log(line.replace(/^\S+\s+/, '').trim());
      }
    };
    child.stdout.on('data', relay);
    child.stderr.on('data', relay);
    child.on('error', (e) => log(`couldn't start cloudflared (${e.message})`));
    child.on('exit', (code) => {
      if (Date.now() - started > 60_000) delay = 5_000; else delay = Math.min(delay * 2, 300_000);
      log(`cloudflared stopped (code ${code}); starting it again in ${Math.round(delay / 1000)} s`);
      setTimeout(run, delay);
    });
    process.on('exit', () => { try { child.kill(); } catch {} });
  };
  log('starting the Cloudflare Tunnel');
  run();
}

start().catch((e) => log(e.message));
