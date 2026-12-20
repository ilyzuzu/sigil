#!/usr/bin/env node
'use strict';
// Browser version: a small web server that only listens on this computer
// (127.0.0.1) and serves the same UI as the desktop app. Secrets are
// encrypted with a master password instead of the OS keychain.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Store, MAX_BG_VIDEO_MB } = require('./store');
const { rangeReply } = require('./media');
const { Vault } = require('./vault');
const { createHandlers } = require('./backend');
const { Emblems } = require('./emblems');
const { ProDirectory } = require('./pros');

const PORT = Number(process.env.LAM_PORT) || 4777;
const HOST = '127.0.0.1';
const AUTOLOCK_MS = (Number(process.env.LAM_AUTOLOCK_MIN) || 30) * 60_000;
const MAX_JSON = 1024 * 1024;
const MAX_UPLOAD = MAX_BG_VIDEO_MB * 1024 * 1024; // videos are the largest backgrounds
const MAX_EMBLEM_ZIP = 150 * 1024 * 1024;

function defaultDataDir() {
  const home = os.homedir();
  const base = process.platform === 'win32' ? (process.env.APPDATA || path.join(home, 'AppData', 'Roaming'))
    : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
    : (process.env.XDG_CONFIG_HOME || path.join(home, '.config'));
  return path.join(base, 'league-account-manager-web');
}

const DATA_DIR = process.env.LAM_DATA_DIR || defaultDataDir();
const vault = new Vault(DATA_DIR);
const store = new Store({ dir: DATA_DIR, safeStorage: vault });
const emblems = new Emblems(DATA_DIR);
const pros = new ProDirectory({ dir: DATA_DIR });
const handlers = createHandlers(store, emblems, { pros });
const sessions = new Set();
let lastActivity = Date.now();

const RENDERER_DIR = path.join(__dirname, 'renderer');
const WEB_DIR = path.join(__dirname, 'web');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.json': 'application/json', '.woff2': 'font/woff2' };
const CSP = "default-src 'self'; img-src 'self' https://ddragon.leagueoflegends.com https://raw.communitydragon.org data: blob:; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; media-src 'self'";

function lockAll() {
  vault.lock();
  sessions.clear();
}
setInterval(() => { if (vault.isUnlocked() && Date.now() - lastActivity > AUTOLOCK_MS) lockAll(); }, 30_000).unref();

// ---- helpers ----
function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  res.writeHead(status, {
    'Content-Type': isBuf ? 'application/octet-stream' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    ...headers,
  });
  res.end(isBuf || typeof body === 'string' ? body : JSON.stringify(body));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Upload too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Streams a request body to `file`, failing past `limit` bytes.
function saveBody(req, file, limit) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(file);
    let size = 0;
    const fail = (e) => { out.destroy(); reject(e); };
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { fail(Object.assign(new Error('Upload too large'), { status: 413 })); req.destroy(); }
    });
    req.on('error', fail);
    out.on('error', fail);
    out.on('finish', resolve);
    req.pipe(out);
  });
}

function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((p) => p[0]));
}
const hasSession = (req) => sessions.has(cookies(req).lam_session);

function newSession(res) {
  const id = crypto.randomBytes(32).toString('hex');
  sessions.add(id);
  return `lam_session=${id}; HttpOnly; SameSite=Strict; Path=/`;
}

// Blocks DNS-rebinding (Host must be this machine) and cross-site requests
// (state-changing calls need a custom header, which other sites can't send).
function hostOk(req) {
  return [`127.0.0.1:${PORT}`, `localhost:${PORT}`].includes(req.headers.host);
}
const csrfOk = (req) => req.headers['x-lam'] === '1';

async function serveStatic(req, res, urlPath) {
  let rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath.slice(1));
  if (rel.includes('..') || rel.includes('\0')) return send(res, 400, { error: 'Bad path' });
  let file = path.join(WEB_DIR, rel);
  if (!fs.existsSync(file)) file = path.join(RENDERER_DIR, rel);
  if (!file.startsWith(WEB_DIR) && !file.startsWith(RENDERER_DIR)) return send(res, 400, { error: 'Bad path' });
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, { error: 'Not found' });
  let body = fs.readFileSync(file);
  if (rel === 'index.html') {
    // Load the browser adapter before the shared UI script.
    body = Buffer.from(body.toString().replace('<script src="renderer.js"></script>', '<script src="web-api.js"></script>\n  <script src="renderer.js"></script>'));
  }
  send(res, 200, body, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Content-Security-Policy': CSP });
}

// ---- routes ----
async function route(req, res) {
  if (!hostOk(req)) return send(res, 403, { error: 'Forbidden host' });
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  if (req.method === 'GET' && p === '/auth/status') {
    return send(res, 200, { initialized: vault.isInitialized(), unlocked: vault.isUnlocked() && hasSession(req) });
  }

  if (req.method === 'POST' && p.startsWith('/auth/')) {
    if (!csrfOk(req)) return send(res, 403, { error: 'Missing header' });
    const body = JSON.parse((await readBody(req, MAX_JSON)).toString() || '{}');
    try {
      if (p === '/auth/create') vault.create(body.password);
      else if (p === '/auth/unlock') vault.unlock(body.password);
      else if (p === '/auth/lock') { lockAll(); return send(res, 200, { ok: true }, { 'Set-Cookie': 'lam_session=; Max-Age=0; Path=/' }); }
      else return send(res, 404, { error: 'Not found' });
    } catch (e) {
      await new Promise((r) => setTimeout(r, 600)); // slow down guessing
      return send(res, 400, { ok: false, error: e.message });
    }
    lastActivity = Date.now();
    return send(res, 200, { ok: true }, { 'Set-Cookie': newSession(res) });
  }

  const authed = vault.isUnlocked() && hasSession(req);

  // Rank emblems aren't secret, so they don't need the vault unlocked.
  const em = req.method === 'GET' && p.match(/^\/emblems\/([a-z]+)\.png$/);
  if (em) {
    const file = emblems.file(em[1]);
    if (!file) return send(res, 404, { error: 'Not found' });
    return send(res, 200, fs.readFileSync(file), { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
  }

  if (req.method === 'GET' && p.startsWith('/bg/')) {
    if (!authed) return send(res, 401, { error: 'Locked' });
    const file = store.backgroundPath(decodeURIComponent(p.slice(4)));
    if (!file) return send(res, 404, { error: 'Not found' });
    const r = rangeReply(file, req.headers.range);
    res.writeHead(r.status, { ...r.headers, 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    if (r.end < r.start) return res.end();
    return fs.createReadStream(file, { start: r.start, end: r.end }).pipe(res);
  }

  if (req.method === 'POST' && (p.startsWith('/api/') || p === '/upload-bg' || p === '/upload-emblems')) {
    if (!csrfOk(req)) return send(res, 403, { error: 'Missing header' });
    if (!authed) return send(res, 401, { ok: false, error: 'Locked', status: 401 });
    lastActivity = Date.now();
    try {
      if (p === '/upload-emblems') {
        return send(res, 200, { ok: true, data: emblems.installZip(await readBody(req, MAX_EMBLEM_ZIP), String(req.headers['x-filename'] || 'upload')) });
      }
      if (p === '/upload-bg') {
        const name = String(req.headers['x-filename'] || 'image');
        const ext = path.extname(name).toLowerCase();
        const tmp = path.join(os.tmpdir(), `lam-upload-${crypto.randomUUID()}${ext}`);
        try {
          await saveBody(req, tmp, MAX_UPLOAD); // streamed: videos can be large
          return send(res, 200, { ok: true, data: store.setBackgroundFrom(tmp) });
        }
        finally { fs.rmSync(tmp, { force: true }); }
      }
      const channel = p.slice(5);
      const args = JSON.parse((await readBody(req, MAX_JSON)).toString() || '[]');
      if (!Array.isArray(args)) throw new Error('Bad request');
      let data;
      if (channel === 'accounts:copy') {
        const [id, field] = args;
        const a = store.find(id);
        data = { value: field === 'password' ? store.getPassword(id) : a.username || '', clearsInMs: field === 'password' ? 20_000 : null };
      } else if (channel === 'appearance:export') {
        data = store.exportTheme();
      } else if (channel === 'appearance:import') {
        data = store.importTheme(args[0]);
      } else if (handlers[channel]) {
        data = await handlers[channel](...args);
      } else {
        return send(res, 404, { ok: false, error: 'Unknown action' });
      }
      return send(res, 200, { ok: true, data: data === undefined ? null : data });
    } catch (e) {
      return send(res, e.status === 413 ? 413 : 200, { ok: false, error: e.message, status: e.status });
    }
  }

  if (req.method === 'GET') return serveStatic(req, res, p);
  send(res, 405, { error: 'Method not allowed' });
}

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* ignore */ }
}

const server = http.createServer((req, res) => {
  route(req, res).catch((e) => { if (!res.headersSent) send(res, 500, { ok: false, error: e.message }); });
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    const url = `http://localhost:${PORT}`;
    console.log(`Sigil (browser version) running at ${url}`);
    console.log(`Data folder: ${DATA_DIR}`);
    console.log('Only this computer can reach it. Press Ctrl+C to stop.');
    if (!process.env.LAM_NO_OPEN) openBrowser(url);
    emblems.ensure();
  });
}

module.exports = { server, vault, store, emblems };
