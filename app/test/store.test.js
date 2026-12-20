'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');

// Fake safeStorage: reversible but visibly not plaintext.
const fakeSafe = (backend = 'gnome_libsecret') => ({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => backend,
  encryptString: (s) => Buffer.from('ENC:' + Buffer.from(s).toString('hex')),
  decryptString: (b) => Buffer.from(b.toString().slice(4), 'hex').toString(),
});

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lam-'));

test('passwords and api key are encrypted on disk and never returned in lists', () => {
  const dir = tmp();
  const s = new Store({ dir, safeStorage: fakeSafe() });
  s.setApiKey('RGAPI-secret');
  const a = s.upsertAccount({ label: 'Main', gameName: 'Me', tagLine: '#EUW', platform: 'euw1', username: 'me1', password: 'hunter2' });
  assert.equal(a.tagLine, 'EUW');
  assert.equal(a.hasPassword, true);
  assert.equal(a.password, undefined);
  const raw = fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8');
  assert.ok(!raw.includes('hunter2'));
  assert.ok(!raw.includes('RGAPI-secret'));

  const s2 = new Store({ dir, safeStorage: fakeSafe() });
  assert.equal(s2.getPassword(a.id), 'hunter2');
  assert.equal(s2.getApiKey(), 'RGAPI-secret');
  assert.ok(s2.listAccounts().every((x) => x.password === undefined));
});

test('editing with empty password keeps it; changing riot id clears cached profile', () => {
  const s = new Store({ dir: tmp(), safeStorage: fakeSafe() });
  const a = s.upsertAccount({ gameName: 'A', tagLine: 'X', platform: 'na1', password: 'pw' });
  s.setProfile(a.id, { puuid: 'p1', level: 5 });
  s.upsertAccount({ id: a.id, gameName: 'A', tagLine: 'X', platform: 'na1', password: '', label: 'renamed' });
  assert.equal(s.getPassword(a.id), 'pw');
  assert.equal(s.find(a.id).puuid, 'p1');
  s.upsertAccount({ id: a.id, gameName: 'B', tagLine: 'X', platform: 'na1' });
  assert.equal(s.find(a.id).puuid, null);
});

test('refuses to store secrets with Linux basic_text fallback', () => {
  const s = new Store({ dir: tmp(), safeStorage: fakeSafe('basic_text') });
  assert.equal(s.getSettings().encryption.available, false);
  assert.throws(() => s.upsertAccount({ gameName: 'A', tagLine: 'X', platform: 'na1', password: 'pw' }), /keychain/);
});

test('reorder and delete', () => {
  const s = new Store({ dir: tmp(), safeStorage: fakeSafe() });
  const a = s.upsertAccount({ gameName: 'A', tagLine: '1', platform: 'na1' });
  const b = s.upsertAccount({ gameName: 'B', tagLine: '2', platform: 'na1' });
  s.reorder([b.id, a.id]);
  assert.deepEqual(s.listAccounts().map((x) => x.gameName), ['B', 'A']);
  s.deleteAccount(b.id);
  assert.deepEqual(s.listAccounts().map((x) => x.gameName), ['A']);
});

test('appearance: validates colors and ranges, stores background copies safely', () => {
  const dir = tmp();
  const s = new Store({ dir, safeStorage: fakeSafe() });
  const ap = s.updateAppearance({ colors: { accent: '#FF00AA', bg: 'red', text: 'javascript:alert(1)' }, cardOpacity: 5, radius: 999, background: { dim: 50, fit: 'bogus', file: '../../etc/passwd' } });
  assert.equal(ap.colors.accent, '#ff00aa');
  assert.equal(ap.colors.bg, '#060709'); // invalid -> Sigil Chrome default
  assert.equal(ap.colors.text, '#eceff3');
  assert.equal(ap.finish, 'chrome');
  assert.equal(s.updateAppearance({ finish: 'flat' }).finish, 'flat');
  assert.equal(s.updateAppearance({ finish: 'shiny' }).finish, 'chrome'); // unknown values fall back to the default
  assert.equal(ap.cardOpacity, 20);
  assert.equal(ap.radius, 24);
  assert.equal(ap.background.fit, 'cover');
  assert.equal(ap.background.file, null);
  assert.equal(ap.background.dim, 50);

  const img = path.join(dir, 'pic.png');
  fs.writeFileSync(img, 'fakepng');
  const withBg = s.setBackgroundFrom(img);
  assert.match(withBg.background.file, /^[\w-]+\.png$/);
  const first = s.backgroundPath(withBg.background.file);
  assert.ok(first && fs.existsSync(first));
  assert.equal(s.backgroundPath('../accounts.json'), null);
  assert.throws(() => s.setBackgroundFrom(path.join(dir, 'accounts.json')), /PNG/);

  // replacing deletes the old file; reset keeps the background
  const second = s.setBackgroundFrom(img).background.file;
  assert.ok(!fs.existsSync(first));
  assert.equal(s.resetAppearance().background.file, second);
  assert.equal(s.getAppearance().colors.accent, '#c9d1db'); // back to Sigil Chrome
  assert.equal(s.clearBackground().background.file, null);
  assert.equal(fs.readdirSync(path.join(dir, 'backgrounds')).length, 0);
});

test('appearance: MP4/WEBM video backgrounds and the loop toggle', () => {
  const dir = tmp();
  const s = new Store({ dir, safeStorage: fakeSafe() });
  assert.equal(s.getAppearance().background.loop, true); // loops by default
  assert.equal(s.updateAppearance({ background: { loop: false } }).background.loop, false);
  assert.equal(s.updateAppearance({ background: { loop: 'yes' } }).background.loop, true); // non-booleans fall back to the default
  assert.equal(s.updateAppearance({ background: { loop: true } }).background.loop, true);

  for (const ext of ['mp4', 'webm', 'MP4']) {
    const vid = path.join(dir, `clip.${ext}`);
    fs.writeFileSync(vid, 'fakevideo');
    const file = s.setBackgroundFrom(vid).background.file;
    assert.match(file, new RegExp(`^[\\w-]+\\.${ext.toLowerCase()}$`));
    assert.ok(s.backgroundPath(file));
  }
  assert.throws(() => s.setBackgroundFrom(path.join(dir, 'x.mov')), /MP4/);
  // themes don't carry the file, but do carry the loop setting
  assert.equal(s.exportTheme().background.file, undefined);
  assert.equal(s.exportTheme().background.loop, true);
});

test('appearance: large GIFs get a performance warning', () => {
  const { bigGifWarning } = require('../src/store');
  const dir = tmp();
  const small = path.join(dir, 'a.gif'); fs.writeFileSync(small, 'GIF89a');
  assert.equal(bigGifWarning(small), null);
  const big = path.join(dir, 'b.gif'); fs.writeFileSync(big, ''); fs.truncateSync(big, 25 * 1024 * 1024);
  assert.match(bigGifWarning(big), /25 MB/);
  const vid = path.join(dir, 'c.mp4'); fs.writeFileSync(vid, ''); fs.truncateSync(vid, 25 * 1024 * 1024);
  assert.equal(bigGifWarning(vid), null);
});

test('media: byte ranges for video backgrounds', () => {
  const { parseRange, rangeReply } = require('../src/media');
  assert.equal(parseRange(undefined, 100), null);
  assert.deepEqual(parseRange('bytes=0-', 100), { start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=10-19', 100), { start: 10, end: 19 });
  assert.deepEqual(parseRange('bytes=90-500', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.equal(parseRange('bytes=100-', 100), false);
  assert.equal(parseRange('bytes=5-2', 100), false);
  assert.equal(parseRange('bytes=0-1,5-6', 100), null); // multi-range: send the whole file
  const f = path.join(tmp(), 'a.mp4');
  fs.writeFileSync(f, Buffer.alloc(50));
  const r = rangeReply(f, 'bytes=10-');
  assert.equal(r.status, 206);
  assert.equal(r.headers['Content-Type'], 'video/mp4');
  assert.equal(r.headers['Content-Range'], 'bytes 10-49/50');
  assert.equal(r.headers['Content-Length'], '40');
  assert.equal(rangeReply(f).status, 200);
  assert.equal(rangeReply(f, 'bytes=60-').status, 416);
});

test('shown ranked queues: defaults to Solo/Duo + Flex, keeps known keys in order, allows none', () => {
  const s = new Store({ dir: tmp(), safeStorage: fakeSafe() });
  assert.deepEqual(s.getSettings().shownQueues, ['RANKED_SOLO_5x5', 'RANKED_FLEX_SR']);
  assert.deepEqual(s.updateSettings({ shownQueues: ['RANKED_5S', 'BOGUS', 'RANKED_SOLO_5x5'] }).shownQueues, ['RANKED_SOLO_5x5', 'RANKED_5S']);
  assert.deepEqual(s.updateSettings({ shownQueues: [] }).shownQueues, []);
  assert.deepEqual(s.updateSettings({ matchCount: 5 }).shownQueues, []); // untouched when not sent
});
