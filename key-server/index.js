#!/usr/bin/env node
'use strict';
// League Account Manager key server.
// Holds your Riot API key and forwards the app's Riot API calls, so the key
// never ships inside the app. Only the read-only endpoints the app uses are
// allowed, and every request needs one of your access codes.
// It can also host Sigil's app updates: files in the `updates` folder next to
// this file are served at /updates/<file> (no access code needed).
//
// It also does Sigil-Rust's Verify step for the stream tracker (/verify): it
// asks Riot which icon the account has on and, when it's the Ancient Golem,
// signs a stamp with the private key in verify-key.pem. Sigil-Rust has the
// matching public key built in and only turns tracking on with a valid stamp,
// so editing Sigil's files can't switch it on.
//
// Everything lives in one folder (on the panel: /home/container/Sigil, with the
// startup file set to Sigil/launch.js or Sigil/index.js). config.json,
// verify-key.pem and updates/ are read from the folder this file is in.
//
// Config (environment variables win over config.json next to this file):
//   RIOT_API_KEY      your Riot API key (RGAPI-...)
//   ACCESS_CODES      comma-separated access codes the app must send
//   PORT              port to listen on (SERVER_PORT is used on Pterodactyl hosts)
//   HOST              address to bind, default 0.0.0.0
//   UPDATES_DIR       folder with update files, default ./updates
//   VERIFY_KEY        the Ed25519 private key (PEM) that signs Verify stamps;
//                     by default it's read from verify-key.pem. Keep it secret.
//   MIN_RUST_VERSION  optional (config.json: minRustVersion). When set, only
//                     Sigil-Rust of this version or newer may use the server:
//                     older versions and the Electron app are asked to update
//                     or switch. Updates are always served.

const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createAccounts, accountConfig } = require('./accounts');
const { createBoxes } = require('./boxes');

const VERSION = '1.5.0';

// config.json or updates/ next to this file; if it isn't there but is still in
// the folder the server was started from (the old layout, before the Sigil
// folder), that one is used and a warning says to move it.
function locate(name, dir, cwd, warnings) {
  const here = path.join(dir, name);
  if (fs.existsSync(here) || !cwd || path.resolve(cwd) === path.resolve(dir)) return here;
  const there = path.join(cwd, name);
  if (!fs.existsSync(there)) return here;
  warnings.push(`${name} is in ${path.resolve(cwd)}, not next to index.js. Using it for now; move it into ${dir}.`);
  return there;
}

function loadConfig(env = process.env, dir = __dirname, cwd = null) {
  const warnings = [];
  let file = {};
  const p = locate('config.json', dir, cwd, warnings);
  if (fs.existsSync(p)) file = JSON.parse(fs.readFileSync(p, 'utf8'));
  const codes = env.ACCESS_CODES ?? file.accessCodes ?? [];
  const updatesSetting = env.UPDATES_DIR || file.updatesDir;
  let verifyKey = env.VERIFY_KEY || file.verifyKey || '';
  if (!verifyKey) {
    try { verifyKey = fs.readFileSync(locate('verify-key.pem', dir, cwd, warnings), 'utf8'); } catch { /* not uploaded yet */ }
  }
  return {
    riotApiKey: String(env.RIOT_API_KEY || file.riotApiKey || '').trim(),
    accessCodes: (Array.isArray(codes) ? codes : String(codes).split(',')).map((c) => String(c).trim()).filter(Boolean),
    port: Number(env.PORT || env.SERVER_PORT || file.port) || 8080,
    host: env.HOST || file.host || '0.0.0.0',
    updatesDir: updatesSetting ? path.resolve(dir, updatesSetting) : locate('updates', dir, cwd, warnings),
    verifyKey: String(verifyKey).replace(/\\n/g, '\n').trim() || null,
    minRustVersion: String(env.MIN_RUST_VERSION || file.minRustVersion || '').trim() || null,
    // Sigil accounts (sign-in, slots, paid slots): see accounts.js
    accounts: accountConfig(env, file),
    usersFile: path.resolve(dir, env.USERS_FILE || file.usersFile || 'users.json'),
    // Stream tracker boxes (boxes.js): Sigil's overlay page and artwork, and the
    // public address Sigil shows for box links (e.g. https://tracker.sigilapp.net).
    overlayDir: path.resolve(dir, env.OVERLAY_DIR || file.overlayDir || 'overlay'),
    boxUrl: String(env.BOX_URL || file.boxUrl || '').trim().replace(/\/+$/, '') || null,
    // HTTPS on the same port (e.g. a Cloudflare Origin Certificate, for SSL mode "Full (strict)").
    // Shared with the Cloudflare Worker in front of the server (api.sigilapp.net),
    // so the server can trust the visitor address it passes on.
    proxySecret: String(env.PROXY_SECRET || file.proxySecret || '').trim() || null,
    tlsCert: path.resolve(dir, env.TLS_CERT || file.tlsCert || 'origin-cert.pem'),
    tlsKey: path.resolve(dir, env.TLS_KEY || file.tlsKey || 'origin-key.pem'),
    warnings,
  };
}

// ---- Verify (stream tracker) ----
// A stamp is "<puuid>.<unix seconds>.<signature>": an Ed25519 signature of
// "sigil-verify-1:<puuid>:<unix seconds>", base64url. Sigil-Rust checks it
// with the public key it has built in (sigil-rs/src/tracker.rs).
const VERIFY_ICON = 8; // Ancient Golem: every account has it, and only its owner can put it on
const STAMP_PREFIX = 'sigil-verify-1';
const PUUID = /^[A-Za-z0-9_-]{40,100}$/;

function makeStamp(key, puuid, at) {
  const sig = crypto.sign(null, Buffer.from(`${STAMP_PREFIX}:${puuid}:${at}`, 'utf8'), key);
  return `${puuid}.${at}.${sig.toString('base64url')}`;
}

/** The PUUID a stamp was signed for, or null when the key didn't sign it. */
function readStamp(publicKey, stamp) {
  const m = /^([A-Za-z0-9_-]+)\.(\d+)\.([A-Za-z0-9_-]+)$/.exec(String(stamp || ''));
  if (!m) return null;
  const ok = crypto.verify(null, Buffer.from(`${STAMP_PREFIX}:${m[1]}:${m[2]}`, 'utf8'), publicKey, Buffer.from(m[3], 'base64url'));
  return ok ? m[1] : null;
}

/** The signing key from verify-key.pem, or null (with the reason) when it can't be used. */
function signingKey(pem) {
  if (!pem) return { key: null, problem: 'verify-key.pem is missing' };
  try {
    const key = crypto.createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') return { key: null, problem: 'verify-key.pem is not an Ed25519 private key' };
    return { key, keyId: crypto.createPublicKey(key).export({ format: 'jwk' }).x.slice(0, 12) };
  } catch (e) {
    return { key: null, problem: `verify-key.pem can't be read (${e.message})` };
  }
}

// ---- which apps may use the server (minRustVersion) ----
const parseVersion = (s) => { const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(s || '')); return m ? [+m[1], +m[2], +m[3]] : null; };
function atLeast(v, min) {
  for (let i = 0; i < 3; i++) if (v[i] !== min[i]) return v[i] > min[i];
  return true;
}
/** Why this app may not use the server, or null. header: X-Sigil-App, e.g. "rust/0.6.2". */
function refusal(header, minRustVersion) {
  const min = parseVersion(minRustVersion);
  if (!min) return null;
  const m = /^(rust|electron)\/(.+)$/.exec(String(header || '').trim());
  if (m && m[1] === 'rust' && parseVersion(m[2]) && atLeast(parseVersion(m[2]), min)) return null;
  if (m && m[1] === 'electron') return 'Sigil now lives on as Sigil-Rust. Click “Switch to Sigil-Rust” at the top of Sigil’s window to move over.';
  return 'This version of Sigil is too old. Update it to keep going (Settings → Check for updates).';
}

// What the update folder offers: the versions in latest.yml (installed and
// portable app) and sigil-rust.json (Rust app), and any file they point to
// that isn't uploaded (the apps would fail to download those).
function updateInfo(dir) {
  const info = { app: null, rust: null, missing: [] };
  const need = (name) => {
    const n = String(name || '').trim().replace(/^['"]|['"]$/g, '');
    if (n && !info.missing.includes(n) && !fs.existsSync(path.join(dir, n))) info.missing.push(n);
  };
  let yml = null;
  try { yml = fs.readFileSync(path.join(dir, 'latest.yml'), 'utf8'); } catch { /* no installer update */ }
  if (yml) {
    info.app = ((/^version:\s*['"]?([^'"\s]+)/m.exec(yml)) || [])[1] || null;
    need(((/^path:\s*(.+)$/m.exec(yml)) || [])[1]);
    for (const m of yml.matchAll(/^\s*-\s*url:\s*(.+)$/gm)) need(m[1]);
    if (info.app) need(`Sigil-Portable-${info.app}.exe`);
  }
  try {
    const rust = JSON.parse(fs.readFileSync(path.join(dir, 'sigil-rust.json'), 'utf8'));
    info.rust = typeof rust.version === 'string' ? rust.version : null;
    need(rust.file);
  } catch { /* no Rust update */ }
  return info;
}

const PLATFORMS = new Set(['na1', 'br1', 'la1', 'la2', 'euw1', 'eun1', 'tr1', 'ru', 'me1', 'kr', 'jp1', 'oc1', 'ph2', 'sg2', 'th2', 'tw2', 'vn2']);
const HOSTS = new Set(['americas', 'europe', 'asia', 'sea', ...PLATFORMS]);
const SEG = '[^/?#]+';
const PATHS = [
  new RegExp(`^/riot/account/v1/accounts/by-riot-id/${SEG}/${SEG}$`),
  new RegExp(`^/lol/summoner/v4/summoners/by-puuid/${SEG}$`),
  new RegExp(`^/lol/league/v4/entries/by-puuid/${SEG}$`),
  new RegExp(`^/lol/match/v5/matches/by-puuid/${SEG}/ids$`),
  new RegExp(`^/lol/match/v5/matches/${SEG}$`),
  new RegExp(`^/lol/spectator/v5/active-games/by-summoner/${SEG}$`),
  new RegExp('^/lol/league/v4/(challenger|grandmaster|master)leagues/by-queue/(RANKED_SOLO_5x5|RANKED_FLEX_SR)$'),
];
const QUERY_OK = /^(start=\d{1,4}&count=\d{1,3})?$/;

const sha = (s) => crypto.createHash('sha256').update(s).digest();
const HOME_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sigil</title>
<style>html,body{height:100%;margin:0}body{display:grid;place-items:center;background:#0e1014;color:#e8e9ee;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{text-align:center;padding:24px;max-width:420px}h1{font-size:28px;margin:0 0 8px;letter-spacing:.5px}p{color:#9aa0aa;margin:0}</style></head>
<body><main><h1>Sigil</h1><p>This address serves Sigil, the League of Legends account manager, and its stream tracker boxes. There's nothing to see here in a browser.</p></main></body></html>`;

function isLoopback(addr) {
  return /^(127\.|::1$|::ffff:127\.)/.test(String(addr || ''));
}

function codeOk(given, codes) {
  if (!given) return false;
  const g = sha(given);
  let ok = false;
  for (const c of codes) ok = crypto.timingSafeEqual(g, sha(c)) || ok;
  return ok;
}

function createServer(config, { fetchImpl = globalThis.fetch, log = console.log } = {}) {
  if (!config.riotApiKey) throw new Error('RIOT_API_KEY is not set (environment variable or config.json)');
  if (!config.accessCodes.length) throw new Error('ACCESS_CODES is not set (environment variable or config.json)');

  // Slow down guessing: 20 wrong codes from one address in 10 minutes = blocked for the rest of the window.
  const fails = new Map();
  const FAIL_WINDOW = 10 * 60_000;
  const tooManyFails = (ip) => { const f = fails.get(ip); return f && Date.now() - f.at < FAIL_WINDOW && f.n >= 20; };
  const addFail = (ip) => { const f = fails.get(ip); if (!f || Date.now() - f.at > FAIL_WINDOW) fails.set(ip, { n: 1, at: Date.now() }); else f.n++; };

  // Verify: each try is one Riot call, so one address gets 15 tries per 10 minutes.
  const signer = signingKey(config.verifyKey);
  if (!signer.key) log(`[warn] ${signer.problem}: Verify in Sigil-Rust won't work until it's fixed.`);
  const tries = new Map();
  const VERIFY_WINDOW = 10 * 60_000;
  const VERIFY_TRIES = 15;
  const verifyAllowed = (ip) => {
    const now = Date.now();
    if (tries.size > 5000) for (const [k, t] of tries) if (now - t.at > VERIFY_WINDOW) tries.delete(k);
    const t = tries.get(ip);
    if (!t || now - t.at > VERIFY_WINDOW) { tries.set(ip, { n: 1, at: now }); return true; }
    return ++t.n <= VERIFY_TRIES;
  };

  function send(res, status, body, extra = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-LAM-Proxy': '1', ...extra });
    res.end(JSON.stringify(body));
  }

  // Sigil accounts. Without a users file (tests) everything is kept in memory.
  const accountCfg = config.accounts || accountConfig({}, {});
  const accounts = createAccounts(accountCfg, { file: config.usersFile || null, fetchImpl, log, send });
  // Stream tracker boxes that Sigil sends here (see boxes.js).
  const boxes = createBoxes(config.overlayDir ? { dir: config.overlayDir } : {});
  const sendRaw = (res, status, type, body, cache) => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    res.end(body);
  };

  // { ok, iconId, stamp } when the account has the Ancient Golem on, { ok: false, iconId } when not.
  // Every answer carries X-Sigil-Verify, so the app can tell this server from one without /verify.
  async function verify(res, url, ip) {
    const reply = (status, body) => send(res, status, body, { 'X-Sigil-Verify': '1' });
    if (!signer.key) return reply(503, { error: 'Sigil’s server can’t verify accounts right now. Try again later.' });
    const platform = url.searchParams.get('platform') || '';
    const puuid = url.searchParams.get('puuid') || '';
    if (!PLATFORMS.has(platform)) return reply(400, { error: 'Unknown region' });
    if (!PUUID.test(puuid)) return reply(400, { error: 'That isn’t a Riot account id' });
    if (!verifyAllowed(ip)) return reply(429, { error: 'Too many Verify tries. Wait a few minutes, then try again.' });
    let summoner;
    try {
      const upstream = await fetchImpl(`https://${platform}.api.riotgames.com/lol/summoner/v4/summoners/by-puuid/${encodeURIComponent(puuid)}`, {
        headers: { 'X-Riot-Token': config.riotApiKey },
      });
      if (!upstream.ok) {
        if (upstream.status === 401 || upstream.status === 403) log(`[warn] Riot rejected the API key (HTTP ${upstream.status}). Check RIOT_API_KEY.`);
        const error = upstream.status === 404 ? 'Riot can’t find this account in its region'
          : upstream.status === 429 ? 'Riot is busy right now. Try again in a minute.'
          : 'Riot didn’t answer properly. Try again in a minute.';
        return reply(upstream.status === 404 ? 404 : 502, { error });
      }
      summoner = await upstream.json();
    } catch (e) {
      log(`[error] verify: ${e.message}`);
      return reply(502, { error: 'Sigil’s server couldn’t reach Riot. Try again in a minute.' });
    }
    const iconId = Number.isInteger(summoner?.profileIconId) ? summoner.profileIconId : null;
    if (iconId !== VERIFY_ICON) return reply(200, { ok: false, iconId });
    log(`[verify] an account on ${platform} was verified`);
    return reply(200, { ok: true, iconId, stamp: makeStamp(signer.key, puuid, Math.floor(Date.now() / 1000)) });
  }

  return http.createServer(async (req, res) => {
    // Behind the Cloudflare Worker every request comes from Cloudflare, so the
    // rate limits use the visitor address the Worker passes on, but only when
    // it also sends the shared secret (anyone could send the address header).
    // Through the Cloudflare Tunnel every request comes from cloudflared on this
    // same machine (loopback), which passes the visitor in CF-Connecting-IP;
    // nobody outside can connect from loopback, so that header is trusted there.
    let ip = req.socket.remoteAddress;
    const fwd = String(req.headers['x-sigil-client-ip'] || '');
    const cfIp = String(req.headers['cf-connecting-ip'] || '');
    if (config.proxySecret && fwd && codeOk(String(req.headers['x-sigil-proxy'] || ''), [config.proxySecret])) ip = fwd.slice(0, 64);
    else if (cfIp && isLoopback(ip)) ip = cfIp.slice(0, 64);
    try {
      const url = new URL(req.url, 'http://x');
      const postOk = req.method === 'POST' && /^\/(auth|billing|box-push)\//.test(url.pathname);
      if (req.method !== 'GET' && !postOk && !(req.method === 'HEAD' && url.pathname.startsWith('/updates/'))) return send(res, 405, { error: 'Only GET is allowed' });
      // Someone typing the address in a browser gets a small page, not the server's details.
      if (url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'max-age=300', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
        return res.end(HOME_PAGE);
      }
      if (url.pathname === '/health') {
        const u = config.updatesDir ? updateInfo(config.updatesDir) : null;
        return send(res, 200, {
          ok: true, service: 'league-account-manager key server', version: VERSION,
          verify: !!signer.key, ...(signer.key ? { verifyKeyId: signer.keyId } : {}),
          ...(config.minRustVersion ? { minRustVersion: config.minRustVersion } : {}),
          accounts: { required: accountCfg.requireAccount, freeSlots: accountCfg.freeSlots, discord: accounts.discordOn, billing: accounts.billingOn },
          ...(boxes.available() ? { boxes: { url: config.boxUrl || null } } : {}),
          ...(u ? { updates: { app: u.app, rust: u.rust } } : {}),
        });
      }
      if (url.pathname.startsWith('/updates/')) return serveUpdate(req, res, url.pathname.slice('/updates/'.length), config.updatesDir, send);
      if (req.method === 'GET' && accounts.handlePublic(req, res, url)) return;
      if ((req.method === 'GET' || req.method === 'HEAD') && boxes.handlePublic(url.pathname, (st, b) => send(res, st, b), (...a) => sendRaw(res, ...a))) return;

      if (tooManyFails(ip)) return send(res, 429, { error: 'Too many wrong access codes, try again later' });
      const code = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!codeOk(code, config.accessCodes)) { addFail(ip); return send(res, 401, { error: 'Wrong or missing access code' }); }

      const refused = refusal(req.headers['x-sigil-app'], config.minRustVersion);
      if (refused) return send(res, 426, { error: refused });

      if (url.pathname === '/check') return send(res, 200, { ok: true, version: VERSION });
      if (/^\/(auth|billing)\//.test(url.pathname)) {
        let body = {};
        if (req.method === 'POST') {
          try { body = await readJson(req); } catch (e) { return send(res, 400, { error: e.message }); }
        }
        if (await accounts.handle(req, res, url, body, ip)) return;
        return send(res, 404, { error: 'Not found' });
      }
      const bp = url.pathname.match(/^\/box-push\/([^/]+)$/);
      if (bp) {
        if (req.method !== 'POST') return send(res, 405, { error: 'Use POST' });
        if (!boxes.available()) return send(res, 404, { error: 'This server has no tracker boxes' });
        let body;
        try { body = await readJson(req, boxes.MAX_BODY); } catch (e) { return send(res, 413, { error: e.message }); }
        const [st, out] = boxes.push(bp[1], String(req.headers['x-sigil-box-key'] || ''), body);
        return send(res, st, out);
      }
      // With requireAccount on, Riot data and Verify need a signed-in Sigil account.
      if (accountCfg.requireAccount && !accounts.sessionUser(req)) return send(res, 401, { error: 'Sign in to Sigil to load stats', signedOut: true });
      if (url.pathname === '/verify') return await verify(res, url, ip);

      const m = url.pathname.match(/^\/riot\/([a-z0-9]+)(\/.*)$/);
      if (!m || !HOSTS.has(m[1])) return send(res, 404, { error: 'Unknown region' });
      const riotPath = m[2];
      const query = url.search.replace(/^\?/, '');
      if (!PATHS.some((re) => re.test(riotPath)) || !QUERY_OK.test(query)) return send(res, 403, { error: 'That Riot endpoint is not allowed' });

      const upstream = await fetchImpl(`https://${m[1]}.api.riotgames.com${riotPath}${query ? '?' + query : ''}`, {
        headers: { 'X-Riot-Token': config.riotApiKey },
      });
      const body = Buffer.from(await upstream.arrayBuffer());
      const headers = { 'Content-Type': upstream.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store' };
      const ra = upstream.headers.get('retry-after');
      if (ra) headers['Retry-After'] = ra;
      if (upstream.status === 401 || upstream.status === 403) log(`[warn] Riot rejected the API key (HTTP ${upstream.status}). Check RIOT_API_KEY.`);
      res.writeHead(upstream.status, headers);
      res.end(body);
    } catch (e) {
      log(`[error] ${e.message}`);
      if (!res.headersSent) send(res, 502, { error: 'Could not reach the Riot API' });
    }
  });
}

/** A small JSON request body (sign-in forms, slot purchases). */
function readJson(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        // answer first, then drop the rest (a much bigger body is cut off)
        reject(new Error('Request too large'));
        if (size > limit * 16) req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!size) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {});
      } catch { reject(new Error('Body must be JSON')); }
    });
    req.on('error', reject);
  });
}

/**
 * Serves plain http and, when a certificate is given, HTTPS on the same port:
 * a TLS handshake starts with byte 0x16, anything else is plain http. So the
 * old http://<ip>:<port> keeps working for Sigil versions people already have,
 * while Cloudflare (SSL mode "Full (strict)") talks HTTPS to it.
 */
function listenBoth(server, tls) {
  if (!tls) return server;
  const secure = https.createServer(tls);
  for (const fn of server.listeners('request')) secure.on('request', fn);
  const front = net.createServer((socket) => {
    socket.once('data', (first) => {
      socket.pause();
      socket.unshift(first);
      (first[0] === 0x16 ? secure : server).emit('connection', socket);
      process.nextTick(() => socket.resume());
    });
    socket.on('error', () => socket.destroy());
  });
  front.close = ((close) => (cb) => { server.close(); secure.close(); return close(cb); })(front.close.bind(front));
  return front;
}

/** { cert, key } when both certificate files are there, else null. */
function loadTls(config, log = console.log) {
  if (!config.tlsCert || !config.tlsKey || !fs.existsSync(config.tlsCert) || !fs.existsSync(config.tlsKey)) return null;
  try {
    const tls = { cert: fs.readFileSync(config.tlsCert), key: fs.readFileSync(config.tlsKey) };
    require('tls').createSecureContext(tls); // fails early on a bad pair
    return tls;
  } catch (e) {
    log(`[warn] origin-cert.pem / origin-key.pem can't be used (${e.message}); serving plain http only.`);
    return null;
  }
}

// ---- app updates ----
// Only plain file names straight inside the updates folder: no subfolders, no
// dot files, so nothing else on the server can be read. Key files (.pem) are
// never served, even if one ends up in that folder by mistake.
const UPDATE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const UPDATE_TYPES = { '.yml': 'text/yaml; charset=utf-8', '.json': 'application/json; charset=utf-8' };

function serveUpdate(req, res, rawName, dir, send) {
  let name;
  try { name = decodeURIComponent(rawName); } catch { name = ''; }
  if (!dir || !UPDATE_NAME.test(name) || /\.pem$/i.test(name)) return send(res, 404, { error: 'Not found' });
  const file = path.join(dir, name);
  let stat;
  try { stat = fs.statSync(file); } catch { stat = null; }
  if (!stat || !stat.isFile()) return send(res, 404, { error: 'Not found' });

  const ext = path.extname(name).toLowerCase();
  const headers = {
    'Content-Type': UPDATE_TYPES[ext] || 'application/octet-stream',
    // the version files must never be cached, the big files may be
    'Cache-Control': UPDATE_TYPES[ext] ? 'no-cache' : 'public, max-age=3600',
    'Accept-Ranges': 'bytes',
    'Last-Modified': stat.mtime.toUTCString(),
  };
  if (!UPDATE_TYPES[ext]) headers['Content-Disposition'] = `attachment; filename="${name}"`;

  // One byte range (lets the updater resume and download only what changed).
  let start = 0, end = stat.size - 1, status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(Number(m[2]), stat.size - 1); }
    else { start = Math.max(0, stat.size - Number(m[2])); }
    if (start > end || start >= stat.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      return res.end();
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
  }
  headers['Content-Length'] = stat.size ? end - start + 1 : 0;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || !stat.size) return res.end();
  fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
}

if (require.main === module) {
  let config;
  try { config = loadConfig(process.env, __dirname, process.cwd()); } catch (e) { console.error(`config.json: ${e.message}`); process.exit(1); }
  for (const w of config.warnings) console.log(`[warn] ${w}`);
  let server;
  try { server = createServer(config); } catch (e) { console.error(e.message); process.exit(1); }
  const tls = loadTls(config);
  server = listenBoth(server, tls);
  server.listen(config.port, config.host, () => {
    if (tls) console.log('HTTPS is on (origin-cert.pem), on the same port as plain http.');
    console.log(`League Account Manager key server v${VERSION} listening on ${config.host}:${config.port}`);
    console.log(`${config.accessCodes.length} access code(s) loaded. Put http://<this server's address>:${config.port} in the app's Settings.`);
    const signer = signingKey(config.verifyKey);
    if (signer.key) console.log(`Verify is on (key ${signer.keyId}).`);
    const a = config.accounts;
    console.log(`Sigil accounts: ${a.freeSlots} free slot(s), sign-in ${a.requireAccount ? 'required' : 'optional'}, Discord ${a.discordClientId && a.discordClientSecret ? 'on' : 'off'}, paid slots ${a.stripeSecretKey && a.publicUrl && a.slotPacks.length ? `on (${a.slotPacks.length} pack(s))` : 'off'}.`);
    if (a.requireAccount && !tls) console.log('[warn] No origin-cert.pem/origin-key.pem: sign-in sessions travel over plain http. Add a Cloudflare Origin Certificate (see README) before release.');
    if (config.minRustVersion) console.log(`Only Sigil-Rust ${config.minRustVersion} or newer may use the server (minRustVersion).`);
    if (config.updatesDir && fs.existsSync(path.join(config.updatesDir, 'verify-key.pem'))) {
      console.log(`[warn] verify-key.pem is in the updates folder. Move it next to index.js (it's never served, but it doesn't belong there).`);
    }
    if (!fs.existsSync(config.updatesDir)) {
      console.log(`No updates folder yet (${config.updatesDir}); create it to host app updates.`);
      return;
    }
    const u = updateInfo(config.updatesDir);
    console.log(`Serving app updates from ${config.updatesDir}: Sigil ${u.app || '(no latest.yml)'}, Sigil Rust ${u.rust || '(no sigil-rust.json)'}`);
    for (const f of u.missing) console.log(`[warn] ${f} is listed for download but isn't in the updates folder. Upload it, or the apps can't update.`);
  });
}

module.exports = {
  isLoopback, listenBoth, loadTls, createServer, loadConfig, codeOk, updateInfo, makeStamp, readStamp, signingKey, refusal, VERIFY_ICON };
