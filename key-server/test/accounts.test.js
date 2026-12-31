'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createServer, loadConfig } = require('../index');

const PACKS = [{ id: 'plus5', slots: 5, price: 'price_5', label: '+5 slots' }, { id: 'plus20', slots: 20, price: 'price_20' }];

// A fake internet: Riot, Discord and Stripe.
function fakeFetch(log, subs = []) {
  return async (url, opts = {}) => {
    log.push({ url, method: opts.method || 'GET', body: opts.body });
    const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
    if (url.startsWith('https://discord.com/api/oauth2/token')) {
      const code = new URLSearchParams(opts.body).get('code');
      return code.startsWith('good') ? json({ access_token: `dtok-${code}` }) : json({ error: 'invalid_grant' }, 400);
    }
    if (url === 'https://discord.com/api/users/@me') {
      const who = opts.headers.Authorization.replace('Bearer dtok-good', '') || '1234';
      return json({ id: who === '1234' ? '123456789012345678' : who, username: 'zuz', global_name: who === '1234' ? 'Zuzu' : `User ${who}`, avatar: who === '1234' ? '0123456789abcdef0123456789abcdef' : null });
    }
    if (url === 'https://api.stripe.com/v1/customers') return json({ id: 'cus_1' });
    if (url === 'https://api.stripe.com/v1/checkout/sessions') return json({ url: 'https://checkout.stripe.com/c/pay/x' });
    if (url === 'https://api.stripe.com/v1/billing_portal/sessions') return json({ url: 'https://billing.stripe.com/p/x' });
    if (url.startsWith('https://api.stripe.com/v1/subscriptions')) return json({ data: subs });
    return json({ riot: true });
  };
}

const REDIRECT = 'http://127.0.0.1:53134/discord';
const DISCORD = { discordClientId: 'cid', discordClientSecret: 'secret', discordRedirectUri: REDIRECT };

async function start(accounts = {}, { subs, file = null } = {}) {
  const calls = [];
  const cfg = loadConfig({}, fs.mkdtempSync(path.join(os.tmpdir(), 'acc-')));
  const server = createServer({
    riotApiKey: 'RGAPI-x', accessCodes: ['code'], usersFile: file,
    accounts: { ...cfg.accounts, ...DISCORD, ...accounts },
  }, { fetchImpl: fakeFetch(calls, subs), log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (method, p, { body, session, code = 'code' } = {}) => {
    const headers = { Authorization: `Bearer ${code}` };
    if (session) headers['X-Sigil-Session'] = session;
    if (body) headers['Content-Type'] = 'application/json';
    const r = await fetch(base + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  };
  // Signs in with Discord as Discord user `who` (code "good<who>").
  const signIn = async (who = '') => (await req('POST', '/auth/discord', { body: { code: `good${who}`, redirectUri: REDIRECT } })).json;
  return { server, req, calls, base, signIn };
}

test('sign in with Discord, me, sign out; email sign-up is gone', async () => {
  const { server, req, signIn } = await start();
  try {
    const cfg = await req('GET', '/auth/config');
    assert.equal(cfg.status, 200);
    assert.equal(cfg.json.freeSlots, 3);
    assert.deepEqual(cfg.json.packs, []);
    assert.equal((await req('GET', '/auth/config', { code: 'wrong' })).status, 401);
    for (const p of ['/auth/register', '/auth/login']) {
      assert.equal((await req('POST', p, { body: { email: 'a@b.co', password: 'longenough' } })).json.token, undefined);
    }

    const a = await signIn();
    assert.ok(a.token.length > 30);
    assert.equal(a.user.name, 'Zuzu');
    assert.equal(a.user.avatar, 'https://cdn.discordapp.com/avatars/123456789012345678/0123456789abcdef0123456789abcdef.png?size=64');
    assert.deepEqual(a.slots, { free: 3, bonus: 0, paid: 0, total: 3 });
    const b = await signIn();
    assert.notEqual(b.token, a.token);

    const me = await req('GET', '/auth/me', { session: b.token });
    assert.equal(me.status, 200);
    assert.equal(me.json.slots.total, 3);
    assert.equal((await req('GET', '/auth/me')).status, 401);
    assert.equal((await req('GET', '/auth/me', { session: 'made-up' })).status, 401);

    assert.equal((await req('POST', '/auth/logout', { session: b.token })).status, 200);
    assert.equal((await req('GET', '/auth/me', { session: b.token })).status, 401);
    assert.equal((await req('GET', '/auth/me', { session: a.token })).status, 200); // other sessions stay
  } finally { server.close(); }
});

test('10 failed Discord sign-ins from one address are blocked for a while', async () => {
  const { server, req } = await start();
  try {
    for (let i = 0; i < 10; i++) assert.equal((await req('POST', '/auth/discord', { body: { code: 'bad', redirectUri: REDIRECT } })).status, 401);
    assert.equal((await req('POST', '/auth/discord', { body: { code: 'good', redirectUri: REDIRECT } })).status, 429);
  } finally { server.close(); }
});

test('without a Discord app set up, sign-in says so', async () => {
  const { server, req } = await start({ discordClientId: '', discordClientSecret: '' });
  try {
    assert.equal((await req('GET', '/auth/config')).json.discord, null);
    assert.equal((await req('POST', '/auth/discord', { body: { code: 'good', redirectUri: REDIRECT } })).status, 503);
  } finally { server.close(); }
});

test('Discord sign-in creates one account per Discord user', async () => {
  const redirect = REDIRECT;
  const { server, req, calls } = await start();
  try {
    const cfg = await req('GET', '/auth/config');
    assert.deepEqual(cfg.json.discord, { clientId: 'cid', redirectUri: redirect });
    assert.ok(!cfg.text.includes('secret'));
    assert.equal((await req('POST', '/auth/discord', { body: { code: 'good', redirectUri: 'http://evil' } })).status, 400);
    assert.equal((await req('POST', '/auth/discord', { body: { code: 'bad', redirectUri: redirect } })).status, 401);
    const a = await req('POST', '/auth/discord', { body: { code: 'good', redirectUri: redirect } });
    assert.equal(a.status, 200);
    assert.equal(a.json.user.discord, 'Zuzu');
    const b = await req('POST', '/auth/discord', { body: { code: 'good', redirectUri: redirect } });
    assert.equal(b.json.user.id, a.json.user.id);
    const other = await req('POST', '/auth/discord', { body: { code: 'good77', redirectUri: redirect } });
    assert.notEqual(other.json.user.id, a.json.user.id);
    const tokenCall = calls.find((c) => c.url.includes('oauth2/token') && c.body.includes('code=good'));
    assert.match(tokenCall.body, /client_secret=secret/);
  } finally { server.close(); }
});

test('requireAccount: Riot data and Verify need a session; old behaviour without it', async () => {
  let s = await start();
  try {
    assert.equal((await s.req('GET', '/riot/euw1/lol/summoner/v4/summoners/by-puuid/abc')).status, 200);
  } finally { s.server.close(); }
  s = await start({ requireAccount: true });
  try {
    const r = await s.req('GET', '/riot/euw1/lol/summoner/v4/summoners/by-puuid/abc');
    assert.equal(r.status, 401);
    assert.equal(r.json.signedOut, true);
    assert.equal((await s.req('GET', '/verify?platform=euw1&puuid=x')).status, 401);
    const json = await s.signIn();
    assert.equal((await s.req('GET', '/riot/euw1/lol/summoner/v4/summoners/by-puuid/abc', { session: json.token })).status, 200);
    assert.equal((await s.req('GET', '/check')).status, 200); // "Test connection" stays open
  } finally { s.server.close(); }
});

test('paid slots: checkout, active subscriptions count, cancelled ones do not', async () => {
  const subs = [
    { status: 'active', items: { data: [{ price: { id: 'price_5' }, quantity: 1 }] } },
    { status: 'active', items: { data: [{ price: { id: 'price_20' }, quantity: 2 }] } },
    { status: 'canceled', items: { data: [{ price: { id: 'price_20' }, quantity: 1 }] } },
    { status: 'active', items: { data: [{ price: { id: 'price_other' }, quantity: 1 }] } },
  ];
  const { server, req, calls, base, signIn } = await start({ stripeSecretKey: 'sk_test', publicUrl: 'https://sigil.example', slotPacks: PACKS }, { subs });
  try {
    const cfg = await req('GET', '/auth/config');
    assert.deepEqual(cfg.json.packs, [{ id: 'plus5', slots: 5, label: '+5 slots' }, { id: 'plus20', slots: 20, label: '+20 slots' }]);
    assert.ok(!cfg.text.includes('price_'));
    const json = await signIn();
    assert.equal(json.slots.total, 3); // no Stripe customer yet, Stripe isn't asked
    assert.equal((await req('POST', '/billing/checkout', { session: json.token, body: { pack: 'nope' } })).status, 400);
    assert.equal((await req('POST', '/billing/checkout', { body: { pack: 'plus5' } })).status, 401);
    const co = await req('POST', '/billing/checkout', { session: json.token, body: { pack: 'plus5' } });
    assert.equal(co.status, 200);
    assert.equal(co.json.url, 'https://checkout.stripe.com/c/pay/x');
    const checkoutCall = calls.find((c) => c.url.endsWith('/checkout/sessions'));
    const params = new URLSearchParams(checkoutCall.body);
    assert.equal(params.get('mode'), 'subscription');
    assert.equal(params.get('customer'), 'cus_1');
    assert.equal(params.get('line_items[0][price]'), 'price_5');
    assert.equal(params.get('success_url'), 'https://sigil.example/billing/done');

    const me = await req('GET', '/auth/me', { session: json.token });
    assert.deepEqual(me.json.slots, { free: 3, bonus: 0, paid: 45, total: 48 });
    assert.deepEqual(me.json.billing, { manage: true });
    const portal = await req('POST', '/billing/portal', { session: json.token });
    assert.equal(portal.json.url, 'https://billing.stripe.com/p/x');

    const done = await fetch(`${base}/billing/done`);
    assert.equal(done.status, 200);
    assert.match(await done.text(), /go back to Sigil/);
  } finally { server.close(); }
});

test('billing off: checkout says so', async () => {
  const { server, req, signIn } = await start();
  try {
    const json = await signIn();
    assert.equal((await req('POST', '/billing/checkout', { session: json.token, body: { pack: 'plus5' } })).status, 503);
  } finally { server.close(); }
});

test('accounts and sessions survive a restart (users.json), bonus slots by hand', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'users-')), 'users.json');
  let s = await start({}, { file });
  let token;
  try {
    ({ token } = await s.signIn());
  } finally { s.server.close(); }
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(!JSON.stringify(saved).includes(token)); // only a hash of the session is stored
  Object.values(saved.users)[0].bonusSlots = 2;
  fs.writeFileSync(file, JSON.stringify(saved));
  s = await start({ freeSlots: 5 }, { file });
  try {
    const me = await s.req('GET', '/auth/me', { session: token });
    assert.equal(me.status, 200);
    assert.deepEqual(me.json.slots, { free: 5, bonus: 2, paid: 0, total: 7 });
  } finally { s.server.close(); }
});

test('only JSON bodies, and only POST on auth routes', async () => {
  const { server, base } = await start();
  try {
    const r = await fetch(`${base}/auth/discord`, { method: 'POST', headers: { Authorization: 'Bearer code' }, body: 'not json' });
    assert.equal(r.status, 400);
    const big = await fetch(`${base}/auth/discord`, { method: 'POST', headers: { Authorization: 'Bearer code' }, body: JSON.stringify({ x: 'a'.repeat(10000) }) }).catch(() => ({ status: 400 }));
    assert.equal(big.status, 400);
    assert.equal((await fetch(`${base}/riot/euw1/x`, { method: 'POST', headers: { Authorization: 'Bearer code' } })).status, 405);
  } finally { server.close(); }
});
