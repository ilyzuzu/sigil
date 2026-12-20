'use strict';
// Auto-update. Builds with a built-in key server get updates from that
// server's /updates folder; other builds use GitHub Releases
// (github.com/ilyzuzu/sigil). The installed version updates itself through
// electron-updater. The portable .exe (with an update server) downloads the
// new portable .exe, swaps it in for itself under the same file name and
// restarts; without one it links to the download.
const { app, shell } = require('electron');
const fs = require('fs');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const RELEASES_URL = 'https://github.com/ilyzuzu/sigil/releases/latest';
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;

// Release notes as a list of plain-text lines. electron-updater gives a
// string (markdown from latest.yml, HTML from GitHub) or a list of
// { version, note } for several versions.
function releaseNotes(raw) {
  if (Array.isArray(raw)) return raw.flatMap((r) => releaseNotes(r?.note ?? r));
  if (typeof raw !== 'string') return [];
  return raw
    .replace(/<\/(li|p|h\d)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.replace(/^[-*•]\s+/, '').replace(/\*\*(.+?)\*\*/g, '$1').slice(0, 300))
    .slice(0, 30);
}

// Where the "Download" button goes for the portable version.
function downloadUrl(updateUrl, version) {
  if (!updateUrl) return RELEASES_URL;
  return version ? `${updateUrl}/Sigil-Portable-${version}.exe` : `${updateUrl}/`;
}

// updateUrl: e.g. http://1.2.3.4:25597/updates, or null for GitHub.
// Swap a new portable .exe in for the running one. Windows lets a running
// .exe be renamed but not overwritten, so the old one moves to <file>.old
// (removed on the next start).
async function downloadAndSwap(url, file) {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status})`);
  const tmp = `${file}.new`;
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
  const head = Buffer.alloc(2);
  const fd = fs.openSync(tmp, 'r');
  try { fs.readSync(fd, head, 0, 2, 0); } finally { fs.closeSync(fd); }
  if (head.toString() !== 'MZ' || fs.statSync(tmp).size < 1_000_000) { fs.rmSync(tmp, { force: true }); throw new Error('The download is damaged'); }
  fs.rmSync(`${file}.old`, { force: true });
  fs.renameSync(file, `${file}.old`);
  try { fs.renameSync(tmp, file); } catch (e) { fs.renameSync(`${file}.old`, file); throw e; }
}

// Start the new .exe two seconds from now, after this one has closed (only
// one Sigil runs at a time).
function restartInto(file) {
  if (file.includes('"')) throw new Error('Odd folder name');
  spawn('cmd.exe', ['/d', '/s', '/c', `"ping -n 3 127.0.0.1 >nul & start "" "${file}""`],
    { windowsVerbatimArguments: true, windowsHide: true, detached: true, stdio: 'ignore' }).unref();
  app.quit();
}

// getSkipped/setSkipped: the version the user chose to skip, kept in settings.
function setupAutoUpdate({ getWindow, handle, updateUrl = null, getSkipped = () => null, setSkipped = () => {} }) {
  const portableFile = process.env.PORTABLE_EXECUTABLE_FILE || null;
  const state = {
    status: 'idle', version: null, current: app.getVersion(), notes: [], skippedVersion: getSkipped() || null,
    portable: !!process.env.PORTABLE_EXECUTABLE_DIR, selfUpdate: !!(portableFile && updateUrl), error: null,
  };
  if (portableFile) fs.rm(`${portableFile}.old`, { force: true }, () => {});
  const send = () => getWindow()?.webContents.send('update:status', { ...state });
  let autoUpdater;
  // A skipped version isn't installed when the app closes either.
  const syncInstallOnQuit = () => { if (autoUpdater) autoUpdater.autoInstallOnAppQuit = !state.version || state.version !== state.skippedVersion; };

  handle('update:status', () => ({ ...state }));
  handle('update:install', async () => {
    if (state.status === 'ready') { autoUpdater.quitAndInstall(); return true; }
    if (state.selfUpdate && state.version) {
      await downloadAndSwap(downloadUrl(updateUrl, state.version), portableFile);
      restartInto(portableFile);
      return true;
    }
    return false;
  });
  handle('update:openReleases', () => { shell.openExternal(downloadUrl(updateUrl, state.version)); return true; });
  handle('update:skip', (version) => {
    state.skippedVersion = typeof version === 'string' && version ? version.slice(0, 40) : null;
    setSkipped(state.skippedVersion);
    syncInstallOnQuit();
    send();
    return true;
  });

  // Settings → Check for updates.
  handle('update:check', async () => {
    if (!autoUpdater) return { ...state, error: app.isPackaged ? 'the updater isn’t available' : 'only the built app can update' };
    try {
      const r = await autoUpdater.checkForUpdates();
      state.error = null;
      if (r?.isUpdateAvailable && r.updateInfo) {
        seen(r.updateInfo);
        if (!['downloading', 'ready'].includes(state.status) || state.version !== r.updateInfo.version) state.status = state.portable ? 'available' : 'downloading';
      }
    } catch (e) { state.error = String(e?.message || e).slice(0, 200); }
    send();
    return { ...state };
  });
  const seen = (info) => { state.version = info.version; state.notes = releaseNotes(info.releaseNotes); syncInstallOnQuit(); };

  if (!app.isPackaged) return; // `npm start` has nothing to update
  try { ({ autoUpdater } = require('electron-updater')); } catch { return; }
  if (updateUrl) autoUpdater.setFeedURL({ provider: 'generic', url: updateUrl });
  autoUpdater.autoDownload = !state.portable;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = null;

  autoUpdater.on('update-available', (info) => { seen(info); state.status = state.portable ? 'available' : 'downloading'; send(); });
  autoUpdater.on('update-downloaded', (info) => { seen(info); state.status = 'ready'; send(); });
  autoUpdater.on('error', (e) => { state.error = String(e?.message || e).slice(0, 200); send(); });

  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 5000);
  setInterval(check, CHECK_EVERY_MS).unref?.();
}

module.exports = { setupAutoUpdate, downloadUrl, releaseNotes, downloadAndSwap };
