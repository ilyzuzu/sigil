'use strict';
// Serves the stream tracker's overlay to OBS on this PC only:
//   http://127.0.0.1:<port>/box/<token>   the overlay page (an OBS Browser source)
//   /api/overlay/<token>                  its look and data, read every few seconds
//   /assets/emblem-<tier>.webp, /assets/wings-<tier>.webp   rank artwork
// Nothing else is served, and only to this computer.

const http = require('http');
const fs = require('fs');
const path = require('path');

const TOKEN = /^[A-Za-z0-9]{16}$/;
const ASSET = /^(emblem|wings)-(iron|bronze|silver|gold|platinum|emerald|diamond|master|grandmaster|challenger)\.webp$/;
const SECURITY = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };

function send(res, status, type, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), ...SECURITY, ...headers });
  res.end(res.req.method === 'HEAD' ? undefined : body);
}

/** The page and asset requests the server answers: -> { status, type, body, headers } */
function route(req, { tracker, dir, html, port }) {
  const host = String(req.headers.host || '').toLowerCase();
  // Only addresses that mean this computer (stops other web pages reaching it through DNS tricks).
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return { status: 403, type: 'text/plain', body: 'Forbidden' };
  if (req.method !== 'GET' && req.method !== 'HEAD') return { status: 405, type: 'text/plain', body: 'Method not allowed' };
  let pathname;
  try { pathname = new URL(req.url, 'http://127.0.0.1').pathname; } catch { return { status: 400, type: 'text/plain', body: 'Bad request' }; }
  let m;
  if ((m = /^\/box\/([^/]+)\/?$/.exec(pathname)) && TOKEN.test(m[1])) {
    return { status: 200, type: 'text/html; charset=utf-8', body: html, headers: { 'Cache-Control': 'no-store' } };
  }
  if ((m = /^\/api\/overlay\/([^/]+)$/.exec(pathname))) {
    const data = TOKEN.test(m[1]) ? tracker.overlay(m[1]) : null;
    if (!data) return { status: 404, type: 'application/json', body: '{"error":"This link isn\'t active"}', headers: { 'Cache-Control': 'no-store' } };
    return { status: 200, type: 'application/json; charset=utf-8', body: JSON.stringify(data), headers: { 'Cache-Control': 'no-store' } };
  }
  if ((m = /^\/assets\/([^/]+)$/.exec(pathname)) && ASSET.test(m[1])) {
    return { file: path.join(dir, 'assets', m[1]), type: 'image/webp', headers: { 'Cache-Control': 'max-age=86400' } };
  }
  return { status: 404, type: 'text/plain', body: 'Not found' };
}

class OverlayServer {
  /** dir: folder with overlay.html and assets/. */
  constructor({ tracker, dir }) {
    this.tracker = tracker;
    this.dir = dir;
    this.html = fs.readFileSync(path.join(dir, 'overlay.html'));
    this.server = null;
    this.port = null;
    this.error = null;
  }

  status() { return { port: this.port, running: !!this.server, error: this.error }; }

  link(token) { return token && this.port ? `http://127.0.0.1:${this.port}/box/${token}` : null; }

  async start(port) {
    if (this.server && this.port === port) return this.status();
    await this.stop();
    this.port = port;
    this.error = null;
    const server = http.createServer((req, res) => {
      const r = route(req, { tracker: this.tracker, dir: this.dir, html: this.html, port: this.port });
      if (r.file) {
        fs.readFile(r.file, (err, buf) => (err ? send(res, 404, 'text/plain', 'Not found') : send(res, 200, r.type, buf, r.headers)));
        return;
      }
      send(res, r.status, r.type, r.body, r.headers);
    });
    await new Promise((resolve) => {
      server.once('error', (e) => {
        this.error = e.code === 'EADDRINUSE'
          ? `Port ${port} is already used by another program (is a second Sigil open?). Close it, then restart Sigil.`
          : `The overlay server couldn't start: ${e.message}`;
        resolve();
      });
      server.listen(port, '127.0.0.1', () => { this.server = server; resolve(); });
    });
    return this.status();
  }

  stop() {
    const s = this.server;
    this.server = null;
    if (!s) return Promise.resolve();
    return new Promise((resolve) => {
      s.close(() => resolve());
      s.closeAllConnections?.();
    });
  }
}

module.exports = { OverlayServer, route };
