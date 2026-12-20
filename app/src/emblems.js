'use strict';
// Official ranked emblems from Riot's developer site
// (developer.riotgames.com/docs/lol → "Ranked emblems"). The pack is
// downloaded once and unpacked into the app's data folder.
const fs = require('fs');
const path = require('path');
const { readZip } = require('./unzip');

const TIERS = ['IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER'];
const PACK_URLS = [
  'https://static.developer.riotgames.com/docs/lol/ranked-emblems-latest.zip',
  'https://static.developer.riotgames.com/docs/lol/ranked-emblems.zip',
];
const MANIFEST_FORMAT = 2;
const MAX_ZIP = 150 * 1024 * 1024;

// Which tier a file in the pack is for, from its name ("Rank=Gold.png",
// "Emblem_Gold.png", "gold.png"…). Grandmaster is checked before Master.
function tierFromName(name) {
  const base = path.basename(name).toLowerCase();
  if (!base.endsWith('.png') || base.startsWith('._') || name.includes('__MACOSX')) return null;
  // Riot's pack also has "Wings/" and "Tier Wings/" folders (wing frames,
  // not the emblem), so check folder names too, not just the file name.
  if (/mini|crest|wing|plate|regalia|division/.test(name.toLowerCase())) return null;
  for (const t of ['GRANDMASTER', ...TIERS.filter((x) => x !== 'GRANDMASTER')]) {
    if (base.includes(t.toLowerCase())) return t;
  }
  return null;
}

class Emblems {
  constructor(dir) {
    this.dir = path.join(dir, 'emblems');
    this.manifestFile = path.join(this.dir, 'manifest.json');
    this.downloading = null;
    this.lastError = null;
  }

  manifest() {
    try {
      const m = JSON.parse(fs.readFileSync(this.manifestFile, 'utf8'));
      // packs installed by 0.1.0 may hold the wing frames instead of the emblems
      return m.format === MANIFEST_FORMAT ? m : null;
    } catch { return null; }
  }

  status() {
    const m = this.manifest();
    return { installed: !!m, tiers: m?.tiers ?? [], source: m?.source ?? null, installedAt: m?.installedAt ?? null, downloading: !!this.downloading, error: this.lastError };
  }

  file(tier) {
    tier = String(tier).toUpperCase();
    if (!TIERS.includes(tier)) return null;
    const p = path.join(this.dir, `${tier.toLowerCase()}.png`);
    return fs.existsSync(p) ? p : null;
  }

  installZip(buf, source) {
    const found = {};
    for (const e of readZip(buf)) {
      const tier = tierFromName(e.name);
      if (!tier) continue;
      // if the pack has several images for a tier, prefer "Rank=X.png"/"Emblem_X.png", then the largest
      const score = (x) => (/(^|\/)(rank=|emblem)/i.test(x.name) ? 1e12 : 0) + x.size;
      if (!found[tier] || score(e) > score(found[tier])) found[tier] = e;
    }
    const tiers = Object.keys(found);
    if (tiers.length < 5) throw new Error('That zip doesn’t look like the ranked emblem pack');
    fs.mkdirSync(this.dir, { recursive: true });
    for (const t of tiers) fs.writeFileSync(path.join(this.dir, `${t.toLowerCase()}.png`), found[t].read());
    fs.writeFileSync(this.manifestFile, JSON.stringify({ format: MANIFEST_FORMAT, tiers, source, installedAt: Date.now() }, null, 2));
    this.lastError = null;
    return this.status();
  }

  async download(fetchImpl = globalThis.fetch) {
    if (this.downloading) return this.downloading;
    this.downloading = (async () => {
      let lastErr;
      for (const url of PACK_URLS) {
        try {
          const res = await fetchImpl(url);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const len = Number(res.headers?.get?.('content-length') || 0);
          if (len > MAX_ZIP) throw new Error('Emblem pack is unexpectedly large');
          const buf = Buffer.from(await res.arrayBuffer());
          return this.installZip(buf, url);
        } catch (e) { lastErr = e; }
      }
      this.lastError = `Couldn’t download the emblem pack (${lastErr?.message}). You can download it from developer.riotgames.com/docs/lol and import the zip in Settings.`;
      throw new Error(this.lastError);
    })().finally(() => { this.downloading = null; });
    return this.downloading;
  }

  // Download in the background on startup if not installed yet.
  ensure(fetchImpl) {
    if (!this.manifest()) this.download(fetchImpl).catch(() => {});
  }
}

module.exports = { Emblems, tierFromName, TIERS, PACK_URLS };
