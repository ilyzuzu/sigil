'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { Emblems, tierFromName } = require('../src/emblems');
const { readZip } = require('../src/unzip');

// tiny zip writer for fixtures
function crc32(buf) {
  let c = ~0;
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  return ~c >>> 0;
}
function makeZip(files) {
  const locals = []; const centrals = []; let off = 0;
  for (const [name, content, store] of files) {
    const data = Buffer.from(content);
    const comp = store ? data : zlib.deflateRawSync(data);
    const n = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(store ? 0 : 8, 8);
    lh.writeUInt32LE(crc32(data), 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(store ? 0 : 8, 10);
    ch.writeUInt32LE(crc32(data), 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, n, comp); centrals.push(ch, n); off += 30 + n.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

const TIERS = ['Iron', 'Bronze', 'Silver', 'Gold', 'Platinum', 'Emerald', 'Diamond', 'Master', 'Grandmaster', 'Challenger'];

test('tierFromName handles Riot pack naming and skips junk', () => {
  assert.equal(tierFromName('Ranked Emblems Latest/Rank=Grandmaster.png'), 'GRANDMASTER');
  assert.equal(tierFromName('Ranked Emblems Latest/Rank=Master.png'), 'MASTER');
  assert.equal(tierFromName('Emblem_Gold.png'), 'GOLD');
  assert.equal(tierFromName('__MACOSX/._Rank=Gold.png'), null);
  assert.equal(tierFromName('Wings/Gold_wings.png'), null);
  // Riot's real pack: big wing frames live in folders with plain tier names
  assert.equal(tierFromName('Ranked Emblems Latest/Wings/Emerald.png'), null);
  assert.equal(tierFromName('Ranked Emblems Latest/Tier Wings/Emerald.png'), null);
  assert.equal(tierFromName('readme.txt'), null);
});

test('readZip reads stored and deflated entries', () => {
  const z = makeZip([['a.txt', 'hello', true], ['b.txt', 'world world world', false]]);
  const e = readZip(z);
  assert.deepEqual(e.map((x) => [x.name, x.read().toString()]), [['a.txt', 'hello'], ['b.txt', 'world world world']]);
  assert.throws(() => readZip(Buffer.from('nope')), /zip/);
});

test('installZip unpacks all tiers, picks the main emblem, rejects other zips', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lam-em-'));
  const em = new Emblems(dir);
  assert.equal(em.status().installed, false);
  assert.throws(() => em.installZip(makeZip([['x.png', 'x']]), 'x'), /emblem pack/);

  const files = TIERS.map((t) => [`Ranked Emblems Latest/Rank=${t}.png`, `PNG-${t}-`.repeat(20)]);
  files.push(['Ranked Emblems Latest/small/Gold_small.png', 'tiny']);
  files.push(['__MACOSX/Ranked Emblems Latest/._Rank=Gold.png', 'mac junk mac junk mac junk mac junk mac junk mac junk mac junk mac junk']);
  const st = em.installZip(makeZip(files), 'test');
  assert.equal(st.installed, true);
  assert.equal(st.tiers.length, 10);
  assert.match(fs.readFileSync(em.file('gold'), 'utf8'), /^PNG-Gold-/);
  assert.match(fs.readFileSync(em.file('GRANDMASTER'), 'utf8'), /^PNG-Grandmaster-/);
  assert.match(fs.readFileSync(em.file('master'), 'utf8'), /^PNG-Master-/);
  assert.equal(em.file('../../etc'), null);
});

test('download tries each pack URL and reports a helpful error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lam-em-'));
  const em = new Emblems(dir);
  const urls = [];
  await assert.rejects(em.download(async (u) => { urls.push(u); return { ok: false, status: 404 }; }), /developer\.riotgames\.com/);
  assert.equal(urls.length, 2);
  const zip = makeZip(TIERS.map((t) => [`Rank=${t}.png`, t]));
  const st = await em.download(async () => ({ ok: true, headers: { get: () => null }, arrayBuffer: async () => zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.length) }));
  assert.equal(st.installed, true);
  assert.equal(st.error, null);
});

test('packs installed by older versions are re-downloaded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lam-em-'));
  fs.mkdirSync(path.join(dir, 'emblems'));
  fs.writeFileSync(path.join(dir, 'emblems', 'manifest.json'), JSON.stringify({ tiers: ['GOLD'], source: 'old', installedAt: 1 }));
  const em = new Emblems(dir);
  assert.equal(em.status().installed, false);
  let downloads = 0;
  em.download = async () => { downloads++; };
  em.ensure();
  assert.equal(downloads, 1);
});
