'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const riot = require('../src/riot');
const { Store } = require('../src/store');
const { createHandlers } = require('../src/backend');

function mockFetch(routes, log = []) {
  return async (url, opts) => {
    log.push({ url, key: opts?.headers?.['X-Riot-Token'] });
    for (const [pattern, handler] of routes) {
      if (url.includes(pattern)) {
        const r = typeof handler === 'function' ? handler(url) : handler;
        const status = r.status ?? 200;
        return { ok: status < 400, status, json: async () => r.body, headers: { get: (h) => r.headers?.[h] } };
      }
    }
    throw new Error('unmocked ' + url);
  };
}

const ME = 'me-puuid';
const participant = (i, teamId, extra = {}) => ({
  puuid: i === 0 ? ME : `p${i}`, teamId, championId: 103 + i, spell1Id: 4, spell2Id: 14,
  profileIconId: 1, bot: false, riotId: `Player${i}#EUW`,
  perks: { perkIds: [8112, 8126, 8138, 8135, 8226, 8237], perkStyle: 8100, perkSubStyle: 8200 },
  ...extra,
});
const activeGame = {
  gameId: 777, gameMode: 'CLASSIC', gameQueueConfigId: 420, mapId: 11,
  gameStartTime: 1_000_000, gameLength: 300,
  bannedChampions: [
    { championId: 157, teamId: 100, pickTurn: 2 }, { championId: 238, teamId: 100, pickTurn: 1 },
    { championId: -1, teamId: 200, pickTurn: 6 }, { championId: 122, teamId: 200, pickTurn: 7 },
  ],
  participants: [
    ...[0, 1, 2, 3, 4].map((i) => participant(i, 100)),
    ...[5, 6, 7, 8].map((i) => participant(i, 200)),
    participant(9, 200, { puuid: null, riotId: '' }), // hidden player
  ],
};

const leagueFor = (url) => {
  const puuid = decodeURIComponent(url.split('/by-puuid/')[1]);
  if (puuid === 'p3') return { body: [] };
  if (puuid === 'p4') return { body: [{ queueType: 'RANKED_FLEX_SR', tier: 'SILVER', rank: 'I', leaguePoints: 12, wins: 4, losses: 6 }] };
  return { body: [
    { queueType: 'RANKED_FLEX_SR', tier: 'GOLD', rank: 'IV', leaguePoints: 1, wins: 1, losses: 1 },
    { queueType: 'RANKED_SOLO_5x5', tier: 'DIAMOND', rank: 'II', leaguePoints: 50, wins: 30, losses: 20 },
  ] };
};

test('fetchLiveGame builds both teams with runes, spells, bans and ranks', async () => {
  const log = [];
  const fetchImpl = mockFetch([
    ['euw1.api.riotgames.com/lol/spectator/v5/active-games/by-summoner/me-puuid', { body: activeGame }],
    ['euw1.api.riotgames.com/lol/league/v4/entries/by-puuid/', leagueFor],
  ], log);
  const client = riot.createClient({ apiKey: 'RGAPI-test', fetchImpl });
  const g = await riot.fetchLiveGame(client, { puuid: ME, platform: 'euw1' }, { now: () => 5 });

  assert.equal(g.inGame, true);
  assert.equal(g.queue, 'Ranked Solo/Duo');
  assert.equal(g.gameStartTime, 1_000_000);
  assert.equal(g.teams.length, 2);
  const [blue, red] = g.teams;
  assert.equal(blue.side, 'Blue'); assert.equal(blue.mine, true);
  assert.equal(red.side, 'Red'); assert.equal(red.mine, false);
  assert.deepEqual(blue.bans, [238, 157]); // ordered by pick turn
  assert.deepEqual(red.bans, [122]); // "no ban" (-1) dropped
  assert.equal(blue.players.length, 5); assert.equal(red.players.length, 5);

  const me = blue.players[0];
  assert.equal(me.isMe, true);
  assert.equal(me.gameName, 'Player0'); assert.equal(me.tagLine, 'EUW');
  assert.deepEqual(me.perks, { keystone: 8112, primary: 8100, secondary: 8200, ids: [8112, 8126, 8138, 8135, 8226, 8237] });
  assert.equal(me.spell1Id, 4); assert.equal(me.spell2Id, 14);
  assert.deepEqual(me.rank, { queue: 'Solo/Duo', tier: 'DIAMOND', division: 'II', lp: 50, wins: 30, losses: 20, winRate: 60 });

  assert.equal(blue.players[3].rank, null); // unranked
  assert.equal(blue.players[4].rank.queue, 'Flex'); // falls back to flex
  const hidden = red.players[4];
  assert.equal(hidden.gameName, 'Hidden'); assert.equal(hidden.rank, null);

  // one spectator call + one league call per visible player, all with the key
  assert.equal(log.filter((l) => l.url.includes('/league/')).length, 9);
  assert.ok(log.every((l) => l.key === 'RGAPI-test'));
});

test('fetchLiveGame reuses cached ranks and reports "not in game" on 404', async () => {
  const log = [];
  let inGame = true;
  const fetchImpl = mockFetch([
    ['/spectator/v5/', () => (inGame ? { body: activeGame } : { status: 404 })],
    ['/league/v4/entries/by-puuid/', leagueFor],
  ], log);
  const client = riot.createClient({ apiKey: 'k', fetchImpl });
  const rankCache = new Map();
  await riot.fetchLiveGame(client, { puuid: ME, platform: 'euw1' }, { rankCache });
  log.length = 0;
  await riot.fetchLiveGame(client, { puuid: ME, platform: 'euw1' }, { rankCache });
  assert.equal(log.filter((l) => l.url.includes('/league/')).length, 0);

  inGame = false;
  const g = await riot.fetchLiveGame(client, { puuid: ME, platform: 'euw1' }, { now: () => 42 });
  assert.deepEqual(g, { inGame: false, checkedAt: 42 });
});

test('fetchLiveGame passes through key errors and needs a puuid', async () => {
  const client = riot.createClient({ apiKey: 'k', fetchImpl: mockFetch([['/spectator/', { status: 403 }]]) });
  await assert.rejects(riot.fetchLiveGame(client, { puuid: ME, platform: 'euw1' }), (e) => e.status === 403);
  await assert.rejects(riot.fetchLiveGame(client, { puuid: null, platform: 'euw1' }), /Refresh this account/);
});

test('queueName falls back to the game mode for unknown queues', () => {
  assert.equal(riot.queueName(450), 'ARAM');
  assert.equal(riot.queueName(99999, 'TUTORIAL'), 'Tutorial');
});

test('getStaticData maps champion, spell and rune ids', async () => {
  const fetchImpl = mockFetch([
    ['champion.json', { body: { data: { Ahri: { id: 'Ahri', key: '103', name: 'Ahri' } } } }],
    ['summoner.json', { body: { data: { SummonerFlash: { id: 'SummonerFlash', key: '4', name: 'Flash' } } } }],
    ['runesReforged.json', { body: [{ id: 8100, name: 'Domination', icon: 'perk-images/Styles/7200_Domination.png', slots: [{ runes: [{ id: 8112, name: 'Electrocute', icon: 'perk-images/Styles/Domination/Electrocute/Electrocute.png' }] }] }] }],
  ]);
  const sd = await riot.getStaticData('test-1', fetchImpl);
  assert.deepEqual(sd.champions['103'], { id: 'Ahri', name: 'Ahri' });
  assert.equal(sd.spells['4'].id, 'SummonerFlash');
  assert.equal(sd.runes['8112'].name, 'Electrocute');
  assert.equal(sd.runes['8100'].name, 'Domination');
});

// ---- connection: key server or own key ----
const fakeSafe = () => ({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: (s) => Buffer.from('ENC:' + Buffer.from(s).toString('hex')),
  decryptString: (b) => Buffer.from(b.toString().slice(4), 'hex').toString(),
});
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lam-'));

test('store picks the key server once it is set up, own key otherwise', () => {
  const dir = tmp();
  const s = new Store({ dir, safeStorage: fakeSafe(), builtinKey: '' });
  assert.equal(s.getSettings().hasApiKey, false);
  // an older install with only a saved key keeps working
  s.setApiKey('RGAPI-mine');
  assert.deepEqual(s.clientOptions(), { apiKey: 'RGAPI-mine' });
  assert.equal(s.getSettings().connectionMode, 'key');

  s.updateSettings({ apiMode: 'server', serverUrl: '  123.45.67.89:25565/ ' });
  assert.equal(s.getSettings().serverUrl, 'http://123.45.67.89:25565');
  assert.equal(s.getSettings().hasApiKey, false); // no access code yet
  s.setServerCode('secret-code');
  assert.deepEqual(s.clientOptions(), { server: { url: 'http://123.45.67.89:25565', code: 'secret-code' } });
  assert.equal(s.getSettings().hasApiKey, true);
  assert.ok(!fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8').includes('secret-code'));

  s.updateSettings({ apiMode: 'key' });
  assert.deepEqual(s.clientOptions(), { apiKey: 'RGAPI-mine' });
  assert.throws(() => s.updateSettings({ serverUrl: 'ftp://x' }), /http/);
  assert.equal(new Store({ dir, safeStorage: fakeSafe(), builtinKey: '' }).getSettings().matchCount, 10); // settings merge on load
});

test('built-in key is the default and is never exposed in settings', () => {
  const dir = tmp();
  const s = new Store({ dir, safeStorage: fakeSafe(), builtinKey: 'RGAPI-builtin' });
  const st = s.getSettings();
  assert.equal(st.connectionMode, 'builtin');
  assert.equal(st.hasApiKey, true);
  assert.equal(st.hasBuiltinKey, true);
  assert.ok(!JSON.stringify(st).includes('RGAPI-builtin'));
  assert.deepEqual(s.clientOptions(), { apiKey: 'RGAPI-builtin' });
  // with a built-in key, older saved choices (own key / server) are ignored
  s.setApiKey('RGAPI-mine');
  s.updateSettings({ apiMode: 'key' });
  assert.deepEqual(s.clientOptions(), { apiKey: 'RGAPI-builtin' });
  assert.equal(s.getSettings().connectionMode, 'builtin');
  assert.ok(!fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8').includes('RGAPI-builtin'));
  // a build without a built-in key falls back to the own key
  const none = new Store({ dir: tmp(), safeStorage: fakeSafe(), builtinKey: '' });
  assert.equal(none.getSettings().connectionMode, 'key');
});

test('a built-in key server is used automatically and never exposed', () => {
  const dir = tmp();
  const s = new Store({ dir, safeStorage: fakeSafe(), builtinKey: 'server 1.2.3.4:25565/ secretcode' });
  const st = s.getSettings();
  assert.equal(st.connectionMode, 'builtin');
  assert.equal(st.hasBuiltinKey, true);
  assert.equal(st.hasApiKey, true);
  assert.ok(!JSON.stringify(st).includes('secretcode'));
  assert.ok(!JSON.stringify(st).includes('1.2.3.4'));
  assert.deepEqual(s.clientOptions(), { server: { url: 'http://1.2.3.4:25565', code: 'secretcode' } });
  s.updateSettings({ matchCount: 5 });
  assert.ok(!fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8').includes('secretcode'));
});

test('builtin-key module decodes the scrambled key', () => {
  const k = require('../src/builtin-key');
  assert.ok(k === '' || /^RGAPI-[0-9a-f-]{36}$/.test(k) || /^server \S+ \S+$/.test(k));
});

test('client in server mode sends the access code to the server, never a Riot key', async () => {
  const log = [];
  const fetchImpl = async (url, opts) => {
    log.push({ url, headers: opts.headers });
    return { ok: true, status: 200, json: async () => ({ summonerLevel: 1 }), headers: { get: () => null } };
  };
  const client = riot.createClient({ server: { url: 'http://h:1', code: 'c0de' }, fetchImpl });
  await client.getSummoner('pu id', 'euw1');
  assert.deepEqual(log, [{ url: 'http://h:1/riot/euw1/lol/summoner/v4/summoners/by-puuid/pu%20id', headers: { Authorization: 'Bearer c0de' } }]);
});

test('client explains key-server errors', async () => {
  const resp = (status, headers = {}, body = {}) => async () => ({ ok: false, status, json: async () => body, headers: { get: (h) => headers[h] } });
  const mk = (f) => riot.createClient({ server: { url: 'http://h:1', code: 'x' }, fetchImpl: f });
  await assert.rejects(mk(resp(401, { 'x-lam-proxy': '1' }, { error: 'Wrong or missing access code' })).getSummoner('a', 'euw1'), /Key server: Wrong or missing access code/);
  await assert.rejects(mk(resp(403)).getSummoner('a', 'euw1'), /server’s Riot API key was rejected/);
  await assert.rejects(mk(async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); }).getSummoner('a', 'euw1'), /Can’t reach the key server.*ECONNREFUSED/);
  await assert.rejects(riot.createClient({ server: { url: 'http://h:1', code: '' } }).getSummoner('a', 'euw1'), /access code/);
});

test('accounts:live looks up the PUUID first when the account was never refreshed', async () => {
  const s = new Store({ dir: tmp(), safeStorage: fakeSafe(), builtinKey: '' });
  s.updateSettings({ apiMode: 'server', serverUrl: 'http://h:1', matchCount: 0 });
  s.setServerCode('c');
  const a = s.upsertAccount({ gameName: 'Me', tagLine: 'EUW', platform: 'euw1' });
  const calls = [];
  const fakeRiot = {
    createClient: (opts) => opts,
    fetchProfile: async (client) => { calls.push(['profile', client.server.url]); return { puuid: ME, gameName: 'Me', tagLine: 'EUW', ranked: {}, recent: [] }; },
    fetchLiveGame: async (client, acc) => { calls.push(['live', client.server.url, acc.puuid]); return { inGame: false }; },
  };
  const h = createHandlers(s, { status: () => ({}) }, { riotApi: fakeRiot });
  assert.deepEqual(await h['accounts:live'](a.id), { inGame: false });
  assert.deepEqual(calls, [['profile', 'http://h:1'], ['live', 'http://h:1', ME]]);
});

test('emblem style setting: current by default, classic when chosen, junk ignored', () => {
  const dir = tmp();
  const s = new Store({ dir, safeStorage: fakeSafe(), builtinKey: '' });
  assert.equal(s.getSettings().emblemStyle, 'new');
  s.updateSettings({ emblemStyle: 'bogus' });
  assert.equal(s.getSettings().emblemStyle, 'new');
  assert.equal(s.updateSettings({ emblemStyle: 'legacy' }).emblemStyle, 'legacy');
  assert.equal(s.updateSettings({ emblemStyle: 'old' }).emblemStyle, 'old');
  assert.equal(new Store({ dir, safeStorage: fakeSafe(), builtinKey: '' }).getSettings().emblemStyle, 'old'); // saved
});
