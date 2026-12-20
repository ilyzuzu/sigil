'use strict';
// Stream tracker window: one account's LP session, its OBS overlay link, and
// the overlay's style with a live preview. window.api comes from preload.js.
// Since 0.6.2 the tracker is in Sigil-Rust (sigil-rs/ui/tracker.js): with
// view.moved, this window points there instead of verifying.
(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const api = window.api;
  const id = window.__SIGIL_TRACKER_ID || new URLSearchParams(location.search).get('id');

  const TOGGLES = [
    ['animate', 'Animations'], ['showName', 'Name'], ['showLevel', 'Level'], ['showRecord', 'W/L & win rate'],
    ['showLpBar', 'LP bar'], ['showSession', 'Session'], ['showRecent', 'Recent games'], ['showLive', 'In-game badge'],
    ['transparent', 'No background'],
  ];
  const DEFAULT_STYLE = {
    layout: 'card', games: 5, accent: '#7cf0c5', sessionLabel: 'Today', panel: '#0c0f16', panelOpacity: 0.82,
    scale: 1, radius: 18, animate: true, showName: true, showLevel: false, showRecord: true, showLpBar: true,
    showSession: true, showRecent: true, showLive: true, transparent: false,
  };
  const CDRAGON = 'https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default/v1';
  const REGIONS = { na1: 'NA', br1: 'BR', la1: 'LAN', la2: 'LAS', euw1: 'EUW', eun1: 'EUNE', tr1: 'TR', ru: 'RU', me1: 'ME', kr: 'KR', jp1: 'JP', oc1: 'OCE', ph2: 'PH', sg2: 'SG', th2: 'TH', tw2: 'TW', vn2: 'VN' };

  let view = null;     // what the app last said (account, config, verified, server, link, state)
  let style = null;    // the style being edited; saved a moment after each change
  let measured = null; // the overlay's real size, reported by the preview
  let frameSrc = '';
  let saveTimer = null;

  async function unwrap(p) {
    const r = await p;
    if (!r.ok) throw new Error(r.error);
    return r.data;
  }

  function toast(msg, ms = 2600) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => t.classList.add('hidden'), ms);
  }

  const signed = (n) => (n > 0 ? `+${n}` : n < 0 ? `\u2212${Math.abs(n)}` : '\u00b10');
  const cap = (s) => (s ? s.charAt(0) + s.slice(1).toLowerCase() : '');
  const rankText = (r) => (r ? `${cap(r.tier)}${r.division ? ` ${r.division}` : ''} · ${r.lp} LP` : 'Unranked');
  const ago = (ts) => {
    const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    return `${Math.floor(s / 86400)}d ago`;
  };
  const clock = (ts) => {
    const d = new Date(ts);
    const t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString([], { weekday: 'short' })} ${t}`;
  };
  const champIcon = (g) => (g.championId ? `${CDRAGON}/champion-icons/${Number(g.championId)}.png`
    : view?.state?.ddVersion && g.championName ? `https://ddragon.leagueoflegends.com/cdn/${view.state.ddVersion}/img/champion/${encodeURIComponent(g.championName)}.png` : '');

  // Sigil's own colors, so this window matches the main one.
  async function applyTheme() {
    try {
      const ap = await unwrap(api.getAppearance());
      const root = document.documentElement.style;
      for (const [k, v] of Object.entries(ap.colors || {})) root.setProperty(`--${k}`, v);
      if (ap.radius != null) root.setProperty('--radius', `${ap.radius}px`);
    } catch { /* default colors */ }
  }

  // ---- header, status, link ----
  function renderHeader() {
    const { account, config, state } = view;
    const name = account.label || account.gameName || 'Account';
    $('#tTitle').textContent = name;
    document.title = `${name} · Stream tracker · Sigil`;
    $('#tSub').textContent = `${account.gameName}${account.tagLine ? `#${account.tagLine}` : ''} · ${REGIONS[account.platform] || account.platform || ''}`;
    const iconId = state.account?.profileIconId;
    const img = $('#tIcon');
    if (iconId != null) {
      const src = `${CDRAGON}/profile-icons/${Number(iconId)}.jpg`;
      if (img.getAttribute('src') !== src) img.src = src;
      img.hidden = false;
    }
    document.querySelectorAll('#tQueue button').forEach((b) => b.classList.toggle('on', b.dataset.v === config.queue));
    const on = config.on && !view.moved;
    $('#tOn').checked = on;
    $('#tOnText').textContent = on ? 'Tracking on' : 'Tracking off';
    $('#tVerified').hidden = !view.verified;
    // moved: no overlay server here (it would hold Sigil-Rust's port), so no preview, link or style
    document.querySelector('.t-main').hidden = !!view.moved;
  }

  // ---- ownership check: needed once before tracking can be turned on ----
  const iconUrl = (iconId) => `${CDRAGON}/profile-icons/${Number(iconId)}.jpg`;

  function renderVerify() {
    if (view.moved) return renderMoved();
    $('#tVerify').hidden = !!view.verified;
    if (view.verified) return;
    const img = $('#tVerifyIcon');
    const src = iconUrl(view.verifyIconId);
    if (img.getAttribute('src') !== src) img.src = src;
    const { gameName, tagLine } = view.account;
    $('#tVerifyName').textContent = gameName ? `${gameName}${tagLine ? `#${tagLine}` : ''}` : 'this account';
  }

  function verifyMessage(html) {
    const msg = $('#tVerifyMsg');
    msg.className = `t-verify-msg${html ? ' err' : ''}`;
    msg.innerHTML = html;
  }

  // The tracker is in Sigil-Rust now: the verify box offers the switch instead.
  function renderMoved() {
    $('#tVerify').hidden = false;
    const img = $('#tVerifyIcon');
    if (img.getAttribute('src') !== 'sigil-icon.png') { img.src = 'sigil-icon.png'; img.alt = 'Sigil'; }
    $('#tVerifyTitle').textContent = 'The stream tracker is in Sigil-Rust now';
    $('#tVerifyText').textContent = 'Sigil-Rust is the new Sigil: smaller and faster, and it’s where the tracker gets updates. Switching takes one click, and your accounts, saved passwords, theme, overlay links and styles come along. Verify the account there once and tracking goes on as before.';
    const btn = $('#tVerifyBtn');
    if (!btn.disabled) btn.textContent = 'Switch to Sigil-Rust';
  }

  async function switchToRust() {
    const btn = $('#tVerifyBtn');
    btn.disabled = true;
    btn.textContent = 'Switching…';
    verifyMessage('');
    try {
      await unwrap(api.switchToRust());
      btn.textContent = 'Starting Sigil-Rust…';
    } catch (e) {
      verifyMessage(`<span>${esc(e.message)}</span>`);
      btn.disabled = false;
      btn.textContent = 'Switch to Sigil-Rust';
    }
  }

  // Draws attention to the verify step when the switch is used before verifying.
  function pointAtVerify() {
    const box = $('#tVerify');
    box.classList.remove('flash');
    void box.offsetWidth; // restart the animation
    box.classList.add('flash');
    box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    toast(view.moved ? 'The stream tracker is in Sigil-Rust now' : 'Verify that this account is yours first', 3000);
  }

  async function verify() {
    const btn = $('#tVerifyBtn');
    btn.disabled = true;
    btn.textContent = 'Checking…';
    verifyMessage('');
    try {
      const v = await unwrap(api.verifyTracker(id));
      view = v;
      if (v.check.ok) {
        renderAll();
        toast('Verified. Tracking is on, and you can change your icon back now.', 5000);
      } else {
        const now = v.check.iconId != null ? `<img src="${esc(iconUrl(v.check.iconId))}" alt="" title="The icon Riot shows on this account now">` : '';
        verifyMessage(`${now}<span>Riot shows another icon on this account right now. Put on the Ancient Golem icon, then click Verify again. A new icon can take a minute to show up.</span>`);
      }
    } catch (e) {
      verifyMessage(`<span>${esc(e.message)}</span>`);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Verify';
    }
  }

  function renderStatus() {
    const { config, state, server } = view;
    const el = $('#tStatus');
    let cls = '';
    let text;
    if (view.moved) {
      text = 'Tracking is off. The stream tracker is in Sigil-Rust now.';
    } else if (server && server.error) {
      cls = 'err';
      text = server.error;
    } else if (!config.on) {
      text = view.verified ? 'Tracking is off. Turn it on to start the session and feed the overlay.' : 'Tracking is off. Verify that this account is yours to turn it on.';
    } else if (state.status === 'starting') {
      text = state.error ? state.error : 'Looking up this account…';
      if (state.error) cls = 'err';
    } else if (state.status === 'error' && !state.rank) {
      cls = 'err';
      text = state.error || 'Something went wrong';
    } else {
      cls = state.live ? 'live' : 'ok';
      const parts = [rankText(state.rank)];
      if (state.live) parts.push(state.live.startedAt ? `in game ${Math.max(0, Math.floor((Date.now() - state.live.startedAt) / 60000))}m` : 'in game');
      if (state.updatedAt) parts.push(`checked ${ago(state.updatedAt)}`);
      if (state.error) { parts.push(`last check failed: ${state.error}`); cls = 'err'; }
      text = parts.join(' · ');
    }
    el.className = `t-status ${cls}`;
    el.querySelector('span').textContent = text;
    el.title = text;
  }

  function renderLink() {
    const link = view.link || '';
    $('#tLink').value = link || 'The overlay server isn’t running (see the message above)';
    $('#tCopy').disabled = $('#tOpen').disabled = !link;
    if (link && link !== frameSrc) {
      frameSrc = link;
      measured = null;
      $('#tFrame').src = link;
    }
  }

  // ---- session ----
  function renderSession() {
    const { state } = view;
    const label = style.sessionLabel || 'Today';
    $('#tSessLabel').textContent = label;
    const s = state.session;
    $('#tSince').textContent = s?.startedAt ? `since ${clock(s.startedAt)}` : '';
    const d = s ? s.lpChange : 0;
    const delta = $('#tDelta');
    delta.textContent = `${signed(d)} LP`;
    delta.className = `t-delta${d > 0 ? ' up' : d < 0 ? ' down' : ''}`;
    $('#tWL').innerHTML = `<b class="w">${s ? s.wins : 0}W</b> <b class="l">${s ? s.losses : 0}L</b>`;
    $('#tRank').textContent = state.rank ? rankText(state.rank) : (state.status === 'ok' ? 'Unranked' : '');

    const games = state.recent || [];
    const since = s?.startedAt || Infinity;
    const known = games.filter((g) => g.lpChange != null).length;
    $('#tGamesNote').textContent = games.length ? `LP known for ${known} of ${games.length}` : '';
    $('#tGames').innerHTML = games.length ? games.map((g) => {
      const cls = g.remake ? 'remake' : g.win ? 'win' : 'loss';
      const chip = g.remake ? 'Remake' : g.lpChange != null ? `${signed(g.lpChange)} LP` : g.win ? 'Win' : 'Loss';
      const icon = champIcon(g);
      return `<div class="t-game ${cls}${g.endedAt && g.endedAt >= since ? ' session' : ''}" title="${esc(g.championName)}${g.endedAt ? ` · ${esc(new Date(g.endedAt).toLocaleString())}` : ''}">
        ${icon ? `<img src="${esc(icon)}" alt="">` : '<span></span>'}
        <span class="kda">${esc(g.championName)} · ${g.kills}/${g.deaths}/${g.assists}</span>
        <span class="when">${g.endedAt ? esc(ago(g.endedAt)) : ''}</span>
        <span class="chip">${esc(chip)}</span>
      </div>`;
    }).join('') : `<div class="t-empty">${view.config.on ? 'No ranked games in this queue lately.' : 'Turn tracking on to load games.'}</div>`;
  }

  // ---- style editor ----
  function renderStyle() {
    document.querySelectorAll('#tLayout button').forEach((b) => b.classList.toggle('on', b.dataset.v === style.layout));
    document.querySelectorAll('[data-k]').forEach((i) => { if (document.activeElement !== i) i.value = style[i.dataset.k]; });
    $('[data-out="games"]').textContent = style.games;
    $('[data-out="panelOpacity"]').textContent = `${Math.round(style.panelOpacity * 100)}%`;
    $('[data-out="scale"]').textContent = `${Math.round(style.scale * 100)}%`;
    $('[data-out="radius"]').textContent = `${style.radius}px`;
    document.querySelectorAll('[data-t]').forEach((b) => b.classList.toggle('on', !!style[b.dataset.t]));
    sizeFrame();
  }

  // Size OBS needs for this layout (until the preview reports the real size).
  function obsSize(st) {
    const sc = st.scale || 1;
    let w;
    let h;
    if (st.layout === 'bar') {
      const games = st.showRecent ? st.games : 0;
      w = 560 + games * 39 + (st.showLive ? 110 : 0);
      h = 84;
    } else if (st.layout === 'profile') {
      w = 300;
      h = 470;
    } else {
      w = 470;
      h = 140 + (st.showSession ? 56 : 0) + (st.showRecent && st.games ? 74 : 0) + 20;
    }
    return { w: Math.ceil(w * sc), h: Math.ceil(h * sc) };
  }

  function sizeFrame() {
    const iframe = $('#tFrame');
    const preview = $('#tPreview');
    let { w, h } = obsSize(style);
    if (measured) {
      // Leave room for the in-game badge on the bar even when not in a game right now.
      const extra = style.layout === 'bar' && style.showLive && !measured.live ? Math.ceil(120 * (style.scale || 1)) : 0;
      iframe.width = Math.max(120, measured.w);
      iframe.height = Math.max(60, measured.h);
      w = Math.ceil((measured.w + extra) / 10) * 10;
      h = Math.ceil(measured.h / 10) * 10;
      // The ranked border is taller at higher ranks; leave room so a promotion isn't cut off.
      if (style.layout === 'profile') { w = Math.max(w, Math.ceil(300 * (style.scale || 1))); h = Math.max(h, Math.ceil(470 * (style.scale || 1))); }
    } else {
      iframe.width = Math.max(w, 600);
      iframe.height = Math.max(h, 200);
    }
    const pw = +iframe.width;
    const ph = +iframe.height;
    const fit = Math.min(1, (preview.clientWidth - 24) / pw, (preview.clientHeight - 16) / ph);
    $('#tFrameBox').style.transform = `translate(-50%, -50%) scale(${Math.max(0.1, fit)})`;
    $('#tSize').textContent = fit < 1 ? `Preview at ${Math.round(fit * 100)}%` : 'Actual size';
    $('#tObs').innerHTML = `In OBS: add a <b>Browser</b> source, paste the link, and set width <b>${w}</b> and height <b>${h}</b>.`;
  }

  function sendStyleToPreview() {
    const frame = $('#tFrame');
    if (!frame.contentWindow || !frameSrc) return;
    try { frame.contentWindow.postMessage({ type: 'style', style }, new URL(frameSrc).origin); } catch { /* preview not loaded yet */ }
  }

  function styleChanged() {
    renderStyle();
    renderSession();
    sendStyleToPreview();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      saveTimer = null;
      try { view = await unwrap(api.updateTracker(id, { style })); } catch (e) { toast(e.message, 5000); }
    }, 350);
  }

  function buildEditor() {
    $('#tToggles').innerHTML = TOGGLES.map(([k, l]) => `<button type="button" class="t-tog" data-t="${k}">${esc(l)}</button>`).join('');
    document.querySelectorAll('#tLayout button').forEach((b) => b.addEventListener('click', () => { style.layout = b.dataset.v; styleChanged(); }));
    document.querySelectorAll('[data-k]').forEach((i) => i.addEventListener('input', () => {
      style[i.dataset.k] = i.type === 'range' ? Number(i.value) : i.value;
      styleChanged();
    }));
    document.querySelectorAll('[data-t]').forEach((b) => b.addEventListener('click', () => { style[b.dataset.t] = !style[b.dataset.t]; styleChanged(); }));
    $('#tDefaults').addEventListener('click', () => { style = { ...DEFAULT_STYLE }; styleChanged(); toast('Default style'); });
  }

  // ---- actions ----
  function twoStep(btn, label, confirmText, ms, fn) {
    btn.addEventListener('click', async () => {
      if (!btn.dataset.confirm) {
        btn.dataset.confirm = '1';
        btn.textContent = confirmText;
        btn.timer = setTimeout(() => { delete btn.dataset.confirm; btn.textContent = label; }, ms);
        return;
      }
      clearTimeout(btn.timer);
      delete btn.dataset.confirm;
      btn.textContent = label;
      try { await fn(); } catch (e) { toast(e.message, 5000); }
    });
  }

  function wire() {
    document.querySelectorAll('#tQueue button').forEach((b) => b.addEventListener('click', async () => {
      if (view.config.queue === b.dataset.v) return;
      try {
        view = await unwrap(api.updateTracker(id, { queue: b.dataset.v }));
        renderAll();
        toast(`Tracking Ranked ${b.dataset.v === 'flex' ? 'Flex' : 'Solo/Duo'}`);
      } catch (e) { toast(e.message, 5000); }
    }));
    $('#tVerifyBtn').addEventListener('click', () => (view.moved ? switchToRust() : verify()));
    $('#tOn').addEventListener('change', async () => {
      const on = $('#tOn').checked;
      if (on && (view.moved || !view.verified)) {
        $('#tOn').checked = false;
        pointAtVerify();
        return;
      }
      try {
        view = await unwrap(api.updateTracker(id, { on }));
        renderAll();
        toast(on ? 'Tracking on. The session starts now.' : 'Tracking off');
      } catch (e) { $('#tOn').checked = !on; toast(e.message, 5000); }
    });
    $('#tCopy').addEventListener('click', async () => {
      try { await unwrap(api.copyTrackerLink(id)); toast('Link copied. In OBS, add a Browser source and paste it.', 3500); } catch (e) { toast(e.message, 5000); }
    });
    $('#tOpen').addEventListener('click', () => unwrap(api.openTrackerLink(id)).catch((e) => toast(e.message, 5000)));
    twoStep($('#tReset'), 'Reset session', 'Click again to reset', 3000, async () => {
      view = await unwrap(api.resetTrackerSession(id));
      renderAll();
      toast('Session reset to 0');
    });
    twoStep($('#tNewLink'), 'New link', 'Old link stops working. Click again', 3500, async () => {
      view = await unwrap(api.newTrackerLink(id));
      renderAll();
      toast('New link made. Paste it into OBS.');
    });
    window.addEventListener('message', (e) => {
      const frame = $('#tFrame');
      if (e.source !== frame.contentWindow || !e.data || e.data.type !== 'size') return;
      const w = Number(e.data.w);
      const h = Number(e.data.h);
      if (!Number.isFinite(w) || !Number.isFinite(h)) return;
      measured = { w: Math.min(4000, w), h: Math.min(3000, h), live: !!e.data.live };
      sizeFrame();
    });
    $('#tFrame').addEventListener('load', () => { sendStyleToPreview(); sizeFrame(); });
    new ResizeObserver(sizeFrame).observe($('#tPreview'));
  }

  function renderAll() {
    renderHeader();
    renderVerify();
    renderStatus();
    renderLink();
    renderSession();
    renderStyle();
  }

  async function reload() {
    try {
      const v = await unwrap(api.tracker(id));
      view = v;
      if (!saveTimer) {
        // Keep edits that haven't been saved yet; otherwise follow what's saved.
        const saved = JSON.stringify(v.config.style);
        if (saved !== JSON.stringify(style)) style = { ...v.config.style };
      }
      renderAll();
    } catch (e) {
      $('#tStatus').className = 't-status err';
      $('#tStatus').querySelector('span').textContent = e.message;
    }
  }

  async function init() {
    if (!id || !api || !api.tracker) {
      $('#tStatus').querySelector('span').textContent = 'This window needs an account. Open it from the Twitch button on a card.';
      return;
    }
    await applyTheme();
    try {
      view = await unwrap(api.tracker(id));
    } catch (e) {
      $('#tStatus').className = 't-status err';
      $('#tStatus').querySelector('span').textContent = e.message;
      return;
    }
    style = { ...view.config.style };
    buildEditor();
    wire();
    renderAll();
    if (api.onTrackerChange) api.onTrackerChange((changed) => { if (changed === id) reload(); });
    setInterval(reload, 5000);
  }

  init();
})();
