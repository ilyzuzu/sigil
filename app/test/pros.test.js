'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ProDirectory, parseSoloqueueIds } = require('../src/pros');

test('parseSoloqueueIds handles Leaguepedia formats', () => {
  assert.deepEqual(parseSoloqueueIds("'''EUW:''' G2 Caps#1323 <br>'''CN:''' g2caps1 <br> '''NA:''' G2 Caps#1324"), [
    { name: 'G2 Caps', tag: '1323', region: 'EUW' },
    { name: 'g2caps1', tag: null, region: 'CN' },
    { name: 'G2 Caps', tag: '1324', region: 'NA' },
  ]);
  assert.deepEqual(parseSoloqueueIds('C9 Hjärnan, G2 HjarnanIV20,<br>G2 야난 (KR)'), [
    { name: 'C9 Hjärnan', tag: null, region: null },
    { name: 'G2 HjarnanIV20', tag: null, region: null },
    { name: 'G2 야난', tag: null, region: 'KR' },
  ]);
  assert.deepEqual(parseSoloqueueIds('레온닙 (Leonnip)'), [{ name: '레온닙', tag: null, region: null }]);
  assert.deepEqual(parseSoloqueueIds(''), []);
});

const lpRows = [
  { ID: 'Caps', Player: 'Caps', Team: 'G2 Esports', Role: 'Mid', SoloqueueIds: "'''EUW:''' G2 Caps#1323", Stream: 'https://www.twitch.tv/caps', Lolpros: 'https://lolpros.gg/player/caps', IsRetired: '0' },
  { ID: 'Agurin', Player: 'Agurin', Team: 'CGN Esports', Role: 'Jungle', SoloqueueIds: "'''EUW:''' Agurin, Bgurin", Stream: '', Lolpros: '', IsRetired: '0' },
  { ID: 'OldGuy', Player: 'OldGuy (Some Person)', Team: '', Role: 'Top', SoloqueueIds: 'Old Guy Acc', Stream: '', Lolpros: '', IsRetired: '1' },
];
const lolprosDb = {
  'renamed caps#euw': [{ name: 'Caps', slug: 'caps', social_media: { twitch: 'caps', leaguepedia: 'Caps' }, league_player: { position: '30_mid', accounts: [{ gamename: 'Renamed Caps', tagline: 'EUW' }] } }],
};

function fakeFetch(log) {
  return async (url) => {
    log.push(url);
    if (url.startsWith('https://lol.fandom.com/api.php')) {
      const offset = Number(new URL(url).searchParams.get('offset'));
      return { ok: true, json: async () => ({ cargoquery: offset === 0 ? lpRows.map((title) => ({ title })) : [] }) };
    }
    if (url.startsWith('https://api.lolpros.gg/es/search')) {
      const q = decodeURIComponent(url.split('query=')[1]).toLowerCase();
      return { ok: true, json: async () => lolprosDb[q] || [] };
    }
    throw new Error('unmocked ' + url);
  };
}

const game = (players) => ({ inGame: true, teams: [{ players }] });
const P = (gameName, tagLine, extra = {}) => ({ gameName, tagLine, bot: false, ...extra });

test('annotate tags pros from LoLPros (renamed accounts) and Leaguepedia', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lam-pros-'));
  const log = [];
  const pros = new ProDirectory({ dir, fetchImpl: fakeFetch(log) });
  const g = game([
    P('Renamed Caps', 'EUW'), // only LoLPros knows this name
    P('G2 Caps', '1323'), // Leaguepedia exact Riot ID
    P('agurin', 'XYZ'), // Leaguepedia name-only, same region
    P('Old Guy Acc', 'EUW'), // retired, no region given
    P('Random Dude', 'EUW'),
    P('Bot', '', { bot: true }),
  ]);
  await pros.annotate(g, 'euw1');
  const [a, b, c, d, e, f] = g.teams[0].players;
  assert.equal(a.pro.name, 'Caps'); assert.equal(a.pro.source, 'LoLPros'); assert.equal(a.pro.team, 'G2 Esports');
  assert.equal(a.pro.link, 'https://lolpros.gg/player/caps'); assert.equal(a.pro.stream, 'https://www.twitch.tv/caps');
  assert.equal(b.pro.name, 'Caps'); assert.equal(b.pro.source, 'Leaguepedia'); assert.equal(b.pro.matchedBy, 'riotId');
  assert.equal(c.pro.name, 'Agurin'); assert.equal(c.pro.matchedBy, 'name');
  assert.equal(d.pro.retired, true); assert.match(d.pro.link, /lol\.fandom\.com\/wiki\/OldGuy_\(Some_Person\)/);
  assert.equal(e.pro, null);
  assert.equal(f.pro, undefined); // bots skipped

  // name-only entries are region-bound
  const kr = game([P('Agurin', 'KR1')]);
  await pros.annotate(kr, 'kr');
  assert.equal(kr.teams[0].players[0].pro, null);

  // everything cached: a second directory reads from disk, no Leaguepedia download
  log.length = 0;
  const again = new ProDirectory({ dir, fetchImpl: fakeFetch(log) });
  const g2 = game([P('Renamed Caps', 'EUW'), P('G2 Caps', '1323')]);
  await again.annotate(g2, 'euw1');
  assert.equal(g2.teams[0].players[0].pro.name, 'Caps');
  assert.equal(log.length, 0);
});

test('annotate survives both sources being down', async () => {
  const pros = new ProDirectory({ fetchImpl: async () => { throw new Error('offline'); } });
  const g = game([P('G2 Caps', '1323')]);
  await pros.annotate(g, 'euw1');
  assert.equal(g.teams[0].players[0].pro, null);
});

test('not-in-game results pass through untouched', async () => {
  const pros = new ProDirectory({ fetchImpl: async () => { throw new Error('should not fetch'); } });
  assert.deepEqual(await pros.annotate({ inGame: false }, 'euw1'), { inGame: false });
});
