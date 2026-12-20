'use strict';
// Moving to Sigil-Rust. Since 0.6.2 Sigil-Rust is the Sigil that gets new
// features, and this version's last update moves people there in one click:
// Sigil-Rust is downloaded from the update server into its own folder
// (%LOCALAPPDATA%\Programs\Sigil-Rust, like installed apps), gets Start menu
// and desktop shortcuts, and starts. The first time it starts it copies this
// version's accounts, saved passwords, theme and tracker.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readZip } = require('./unzip');

const FILES = ['Sigil-Rust.exe', 'WebView2Loader.dll'];
const ZIP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.zip$/;

/** Where Sigil-Rust goes. LAM_SWITCH_DIR overrides it (for testing). */
function installDir(env = process.env) {
  if (env.LAM_SWITCH_DIR) return env.LAM_SWITCH_DIR;
  return path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'Sigil-Rust');
}

/**
 * Downloads Sigil-Rust and unpacks it into dir. Returns { exe, version }.
 * updatesUrl: the update server's folder, e.g. http://1.2.3.4:25597/updates.
 * A copy that's already there and running is kept (it updates itself).
 */
async function installRust({ updatesUrl, dir, fetchImpl = globalThis.fetch }) {
  if (!updatesUrl) throw new Error('This copy of Sigil has no download server');
  const infoRes = await fetchImpl(`${updatesUrl}/sigil-rust.json`, { cache: 'no-store' });
  if (!infoRes.ok) throw new Error(`Sigil-Rust isn’t on the server yet (HTTP ${infoRes.status})`);
  const info = await infoRes.json().catch(() => null);
  const file = String(info?.file || '');
  if (!ZIP_NAME.test(file)) throw new Error('The server doesn’t list a Sigil-Rust download');
  const zipRes = await fetchImpl(`${updatesUrl}/${encodeURIComponent(file)}`);
  if (!zipRes.ok) throw new Error(`The download failed (HTTP ${zipRes.status})`);
  let entries;
  try { entries = readZip(Buffer.from(await zipRes.arrayBuffer())); } catch { throw new Error('The download is damaged'); }
  const data = {};
  for (const name of FILES) {
    const e = entries.find((x) => x.name === name);
    if (!e) throw new Error(`The download is missing ${name}`);
    try { data[name] = e.read(); } catch { throw new Error('The download is damaged'); }
  }
  const exeData = data['Sigil-Rust.exe'];
  if (exeData.length < 1_000_000 || exeData.subarray(0, 2).toString() !== 'MZ') throw new Error('The download is damaged');

  fs.mkdirSync(dir, { recursive: true });
  for (const name of FILES) {
    const target = path.join(dir, name);
    const tmp = `${target}.new`;
    fs.writeFileSync(tmp, data[name]);
    try {
      fs.renameSync(tmp, target);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      if (!fs.existsSync(target)) throw e; // otherwise that copy is running: keep it
    }
  }
  return { exe: path.join(dir, 'Sigil-Rust.exe'), version: typeof info.version === 'string' ? info.version : null };
}

module.exports = { installDir, installRust, FILES };
