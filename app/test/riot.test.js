'use strict';
const test = require('node:test');
const assert = require('node:assert');
const riot = require('../src/riot');

function mockFetch(routes, log = []) {
  return async (url, opts) => {
    log.push({ url, key: opts?.headers?.['X-Riot-Token'] });
    for (const [pattern, handler] of routes) {
      if (url.includes(pattern)) {
        const r = typeof handler === 'function' ? handler() : handler;
        const status = r.status ?? 200;
        return { ok: status < 400, status, json: async () => r.body, headers: { get: (h) => r.headers?.[h] } };
      }
    }
    throw new Error('unmocked ' + url);
  };
}

const PUUID = 'abc-puuid';
const match = (id, win, extra = {}) => ({
  metadata: { matchId: id },
  info: { queueId: 420, gameEndTimestamp: 1, participants: [
    { puuid: 'other', win: !win },
    { puuid: PUUID, win, championName: 'Ahri', kills: 5, deaths: 2, assists: 7, ...extra },
  ] },
});

test('fetchProfile combines account, summoner, league and matches with correct routing', async () => {
  const log = [];
  const fetchImpl = mockFetch([
    ['europe.api.riotgames.com/riot/account/v1/accounts/by-riot-id/Faker%20Jr/EUW', { body: { puuid: PUUID, gameName: 'Faker Jr', tagLine: 'EUW' } }],
    ['euw1.api.riotgames.com/lol/summoner/v4/summoners/by-puuid/', { body: { summonerLevel: 312, profileIconId: 4568 } }],
    ['euw1.api.riotgames.com/lol/league/v4/entries/by-puuid/', { body: [
      { queueType: 'RANKED_SOLO_5x5', tier: 'EMERALD', rank: 'II', leaguePoints: 45, wins: 60, losses: 40, hotStreak: true },
      { queueType: 'RANKED_FLEX_SR', tier: 'GOLD', rank: 'I', leaguePoints: 0, wins: 3, losses: 7 },
      { queueType: 'CHERRY', tier: 'X', rank: 'I', leaguePoints: 0, wins: 1, losses: 1 },
      { queueType: 'RANKED_TEAM_5x5', tier: 'GRANDMASTER', rank: 'I', leaguePoints: 410, wins: 20, losses: 5 },
    ] }],
    ['europe.api.riotgames.com/lol/match/v5/matches/by-puuid/', { body: ['EUW1_1', 'EUW1_2', 'EUW1_3'] }],
    ['matches/EUW1_1', { body: match('EUW1_1', true) }],
    ['matches/EUW1_2', { body: match('EUW1_2', false) }],
    ['matches/EUW1_3', { body: match('EUW1_3', false, { gameEndedInEarlySurrender: true }) }],
  ], log);
  const client = riot.createClient({ apiKey: 'RGAPI-test', fetchImpl });
  const cache = new Map();
  const p = await riot.fetchProfile(client, { gameName: 'Faker Jr', tagLine: 'EUW', platform: 'euw1' }, { matchCount: 3, matchCache: cache });

  assert.equal(p.puuid, PUUID);
  assert.equal(p.level, 312);
  assert.equal(p.profileIconId, 4568);
  assert.deepEqual(p.ranked.RANKED_SOLO_5x5, { queue: 'Solo/Duo', queueType: 'RANKED_SOLO_5x5', tier: 'EMERALD', division: 'II', lp: 45, wins: 60, losses: 40, winRate: 60, hotStreak: true });
  assert.equal(p.ranked.RANKED_FLEX_SR.winRate, 30);
  assert.equal(p.ranked.CHERRY, undefined);
  // Ranked 5s: filed under RANKED_5S, real queueType kept for cutoff lookups
  assert.equal(p.ranked.RANKED_5S.queue, '5s');
  assert.equal(p.ranked.RANKED_5S.queueType, 'RANKED_TEAM_5x5');
  assert.equal(p.recent.length, 3);
  assert.deepEqual(p.recentRecord, { wins: 1, losses: 1 }); // remake excluded
  assert.ok(log.every((l) => l.key === 'RGAPI-test'));
  assert.equal(cache.size, 3);

  // second call with known puuid skips account lookup and cached matches
  log.length = 0;
  await riot.fetchProfile(client, { platform: 'euw1' }, { matchCount: 3, matchCache: cache, puuid: PUUID });
  assert.ok(!log.some((l) => l.url.includes('/riot/account/')));
  assert.ok(!log.some((l) => /matches\/EUW1_\d$/.test(l.url)));
});

test('OCE uses sea for matches and asia for account', async () => {
  const log = [];
  const fetchImpl = mockFetch([
    ['asia.api.riotgames.com/riot/account', { body: { puuid: PUUID } }],
    ['oc1.api.riotgames.com/lol/summoner', { body: { summonerLevel: 1, profileIconId: 1 } }],
    ['oc1.api.riotgames.com/lol/league', { body: [] }],
    ['sea.api.riotgames.com/lol/match/v5/matches/by-puuid', { body: [] }],
  ], log);
  const p = await riot.fetchProfile(riot.createClient({ apiKey: 'k', fetchImpl }), { gameName: 'a', tagLine: 'OCE', platform: 'oc1' });
  assert.deepEqual(p.ranked, {});
  assert.equal(log.length, 4);
});

test('retries on 429 then explains 403', async () => {
  let n = 0;
  const fetchImpl = mockFetch([['summoner', () => (++n === 1 ? { status: 429, headers: { 'retry-after': '1' } } : { status: 403 })]]);
  const slept = [];
  const client = riot.createClient({ apiKey: 'k', fetchImpl, sleepImpl: async (ms) => slept.push(ms) });
  await assert.rejects(client.getSummoner('x', 'na1'), (e) => e.status === 403 && /expire/.test(e.message));
  assert.deepEqual(slept, [1000]);
});

test('missing api key fails fast', async () => {
  const client = riot.createClient({ apiKey: '', fetchImpl: () => { throw new Error('should not fetch'); } });
  await assert.rejects(client.getSummoner('x', 'na1'), (e) => e.status === 401);
});

test('apex cutoffs: LP of the last player who fits each tier, with Riot minimums', () => {
  const lp = (...xs) => xs.map((leaguePoints) => ({ leaguePoints }));
  // 2 Challenger slots, 3 Grandmaster slots; a Master player has climbed past some of them
  const c = riot.computeApexCutoffs(lp(1500, 900), lp(950, 700, 600), lp(820, 300, 100));
  assert.equal(c.challenger, 950); // 2nd best of all Master+
  assert.equal(c.grandmaster, 700); // 5th best
  assert.deepEqual([c.challengerSlots, c.grandmasterSlots, c.apexPlayers], [2, 3, 8]);
  // small ladders fall back to the minimum LP for each tier
  const low = riot.computeApexCutoffs(lp(450), lp(150), lp(90));
  assert.equal(low.challenger, 500);
  assert.equal(low.grandmaster, 200);
  assert.deepEqual([riot.computeApexCutoffs([], [], []).challenger, riot.computeApexCutoffs([], [], []).grandmaster], [500, 200]);
});

test('fetchApexCutoffs asks for all three apex leagues in the queue', async () => {
  const calls = [];
  const client = { getApexLeague: async (tier, queue, platform) => { calls.push([tier, queue, platform]); return { entries: [{ leaguePoints: tier === 'CHALLENGER' ? 1000 : 300 }] }; } };
  const c = await riot.fetchApexCutoffs(client, 'euw1', 'RANKED_SOLO_5x5', () => 42);
  assert.deepEqual(calls.map((x) => x[0]).sort(), ['CHALLENGER', 'GRANDMASTER', 'MASTER']);
  assert.ok(calls.every((x) => x[1] === 'RANKED_SOLO_5x5' && x[2] === 'euw1'));
  assert.equal(c.challenger, 1000);
  assert.equal(c.fetchedAt, 42);
  await assert.rejects(riot.fetchApexCutoffs(client, 'euw1', 'RANKED_TFT'));
});

test('rankedKey files Summoner\'s Rift ranked queues under the card keys', () => {
  assert.equal(riot.rankedKey('RANKED_SOLO_5x5'), 'RANKED_SOLO_5x5');
  assert.equal(riot.rankedKey('RANKED_FLEX_SR'), 'RANKED_FLEX_SR');
  assert.equal(riot.rankedKey('RANKED_TEAM_5x5'), 'RANKED_5S');
  assert.equal(riot.rankedKey('RANKED_TFT'), null);
  assert.equal(riot.rankedKey('RANKED_FLEX_TT'), null);
  assert.equal(riot.rankedKey('CHERRY'), null);
});
