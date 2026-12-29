'use strict';
// Sigil accounts: sign-up with email + password or with Discord, sessions,
// and how many League account slots each Sigil account has.
//
// Slots = freeSlots (default 3) + bonusSlots (given by hand in users.json)
//       + slots from active Stripe subscriptions (one per slot pack).
// Riot's developer policies list subscriptions as an accepted way to charge,
// so extra slots are monthly subscriptions, not one-off purchases.
//
// Everything is kept in users.json next to index.js (no database needed).
// Passwords are hashed with scrypt; sessions are random tokens of which only
// a SHA-256 hash is stored.

const fs = require('fs');
const crypto = require('crypto');

const SESSION_DAYS = 180;
const PAID_TTL_MS = 10 * 60_000; // how long a Stripe lookup is trusted
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const DEFAULT_REDIRECT = 'http://127.0.0.1:53134/discord';

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const now = () => Date.now();

function hashPassword(password, salt = crypto.randomBytes(16)) {
  const key = crypto.scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

function passwordOk(password, stored) {
  const m = /^scrypt\$([^$]+)\$([^$]+)$/.exec(String(stored || ''));
  if (!m) return false;
  const want = Buffer.from(m[2], 'base64');
  const got = crypto.scryptSync(password, Buffer.from(m[1], 'base64'), want.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(want, got);
}

function wholeNumber(v, fallback) {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** Account settings from config.json / env (see README "Sigil accounts"). */
function accountConfig(env, file) {
  const packs = Array.isArray(file.slotPacks) ? file.slotPacks : [];
  return {
    requireAccount: String(env.REQUIRE_ACCOUNT ?? file.requireAccount ?? '') === 'true' || file.requireAccount === true,
    freeSlots: wholeNumber(env.FREE_SLOTS ?? file.freeSlots, 3),
    discordClientId: String(env.DISCORD_CLIENT_ID || file.discordClientId || '').trim(),
    discordClientSecret: String(env.DISCORD_CLIENT_SECRET || file.discordClientSecret || '').trim(),
    discordRedirectUri: String(env.DISCORD_REDIRECT_URI || file.discordRedirectUri || DEFAULT_REDIRECT).trim(),
    stripeSecretKey: String(env.STRIPE_SECRET_KEY || file.stripeSecretKey || '').trim(),
    publicUrl: String(env.PUBLIC_URL || file.publicUrl || '').trim().replace(/\/+$/, ''),
    slotPacks: packs
      .map((p) => ({ id: String(p.id || ''), slots: Math.floor(Number(p.slots)), price: String(p.price || ''), label: String(p.label || '') }))
      .filter((p) => /^[a-z0-9_-]{1,40}$/i.test(p.id) && p.slots > 0 && p.price),
  };
}

class UserStore {
  constructor(file) {
    this.file = file;
    this.data = { users: {}, sessions: {} };
    if (file) {
      try { this.data = { users: {}, sessions: {}, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch (e) {
        if (e.code !== 'ENOENT') throw new Error(`users.json can't be read (${e.message})`);
      }
    }
  }

  save() {
    if (!this.file) return;
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1));
    fs.renameSync(tmp, this.file);
  }

  byEmail(email) { return Object.values(this.data.users).find((u) => u.email === email) || null; }
  byDiscord(id) { return Object.values(this.data.users).find((u) => u.discordId === id) || null; }

  create(fields) {
    const id = crypto.randomUUID();
    const user = { id, createdAt: now(), bonusSlots: 0, ...fields };
    this.data.users[id] = user;
    this.save();
    return user;
  }

  newSession(userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    this.data.sessions[sha(token)] = { userId, createdAt: now(), lastSeen: now() };
    // drop sessions nobody used for SESSION_DAYS
    const cutoff = now() - SESSION_DAYS * 86_400_000;
    for (const [k, s] of Object.entries(this.data.sessions)) if (s.lastSeen < cutoff) delete this.data.sessions[k];
    this.save();
    return token;
  }

  /** The user a session token belongs to, or null. */
  session(token) {
    if (!token || token.length > 100) return null;
    const key = sha(token);
    const s = this.data.sessions[key];
    if (!s) return null;
    if (s.lastSeen < now() - SESSION_DAYS * 86_400_000) { delete this.data.sessions[key]; this.save(); return null; }
    const user = this.data.users[s.userId];
    if (!user) return null;
    if (now() - s.lastSeen > 86_400_000) { s.lastSeen = now(); this.save(); } // at most one write a day
    return user;
  }

  endSession(token) {
    if (token && this.data.sessions[sha(token)]) { delete this.data.sessions[sha(token)]; this.save(); }
  }
}

/** Calls Stripe's REST API (form-encoded, no SDK). */
function stripeClient(secretKey, fetchImpl) {
  return async (method, path, params) => {
    const body = params ? new URLSearchParams(params).toString() : undefined;
    const url = `https://api.stripe.com/v1${path}${method === 'GET' && body ? `?${body}` : ''}`;
    const r = await fetchImpl(url, {
      method,
      headers: { Authorization: `Bearer ${secretKey}`, ...(method === 'GET' ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }) },
      body: method === 'GET' ? undefined : body,
    });
    const json = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Stripe ${path}: ${json?.error?.message || `HTTP ${r.status}`}`);
    return json;
  };
}

const PAID_STATUSES = new Set(['active', 'trialing', 'past_due']);

/**
 * The /auth and /billing routes. Returns an object with
 *   handle(req, res, url, body, ip) -> true when it answered
 *   sessionUser(req) -> the signed-in user or null
 */
function createAccounts(cfg, { file, fetchImpl, log, send }) {
  const store = new UserStore(file);
  const discordOn = !!(cfg.discordClientId && cfg.discordClientSecret);
  const billingOn = !!(cfg.stripeSecretKey && cfg.publicUrl && cfg.slotPacks.length);
  const stripe = billingOn ? stripeClient(cfg.stripeSecretKey, fetchImpl) : null;

  // 10 failed sign-ins (or sign-ups) per address per 10 minutes.
  const fails = new Map();
  const WINDOW = 10 * 60_000;
  const blocked = (ip) => { const f = fails.get(ip); return !!f && now() - f.at < WINDOW && f.n >= 10; };
  const failed = (ip) => {
    const f = fails.get(ip);
    if (fails.size > 5000) for (const [k, v] of fails) if (now() - v.at > WINDOW) fails.delete(k);
    if (!f || now() - f.at > WINDOW) fails.set(ip, { n: 1, at: now() }); else f.n++;
  };

  const tokenOf = (req) => String(req.headers['x-sigil-session'] || '').trim();
  const sessionUser = (req) => store.session(tokenOf(req));

  async function paidSlots(user, force) {
    if (!stripe || !user.stripeCustomer) return user.paidSlots || 0;
    if (!force && user.paidCheckedAt && now() - user.paidCheckedAt < PAID_TTL_MS) return user.paidSlots || 0;
    try {
      const subs = await stripe('GET', '/subscriptions', { customer: user.stripeCustomer, status: 'all', limit: '100' });
      let slots = 0;
      for (const sub of subs.data || []) {
        if (!PAID_STATUSES.has(sub.status)) continue;
        for (const item of sub.items?.data || []) {
          const pack = cfg.slotPacks.find((p) => p.price === item.price?.id);
          if (pack) slots += pack.slots * (item.quantity || 1);
        }
      }
      user.paidSlots = slots;
      user.paidCheckedAt = now();
      store.save();
    } catch (e) {
      log(`[warn] ${e.message}`); // keep the last known number when Stripe can't be reached
    }
    return user.paidSlots || 0;
  }

  async function profile(user, force = false) {
    const paid = await paidSlots(user, force);
    return {
      user: { id: user.id, email: user.email || null, discord: user.discordName || null, name: user.discordName || user.email || 'Sigil account' },
      slots: { free: cfg.freeSlots, bonus: user.bonusSlots || 0, paid, total: cfg.freeSlots + (user.bonusSlots || 0) + paid },
      billing: billingOn ? { manage: !!user.stripeCustomer } : null,
    };
  }

  const signedIn = async (res, user) => send(res, 200, { token: store.newSession(user.id), ...(await profile(user, true)) });

  async function discordSignIn(res, body, ip) {
    if (!discordOn) return send(res, 503, { error: 'Discord sign-in isn’t set up on this server.' });
    const code = String(body.code || '');
    if (!code || code.length > 200) return send(res, 400, { error: 'Missing Discord code' });
    if (String(body.redirectUri || '') !== cfg.discordRedirectUri) return send(res, 400, { error: 'Wrong Discord redirect address' });
    let tokenJson;
    try {
      const r = await fetchImpl('https://discord.com/api/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: cfg.discordClientId, client_secret: cfg.discordClientSecret,
          grant_type: 'authorization_code', code, redirect_uri: cfg.discordRedirectUri,
        }).toString(),
      });
      tokenJson = await r.json().catch(() => ({}));
      if (!r.ok || !tokenJson.access_token) { failed(ip); return send(res, 401, { error: 'Discord didn’t accept the sign-in. Try again.' }); }
    } catch (e) {
      log(`[error] discord token: ${e.message}`);
      return send(res, 502, { error: 'Couldn’t reach Discord. Try again in a minute.' });
    }
    let me;
    try {
      const r = await fetchImpl('https://discord.com/api/users/@me', { headers: { Authorization: `Bearer ${tokenJson.access_token}` } });
      me = await r.json();
      if (!r.ok || !me?.id) throw new Error(`HTTP ${r.status}`);
    } catch (e) {
      log(`[error] discord user: ${e.message}`);
      return send(res, 502, { error: 'Couldn’t read your Discord profile. Try again.' });
    }
    const name = String(me.global_name || me.username || 'Discord user').slice(0, 64);
    let user = store.byDiscord(String(me.id));
    if (!user) { user = store.create({ discordId: String(me.id), discordName: name }); log('[accounts] new account (Discord)'); }
    else if (user.discordName !== name) { user.discordName = name; store.save(); }
    return signedIn(res, user);
  }

  async function checkout(res, user, body) {
    if (!billingOn) return send(res, 503, { error: 'Buying slots isn’t set up on this server yet.' });
    const pack = cfg.slotPacks.find((p) => p.id === body.pack);
    if (!pack) return send(res, 400, { error: 'Unknown slot pack' });
    try {
      if (!user.stripeCustomer) {
        const c = await stripe('POST', '/customers', { ...(user.email ? { email: user.email } : {}), name: user.discordName || user.email || '', 'metadata[sigilUser]': user.id });
        user.stripeCustomer = c.id;
        store.save();
      }
      const s = await stripe('POST', '/checkout/sessions', {
        mode: 'subscription',
        customer: user.stripeCustomer,
        client_reference_id: user.id,
        'line_items[0][price]': pack.price,
        'line_items[0][quantity]': '1',
        'subscription_data[metadata][sigilUser]': user.id,
        'subscription_data[metadata][pack]': pack.id,
        success_url: `${cfg.publicUrl}/billing/done`,
        cancel_url: `${cfg.publicUrl}/billing/cancelled`,
      });
      user.paidCheckedAt = 0; // look again on the next /auth/me
      store.save();
      return send(res, 200, { url: s.url });
    } catch (e) {
      log(`[error] ${e.message}`);
      return send(res, 502, { error: 'Couldn’t start the payment. Try again in a minute.' });
    }
  }

  async function portal(res, user) {
    if (!billingOn || !user.stripeCustomer) return send(res, 400, { error: 'There are no subscriptions to manage yet.' });
    try {
      const s = await stripe('POST', '/billing_portal/sessions', { customer: user.stripeCustomer, return_url: `${cfg.publicUrl}/billing/done` });
      user.paidCheckedAt = 0;
      store.save();
      return send(res, 200, { url: s.url });
    } catch (e) {
      log(`[error] ${e.message}`);
      return send(res, 502, { error: 'Couldn’t open subscription settings. Try again in a minute.' });
    }
  }

  function page(res, title, text) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui;background:#0b0f17;color:#e8e6e3;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><h1>${title}</h1><p>${text}</p></div>`);
  }

  /** Routes that need no access code (pages the browser lands on after Stripe). */
  function handlePublic(req, res, url) {
    if (url.pathname === '/billing/done') { page(res, 'All set', 'You can close this tab and go back to Sigil. Your slots update in a few seconds.'); return true; }
    if (url.pathname === '/billing/cancelled') { page(res, 'Payment cancelled', 'Nothing was charged. You can close this tab.'); return true; }
    return false;
  }

  /** /auth/* and /billing/* (after the access code check). True when answered. */
  async function handle(req, res, url, body, ip) {
    const p = url.pathname;
    if (!p.startsWith('/auth/') && !p.startsWith('/billing/')) return false;

    if (p === '/auth/config' && req.method === 'GET') {
      send(res, 200, {
        accounts: true, required: cfg.requireAccount, freeSlots: cfg.freeSlots,
        discord: discordOn ? { clientId: cfg.discordClientId, redirectUri: cfg.discordRedirectUri } : null,
        packs: billingOn ? cfg.slotPacks.map((x) => ({ id: x.id, slots: x.slots, label: x.label || `+${x.slots} slots` })) : [],
      });
      return true;
    }
    if (req.method !== 'POST' && p !== '/auth/me') { send(res, 405, { error: 'Use POST' }); return true; }

    if (p === '/auth/register' || p === '/auth/login') {
      if (blocked(ip)) { send(res, 429, { error: 'Too many tries. Wait a few minutes, then try again.' }); return true; }
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!EMAIL.test(email)) { send(res, 400, { error: 'Enter a valid email address' }); return true; }
      if (p === '/auth/register') {
        if (password.length < 8 || password.length > 200) { send(res, 400, { error: 'Use a password of at least 8 characters' }); return true; }
        if (store.byEmail(email)) { failed(ip); send(res, 409, { error: 'There’s already a Sigil account with this email. Sign in instead.' }); return true; }
        const user = store.create({ email, passwordHash: hashPassword(password) });
        log('[accounts] new account (email)');
        await signedIn(res, user);
        return true;
      }
      const user = store.byEmail(email);
      if (!user || !passwordOk(password, user.passwordHash)) { failed(ip); send(res, 401, { error: 'Wrong email or password' }); return true; }
      await signedIn(res, user);
      return true;
    }
    if (p === '/auth/discord') {
      if (blocked(ip)) { send(res, 429, { error: 'Too many tries. Wait a few minutes, then try again.' }); return true; }
      await discordSignIn(res, body, ip);
      return true;
    }

    const user = sessionUser(req);
    if (!user) { send(res, 401, { error: 'Sign in to Sigil again', signedOut: true }); return true; }
    if (p === '/auth/me') { send(res, 200, await profile(user, url.searchParams.get('refresh') === '1')); return true; }
    if (p === '/auth/logout') { store.endSession(tokenOf(req)); send(res, 200, { ok: true }); return true; }
    if (p === '/billing/checkout') { await checkout(res, user, body); return true; }
    if (p === '/billing/portal') { await portal(res, user); return true; }
    send(res, 404, { error: 'Not found' });
    return true;
  }

  return { handle, handlePublic, sessionUser, store, discordOn, billingOn };
}

module.exports = { createAccounts, accountConfig, hashPassword, passwordOk, UserStore, DEFAULT_REDIRECT };
