'use strict';
// Automatic "Pro Player" detection for the live match view.
//
// Two public sources:
//  - Leaguepedia (lol.fandom.com): the esports wiki's Players table lists each
//    pro's solo queue accounts. Downloaded once a day (~13 requests) and cached.
//  - LoLPros (lolpros.gg): tracks pros' accounts and follows their name
//    changes, so it catches renamed accounts the wiki hasn't updated yet.
//    Looked up per player when a live game is opened, cached for a day.
// Neither source is affected by the Riot API key.

const fs = require('fs');
const path = require('path');

const DAY = 24 * 60 * 60 * 1000;
const UA = 'Sigil/0.4 (personal League account manager)';
const LP_API = 'https://lol.fandom.com/api.php';
const LOLPROS_API = 'https://api.lolpros.gg/es';

// Riot platform -> the region labels Leaguepedia / LoLPros use
const REGION_OF = {
  euw1: 'EUW', eun1: 'EUNE', na1: 'NA', kr: 'KR', br1: 'BR', la1: 'LAN', la2: 'LAS', oc1: 'OCE',
  tr1: 'TR', jp1: 'JP', ru: 'RU', vn2: 'VN', me1: 'ME', ph2: 'PH', sg2: 'SG', th2: 'TH', tw2: 'TW',
};
const REGION_ALIASES = { EUNE: 'EUNE', EUN: 'EUNE', EUW: 'EUW', EU: 'EUW', NA: 'NA', KR: 'KR', KOREA: 'KR', BR: 'BR', LAN: 'LAN', LAS: 'LAS', OCE: 'OCE', OC: 'OCE', TR: 'TR', JP: 'JP', RU: 'RU', VN: 'VN', ME: 'ME', PH: 'PH', SG: 'SG', TH: 'TH', TW: 'TW', CN: 'CN' };

// Riot IDs compare case- and space-insensitively.
const norm = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
const riotKey = (name, tag) => `${norm(name)}#${norm(tag)}`;

/**
 * Leaguepedia's SoloqueueIds is free text, e.g.
 *   "'''EUW:''' G2 Caps#1323 <br>'''NA:''' G2 Caps#1324"
 *   "C9 Hjärnan, G2 HjarnanIV20,<br>G2 야난 (KR)"
 * Returns [{ name, tag, region }] (tag/region null when not given).
 */
function parseSoloqueueIds(text) {
  const out = [];
  const clean = String(text || '').replace(/'''/g, '').replace(/<\/?[a-z][^>]*>/gi, (t) => (/^<br/i.test(t) ? '\n' : ''));
  for (let line of clean.split(/\n|;/)) {
    line = line.trim();
    if (!line) continue;
    let region = null;
    const m = line.match(/^([A-Za-z]{2,5})\s*:\s*(.*)$/);
    if (m && REGION_ALIASES[m[1].toUpperCase()]) { region = REGION_ALIASES[m[1].toUpperCase()]; line = m[2]; }
    for (let item of line.split(',')) {
      let itemRegion = region;
      item = item.trim();
      const r = item.match(/\(([A-Za-z]{2,5})\)\s*$/);
      if (r && REGION_ALIASES[r[1].toUpperCase()]) { itemRegion = REGION_ALIASES[r[1].toUpperCase()]; item = item.slice(0, r.index).trim(); }
      item = item.replace(/\([^)]*\)/g, '').trim(); // "(Leonnip)" style notes
      if (!item || item.length > 40) continue;
      const hash = item.lastIndexOf('#');
      if (hash > 0) out.push({ name: item.slice(0, hash).trim(), tag: item.slice(hash + 1).trim(), region: itemRegion });
      else out.push({ name: item, tag: null, region: itemRegion });
    }
  }
  return out;
}

function withTimeout(promise, ms) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), ms); })]).finally(() => clearTimeout(t));
}

class ProDirectory {
  constructor({ dir, fetchImpl = globalThis.fetch, now = Date.now, lookupTimeoutMs = 5000, sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)), pageDelayMs = 2000 } = {}) {
    this.sleep = sleepImpl;
    this.pageDelayMs = pageDelayMs;
    this.lpFailedAt = 0;
    this.lpFile = dir ? path.join(dir, 'pros-leaguepedia.json') : null;
    this.lolprosFile = dir ? path.join(dir, 'pros-lolpros.json') : null;
    this.fetch = fetchImpl;
    this.now = now;
    this.lookupTimeoutMs = lookupTimeoutMs;
    this.lp = this.readJson(this.lpFile);
    this.lolpros = this.readJson(this.lolprosFile) || {};
    this.lpLoading = null;
    this.buildIndex();
  }

  readJson(f) { try { return f && fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null; } catch { return null; } }
  writeJson(f, v) { if (f) try { fs.writeFileSync(f, JSON.stringify(v)); } catch { /* cache only */ } }

  buildIndex() {
    this.byRiotId = new Map();
    this.byName = new Map();
    this.byLpId = new Map();
    for (const p of this.lp?.players || []) {
      this.byLpId.set(norm(p.id), p);
      for (const acc of p.ids) {
        if (acc.tag) this.byRiotId.set(riotKey(acc.name, acc.tag), p);
        else if (norm(acc.name).length >= 4) {
          const k = norm(acc.name);
          if (!this.byName.has(k)) this.byName.set(k, []);
          this.byName.get(k).push({ p, region: acc.region });
        }
      }
    }
  }

  // ---- Leaguepedia: whole list, refreshed daily ----
  async refreshLeaguepedia({ force = false } = {}) {
    if (!force && this.lp && this.now() - this.lp.fetchedAt < DAY) return this.lp;
    if (this.lpLoading) return this.lpLoading;
    // after a failure, wait an hour before hammering the wiki again
    if (!force && this.now() - this.lpFailedAt < 60 * 60 * 1000) return this.lp;
    this.lpLoading = (async () => {
      const players = [];
      for (let offset = 0; offset < 20000; offset += 500) {
        const qs = new URLSearchParams({
          action: 'cargoquery', format: 'json', tables: 'Players', limit: '500', offset: String(offset),
          fields: 'ID,Player,Team,Role,SoloqueueIds,Stream,Lolpros,IsRetired',
          where: "SoloqueueIds IS NOT NULL AND SoloqueueIds != ''", order_by: 'Players._pageID',
        });
        if (offset) await this.sleep(this.pageDelayMs); // be gentle: the wiki rate-limits anonymous queries
        let body;
        for (let attempt = 0; ; attempt++) {
          const res = await this.fetch(`${LP_API}?${qs}`, { headers: { 'User-Agent': UA } });
          if (!res.ok && res.status !== 429) throw new Error(`Leaguepedia HTTP ${res.status}`);
          body = res.status === 429 ? { error: { code: 'ratelimited' } } : await res.json();
          if (Array.isArray(body.cargoquery)) break;
          const limited = res.status === 429 || /ratelimit/i.test(body.error?.code || '') || /rate limit/i.test(body.error?.info || '');
          if (!limited || attempt >= 4) throw new Error(body.error?.info || 'Leaguepedia returned no data');
          await this.sleep(15000 * (attempt + 1));
        }
        for (const { title: r } of body.cargoquery) {
          const ids = parseSoloqueueIds(r.SoloqueueIds);
          if (!ids.length) continue;
          players.push({
            id: r.ID, page: r.Player, team: r.Team || '', role: r.Role || '', retired: r.IsRetired === '1',
            stream: /^https:\/\//.test(r.Stream || '') ? r.Stream.split(/\s|<|,/)[0] : '',
            lolpros: /^https:\/\/lolpros\.gg\//.test(r.Lolpros || '') ? r.Lolpros : '', ids,
          });
        }
        if (body.cargoquery.length < 500) break;
      }
      this.lp = { fetchedAt: this.now(), players };
      this.writeJson(this.lpFile, this.lp);
      this.buildIndex();
      return this.lp;
    })().catch((e) => { this.lpFailedAt = this.now(); throw e; }).finally(() => { this.lpLoading = null; });
    return this.lpLoading;
  }

  // ---- LoLPros: per Riot ID, cached a day ----
  async lookupLolpros(gameName, tagLine) {
    const key = riotKey(gameName, tagLine);
    const hit = this.lolpros[key];
    if (hit && this.now() - hit.at < DAY) return hit.pro;
    const res = await this.fetch(`${LOLPROS_API}/search?query=${encodeURIComponent(`${gameName}#${tagLine}`)}`, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
    if (!res.ok) throw new Error(`LoLPros HTTP ${res.status}`);
    const list = await res.json();
    let pro = null;
    for (const p of Array.isArray(list) ? list : []) {
      const accs = p.league_player?.accounts || [];
      if (accs.some((a) => riotKey(a.gamename, a.tagline) === key)) {
        pro = {
          name: p.name, slug: p.slug, role: (p.league_player.position || '').replace(/^\d+_/, ''),
          twitch: p.social_media?.twitch ? `https://www.twitch.tv/${encodeURIComponent(p.social_media.twitch)}` : '',
          leaguepedia: p.social_media?.leaguepedia || '',
        };
        break;
      }
    }
    this.lolpros[key] = { at: this.now(), pro };
    // keep the cache small
    const keys = Object.keys(this.lolpros);
    if (keys.length > 3000) for (const k of keys.slice(0, keys.length - 3000)) delete this.lolpros[k];
    this.writeJson(this.lolprosFile, this.lolpros);
    return pro;
  }

  fromLeaguepedia(p, matchedBy) {
    return {
      name: p.id, team: p.team, role: p.role, retired: p.retired, stream: p.stream,
      link: p.lolpros || `https://lol.fandom.com/wiki/${encodeURIComponent(p.page.replace(/ /g, '_'))}`,
      source: 'Leaguepedia', matchedBy,
    };
  }

  /** Find the pro (or null) behind one Riot ID on a platform. */
  async find(gameName, tagLine, platform) {
    if (!gameName) return null;
    const region = REGION_OF[platform] || null;
    const exact = tagLine ? this.byRiotId.get(riotKey(gameName, tagLine)) : null;
    let lolpros = null;
    if (tagLine) {
      try { lolpros = await withTimeout(this.lookupLolpros(gameName, tagLine), this.lookupTimeoutMs); } catch { /* source down: use what we have */ }
    }
    if (lolpros) {
      const lp = (lolpros.leaguepedia && this.byLpId.get(norm(lolpros.leaguepedia))) || exact;
      return {
        name: lolpros.name, team: lp?.team || '', role: lp?.role || lolpros.role, retired: lp?.retired || false,
        stream: lolpros.twitch || lp?.stream || '', link: `https://lolpros.gg/player/${encodeURIComponent(lolpros.slug)}`,
        source: 'LoLPros', matchedBy: 'riotId',
      };
    }
    if (exact) return this.fromLeaguepedia(exact, 'riotId');
    // older wiki entries list names without a #tag: match by name in the same region
    const cands = (this.byName.get(norm(gameName)) || []).filter((c) => !c.region || c.region === region);
    if (cands.length === 1) return this.fromLeaguepedia(cands[0].p, 'name');
    return null;
  }

  /** Adds `pro` to each player of a live game. Never throws. */
  async annotate(game, platform) {
    if (!game?.inGame) return game;
    // the first download can take a while (rate limits): wait a little, then
    // carry on with LoLPros and whatever is cached; it finishes in the background
    const lp = this.refreshLeaguepedia().catch(() => {});
    await Promise.race([lp, this.sleep(this.lp ? 0 : 8000)]);
    const players = game.teams.flatMap((t) => t.players);
    const queue = players.filter((p) => !p.bot);
    const workers = Array.from({ length: 3 }, async () => {
      while (queue.length) {
        const p = queue.shift();
        try { p.pro = await this.find(p.gameName, p.tagLine, platform); } catch { p.pro = null; }
      }
    });
    await Promise.all(workers);
    return game;
  }
}

module.exports = { ProDirectory, parseSoloqueueIds, riotKey, REGION_OF };
