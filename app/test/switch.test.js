'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { installRust, installDir } = require('../src/switch');

// A zip with stored (uncompressed) files: enough for unzip.js.
function makeZip(files) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt32LE(data.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(offset, 42);
    parts.push(local, n, data);
    central.push(c, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

const EXE = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(1_100_000, 1)]);
const DLL = Buffer.from('MZ dll');
const URL = 'http://server/updates';

// An update server with sigil-rust.json and the zip it names; `files` overrides either.
function server(files = {}) {
  const all = {
    'sigil-rust.json': JSON.stringify({ version: '0.6.2', file: 'Sigil-Rust-0.6.2-Windows.zip', notes: [] }),
    'Sigil-Rust-0.6.2-Windows.zip': makeZip({ 'Sigil-Rust.exe': EXE, 'WebView2Loader.dll': DLL }),
    ...files,
  };
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(url);
    const name = decodeURIComponent(url.slice(URL.length + 1));
    return all[name] == null ? new Response('not found', { status: 404 }) : new Response(all[name], { status: 200 });
  };
  return { fetchImpl, asked };
}

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-switch-')), 'Programs', 'Sigil-Rust');

test('downloads Sigil-Rust from the update server into its own folder', async () => {
  const dir = tmp();
  const s = server();
  const r = await installRust({ updatesUrl: URL, dir, fetchImpl: s.fetchImpl });
  assert.deepEqual(r, { exe: path.join(dir, 'Sigil-Rust.exe'), version: '0.6.2' });
  assert.deepEqual(fs.readFileSync(path.join(dir, 'Sigil-Rust.exe')), EXE);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'WebView2Loader.dll')), DLL);
  assert.deepEqual(s.asked, [`${URL}/sigil-rust.json`, `${URL}/Sigil-Rust-0.6.2-Windows.zip`]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['Sigil-Rust.exe', 'WebView2Loader.dll']);
  // again over the top (e.g. a second click) works too
  await installRust({ updatesUrl: URL, dir, fetchImpl: server().fetchImpl });
});

test('a copy that is running (can’t be replaced) is kept', async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'Sigil-Rust.exe'), { recursive: true }); // stands in for a locked file
  fs.writeFileSync(path.join(dir, 'Sigil-Rust.exe', 'x'), 'x');
  await installRust({ updatesUrl: URL, dir, fetchImpl: server().fetchImpl });
  assert.ok(!fs.existsSync(path.join(dir, 'Sigil-Rust.exe.new')));
  assert.ok(fs.existsSync(path.join(dir, 'WebView2Loader.dll')));
});

test('clear errors, and nothing half-installed', async () => {
  const fails = async (files, re, url = URL) => {
    const dir = tmp();
    await assert.rejects(installRust({ updatesUrl: url, dir, fetchImpl: server(files).fetchImpl }), re);
    assert.ok(!fs.existsSync(path.join(dir, 'Sigil-Rust.exe')));
  };
  await fails({}, /no download server/, null);
  await fails({ 'sigil-rust.json': null }, /isn’t on the server yet/);
  await fails({ 'sigil-rust.json': JSON.stringify({ version: '0.6.2', file: '../config.json' }) }, /doesn’t list/);
  await fails({ 'sigil-rust.json': 'not json' }, /doesn’t list/);
  await fails({ 'Sigil-Rust-0.6.2-Windows.zip': null }, /download failed/);
  await fails({ 'Sigil-Rust-0.6.2-Windows.zip': Buffer.from('garbage') }, /damaged/);
  await fails({ 'Sigil-Rust-0.6.2-Windows.zip': makeZip({ 'Sigil-Rust.exe': EXE }) }, /missing WebView2Loader\.dll/);
  await fails({ 'Sigil-Rust-0.6.2-Windows.zip': makeZip({ 'Sigil-Rust.exe': Buffer.from('MZ tiny'), 'WebView2Loader.dll': DLL }) }, /damaged/);
});

test('installs next to other installed apps, or where LAM_SWITCH_DIR says', () => {
  assert.equal(installDir({ LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' }), path.join('C:\\Users\\x\\AppData\\Local', 'Programs', 'Sigil-Rust'));
  assert.equal(installDir({ LAM_SWITCH_DIR: 'D:\\test', LOCALAPPDATA: 'C:\\x' }), 'D:\\test');
});
