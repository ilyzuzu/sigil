'use strict';
// Local storage for accounts and settings.
// Secrets (passwords, API key) are encrypted with Electron's safeStorage, which
// uses the OS keychain: DPAPI on Windows, Keychain on macOS, libsecret/kwallet
// on Linux. Nothing secret is ever written to disk in plaintext.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const appearance = require('./appearance');

const MAX_BG_IMAGE_MB = 100;
const MAX_BG_VIDEO_MB = 1024;
// GIFs above this ask before use: every frame is decoded into memory.
const BIG_GIF_MB = 20;
// Ranked queues a card can show (Settings → Ranked queues on cards), in display order.
const RANKED_QUEUE_KEYS = ['RANKED_SOLO_5x5', 'RANKED_FLEX_SR', 'RANKED_5S'];

// -> warning text when `file` is a GIF large enough to slow the app, else null.
function bigGifWarning(file) {
  if (path.extname(file).toLowerCase() !== '.gif') return null;
  const mb = fs.statSync(file).size / (1024 * 1024);
  if (mb <= BIG_GIF_MB) return null;
  return `This GIF is ${Math.round(mb)} MB. Large GIFs use a lot of memory and can make Sigil feel slow or laggy. For smoother playback, convert it to an MP4.\n\nUse it anyway?`;
}
const BUILTIN_KEY = require('./builtin-key');

class Store {
  constructor({ dir, safeStorage, builtinKey = BUILTIN_KEY }) {
    // The built-in value is either a Riot key, or "server <url> <code>" for a
    // built-in key server (then the Riot key stays on that server).
    const builtin = String(builtinKey || '').trim();
    const srv = builtin.match(/^server\s+(\S+)\s+(\S+)$/);
    this.builtinServer = srv ? { url: normalizeServerUrl(srv[1]), code: srv[2] } : null;
    this.builtinKey = srv ? '' : builtin;
    this.file = path.join(dir, 'accounts.json');
    this.matchFile = path.join(dir, 'match-cache.json');
    this.safeStorage = safeStorage;
    this.data = { version: 1, settings: { matchCount: 10, defaultRegion: 'euw1', apiMode: 'builtin', serverUrl: '', emblemStyle: 'new', showApexCutoff: false, shownQueues: ['RANKED_SOLO_5x5', 'RANKED_FLEX_SR'] }, apiKey: null, serverCode: null, accounts: [] };
    this.matchCache = new Map();
    this.bgDir = path.join(dir, 'backgrounds');
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(this.file)) {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data = { ...this.data, ...saved, settings: { ...this.data.settings, ...(saved.settings || {}) } };
    }
    if (fs.existsSync(this.matchFile)) {
      try { this.matchCache = new Map(Object.entries(JSON.parse(fs.readFileSync(this.matchFile, 'utf8')))); } catch { /* ignore corrupt cache */ }
    }
  }

  encryptionStatus() {
    const available = this.safeStorage.isEncryptionAvailable();
    const backend = this.safeStorage.getSelectedStorageBackend?.() ?? null;
    // On Linux without a keyring Electron falls back to a hardcoded key ("basic_text"),
    // which is obfuscation, not encryption. Treat that as unavailable.
    const weak = backend === 'basic_text';
    return { available: available && !weak, backend };
  }

  encrypt(plain) {
    if (!this.encryptionStatus().available) {
      throw new Error('OS keychain encryption is not available, so secrets cannot be stored safely. On Linux, install and unlock gnome-keyring or KWallet.');
    }
    return this.safeStorage.encryptString(plain).toString('base64');
  }

  decrypt(b64) {
    return b64 ? this.safeStorage.decryptString(Buffer.from(b64, 'base64')) : '';
  }

  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  saveMatchCache() {
    // keep the cache bounded
    const entries = [...this.matchCache.entries()].slice(-2000);
    fs.writeFileSync(this.matchFile, JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 });
  }

  // ---- appearance ----
  getAppearance() { return appearance.sanitize(this.data.appearance || {}); }
  updateAppearance(patch) {
    const cur = this.getAppearance();
    const merged = { ...cur, ...patch, colors: { ...cur.colors, ...(patch.colors || {}) }, background: { ...cur.background, ...(patch.background || {}) } };
    this.data.appearance = appearance.sanitize(merged);
    this.save();
    return this.data.appearance;
  }
  resetAppearance() {
    const file = this.getAppearance().background.file;
    this.data.appearance = appearance.sanitize({ background: { file } });
    this.save();
    return this.data.appearance;
  }
  exportTheme() {
    const { background, ...theme } = this.getAppearance();
    const { file, ...bgSettings } = background;
    return { ...theme, background: bgSettings };
  }
  importTheme(theme) {
    if (!theme || typeof theme !== 'object') throw new Error('Not a theme file');
    if (theme.background) delete theme.background.file;
    return this.updateAppearance(theme);
  }
  setBackgroundFrom(srcPath) {
    const ext = path.extname(srcPath).toLowerCase();
    if (!['.png', '.jpg', '.jpeg', '.gif', '.webp', ...appearance.VIDEO_EXTS].includes(ext)) throw new Error('Use a PNG, JPG, GIF, WEBP image or an MP4/WEBM video');
    const isVideo = appearance.VIDEO_EXTS.includes(ext);
    const maxMb = isVideo ? MAX_BG_VIDEO_MB : MAX_BG_IMAGE_MB;
    if (fs.statSync(srcPath).size > maxMb * 1024 * 1024) throw new Error(`${isVideo ? 'Video' : 'Image'} is larger than ${maxMb} MB`);
    fs.mkdirSync(this.bgDir, { recursive: true });
    const name = crypto.randomUUID() + ext;
    fs.copyFileSync(srcPath, path.join(this.bgDir, name));
    this.removeBackgroundFile();
    return this.updateAppearance({ background: { file: name } });
  }
  removeBackgroundFile() {
    const old = this.getAppearance().background.file;
    if (old) fs.rmSync(path.join(this.bgDir, old), { force: true });
  }
  clearBackground() {
    this.removeBackgroundFile();
    return this.updateAppearance({ background: { file: null } });
  }
  backgroundPath(name) {
    // Only serve files that live directly in the backgrounds folder.
    if (!appearance.BG_FILE.test(name)) return null;
    const p = path.join(this.bgDir, name);
    return fs.existsSync(p) ? p : null;
  }

  // ---- settings / api key ----
  // apiMode 'builtin': the key built into this app (never shown in the UI).
  // apiMode 'server': Riot calls go through your own key server (the key
  // stays there). apiMode 'key': the app calls Riot with your own key.
  connection() {
    const { apiMode, serverUrl } = this.data.settings;
    // Builds with a built-in key always use it (Settings no longer offers a choice).
    if (this.builtinKey || this.builtinServer) return { mode: 'builtin', ready: true };
    // Until a server address is set, fall back to your own key (also keeps
    // older installs that only have a saved key working).
    if (apiMode === 'server' && serverUrl) return { mode: 'server', ready: !!this.data.serverCode };
    return { mode: 'key', ready: !!this.data.apiKey };
  }
  getSettings() {
    const c = this.connection();
    return {
      ...this.data.settings,
      hasApiKey: c.ready, // "can load stats"
      connectionMode: c.mode,
      hasSavedKey: !!this.data.apiKey,
      hasServerCode: !!this.data.serverCode,
      hasBuiltinKey: !!(this.builtinKey || this.builtinServer),
      encryption: this.encryptionStatus(),
    };
  }
  updateSettings(patch) {
    const { matchCount, defaultRegion, apiMode, serverUrl, emblemStyle, showApexCutoff, shownQueues } = patch;
    if (Array.isArray(shownQueues)) this.data.settings.shownQueues = RANKED_QUEUE_KEYS.filter((k) => shownQueues.includes(k));
    if (typeof showApexCutoff === 'boolean') this.data.settings.showApexCutoff = showApexCutoff;
    if (['new', 'old', 'legacy'].includes(emblemStyle)) this.data.settings.emblemStyle = emblemStyle;
    if (matchCount !== undefined) this.data.settings.matchCount = Math.max(0, Math.min(20, Number(matchCount) || 0));
    if (defaultRegion) this.data.settings.defaultRegion = defaultRegion;
    if (['builtin', 'server', 'key'].includes(apiMode)) this.data.settings.apiMode = apiMode;
    if (serverUrl !== undefined) this.data.settings.serverUrl = normalizeServerUrl(serverUrl);
    this.save();
    return this.getSettings();
  }
  // The app version the user chose to skip in the update prompt.
  getSkippedVersion() { return this.data.skippedVersion || null; }
  setSkippedVersion(version) {
    this.data.skippedVersion = version || null;
    this.save();
  }
  setApiKey(key) {
    this.data.apiKey = key ? this.encrypt(key.trim()) : null;
    this.save();
  }
  getApiKey() { return this.decrypt(this.data.apiKey); }
  setServerCode(code) {
    this.data.serverCode = code ? this.encrypt(code.trim()) : null;
    this.save();
  }
  // Options for riot.createClient based on the chosen connection.
  clientOptions() {
    const { mode } = this.connection();
    if (mode === 'builtin') return this.builtinServer ? { server: { ...this.builtinServer } } : { apiKey: this.builtinKey };
    if (mode === 'server') return { server: { url: this.data.settings.serverUrl, code: this.decrypt(this.data.serverCode) } };
    return { apiKey: this.getApiKey() };
  }

  // ---- accounts ----
  // Public view: never includes the password.
  publicAccount(a) {
    const { password, ...rest } = a;
    return { ...rest, hasPassword: !!password };
  }
  listAccounts() { return this.data.accounts.map((a) => this.publicAccount(a)); }
  find(id) {
    const a = this.data.accounts.find((x) => x.id === id);
    if (!a) throw new Error('Account not found');
    return a;
  }

  upsertAccount(input) {
    const fields = ['label', 'username', 'gameName', 'tagLine', 'platform', 'notes'];
    let a = input.id ? this.find(input.id) : null;
    if (!a) {
      a = { id: crypto.randomUUID(), createdAt: Date.now(), profile: null };
      this.data.accounts.push(a);
    }
    const riotIdChanged = a.gameName !== input.gameName || a.tagLine !== input.tagLine || a.platform !== input.platform;
    for (const f of fields) if (input[f] !== undefined) a[f] = String(input[f]).trim();
    a.tagLine = (a.tagLine || '').replace(/^#/, '');
    if (riotIdChanged) { a.puuid = null; a.profile = null; }
    // empty password field on edit means "keep existing"
    if (input.password) a.password = this.encrypt(input.password);
    this.save();
    return this.publicAccount(a);
  }

  deleteAccount(id) {
    this.data.accounts = this.data.accounts.filter((a) => a.id !== id);
    this.save();
  }

  reorder(ids) {
    const byId = new Map(this.data.accounts.map((a) => [a.id, a]));
    const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
    const rest = this.data.accounts.filter((a) => !ids.includes(a.id));
    this.data.accounts = [...ordered, ...rest];
    this.save();
  }

  getPassword(id) { return this.decrypt(this.find(id).password); }

  setProfile(id, profile) {
    const a = this.find(id);
    a.profile = profile;
    a.puuid = profile.puuid;
    this.save();
    return this.publicAccount(a);
  }
}

function normalizeServerUrl(u) {
  u = String(u || '').trim().replace(/\/+$/, '');
  if (!u) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u) && !/^https?:\/\//i.test(u)) throw new Error('Server address must start with http:// or https://');
  if (!/^https?:\/\//i.test(u)) u = 'http://' + u;
  let parsed;
  try { parsed = new URL(u); } catch { throw new Error('Server address is not a valid URL'); }
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('Server address must start with http:// or https://');
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

module.exports = { Store, normalizeServerUrl, MAX_BG_IMAGE_MB, MAX_BG_VIDEO_MB, BIG_GIF_MB, bigGifWarning };
