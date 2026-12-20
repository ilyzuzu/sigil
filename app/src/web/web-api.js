'use strict';
// Browser adapter: provides the same window.api the desktop app's preload
// script provides, backed by the local web server. Also shows the
// master-password unlock screen.
(() => {
  let resolveReady;
  const ready = new Promise((r) => { resolveReady = r; });

  async function post(url, body, headers = {}) {
    const res = await fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-LAM': '1', 'Content-Type': 'application/json', ...headers },
      body: body instanceof Blob || body instanceof ArrayBuffer ? body : JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (res.status === 401) { showLock(true); }
    return json;
  }

  const call = async (channel, ...args) => { await ready; return post(`/api/${channel}`, args); };

  function pickFile(accept) {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = accept;
      input.addEventListener('change', () => resolve(input.files[0] || null));
      input.addEventListener('cancel', () => resolve(null));
      input.click();
    });
  }

  let clipTimer;
  async function writeClipboard(text) {
    try { await navigator.clipboard.writeText(text); }
    catch {
      // fallback for browsers that block the async clipboard API
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
    }
  }

  window.api = {
    bgUrl: (file) => `/bg/${encodeURIComponent(file)}`,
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
    clearBackground: () => call('appearance:clearBackground'),
    async pickBackground() {
      const f = await pickFile('image/png,image/jpeg,image/gif,image/webp,video/mp4,video/webm,.mp4,.webm');
      if (!f) return { ok: true, data: null };
      const isVideo = /\.(mp4|webm)$/i.test(f.name);
      const maxMb = isVideo ? 1024 : 100;
      if (f.size > maxMb * 1024 * 1024) return { ok: false, error: `${isVideo ? 'Video' : 'Image'} is larger than ${maxMb} MB` };
      // Same warning as the desktop app (store.js BIG_GIF_MB).
      if (/\.gif$/i.test(f.name) && f.size > 20 * 1024 * 1024
        && !confirm(`This GIF is ${Math.round(f.size / 1048576)} MB. Large GIFs use a lot of memory and can make Sigil feel slow or laggy. For smoother playback, convert it to an MP4.\n\nUse it anyway?`)) {
        return { ok: true, data: null };
      }
      await ready;
      return post('/upload-bg', f, { 'Content-Type': 'application/octet-stream', 'X-Filename': f.name.replace(/[^\w.-]/g, '_') });
    },
    async exportTheme() {
      const r = await call('appearance:export');
      if (!r.ok) return r;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(r.data, null, 2)], { type: 'application/json' }));
      a.download = 'league-theme.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      return { ok: true, data: true };
    },
    async importTheme() {
      const f = await pickFile('application/json,.json');
      if (!f) return { ok: true, data: null };
      let theme;
      try { theme = JSON.parse(await f.text()); } catch { return { ok: false, error: 'Not a valid theme file' }; }
      return call('appearance:import', theme);
    },
    emblemUrl: (tier) => `/emblems/${tier.toLowerCase()}.png`,
    emblemStatus: () => call('emblems:status'),
    downloadEmblems: () => call('emblems:download'),
    async importEmblems() {
      const f = await pickFile('application/zip,.zip');
      if (!f) return { ok: true, data: null };
      await ready;
      return post('/upload-emblems', f, { 'Content-Type': 'application/octet-stream', 'X-Filename': f.name.replace(/[^\w.-]/g, '_') });
    },
    listAccounts: () => call('accounts:list'),
    saveAccount: (input) => call('accounts:save', input),
    deleteAccount: (id) => call('accounts:delete', id),
    reorderAccounts: (ids) => call('accounts:reorder', ids),
    refreshAccount: (id) => call('accounts:refresh', id),
    liveGame: (id) => call('accounts:live', id),
    apexCutoffs: (platform, queue) => call('ladder:cutoffs', platform, queue),
    async copy(id, field) {
      const r = await call('accounts:copy', id, field);
      if (!r.ok) return r;
      await writeClipboard(r.data.value);
      clearTimeout(clipTimer);
      if (r.data.clearsInMs) {
        const value = r.data.value;
        clipTimer = setTimeout(async () => {
          try { if ((await navigator.clipboard.readText()) === value) await navigator.clipboard.writeText(''); }
          catch { try { await navigator.clipboard.writeText(''); } catch { /* tab not focused */ } }
        }, r.data.clearsInMs);
      }
      return { ok: true, data: { clearsInMs: r.data.clearsInMs } };
    },
  };

  // ---------- lock screen ----------
  let lockEl;
  function showLock(expired = false) {
    if (lockEl && !lockEl.classList.contains('hidden')) return;
    fetch('/auth/status', { credentials: 'same-origin' }).then((r) => r.json()).then((st) => {
      if (st.unlocked) { resolveReady(); return; }
      const creating = !st.initialized;
      lockEl = lockEl || document.createElement('div');
      lockEl.className = 'lock';
      lockEl.innerHTML = `
        <form class="lock-box">
          <div class="brand">Sigil</div>
          <h2>${creating ? 'Create a master password' : 'Unlock'}</h2>
          <p class="hint">${creating
            ? 'Your logins and API key are encrypted with this password. It can’t be recovered if you forget it, so pick one you’ll remember.'
            : expired ? 'Locked after inactivity. Enter your master password to continue.' : 'Enter your master password.'}</p>
          <input type="password" name="pw" placeholder="Master password" autocomplete="${creating ? 'new-password' : 'current-password'}" required autofocus>
          ${creating ? '<input type="password" name="pw2" placeholder="Repeat master password" autocomplete="new-password" required>' : ''}
          <p class="error"></p>
          <button class="btn primary" type="submit">${creating ? 'Create & unlock' : 'Unlock'}</button>
        </form>`;
      document.body.appendChild(lockEl);
      lockEl.classList.remove('hidden');
      const form = lockEl.querySelector('form');
      form.pw.focus();
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const err = form.querySelector('.error');
        if (creating && form.pw.value !== form.pw2.value) { err.textContent = 'Passwords don’t match'; return; }
        const btn = form.querySelector('button');
        btn.disabled = true; err.textContent = '';
        const r = await post(creating ? '/auth/create' : '/auth/unlock', { password: form.pw.value });
        btn.disabled = false;
        if (!r.ok) { err.textContent = r.error; form.pw.select(); return; }
        if (expired) { location.reload(); return; }
        lockEl.classList.add('hidden');
        resolveReady();
      });
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    // "Lock" button in the top bar
    const lockBtn = document.createElement('button');
    lockBtn.className = 'btn ghost';
    lockBtn.title = 'Lock';
    lockBtn.textContent = '🔒';
    lockBtn.addEventListener('click', async () => { await post('/auth/lock', {}); location.reload(); });
    document.querySelector('.topbar .actions').appendChild(lockBtn);
    showLock();
  });
})();
