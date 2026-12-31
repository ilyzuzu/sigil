'use strict';
// Stream tracker boxes on the server (tracker.sigilapp.net/box/<token>).
//
// Sigil keeps doing the tracking on the streamer's PC and sends each box's
// look and data here every few seconds; the server only shows the latest copy,
// so the same box works in OBS anywhere, over HTTPS, while Sigil is open.
//
//   POST /box-push/<token>   from Sigil, with the access code and X-Sigil-Box-Key
//   GET  /box/<token>        the overlay page (an OBS Browser source)
//   GET  /api/overlay/<token> its look and data, read by the page every few seconds
//   GET  /assets/<file>.webp  rank artwork
//
// The overlay page and artwork are Sigil's own, copied into overlay/ next to
// this file (overlay/overlay.html, overlay/assets/*.webp).
//
// The first push for a token claims it with that Sigil install's box key; later
// pushes need the same key, so nobody else can take over a streamer's box.
// Boxes live in memory and are dropped after 10 minutes without updates.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TOKEN = /^[A-Za-z0-9]{16}$/;
const ASSET = /^[a-z0-9][a-z0-9-]{0,63}\.webp$/;
const MAX_BODY = 64 * 1024;
const MAX_BOXES = 5000;
// Sigil resends every box at least every 2 minutes while it's open, so a box
// without news for 10 minutes is a closed Sigil or an old link (after "New link").
const STALE = 10 * 60 * 1000;

const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function createBoxes({ dir = path.join(__dirname, 'overlay'), now = () => Date.now() } = {}) {
  const boxes = new Map(); // token -> { keyHash, data, at }

  const page = () => { try { return fs.readFileSync(path.join(dir, 'overlay.html')); } catch { return null; } };
  const available = () => !!page();

  function sweep() {
    const cutoff = now() - STALE;
    for (const [t, b] of boxes) if (b.at < cutoff) boxes.delete(t);
  }

  /** Sigil sends one box. Returns [status, body]. */
  function push(token, key, data) {
    if (!TOKEN.test(token)) return [404, { error: 'Unknown box' }];
    if (typeof key !== 'string' || key.length < 16 || key.length > 128) return [400, { error: 'Missing box key' }];
    if (!data || typeof data !== 'object' || Array.isArray(data)) return [400, { error: 'Send the box as JSON' }];
    const k = hash(key);
    const box = boxes.get(token);
    if (box && !same(box.keyHash, k)) return [403, { error: 'This box belongs to another Sigil' }];
    if (!box) {
      sweep();
      if (boxes.size >= MAX_BOXES) return [503, { error: 'Too many boxes right now' }];
    }
    boxes.set(token, { keyHash: k, data, at: now() });
    return [200, { ok: true }];
  }

  /** Answers the public box routes; returns false for anything else. */
  function handlePublic(pathname, send, sendRaw) {
    let m;
    if ((m = /^\/box\/([^/]+)\/?$/.exec(pathname))) {
      const html = TOKEN.test(m[1]) ? page() : null;
      if (!html) return send(404, { error: 'Not found' }), true;
      return sendRaw(200, 'text/html; charset=utf-8', html, 'no-store'), true;
    }
    if ((m = /^\/api\/overlay\/([^/]+)$/.exec(pathname))) {
      const box = TOKEN.test(m[1]) ? boxes.get(m[1]) : null;
      if (!box || box.at < now() - STALE) return send(404, { error: "This link isn't active" }), true;
      return sendRaw(200, 'application/json; charset=utf-8', JSON.stringify(box.data), 'no-store'), true;
    }
    if ((m = /^\/assets\/([^/]+)$/.exec(pathname))) {
      if (!ASSET.test(m[1])) return send(404, { error: 'Not found' }), true;
      let bytes;
      try { bytes = fs.readFileSync(path.join(dir, 'assets', m[1])); } catch { return send(404, { error: 'Not found' }), true; }
      return sendRaw(200, 'image/webp', bytes, 'max-age=86400'), true;
    }
    return false;
  }

  return { push, handlePublic, available, size: () => boxes.size, MAX_BODY };
}

module.exports = { createBoxes };
