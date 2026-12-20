'use strict';
// Riot API client. Runs in the Electron main process only, so the API key
// never reaches the renderer.

const PLATFORMS = {
  na1:  { label: 'North America', account: 'americas', match: 'americas' },
  br1:  { label: 'Brazil', account: 'americas', match: 'americas' },
  la1:  { label: 'LAN', account: 'americas', match: 'americas' },
  la2:  { label: 'LAS', account: 'americas', match: 'americas' },
  euw1: { label: 'EU West', account: 'europe', match: 'europe' },
  eun1: { label: 'EU Nordic & East', account: 'europe', match: 'europe' },
  tr1:  { label: 'Turkey', account: 'europe', match: 'europe' },
  ru:   { label: 'Russia', account: 'europe', match: 'europe' },
  me1:  { label: 'Middle East', account: 'europe', match: 'europe' },
  kr:   { label: 'Korea', account: 'asia', match: 'asia' },
  jp1:  { label: 'Japan', account: 'asia', match: 'asia' },
  oc1:  { label: 'Oceania', account: 'asia', match: 'sea' },
  ph2:  { label: 'Philippines', account: 'asia', match: 'sea' },
  sg2:  { label: 'Singapore', account: 'asia', match: 'sea' },
  th2:  { label: 'Thailand', account: 'asia', match: 'sea' },
  tw2:  { label: 'Taiwan', account: 'asia', match: 'sea' },
  vn2:  { label: 'Vietnam', account: 'asia', match: 'sea' },
};

const QUEUE_NAMES = {
  RANKED_SOLO_5x5: 'Solo/Duo',
  RANKED_FLEX_SR: 'Flex',
  RANKED_5S: '5s',
};

// Ranked 5s (queue 710) is newer than Riot's docs and its league-v4
// queueType name isn't documented, so any other Summoner's Rift ranked
// queue Riot returns is filed under RANKED_5S. The real name is kept on the
// entry (queueType) for the apex cutoff lookup.
function rankedKey(queueType) {
  if (typeof queueType !== 'string') return null;
  if (queueType === 'RANKED_SOLO_5x5' || queueType === 'RANKED_FLEX_SR' || queueType === 'RANKED_5S') return queueType;
  if (/^RANKED_/.test(queueType) && !/TFT|FLEX_TT|CHERRY|ARENA/i.test(queueType)) return 'RANKED_5S';
  return null;
}

class RiotApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function explainStatus(status) {
  switch (status) {
    case 400: return 'Bad request';
    case 401: return 'API key missing or invalid';
    case 403: return 'API key rejected (dev keys expire every 24 hours — get a new one at developer.riotgames.com)';
    case 404: return 'Not found (check the Riot ID, tag and region)';
    case 429: return 'Rate limited by Riot, try again in a minute';
    default: return status >= 500 ? 'Riot API is having problems' : `HTTP ${status}`;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Errors when calls go through your key server instead of straight to Riot.
async function serverError(res) {
  if (res.headers?.get?.('x-lam-proxy')) {
    let msg = '';
    try { msg = (await res.json()).error; } catch { /* no body */ }
    return new RiotApiError(res.status, `Key server: ${msg || `HTTP ${res.status}`}`);
  }
  if (res.status === 401 || res.status === 403) {
    return new RiotApiError(res.status, 'The key server’s Riot API key was rejected. Update RIOT_API_KEY on the server and restart it.');
  }
  return new RiotApiError(res.status, explainStatus(res.status));
}

// Sent to the key server with every call ("electron/0.6.2"), so it can tell
// which app and version is asking. Set by main.js; the web version sends none.
let appTag = null;
function setAppTag(tag) { appTag = tag || null; }
const tagHeader = () => (appTag ? { 'X-Sigil-App': appTag } : {});

/**
 * apiKey: call Riot directly with your own key.
 * server: { url, code } call Riot through your key server, which adds the key.
 */
function createClient({ apiKey, server, fetchImpl = globalThis.fetch, maxRetries = 3, sleepImpl = sleep } = {}) {
  async function get(host, path) {
    let url;
    let headers;
    if (server) {
      if (!server.url) throw new RiotApiError(400, 'Set the key server address in Settings');
      if (!server.code) throw new RiotApiError(401, 'Enter the key server’s access code in Settings');
      url = `${server.url}/riot/${host}${path}`;
      headers = { Authorization: `Bearer ${server.code}`, ...tagHeader() };
    } else {
      if (!apiKey) throw new RiotApiError(401, explainStatus(401));
      url = `https://${host}.api.riotgames.com${path}`;
      headers = { 'X-Riot-Token': apiKey };
    }
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetchImpl(url, { headers });
      } catch (e) {
        if (server) throw new RiotApiError(0, `Can’t reach the key server at ${server.url} (${e.cause?.code || e.message})`);
        throw e;
      }
      if (res.ok) return res.json();
      if (res.status === 429 && attempt < maxRetries) {
        const retryAfter = Number(res.headers?.get?.('retry-after')) || 2;
        await sleepImpl(retryAfter * 1000);
        continue;
      }
      throw server ? await serverError(res) : new RiotApiError(res.status, explainStatus(res.status));
    }
  }

  function routes(platform) {
    const p = PLATFORMS[platform];
    if (!p) throw new Error(`Unknown region "${platform}"`);
    return p;
  }

  const enc = encodeURIComponent;

  return {
    getAccount: (gameName, tagLine, platform) =>
      get(routes(platform).account, `/riot/account/v1/accounts/by-riot-id/${enc(gameName)}/${enc(tagLine)}`),
    getSummoner: (puuid, platform) =>
      get(platform, `/lol/summoner/v4/summoners/by-puuid/${enc(puuid)}`),
    getLeagueEntries: (puuid, platform) =>
      get(platform, `/lol/league/v4/entries/by-puuid/${enc(puuid)}`),
    getMatchIds: (puuid, platform, count) =>
      get(routes(platform).match, `/lol/match/v5/matches/by-puuid/${enc(puuid)}/ids?start=0&count=${count}`),
    getMatch: (matchId, platform) =>
      get(routes(platform).match, `/lol/match/v5/matches/${enc(matchId)}`),
    // Spectator-V5: the game this player is in right now (404 = not in a game)
    getActiveGame: (puuid, platform) =>
      get(routes(platform) && platform, `/lol/spectator/v5/active-games/by-summoner/${enc(puuid)}`),
    // League-V4: everyone in Challenger, Grandmaster or Master for one queue
    getApexLeague: (tier, queue, platform) =>
      get(routes(platform) && platform, `/lol/league/v4/${APEX_LEAGUES[tier]}/by-queue/${enc(queue)}`),
  };
}

const APEX_LEAGUES = { CHALLENGER: 'challengerleagues', GRANDMASTER: 'grandmasterleagues', MASTER: 'masterleagues' };
// Riot's minimum LP to be placed in each tier at the daily update.
const APEX_MIN_LP = { GRANDMASTER: 200, CHALLENGER: 500 };

/**
 * LP needed for Grandmaster and Challenger in one region and queue.
 * Riot fills the apex tiers once a day from the top of the ladder: Challenger
 * takes the best N players of Master+, Grandmaster the next M (N and M are
 * the region's slot counts, read here from how many players each tier holds
 * now), with a minimum LP for each. So the cutoff is the LP of the last
 * player who would fit, or that minimum if it's higher.
 */
function computeApexCutoffs(challenger, grandmaster, master) {
  const lps = [...challenger, ...grandmaster, ...master].map((e) => Number(e.leaguePoints) || 0).sort((a, b) => b - a);
  const lpAt = (n) => (n > 0 && n <= lps.length ? lps[n - 1] : 0);
  return {
    challenger: Math.max(APEX_MIN_LP.CHALLENGER, lpAt(challenger.length)),
    grandmaster: Math.max(APEX_MIN_LP.GRANDMASTER, lpAt(challenger.length + grandmaster.length)),
    challengerSlots: challenger.length,
    grandmasterSlots: grandmaster.length,
    apexPlayers: lps.length,
  };
}

async function fetchApexCutoffs(client, platform, queue, now = Date.now) {
  if (!rankedKey(queue)) throw new Error(`Unknown queue "${queue}"`);
  const [c, g, m] = await Promise.all(['CHALLENGER', 'GRANDMASTER', 'MASTER'].map((t) => client.getApexLeague(t, queue, platform)));
  return { platform, queue, ...computeApexCutoffs(c?.entries || [], g?.entries || [], m?.entries || []), fetchedAt: now() };
}

function summarizeMatch(match, puuid) {
  const me = match.info.participants.find((p) => p.puuid === puuid);
  if (!me) return null;
  return {
    id: match.metadata.matchId,
    win: !!me.win,
    remake: !!me.gameEndedInEarlySurrender,
    champion: me.championName,
    championId: me.championId,
    kills: me.kills, deaths: me.deaths, assists: me.assists,
    queueId: match.info.queueId,
    endedAt: match.info.gameEndTimestamp || match.info.gameCreation,
  };
}

/**
 * Fetch everything the dashboard shows for one account.
 * matchCache: a Map-like object (get/set) of matchId -> summary, so finished
 * matches (which never change) are only downloaded once.
 */
async function fetchProfile(client, { gameName, tagLine, platform }, { matchCount = 10, matchCache = new Map(), puuid: knownPuuid } = {}) {
  let puuid = knownPuuid;
  let account = null;
  if (!puuid) {
    account = await client.getAccount(gameName, tagLine, platform);
    puuid = account.puuid;
  }
  const [summoner, entries] = await Promise.all([
    client.getSummoner(puuid, platform),
    client.getLeagueEntries(puuid, platform),
  ]);

  const ranked = {};
  for (const e of entries) {
    const key = rankedKey(e.queueType);
    if (!key) continue;
    ranked[key] = {
      queue: QUEUE_NAMES[key], queueType: e.queueType,
      tier: e.tier, division: e.rank, lp: e.leaguePoints,
      wins: e.wins, losses: e.losses,
      winRate: e.wins + e.losses ? Math.round((e.wins / (e.wins + e.losses)) * 100) : 0,
      hotStreak: !!e.hotStreak,
    };
  }

  let recent = [];
  if (matchCount > 0) {
    const ids = await client.getMatchIds(puuid, platform, matchCount);
    for (const id of ids) {
      let s = matchCache.get(id);
      if (!s) {
        s = summarizeMatch(await client.getMatch(id, platform), puuid);
        if (s) matchCache.set(id, s);
      }
      if (s) recent.push(s);
    }
  }
  const counted = recent.filter((m) => !m.remake);
  const recentWins = counted.filter((m) => m.win).length;

  return {
    puuid,
    gameName: account?.gameName ?? gameName,
    tagLine: account?.tagLine ?? tagLine,
    level: summoner.summonerLevel,
    profileIconId: summoner.profileIconId,
    ranked,
    recent,
    recentRecord: { wins: recentWins, losses: counted.length - recentWins },
    fetchedAt: Date.now(),
  };
}

// Queue ids from https://static.developer.riotgames.com/docs/lol/queues.json
const GAME_QUEUES = {
  0: 'Custom', 400: 'Normal Draft', 420: 'Ranked Solo/Duo', 430: 'Normal Blind', 440: 'Ranked Flex',
  450: 'ARAM', 480: 'Swiftplay', 490: 'Quickplay', 700: 'Clash', 710: 'Ranked 5s', 720: 'ARAM Clash', 830: 'Co-op vs AI (Intro)',
  840: 'Co-op vs AI (Beginner)', 850: 'Co-op vs AI (Intermediate)', 870: 'Co-op vs AI (Intro)',
  880: 'Co-op vs AI (Beginner)', 890: 'Co-op vs AI (Intermediate)', 900: 'ARURF', 1020: 'One for All',
  1300: 'Nexus Blitz', 1400: 'Ultimate Spellbook', 1700: 'Arena', 1710: 'Arena', 1900: 'URF',
  2300: 'Brawl', 2400: 'ARAM: Mayhem', 3100: 'Custom',
};

function queueName(queueId, gameMode) {
  if (GAME_QUEUES[queueId]) return GAME_QUEUES[queueId];
  if (gameMode) return gameMode.charAt(0) + gameMode.slice(1).toLowerCase();
  return 'Game';
}

function soloRank(entries) {
  const pick = entries.find((e) => e.queueType === 'RANKED_SOLO_5x5') || entries.find((e) => e.queueType === 'RANKED_FLEX_SR');
  if (!pick) return null;
  const games = pick.wins + pick.losses;
  return {
    queue: QUEUE_NAMES[pick.queueType], tier: pick.tier, division: pick.rank, lp: pick.leaguePoints,
    wins: pick.wins, losses: pick.losses, winRate: games ? Math.round((pick.wins / games) * 100) : 0,
  };
}

/**
 * The live game a player is in, with both teams and each player's rank.
 * Returns { inGame: false } when they aren't in a game.
 * rankCache: Map of puuid -> { rank, at } so reopening the view doesn't
 * spend 10 calls again within a few minutes.
 */
async function fetchLiveGame(client, { puuid, platform }, { rankCache = new Map(), rankTtlMs = 5 * 60_000, now = Date.now } = {}) {
  if (!puuid) throw new Error('Refresh this account first so the app knows its PUUID');
  let game;
  try {
    game = await client.getActiveGame(puuid, platform);
  } catch (e) {
    if (e.status === 404) return { inGame: false, checkedAt: now() };
    throw e;
  }

  const players = await Promise.all((game.participants || []).map(async (p) => {
    let rank = null;
    let rankError = null;
    if (p.puuid && !p.bot) {
      const hit = rankCache.get(p.puuid);
      if (hit && now() - hit.at < rankTtlMs) rank = hit.rank;
      else {
        try {
          rank = soloRank(await client.getLeagueEntries(p.puuid, platform));
          rankCache.set(p.puuid, { rank, at: now() });
        } catch (e) { rankError = e.message; }
      }
    }
    const [gameName, tagLine] = String(p.riotId || '').split('#');
    return {
      puuid: p.puuid || null,
      gameName: gameName || (p.bot ? 'Bot' : 'Hidden'),
      tagLine: tagLine || '',
      teamId: p.teamId,
      championId: p.championId,
      spell1Id: p.spell1Id,
      spell2Id: p.spell2Id,
      profileIconId: p.profileIconId,
      bot: !!p.bot,
      perks: p.perks ? { keystone: p.perks.perkIds?.[0] ?? null, primary: p.perks.perkStyle ?? null, secondary: p.perks.perkSubStyle ?? null, ids: p.perks.perkIds || [] } : null,
      rank,
      rankError,
      isMe: p.puuid === puuid,
    };
  }));

  const teamIds = [...new Set(players.map((p) => p.teamId))].sort((a, b) => a - b);
  const myTeam = players.find((p) => p.isMe)?.teamId;
  const teams = teamIds.map((id) => ({
    teamId: id,
    side: id === 100 ? 'Blue' : id === 200 ? 'Red' : `Team ${id}`,
    mine: id === myTeam,
    players: players.filter((p) => p.teamId === id),
    bans: (game.bannedChampions || []).filter((b) => b.teamId === id && b.championId > 0).sort((a, b) => a.pickTurn - b.pickTurn).map((b) => b.championId),
  }));

  return {
    inGame: true,
    gameId: game.gameId,
    queueId: game.gameQueueConfigId,
    queue: queueName(game.gameQueueConfigId, game.gameMode),
    gameMode: game.gameMode,
    mapId: game.mapId,
    // gameStartTime is 0 while players are still loading in
    gameStartTime: game.gameStartTime || null,
    gameLength: game.gameLength || 0,
    teams,
    checkedAt: now(),
  };
}

// Data Dragon lookups (champion/spell/rune id -> image), fetched once per version.
const staticCache = new Map();
async function getStaticData(version, fetchImpl = globalThis.fetch) {
  if (staticCache.has(version)) return staticCache.get(version);
  const base = `https://ddragon.leagueoflegends.com/cdn/${version}/data/en_US`;
  const load = async (url) => { const r = await fetchImpl(url); if (!r.ok) throw new Error(`Data Dragon HTTP ${r.status}`); return r.json(); };
  const [champs, spells, runes] = await Promise.all([
    load(`${base}/champion.json`), load(`${base}/summoner.json`), load(`${base}/runesReforged.json`),
  ]);
  const data = { champions: {}, spells: {}, runes: {} };
  for (const c of Object.values(champs.data)) data.champions[c.key] = { id: c.id, name: c.name };
  for (const s of Object.values(spells.data)) data.spells[s.key] = { id: s.id, name: s.name };
  for (const tree of runes) {
    data.runes[tree.id] = { name: tree.name, icon: tree.icon };
    for (const slot of tree.slots) for (const r of slot.runes) data.runes[r.id] = { name: r.name, icon: r.icon };
  }
  staticCache.set(version, data);
  return data;
}

// Settings "Test connection": checks the server is up and the code is right.
async function checkServer(server, fetchImpl = globalThis.fetch) {
  if (!server?.url) throw new Error('Set the key server address first');
  let res;
  try {
    res = await fetchImpl(`${server.url}/check`, { headers: { Authorization: `Bearer ${server.code || ''}`, ...tagHeader() } });
  } catch (e) {
    throw new Error(`Can’t reach ${server.url} (${e.cause?.code || e.message})`);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

let ddragonVersion = null;
async function getDdragonVersion(fetchImpl = globalThis.fetch) {
  if (ddragonVersion) return ddragonVersion;
  try {
    const res = await fetchImpl('https://ddragon.leagueoflegends.com/api/versions.json');
    ddragonVersion = (await res.json())[0];
  } catch {
    ddragonVersion = '14.24.1'; // fallback if offline
  }
  return ddragonVersion;
}

function profileIconUrl(version, iconId) {
  return `https://ddragon.leagueoflegends.com/cdn/${version}/img/profileicon/${iconId}.png`;
}

function championIconUrl(version, championName) {
  return `https://ddragon.leagueoflegends.com/cdn/${version}/img/champion/${championName}.png`;
}

module.exports = {
  PLATFORMS, QUEUE_NAMES, GAME_QUEUES, rankedKey, RiotApiError,
  createClient, fetchProfile, summarizeMatch, computeApexCutoffs, fetchApexCutoffs, APEX_MIN_LP, fetchLiveGame, queueName, soloRank, getStaticData, checkServer,
  getDdragonVersion, profileIconUrl, championIconUrl, setAppTag,
};
