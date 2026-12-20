'use strict';
const { app, BrowserWindow, ipcMain, safeStorage, clipboard, shell, dialog, protocol, net } = require('electron');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { Readable } = require('stream');
const { rangeReply } = require('./media');
const { Store, bigGifWarning } = require('./store');
const { createHandlers } = require('./backend');
const { Emblems } = require('./emblems');
const { ProDirectory } = require('./pros');
const { setupAutoUpdate } = require('./updater');
const riot = require('./riot');
const { Tracker } = require('./tracker');
const { OverlayServer } = require('./overlay-server');
const { installDir, installRust } = require('./switch');

// Since 0.6.2 Sigil-Rust is the Sigil that gets new features, and the stream
// tracker lives there (its Verify step is checked by Sigil's server). This
// version moves people over with one click (see switch.js).
const MOVED_TO_RUST = process.platform === 'win32';

// Keep one fixed data folder whether the app runs via `npm start`, the
// installer or the portable .exe, so all of them share the same accounts.
// LAM_DATA_DIR overrides it (handy for testing or a USB-stick setup).
app.setPath('userData', process.env.LAM_DATA_DIR || path.join(app.getPath('appData'), 'league-account-manager'));
if (process.platform === 'win32') app.setAppUserModelId('local.league-account-manager');

// Only one window/process at a time: launching again focuses the open one.
if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

// lam-bg://<file> serves the user's uploaded background image or video to the page.
protocol.registerSchemesAsPrivileged([
  { scheme: 'lam-bg', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
  { scheme: 'lam-emblem', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

let store;
let win;
let tracker;
let overlay;
let clipboardTimer = null;
const CLIPBOARD_CLEAR_MS = 20_000;
const trackerWindows = new Map(); // account id -> its stream tracker window
const appIcon = () => path.join(__dirname, '..', 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
const preloadPath = () => path.join(__dirname, 'preload.js');

// The stream tracker for one account, in its own window (one per account).
function openTrackerWindow(id) {
  const open = trackerWindows.get(id);
  if (open && !open.isDestroyed()) {
    if (open.isMinimized()) open.restore();
    open.focus();
    return;
  }
  const w = new BrowserWindow({
    width: 1180,
    height: 840,
    minWidth: 760,
    minHeight: 560,
    backgroundColor: '#0b0f17',
    title: 'Stream tracker · Sigil',
    icon: appIcon(),
    webPreferences: { preload: preloadPath(), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  w.removeMenu();
  w.loadFile(path.join(__dirname, 'renderer', 'tracker.html'), { query: { id } });
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  trackerWindows.set(id, w);
  w.on('closed', () => { if (trackerWindows.get(id) === w) trackerWindows.delete(id); });
}

// Tell the main window and that account's tracker window that something changed.
function notifyTracker(id, kind) {
  for (const w of [win, trackerWindows.get(id)]) {
    if (w && !w.isDestroyed()) w.webContents.send('tracker:changed', id, kind);
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 820,
    minHeight: 560,
    backgroundColor: '#0b0f17',
    title: 'Sigil',
    // Windows gets the .ico so the taskbar uses the hand-tuned small sizes
    // instead of shrinking the 1024px PNG
    icon: appIcon(),
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // open external links in the default browser, never inside the app
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  // Closing the main window closes Sigil, tracker windows included.
  win.on('closed', () => {
    for (const w of trackerWindows.values()) if (!w.isDestroyed()) w.close();
  });
}

// Wrap handlers so errors reach the renderer as { error } instead of crashing.
function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try { return { ok: true, data: await fn(...args) }; }
    catch (err) { return { ok: false, error: err.message, status: err.status }; }
  });
}

app.whenReady().then(() => {
  store = new Store({ dir: app.getPath('userData'), safeStorage });
  riot.setAppTag(`electron/${app.getVersion()}`);

  protocol.handle('lam-bg', (req) => {
    const name = decodeURIComponent(new URL(req.url).hostname || new URL(req.url).pathname.replace(/^\/+/, ''));
    const file = store.backgroundPath(name);
    if (!file) return new Response('not found', { status: 404 });
    // Answer byte ranges ourselves so videos can seek and loop.
    const r = rangeReply(file, req.headers.get('range'));
    const body = r.end >= r.start ? Readable.toWeb(fs.createReadStream(file, { start: r.start, end: r.end })) : null;
    return new Response(body, { status: r.status, headers: r.headers });
  });

  const emblems = new Emblems(app.getPath('userData'));
  emblems.ensure(net.fetch.bind(net));
  // lam-emblem://gold → official emblem image
  protocol.handle('lam-emblem', (req) => {
    const file = emblems.file(new URL(req.url).hostname.replace(/\.png$/, ''));
    return file ? net.fetch(pathToFileURL(file).toString()) : new Response('not found', { status: 404 });
  });

  const pros = new ProDirectory({ dir: app.getPath('userData') });
  pros.refreshLeaguepedia().catch(() => {}); // warm the pro list in the background
  const handlers = createHandlers(store, emblems, { pros });
  for (const [channel, fn] of Object.entries(handlers)) handle(channel, fn);

  // Stream tracker: LP sessions for the accounts it's turned on for, and their OBS overlays.
  tracker = new Tracker({ store, riotApi: riot, dir: app.getPath('userData'), refreshAccount: handlers['accounts:refresh'], onChange: notifyTracker, moved: MOVED_TO_RUST });
  riot.getDdragonVersion().then((v) => { tracker.ddVersion = v; }).catch(() => {});
  overlay = new OverlayServer({ tracker, dir: path.join(__dirname, 'overlay') });
  // Moved to Sigil-Rust: no overlay server, so this version never holds the port Sigil-Rust's overlays use.
  if (!MOVED_TO_RUST) overlay.start(tracker.settings().port);
  tracker.start();
  const trackerLink = (id) => {
    const link = overlay.server ? overlay.link(tracker.ensureConfig(id).token) : null;
    if (!link) throw new Error(overlay.error || 'The overlay server isn’t running');
    return link;
  };
  handle('tracker:open', (id) => { store.find(id); openTrackerWindow(id); return true; });
  handle('tracker:get', (id) => tracker.view(id, overlay));
  handle('tracker:update', (id, patch) => { tracker.update(id, patch || {}); return tracker.view(id, overlay); });
  handle('tracker:verify', async (id) => { const check = await tracker.verify(id); return { ...tracker.view(id, overlay), check }; });
  handle('tracker:reset', (id) => { tracker.resetSession(id); return tracker.view(id, overlay); });
  handle('tracker:newLink', (id) => { tracker.newLink(id); return tracker.view(id, overlay); });
  handle('tracker:copyLink', (id) => { const link = trackerLink(id); clipboard.writeText(link); return link; });
  handle('tracker:openLink', (id) => { shell.openExternal(trackerLink(id)); return true; });

  // Moving to Sigil-Rust: download it (unless it's there already), add
  // shortcuts, start it and close this version. LAM_SWITCH_URL and
  // LAM_SWITCH_SHORTCUTS override where it comes from and where the shortcuts go (for testing).
  const switchUrl = process.env.LAM_SWITCH_URL || (store.builtinServer ? `${store.builtinServer.url}/updates` : null);
  const rustExe = () => path.join(installDir(), 'Sigil-Rust.exe');
  handle('switch:status', () => ({ available: MOVED_TO_RUST && !!switchUrl, installed: MOVED_TO_RUST && fs.existsSync(rustExe()) }));
  handle('switch:go', async () => {
    if (!MOVED_TO_RUST) throw new Error('Sigil-Rust is for Windows');
    let exe = rustExe();
    if (!fs.existsSync(exe)) ({ exe } = await installRust({ updatesUrl: switchUrl, dir: installDir() }));
    const linkDirs = process.env.LAM_SWITCH_SHORTCUTS ? [process.env.LAM_SWITCH_SHORTCUTS]
      : [app.getPath('desktop'), path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs')];
    for (const dir of linkDirs) {
      try {
        shell.writeShortcutLink(path.join(dir, 'Sigil-Rust.lnk'), { target: exe, cwd: path.dirname(exe), description: 'Sigil-Rust: your League accounts, ranks and stream tracker', icon: exe, iconIndex: 0 });
      } catch { /* the shortcut is a nice-to-have */ }
    }
    // Hand over: free the overlay's port for Sigil-Rust, start it, close this version.
    tracker.stop();
    await overlay.stop();
    spawn(exe, [], { detached: true, stdio: 'ignore', cwd: path.dirname(exe) }).unref();
    setTimeout(() => app.quit(), 500);
    return { exe };
  });
  handle('emblems:import', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Import Riot ranked emblem pack', properties: ['openFile'], filters: [{ name: 'Zip', extensions: ['zip'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    return emblems.installZip(fs.readFileSync(r.filePaths[0]), path.basename(r.filePaths[0]));
  });

  handle('appearance:pickBackground', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Choose a background image or video',
      properties: ['openFile'],
      filters: [
        { name: 'Images and videos', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'mp4', 'webm'] },
        { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] },
        { name: 'Videos', extensions: ['mp4', 'webm'] },
      ],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const warning = bigGifWarning(r.filePaths[0]);
    if (warning) {
      const { response } = await dialog.showMessageBox(win, { type: 'warning', title: 'Large GIF', message: warning, buttons: ['Use anyway', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true });
      if (response !== 0) return null;
    }
    return store.setBackgroundFrom(r.filePaths[0]);
  });
  // Themes export without the background image (just colors and sliders).
  handle('appearance:export', async () => {
    const r = await dialog.showSaveDialog(win, { title: 'Export theme', defaultPath: 'league-theme.json', filters: [{ name: 'Theme', extensions: ['json'] }] });
    if (r.canceled || !r.filePath) return false;
    fs.writeFileSync(r.filePath, JSON.stringify(store.exportTheme(), null, 2));
    return true;
  });
  handle('appearance:import', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Import theme', properties: ['openFile'], filters: [{ name: 'Theme', extensions: ['json'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    return store.importTheme(JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8')));
  });

  // Copy a username or password to the clipboard. The password never
  // crosses into the renderer; it's decrypted here and wiped from the
  // clipboard after 20 seconds if it's still there.
  handle('accounts:copy', (id, field) => {
    const a = store.find(id);
    const value = field === 'password' ? store.getPassword(id) : a.username || '';
    clipboard.writeText(value);
    clearTimeout(clipboardTimer);
    if (field === 'password') {
      clipboardTimer = setTimeout(() => {
        if (clipboard.readText() === value) clipboard.clear();
      }, CLIPBOARD_CLEAR_MS);
    }
    return { clearsInMs: field === 'password' ? CLIPBOARD_CLEAR_MS : null };
  });

  createWindow();
  // builds with a built-in key server get their updates from it
  setupAutoUpdate({ getWindow: () => win, handle, updateUrl: store.builtinServer ? `${store.builtinServer.url}/updates` : null,
    getSkipped: () => store.getSkippedVersion(), setSkipped: (v) => store.setSkippedVersion(v) });
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
