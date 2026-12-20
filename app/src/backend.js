'use strict';
// Handlers shared by the desktop app (Electron IPC) and the browser version (HTTP).
const riot = require('./riot');
const appearance = require('./appearance');

function createHandlers(store, emblems, { riotApi = riot, pros = null } = {}) {
  const rankCache = new Map();
  // Apex cutoffs per region+queue. Riot only moves players between apex tiers
  // once a day, and the Master list is big, so fetch each at most every 30 min.
  const CUTOFF_TTL_MS = 30 * 60_000;
  const cutoffCache = new Map();

  function apexCutoffs(platform, queue) {
    const key = `${platform}:${queue}`;
    const hit = cutoffCache.get(key);
    if (hit && (hit.pending || Date.now() - hit.at < CUTOFF_TTL_MS)) return hit.promise;
    const client = riotApi.createClient(store.clientOptions());
    const promise = riotApi.fetchApexCutoffs(client, platform, queue);
    const entry = { promise, pending: true, at: 0 };
    cutoffCache.set(key, entry);
    promise.then(() => { entry.pending = false; entry.at = Date.now(); }, () => cutoffCache.delete(key));
    return promise;
  }

  async function liveGame(id) {
    const a = store.find(id);
    if (!a.puuid) await refreshAccount(id);
    const acc = store.find(id);
    const client = riotApi.createClient(store.clientOptions());
    const game = await riotApi.fetchLiveGame(client, acc, { rankCache });
    if (pros) await pros.annotate(game, acc.platform);
    return game;
  }

  async function refreshAccount(id) {
    const a = store.find(id);
    if (!a.gameName || !a.tagLine) throw new Error('Set a Riot ID (name#tag) to load stats');
    const client = riotApi.createClient(store.clientOptions());
    const profile = await riotApi.fetchProfile(client, a, {
      matchCount: store.data.settings.matchCount,
      matchCache: store.matchCache,
      puuid: a.puuid,
    });
    store.saveMatchCache();
    return store.setProfile(id, profile);
  }

  return {
    'meta:get': async () => ({
      colorKeys: appearance.COLOR_KEYS,
      presets: appearance.PRESETS,
      presetExtras: appearance.PRESET_EXTRAS,
      defaults: appearance.DEFAULT_APPEARANCE,
      platforms: riot.PLATFORMS,
      ddragonVersion: await riot.getDdragonVersion(),
      emblems: emblems.status(),
    }),
    'emblems:status': () => emblems.status(),
    'emblems:download': () => emblems.download(),
    'settings:get': () => store.getSettings(),
    'settings:update': (patch) => store.updateSettings(patch),
    'settings:setApiKey': (key) => { store.setApiKey(key); return store.getSettings(); },
    'settings:setServerCode': (code) => { store.setServerCode(code); return store.getSettings(); },
    'settings:testServer': async () => riotApi.checkServer(store.clientOptions().server),
    'static:get': async () => riot.getStaticData(await riot.getDdragonVersion()),

    'appearance:get': () => store.getAppearance(),
    'appearance:update': (patch) => store.updateAppearance(patch),
    'appearance:reset': () => store.resetAppearance(),
    'appearance:clearBackground': () => store.clearBackground(),

    'accounts:list': () => store.listAccounts(),
    'accounts:save': (input) => store.upsertAccount(input),
    'accounts:delete': (id) => store.deleteAccount(id),
    'accounts:reorder': (ids) => store.reorder(ids),
    'accounts:refresh': (id) => refreshAccount(id),
    'accounts:live': (id) => liveGame(id),
    'ladder:cutoffs': (platform, queue) => apexCutoffs(platform, queue),

  };
}

module.exports = { createHandlers };
