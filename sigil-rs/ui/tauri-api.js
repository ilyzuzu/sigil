'use strict';
// Tauri adapter: provides the same window.api the Electron preload script
// provides, backed by the Rust side through one `call` command.
(() => {
  const { invoke, convertFileSrc } = window.__TAURI__.core;
  const call = (channel, ...args) => invoke('call', { channel, args });

  window.api = {
    meta: () => call('meta:get'),
    getSettings: () => call('settings:get'),
    updateSettings: (patch) => call('settings:update', patch),
    setApiKey: (key) => call('settings:setApiKey', key),
    setServerCode: (code) => call('settings:setServerCode', code),
    testServer: () => call('settings:testServer'),
    staticData: () => call('static:get'),
    getAppearance: () => call('appearance:get'),
    updateAppearance: (patch) => call('appearance:update', patch),
    resetAppearance: () => call('appearance:reset'),
    pickBackground: () => call('appearance:pickBackground'),
    clearBackground: () => call('appearance:clearBackground'),
    exportTheme: () => call('appearance:export'),
    importTheme: () => call('appearance:import'),
    bgUrl: (file) => convertFileSrc(file, 'lam-bg'),
    emblemUrl: (tier) => convertFileSrc(tier.toLowerCase(), 'lam-emblem'),
    emblemStatus: () => call('emblems:status'),
    downloadEmblems: () => call('emblems:download'),
    importEmblems: () => call('emblems:import'),
    listAccounts: () => call('accounts:list'),
    saveAccount: (input) => call('accounts:save', input),
    deleteAccount: (id) => call('accounts:delete', id),
    reorderAccounts: (ids) => call('accounts:reorder', ids),
    refreshAccount: (id) => call('accounts:refresh', id),
    liveGame: (id) => call('accounts:live', id),
    apexCutoffs: (platform, queue) => call('ladder:cutoffs', platform, queue),
    copy: (id, field) => call('accounts:copy', id, field),
    // Sigil account: sign-in and League account slots.
    authStatus: (refresh) => call('auth:status', !!refresh),
    signIn: (mode, email, password) => call('auth:signIn', { mode, email, password }),
    signInDiscord: () => call('auth:discord'),
    signOut: () => call('auth:signOut'),
    buySlots: (pack) => call('billing:buy', pack),
    manageSlots: () => call('billing:manage'),
    updateStatus: () => call('update:status'),
    installUpdate: () => call('update:install'),
    openReleases: () => call('update:openReleases'),
    skipUpdate: (version) => call('update:skip', version),
    checkUpdates: () => call('update:check'),
    // Stream tracker (OBS overlay) for one account.
    openTracker: (id) => call('tracker:open', id),
    tracker: (id) => call('tracker:get', id),
    updateTracker: (id, patch) => call('tracker:update', id, patch),
    verifyTracker: (id) => call('tracker:verify', id),
    resetTrackerSession: (id) => call('tracker:reset', id),
    newTrackerLink: (id) => call('tracker:newLink', id),
    copyTrackerLink: (id) => call('tracker:copyLink', id),
    openTrackerLink: (id) => call('tracker:openLink', id),
    onTrackerChange: (fn) => {
      window.__TAURI__.event.listen('tracker:changed', (e) => fn(e.payload?.id, e.payload?.kind));
    },
    // The Rust side checks for updates in the background; look at the result now and then.
    onUpdateStatus: (fn) => {
      const poll = () => call('update:status').then((r) => { if (r && r.ok) fn(r.data); }).catch(() => {});
      setTimeout(poll, 10_000);
      setInterval(poll, 10 * 60_000);
    },
  };

  // External links open in the default browser, never inside the app.
  document.addEventListener('click', (e) => {
    const a = e.target.closest?.('a[href]');
    if (!a) return;
    const href = a.getAttribute('href');
    if (/^https:\/\//.test(href)) { e.preventDefault(); call('shell:open', href); }
  }, true);
  window.open = (url) => { if (/^https:\/\//.test(String(url))) call('shell:open', String(url)); return null; };
})();
