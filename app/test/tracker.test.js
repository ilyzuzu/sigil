'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const riot = require('../src/riot');
const { Tracker, sanitizeStyle, totalLp, rankFromEntries, VERIFY_ICON } = require('../src/tracker');
const { route } = require('../src/overlay-server');

const PUUID = 'P-1';

// The account is verified (it had the Ancient Golem icon on once), so tracking can be turned on.
function fakeStore() {
  const accounts = [{ id: 'a1', label: 'Main', gameName: 'zuzu', tagLine: 'ily', platform: 'euw1', puuid: PUUID, profile: { gameName: 'zuzu', tagLine: 'ily', profileIconId: 29, level: 224 }, tracker: { verifiedPuuid: PUUID } }];
  return {
    data: { settings: {}, accounts },
    saves: 0,
    save() { this.saves++; },
    find(id) { const a = accounts.find((x) => x.id === id); if (!a) throw new Error('Account not found'); return a; },
    clientOptions: () => ({}),
    matchCache: new Map(),
    saveMatchCache() {},
  };
}

// A Riot API whose ranked entry, match list, live game and profile icon the test sets.
function fakeRiot() {
  const w = {
    entry: { queueType: 'RANKED_SOLO_5x5', tier: 'GOLD', rank: 'II', leaguePoints: 40, wins: 10, losses: 10 },
    matchIds: [],
    matches: {},
    live: null,
    icon: 29,
    calls: [],
  };
  const client = {
    getSummoner: async (puuid) => { w.calls.push(`summoner:${puuid}`); return { puuid, profileIconId: w.icon, summonerLevel: 224 }; },
    getLeagueEntries: async () => { w.calls.push('league'); return w.entry ? [w.entry] : []; },
    getActiveGame: async () => { w.calls.push('spectator'); if (!w.live) { const e = new Error('Not found'); e.status = 404; throw e; } return w.live; },
    getMatchIds: async () => { w.calls.push('ids'); return w.matchIds; },
    getMatch: async (id) => { w.calls.push(`match:${id}`); return w.matches[id]; },
  };
  w.api = { createClient: () => client, summarizeMatch: riot.summarizeMatch };
  w.addMatch = (id, { win = true, queueId = 420, remake = false, championId = 103 } = {}) => {
    w.matches[id] = { metadata: { matchId: id }, info: { queueId, gameEndTimestamp: 1000, participants: [{ puuid: PUUID, win, championName: 'Ahri', championId, kills: 1, deaths: 2, assists: 3, gameEndedInEarlySurrender: remake }] } };
    w.matchIds = [id, ...w.matchIds];
  };
  return w;
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-tracker-'));
  const store = fakeStore();
  const r = fakeRiot();
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const changes = [];
  const tracker = new Tracker({ store, riotApi: r.api, dir, now: clock.now, onChange: (id, kind) => changes.push(kind) });
  return { dir, store, r, clock, tracker, changes };
}

test('rank math: one number across divisions, tiers and the apex ladder', () => {
  assert.equal(totalLp({ tier: 'IRON', division: 'IV', lp: 0 }), 0);
  assert.equal(totalLp({ tier: 'GOLD', division: 'III', lp: 10 }) - totalLp({ tier: 'GOLD', division: 'IV', lp: 90 }), 20);
  assert.equal(totalLp({ tier: 'MASTER', division: null, lp: 15 }) - totalLp({ tier: 'DIAMOND', division: 'I', lp: 85 }), 30);
  assert.equal(totalLp({ tier: 'GRANDMASTER', division: null, lp: 400 }), totalLp({ tier: 'MASTER', division: null, lp: 400 }));
  assert.equal(totalLp(null), null);
  const r = rankFromEntries([{ queueType: 'RANKED_FLEX_SR', tier: 'CHALLENGER', rank: 'I', leaguePoints: 900, wins: 1, losses: 0 }], 'flex');
  assert.deepEqual(r, { tier: 'CHALLENGER', division: null, lp: 900, wins: 1, losses: 0 });
  assert.equal(rankFromEntries([], 'solo'), null);
});

test('the settings are the same for everyone, whatever 0.6.0 saved', () => {
  const { tracker, store } = setup();
  store.data.settings.tracker = { pollSeconds: 30, sessionResetHours: 12, port: 7981 };
  assert.deepEqual(tracker.settings(), { pollSeconds: 60, sessionResetHours: 8, port: 7980 });
  assert.equal(tracker.view('a1', null).settings, undefined);
});

test('style is cleaned up', () => {
  const s = sanitizeStyle({ layout: 'nope', games: 99, scale: 9, radius: -4, panelOpacity: '0.5', accent: 'red', panel: '#ABCDEF', animate: false, sessionLabel: '  Stream session with a very long name  ' });
  assert.equal(s.layout, 'card');
  assert.equal(s.games, 10);
  assert.equal(s.scale, 2);
  assert.equal(s.radius, 0);
  assert.equal(s.panelOpacity, 0.5);
  assert.equal(s.accent, '#7cf0c5');
  assert.equal(s.panel, '#abcdef');
  assert.equal(s.animate, false);
  assert.equal(s.sessionLabel, 'Stream session with a ve');
});

test('first check starts a session and lists recent games of the tracked queue only', async () => {
  const { r, tracker, store } = setup();
  r.addMatch('EUW1_1', { win: false });
  r.addMatch('EUW1_2', { queueId: 450 }); // ARAM: skipped
  r.addMatch('EUW1_3', { win: true });
  tracker.update('a1', { on: true });
  await tracker.poll('a1');
  const st = tracker.state('a1');
  assert.equal(st.status, 'ok');
  assert.deepEqual(st.rank, { tier: 'GOLD', division: 'II', lp: 40, wins: 10, losses: 10 });
  assert.deepEqual([st.session.lpChange, st.session.wins, st.session.losses], [0, 0, 0]);
  assert.deepEqual(st.recent.map((g) => [g.id, g.win, g.lpChange]), [['EUW1_3', true, null], ['EUW1_1', false, null]]);
  assert.equal(st.recent[0].championId, 103);
  assert.equal(st.account.summonerLevel, 224);
  assert.equal(store.matchCache.size, 3);
  assert.match(store.data.accounts[0].tracker.token, /^[A-Za-z0-9]{16}$/);
});

test('a finished game gets the LP difference, even when Riot lists the match a check later', async () => {
  const { r, tracker, clock } = setup();
  r.addMatch('EUW1_1');
  tracker.update('a1', { on: true });
  await tracker.poll('a1');

  // Win: +21 LP shows in league-v4 before the match list has it.
  clock.advance(60_000);
  r.entry = { ...r.entry, leaguePoints: 61, wins: 11 };
  await tracker.poll('a1');
  assert.equal(tracker.state('a1').session.lpChange, 21);
  assert.equal(tracker.state('a1').recent[0].lpChange, null);

  clock.advance(60_000);
  r.addMatch('EUW1_2', { win: true });
  await tracker.poll('a1');
  let st = tracker.state('a1');
  assert.deepEqual(st.recent.map((g) => [g.id, g.lpChange]), [['EUW1_2', 21], ['EUW1_1', null]]);
  assert.deepEqual([st.session.lpChange, st.session.wins, st.session.losses], [21, 1, 0]);

  // Loss with a demotion: Gold II 61 LP to Gold III 81 LP is -80.
  clock.advance(60_000);
  r.entry = { ...r.entry, rank: 'III', leaguePoints: 81, losses: 11 };
  r.addMatch('EUW1_3', { win: false });
  await tracker.poll('a1');
  st = tracker.state('a1');
  assert.equal(st.recent[0].lpChange, -80);
  assert.deepEqual([st.session.lpChange, st.session.wins, st.session.losses], [-59, 1, 1]);
});

test('two games between checks: the session adds up, single-game LP stays unknown', async () => {
  const { r, tracker, clock } = setup();
  tracker.update('a1', { on: true });
  await tracker.poll('a1');
  clock.advance(60_000);
  r.entry = { ...r.entry, leaguePoints: 75, wins: 12 };
  r.addMatch('EUW1_1');
  r.addMatch('EUW1_2');
  await tracker.poll('a1');
  const st = tracker.state('a1');
  assert.equal(st.session.lpChange, 35);
  assert.deepEqual(st.recent.map((g) => g.lpChange), [null, null]);
});

test('a result that doesn\'t match the LP change isn\'t given that LP', async () => {
  const { r, tracker, clock } = setup();
  tracker.update('a1', { on: true });
  await tracker.poll('a1');
  clock.advance(60_000);
  r.entry = { ...r.entry, leaguePoints: 60, wins: 11 };
  r.addMatch('EUW1_9', { win: false });
  await tracker.poll('a1');
  assert.equal(tracker.state('a1').recent[0].lpChange, null);
});

test('the session starts again after the tracker was off for the set hours, and on Reset', async () => {
  const { r, tracker, clock } = setup();
  tracker.update('a1', { on: true });
  await tracker.poll('a1');
  clock.advance(60_000);
  r.entry = { ...r.entry, leaguePoints: 60, wins: 11 };
  await tracker.poll('a1');
  assert.equal(tracker.state('a1').session.lpChange, 20);

  clock.advance(9 * 3_600_000); // Sigil closed overnight
  await tracker.poll('a1');
  assert.equal(tracker.state('a1').session.lpChange, 0);

  r.entry = { ...r.entry, leaguePoints: 80, wins: 12 };
  clock.advance(60_000);
  await tracker.poll('a1');
  assert.equal(tracker.state('a1').session.lpChange, 20);
  tracker.resetSession('a1');
  assert.deepEqual([tracker.state('a1').session.lpChange, tracker.state('a1').session.wins], [0, 0]);
});

test('live game, queue switch, off state and saved sessions', async () => {
  const { r, tracker, dir, store } = setup();
  r.live = { gameId: 77, gameQueueConfigId: 420, gameStartTime: 0 };
  tracker.update('a1', { on: true });
  await tracker.poll('a1');
  const started = tracker.state('a1').live.startedAt;
  assert.ok(started > 0);
  await tracker.poll('a1');
  assert.equal(tracker.state('a1').live.startedAt, started, 'loading screen keeps the first time seen');

  // Saved to disk and read back by a new tracker.
  const again = new Tracker({ store, riotApi: r.api, dir });
  assert.equal(again.state('a1').rank.lp, 40);

  tracker.update('a1', { queue: 'flex' });
  assert.equal(tracker.state('a1').status, 'starting');
  tracker.update('a1', { on: false });
  assert.equal(tracker.state('a1').status, 'off');
  assert.equal(tracker.overlay(store.data.accounts[0].tracker.token).state.status, 'off');
  assert.equal(tracker.overlay('AAAAAAAAAAAAAAAA'), null);
});

test('tracking turns on only for an account that showed the Ancient Golem icon', async () => {
  const { r, tracker, store, changes } = setup();
  const a = store.data.accounts[0];
  delete a.tracker; // never verified
  assert.equal(VERIFY_ICON, 8);
  assert.equal(tracker.view('a1', null).verified, false);
  assert.throws(() => tracker.update('a1', { on: true }), /Verify this account first/);
  assert.equal(tracker.config('a1').on, false);
  tracker.update('a1', { queue: 'flex', style: { layout: 'bar' } }); // everything else still works
  assert.equal(tracker.config('a1').style.layout, 'bar');

  // Another icon on: not verified, and Sigil says which icon Riot sees.
  assert.deepEqual(await tracker.verify('a1'), { ok: false, iconId: 29 });
  assert.equal(tracker.config('a1').on, false);
  assert.equal(tracker.view('a1', null).verified, false);

  r.icon = 8;
  changes.length = 0;
  assert.deepEqual(await tracker.verify('a1'), { ok: true, iconId: 8 });
  assert.equal(tracker.config('a1').on, true);
  assert.equal(tracker.view('a1', null).verified, true);
  assert.ok(changes.includes('config'));

  // Back to any icon: it stays verified, through off and on, a new link and saving the style.
  r.icon = 29;
  tracker.update('a1', { on: false });
  tracker.newLink('a1');
  tracker.update('a1', { on: true, style: { layout: 'card' } });
  await tracker.poll('a1');
  assert.equal(tracker.state('a1').status, 'ok');
  assert.equal(store.data.accounts[0].tracker.verifiedPuuid, PUUID);

  // The card's Riot ID now leads to another account: tracking stops until that one is verified.
  a.puuid = 'P-2';
  r.calls.length = 0;
  await tracker.poll('a1');
  assert.equal(tracker.config('a1').on, false);
  assert.equal(tracker.view('a1', null).verified, false);
  assert.deepEqual(r.calls, [], 'no Riot calls for an account that is not verified');
  assert.throws(() => tracker.update('a1', { on: true }), /Verify this account first/);
});

test('an account that was on before verification existed turns off at its first check', async () => {
  const { r, tracker, store } = setup();
  store.data.accounts[0].tracker = { on: true, token: 'AAAAAAAAAAAAAAAA', queue: 'solo' };
  await tracker.poll('a1');
  assert.equal(tracker.config('a1').on, false);
  assert.deepEqual(r.calls, []);
  assert.equal(tracker.overlay('AAAAAAAAAAAAAAAA').state.status, 'off');
});

test('errors are shown and the last good data is kept', async () => {
  const { r, tracker, clock } = setup();
  tracker.update('a1', { on: true });
  await tracker.poll('a1');
  r.api.createClient = () => ({ getLeagueEntries: async () => { throw Object.assign(new Error('Key server: down'), { status: 503 }); }, getActiveGame: async () => null });
  clock.advance(60_000);
  await tracker.poll('a1');
  const st = tracker.state('a1');
  assert.equal(st.status, 'error');
  assert.equal(st.error, 'Key server: down');
  assert.equal(st.rank.tier, 'GOLD');
});

test('overlay server routes: only this PC, only known links and the rank artwork', () => {
  const tracker = { overlay: (t) => (t === 'TOKENtoken123456' ? { style: { layout: 'bar' }, state: { status: 'ok' } } : null) };
  const opts = { tracker, dir: '/x', html: '<html>', port: 7980 };
  const req = (url, host = '127.0.0.1:7980', method = 'GET') => route({ url, method, headers: { host } }, opts);
  assert.equal(req('/box/TOKENtoken123456', 'evil.example:7980').status, 403);
  assert.equal(req('/box/TOKENtoken123456').body, '<html>');
  assert.equal(req('/box/TOKENtoken123456', 'localhost:7980').status, 200);
  assert.equal(req('/box/short').status, 404);
  assert.deepEqual(JSON.parse(req('/api/overlay/TOKENtoken123456').body), { style: { layout: 'bar' }, state: { status: 'ok' } });
  assert.equal(req('/api/overlay/BADtoken12345678').status, 404);
  assert.equal(req('/api/overlay/TOKENtoken123456', undefined, 'POST').status, 405);
  assert.equal(req('/assets/wings-gold.webp').file, path.join('/x', 'assets', 'wings-gold.webp'));
  assert.equal(req('/assets/../overlay.html').status, 404);
  assert.equal(req('/assets/emblem-unranked.webp').status, 404);
});

test('0.6.2: the tracker is in Sigil-Rust, so this version tracks nothing and points there', async () => {
  const { store, r, dir, clock } = setup();
  const changes = [];
  const tracker = new Tracker({ store, riotApi: r.api, dir, now: clock.now, onChange: (id, kind) => changes.push(kind), moved: true });
  // verified and on in 0.6.1: turned off at the first check, without asking Riot
  store.find('a1').tracker = { ...tracker.ensureConfig('a1'), on: true };
  await tracker.poll('a1');
  assert.equal(tracker.config('a1').on, false);
  assert.deepEqual(r.calls, []);
  assert.ok(changes.includes('config'));
  assert.throws(() => tracker.update('a1', { on: true }), /Sigil-Rust/);
  await assert.rejects(tracker.verify('a1'), /Sigil-Rust/);
  assert.deepEqual(r.calls, []);
  // the style and the queue can still be set (Sigil-Rust takes them over)
  tracker.update('a1', { queue: 'flex', style: { layout: 'bar' } });
  assert.equal(tracker.config('a1').queue, 'flex');
  const v = tracker.view('a1', null);
  assert.equal(v.moved, true);
  assert.equal(v.verified, false);
  assert.equal(v.state.status, 'off');
  // without `moved` (the default), nothing changes
  assert.equal(setup().tracker.view('a1', null).moved, false);
});