'use strict';
// Stream tracker: follows the ranked games of the accounts you turn it on for,
// keeps a session (LP and wins/losses since it started, "Today" by default)
// and works out how much LP each game gave. Its overlay is a page OBS shows as
// a Browser source; overlay-server.js serves it on this PC.
//
// Riot doesn't say how much LP a game gave, so the tracker watches LP while
// Sigil runs: when exactly one game finishes between two checks, the LP
// difference is that game's. Games played while Sigil was closed show W or L.
//
// Tracking can only be turned on for an account that proved it's yours: it
// had the Ancient Golem icon on when you clicked Verify (see verify()).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TIERS = ['IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER'];
const APEX = new Set(['MASTER', 'GRANDMASTER', 'CHALLENGER']);
const DIVISIONS = { IV: 0, III: 1, II: 2, I: 3 };
const QUEUES = {
  solo: { type: 'RANKED_SOLO_5x5', id: 420, label: 'Solo/Duo' },
  flex: { type: 'RANKED_FLEX_SR', id: 440, label: 'Flex' },
};
const MAX_GAMES = 10;      // recent games an overlay can show
const MATCH_LOOKBACK = 20; // match ids read to find them (other queues are skipped)
const PENDING_MS = 20 * 60_000; // how long to wait for Riot's match list to show a finished game
const MAX_LP_HISTORY = 300;

const DEFAULT_STYLE = {
  layout: 'card', games: 5, accent: '#7cf0c5', sessionLabel: 'Today', panel: '#0c0f16', panelOpacity: 0.82,
  scale: 1, radius: 18, animate: true, showName: true, showLevel: false, showRecord: true, showLpBar: true,
  showSession: true, showRecent: true, showLive: true, transparent: false,
};
const STYLE_FLAGS = ['animate', 'showName', 'showLevel', 'showRecord', 'showLpBar', 'showSession', 'showRecent', 'showLive', 'transparent'];
// How often to check, after how many hours off a new session starts, and the
// overlay's port. The same for everyone: changing them takes a Sigil update.
const SETTINGS = Object.freeze({ pollSeconds: 60, sessionResetHours: 8, port: 7980 });
const TOKEN = /^[A-Za-z0-9]{16}$/;
const HEX = /^#[0-9a-f]{6}$/i;
// Ancient Golem: every account has it (it comes with a new account), and only
// the account's owner can put it on.
const VERIFY_ICON = 8;
// Since 0.6.2 the stream tracker is in Sigil-Rust, where Sigil's server checks
// Verify. With `moved`, this version tracks nothing and points there instead.
const MOVED = 'The stream tracker is in Sigil-Rust now. Click “Switch to Sigil-Rust” at the top of Sigil’s main window.';

const clamp = (v, lo, hi, d) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};
const round2 = (n) => Math.round(n * 100) / 100;

function sanitizeStyle(s) {
  s = s && typeof s === 'object' ? s : {};
  const o = { ...DEFAULT_STYLE };
  if (['card', 'profile', 'bar'].includes(s.layout)) o.layout = s.layout;
  o.games = Math.round(clamp(s.games, 0, MAX_GAMES, DEFAULT_STYLE.games));
  if (HEX.test(s.accent)) o.accent = s.accent.toLowerCase();
  if (HEX.test(s.panel)) o.panel = s.panel.toLowerCase();
  if (typeof s.sessionLabel === 'string') o.sessionLabel = s.sessionLabel.trim().slice(0, 24);
  o.panelOpacity = round2(clamp(s.panelOpacity, 0, 1, DEFAULT_STYLE.panelOpacity));
  o.scale = round2(clamp(s.scale, 0.5, 2, DEFAULT_STYLE.scale));
  o.radius = Math.round(clamp(s.radius, 0, 40, DEFAULT_STYLE.radius));
  for (const k of STYLE_FLAGS) if (typeof s[k] === 'boolean') o[k] = s[k];
  return o;
}

const TOKEN_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
function newToken() {
  let t = '';
  for (const b of crypto.randomBytes(16)) t += TOKEN_CHARS[b % TOKEN_CHARS.length];
  return t;
}

/** The account's rank in one queue from league-v4 entries, or null when unranked there. */
function rankFromEntries(entries, queue) {
  const type = (QUEUES[queue] || QUEUES.solo).type;
  const e = (Array.isArray(entries) ? entries : []).find((x) => x && x.queueType === type);
  if (!e || !TIERS.includes(e.tier)) return null;
  return {
    tier: e.tier,
    division: APEX.has(e.tier) ? null : (e.rank || null),
    lp: Number(e.leaguePoints) || 0,
    wins: Number(e.wins) || 0,
    losses: Number(e.losses) || 0,
  };
}

/** One number for a rank, so LP gained across divisions and tiers is a subtraction. */
function totalLp(r) {
  if (!r) return null;
  if (APEX.has(r.tier)) return 2800 + r.lp; // Master, GM and Challenger share one LP ladder
  return TIERS.indexOf(r.tier) * 400 + (DIVISIONS[r.division] ?? 0) * 100 + r.lp;
}

/** Whether the account proved it's yours: verified for the account its Riot ID points to now. */
function isVerified(a) {
  const v = a?.tracker?.verifiedPuuid;
  return typeof v === 'string' && v !== '' && v === a.puuid;
}

/**
 * An account that's turned on stops when it was never verified, or when its
 * Riot ID now points to another account. An unknown PUUID waits for the lookup.
 */
function mustStop(c, puuid) {
  return !c.verifiedPuuid || (!!puuid && puuid !== c.verifiedPuuid);
}

class Tracker {
  /**
   * store: the app's Store. riotApi: riot.js. dir: data folder (tracker.json).
   * refreshAccount(id): loads the account's profile (PUUID, icon, level) like the card's ↻.
   * onChange(id): called when an account's tracker data changes.
   * moved: the tracker is in Sigil-Rust now; nothing is tracked here (see MOVED).
   */
  constructor({ store, riotApi, dir, refreshAccount = null, now = Date.now, onChange = () => {}, moved = false }) {
    this.store = store;
    this.riot = riotApi;
    this.refreshAccount = refreshAccount;
    this.now = now;
    this.onChange = onChange;
    this.moved = moved;
    this.file = path.join(dir, 'tracker.json');
    this.states = {};
    this.runtime = new Map(); // id -> { nextAt }
    this.timer = null;
    this.ticking = false;
    this.ddVersion = null; // Data Dragon version, for champion icons of older games
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) this.states = saved;
    } catch { /* first run or unreadable: start empty */ }
  }

  save() {
    const tmp = this.file + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.states), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch { /* a failed save only loses the session after a restart */ }
  }

  // ---- settings and per-account config ----
  /** Fixed (see SETTINGS); what 0.6.0 saved in settings.tracker isn't used. */
  settings() { return { ...SETTINGS }; }

  config(id) {
    const t = this.store.find(id).tracker || {};
    return {
      on: t.on === true,
      token: typeof t.token === 'string' && TOKEN.test(t.token) ? t.token : null,
      queue: QUEUES[t.queue] ? t.queue : 'solo',
      style: sanitizeStyle(t.style),
      verifiedPuuid: typeof t.verifiedPuuid === 'string' && t.verifiedPuuid ? t.verifiedPuuid : null,
    };
  }

  /** The config, with a link token made the first time it's needed. */
  ensureConfig(id) {
    const c = this.config(id);
    if (!c.token) {
      c.token = newToken();
      this.store.find(id).tracker = c;
      this.store.save();
    }
    return c;
  }

  update(id, patch = {}) {
    const before = this.ensureConfig(id);
    const c = { ...before };
    if (patch.on === true && !before.on && this.moved) throw new Error(MOVED);
    if (patch.on === true && !before.on && !isVerified(this.store.find(id))) {
      throw new Error('Verify this account first: put the Ancient Golem icon on it, then click Verify.');
    }
    if (typeof patch.on === 'boolean') c.on = patch.on;
    if (QUEUES[patch.queue]) c.queue = patch.queue;
    if (patch.style && typeof patch.style === 'object') c.style = sanitizeStyle({ ...c.style, ...patch.style });
    this.store.find(id).tracker = c;
    this.store.save();
    if (c.queue !== before.queue) {
      // Another queue is another ladder: start over, keep the per-game LP history.
      const lpByMatch = this.states[id]?.lpByMatch || {};
      this.states[id] = { lpByMatch };
      this.save();
    }
    if (c.on && (!before.on || c.queue !== before.queue)) this.pollSoon(id);
    if (c.on !== before.on || c.queue !== before.queue) this.onChange(id, 'config');
    return c;
  }

  /**
   * Checks that the account is yours before tracking can be turned on: it must
   * have the Ancient Golem icon on. Riot shows the icon a player has on right
   * now, and only the owner can change it. Once verified, tracking turns on and
   * any icon can be used again. Returns { ok, iconId }: the icon Riot showed.
   */
  async verify(id) {
    if (this.moved) throw new Error(MOVED);
    let a = this.store.find(id);
    if (!a.gameName || !a.tagLine) throw new Error('Set a Riot ID (name#tag) on this account first');
    if (!a.puuid && this.refreshAccount) {
      await this.refreshAccount(id);
      a = this.store.find(id);
      this.onChange(id, 'profile');
    }
    if (!a.puuid) throw new Error('Load this account once (↻ on its card) so Sigil knows who it is');
    const summoner = await this.riot.createClient(this.store.clientOptions()).getSummoner(a.puuid, a.platform);
    const iconId = Number.isInteger(summoner?.profileIconId) ? summoner.profileIconId : null;
    if (iconId !== VERIFY_ICON) return { ok: false, iconId };
    this.store.find(id).tracker = { ...this.ensureConfig(id), verifiedPuuid: a.puuid, on: true };
    this.store.save();
    this.pollSoon(id);
    this.onChange(id, 'config');
    return { ok: true, iconId };
  }

  /** Tracking off for an account that isn't verified (any more). */
  turnOff(id) {
    this.store.find(id).tracker = { ...this.config(id), on: false };
    this.store.save();
    this.onChange(id, 'config');
  }

  newLink(id) {
    const c = this.ensureConfig(id);
    c.token = newToken();
    this.store.find(id).tracker = c;
    this.store.save();
    return c;
  }

  resetSession(id) {
    const st = this.states[id];
    const c = this.config(id);
    if (st?.last && st.last.queue === c.queue) {
      st.session = { startedAt: this.now(), queue: c.queue, puuid: st.last.puuid, startTotal: st.last.total, startWins: st.last.wins, startLosses: st.last.losses };
    } else if (st) {
      st.session = null; // the next check starts one
    }
    this.save();
    this.onChange(id, 'state');
  }

  /** Account id for an overlay link, or null. */
  findToken(token) {
    if (!TOKEN.test(String(token || ''))) return null;
    const a = this.store.data.accounts.find((x) => x.tracker && x.tracker.token === token);
    return a ? a.id : null;
  }

  // ---- what the overlay and the tracker window show ----
  state(id) {
    const a = this.store.find(id);
    const c = this.config(id);
    const st = this.states[id] || {};
    const p = a.profile;
    const account = {
      gameName: p?.gameName || a.gameName || '',
      tagLine: p?.tagLine || a.tagLine || '',
      profileIconId: p?.profileIconId ?? null,
      summonerLevel: p?.level ?? null,
    };
    const base = { queue: c.queue, account, updatedAt: st.updatedAt || null, error: st.error || null, ddVersion: this.ddVersion || null };
    if (!c.on) return { ...base, status: 'off' };
    if (!st.updatedAt || st.queue !== c.queue) return { ...base, status: st.error ? 'error' : 'starting' };
    const rank = st.rank || null;
    const s = st.session;
    const total = totalLp(rank);
    const session = s && rank
      ? { lpChange: s.startTotal != null && total != null ? total - s.startTotal : 0, wins: Math.max(0, rank.wins - s.startWins), losses: Math.max(0, rank.losses - s.startLosses), startedAt: s.startedAt }
      : { lpChange: 0, wins: 0, losses: 0, startedAt: s?.startedAt || null };
    const lp = st.lpByMatch || {};
    const recent = (st.games || []).map((g) => ({ ...g, lpChange: typeof lp[g.id] === 'number' ? lp[g.id] : null }));
    return { ...base, status: st.error ? 'error' : 'ok', rank, session, recent, live: st.live || null };
  }

  /** Everything the tracker window shows. server: the OverlayServer (for the link and its status). */
  view(id, server) {
    const a = this.store.find(id);
    const config = this.ensureConfig(id);
    return {
      account: { id: a.id, label: a.label || '', gameName: a.profile?.gameName || a.gameName || '', tagLine: a.profile?.tagLine || a.tagLine || '', platform: a.platform || '' },
      config,
      verified: !this.moved && isVerified(a),
      verifyIconId: VERIFY_ICON,
      moved: this.moved,
      server: server ? server.status() : null,
      link: server && server.server ? server.link(config.token) : null,
      state: this.state(id),
    };
  }

  /** { style, state } for an overlay link, or null for an unknown link. */
  overlay(token) {
    const id = this.findToken(token);
    if (!id) return null;
    return { style: this.config(id).style, state: this.state(id) };
  }

  // ---- polling ----
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 5000);
    setTimeout(() => this.tick(), 2000);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  pollSoon(id) {
    this.rt(id).nextAt = 0;
    if (this.timer) setTimeout(() => this.tick(), 0);
  }

  rt(id) {
    let r = this.runtime.get(id);
    if (!r) this.runtime.set(id, (r = { nextAt: 0 }));
    return r;
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const { pollSeconds } = this.settings();
      for (const a of [...this.store.data.accounts]) {
        if (a.tracker?.on !== true) continue;
        const r = this.rt(a.id);
        if (this.now() < r.nextAt) continue;
        r.nextAt = this.now() + pollSeconds * 1000;
        await this.poll(a.id);
      }
      // Forget sessions of accounts that were deleted.
      const ids = new Set(this.store.data.accounts.map((a) => a.id));
      let gone = false;
      for (const id of Object.keys(this.states)) if (!ids.has(id)) { delete this.states[id]; gone = true; }
      if (gone) this.save();
    } finally {
      this.ticking = false;
    }
  }

  async poll(id) {
    let a;
    try { a = this.store.find(id); } catch { return; }
    const c = this.config(id);
    if (!c.on) return;
    if (this.moved) return this.turnOff(id); // tracked in Sigil-Rust now
    // Only an account that proved it's yours is tracked (see verify()).
    if (mustStop(c, a.puuid)) return this.turnOff(id);
    const st = (this.states[id] ||= {});
    const now = this.now();
    const lastSeen = st.lastSeen || 0;
    let kind = 'state';
    try {
      if (!a.gameName || !a.tagLine) throw new Error('Set a Riot ID (name#tag) on this account first');
      if ((!a.puuid || !a.profile) && this.refreshAccount) {
        await this.refreshAccount(id);
        a = this.store.find(id);
        kind = 'profile';
      }
      if (!a.puuid) throw new Error('Load this account once (↻ on its card) so Sigil knows who it is');
      if (mustStop(c, a.puuid)) return this.turnOff(id); // the Riot ID now belongs to another account
      const client = this.riot.createClient(this.store.clientOptions());
      const [entries, live] = await Promise.all([
        client.getLeagueEntries(a.puuid, a.platform),
        this.liveGame(client, a, st),
      ]);
      const rank = rankFromEntries(entries, c.queue);
      const total = totalLp(rank);
      const games = rank ? rank.wins + rank.losses : 0;

      // Session: starts again after the tracker has been off for a while.
      const resetMs = this.settings().sessionResetHours * 3_600_000;
      const s = st.session;
      if (!s || s.queue !== c.queue || s.puuid !== a.puuid || (lastSeen && now - lastSeen > resetMs)) {
        st.session = { startedAt: now, queue: c.queue, puuid: a.puuid, startTotal: total, startWins: rank?.wins ?? 0, startLosses: rank?.losses ?? 0 };
      } else if (s.startTotal == null && total != null) {
        Object.assign(s, { startTotal: total, startWins: rank.wins, startLosses: rank.losses }); // placements just finished
      }

      // One game finished since the last check: its LP is the difference.
      const last = st.last;
      const sameLadder = last && last.puuid === a.puuid && last.queue === c.queue;
      if (sameLadder && rank && last.total != null && games > last.games) {
        st.pending = games - last.games === 1 ? { delta: total - last.total, win: rank.wins > last.wins, at: now } : null;
      }
      const changed = !sameLadder || games !== last.games || total !== last.total;
      st.last = { total, games, wins: rank?.wins ?? 0, losses: rank?.losses ?? 0, puuid: a.puuid, queue: c.queue, at: now };
      if (st.pending && now - st.pending.at > PENDING_MS) st.pending = null;

      // The match list only changes after a game.
      if (changed || st.pending || !Array.isArray(st.games)) {
        await this.loadGames(client, a, c.queue, st);
      }
      if (sameLadder && games > last.games && this.refreshAccount) {
        // Level and the card's ranks change after a game; failures don't matter here.
        this.refreshAccount(id).then(() => this.onChange(id, 'profile'), () => {});
      }
      Object.assign(st, { rank, live, queue: c.queue, puuid: a.puuid, updatedAt: now, error: null });
    } catch (e) {
      st.error = e.message || String(e);
    }
    st.lastSeen = now;
    this.save();
    this.onChange(id, kind);
  }

  async liveGame(client, a, st) {
    try {
      const g = await client.getActiveGame(a.puuid, a.platform);
      const prev = st.live && st.live.gameId === g.gameId ? st.live : null;
      // gameStartTime is 0 while players are still loading in.
      return { gameId: g.gameId, queueId: g.gameQueueConfigId ?? null, startedAt: g.gameStartTime || prev?.startedAt || this.now() };
    } catch (e) {
      if (e.status === 404) return null;
      return st.live || null; // keep showing what we knew if only this call failed
    }
  }

  async loadGames(client, a, queue, st) {
    const queueId = QUEUES[queue].id;
    const ids = await client.getMatchIds(a.puuid, a.platform, MATCH_LOOKBACK);
    const games = [];
    let fetched = false;
    for (const mid of Array.isArray(ids) ? ids : []) {
      let m = this.store.matchCache.get(mid);
      if (!m || m.queueId === undefined) {
        m = this.riot.summarizeMatch(await client.getMatch(mid, a.platform), a.puuid);
        if (!m) continue;
        this.store.matchCache.set(mid, m);
        fetched = true;
      }
      if (m.queueId === queueId) games.push(m);
      if (games.length >= MAX_GAMES) break;
    }
    if (fetched) this.store.saveMatchCache();

    st.lpByMatch ||= {};
    if (st.pending && Array.isArray(st.knownIds)) {
      const known = new Set(st.knownIds);
      const fresh = games.filter((g) => !known.has(g.id) && !g.remake);
      if (fresh.length === 1) {
        if (fresh[0].win === st.pending.win) st.lpByMatch[fresh[0].id] = st.pending.delta;
        st.pending = null;
      } else if (fresh.length > 1) {
        st.pending = null; // several games at once: can't tell them apart
      } // none yet: Riot's match list is a little behind, look again next time
    }
    const keys = Object.keys(st.lpByMatch);
    if (keys.length > MAX_LP_HISTORY) for (const k of keys.slice(0, keys.length - MAX_LP_HISTORY)) delete st.lpByMatch[k];
    st.knownIds = games.map((g) => g.id);
    st.games = games.map((g) => ({
      id: g.id, championId: g.championId ?? null, championName: g.champion || '',
      kills: g.kills ?? 0, deaths: g.deaths ?? 0, assists: g.assists ?? 0,
      win: !!g.win, remake: !!g.remake, endedAt: g.endedAt || null,
    }));
  }
}

module.exports = { Tracker, sanitizeStyle, rankFromEntries, totalLp, newToken, isVerified, QUEUES, DEFAULT_STYLE, SETTINGS, MAX_GAMES, VERIFY_ICON, MOVED };
