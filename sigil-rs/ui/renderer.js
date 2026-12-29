'use strict';
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = { accounts: [], settings: null, meta: null, loading: new Set(), errors: {}, filter: '', cutoffs: {} };

async function unwrap(p) {
  const r = await p;
  if (!r.ok) { const e = new Error(r.error); e.status = r.status; throw e; }
  return r.data;
}

function toast(msg, ms = 2500) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add('hidden'), ms);
}

const ago = (ts) => {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};

const ddUrl = (kind, name) => `https://ddragon.leagueoflegends.com/cdn/${state.meta.ddragonVersion}/img/${kind}/${name}.png`;
const APEX = new Set(['MASTER', 'GRANDMASTER', 'CHALLENGER']);
const titleCase = (s) => s.charAt(0) + s.slice(1).toLowerCase();

// Rank emblems come in two styles (Settings → Rank emblem style):
//  Current (2023 onward), best source first:
//   1. Riot's official ranked emblem pack (downloaded once into the app's data folder)
//   2. CommunityDragon's copy of the emblems in the League client
//  Classic (2019–2022) and Original (2013–2018): art bundled with the app in
//  emblems-classic/ and emblems-original/, one image per division.
//  Either way, a drawn crest if nothing can load.
const TIERS = ['IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER'];
const cdragonEmblem = (tier) => `https://raw.communitydragon.org/latest/plugins/rcp-fe-lol-static-assets/global/default/images/ranked-emblem/emblem-${tier.toLowerCase()}.png`;
const DIVISION_NUM = { I: 1, II: 2, III: 3, IV: 4 };
const BUNDLED_EMBLEMS = { old: 'emblems-classic', legacy: 'emblems-original' };
const emblemStyle = () => (BUNDLED_EMBLEMS[state.settings?.emblemStyle] ? state.settings.emblemStyle : 'new');
function emblemSrc(tier, style = emblemStyle(), division = 'I') {
  if (BUNDLED_EMBLEMS[style]) {
    const file = APEX.has(tier) ? tier.toLowerCase() : `${tier.toLowerCase()}_${DIVISION_NUM[division] || 1}`;
    return { src: `${BUNDLED_EMBLEMS[style]}/${file}.webp`, stage: 'bundled' };
  }
  const em = state.meta.emblems;
  if (em?.installed && em.tiers.includes(tier) && window.api.emblemUrl) return { src: `${window.api.emblemUrl(tier)}?v=${em.installedAt}`, stage: 'official' };
  return { src: cdragonEmblem(tier), stage: 'cdragon' };
}

function fallbackEmblem(tier) {
  const letter = tier ? (tier === 'GRANDMASTER' ? 'GM' : tier[0]) : '–';
  return `<svg class="emblem-fallback tier-${esc(tier || 'NONE')}" viewBox="0 0 48 48" aria-hidden="true">
    <path d="M24 3 42 11v13c0 11-8 18-18 21C14 42 6 35 6 24V11z" fill="currentColor" fill-opacity=".18" stroke="currentColor" stroke-width="2.5"/>
    <path d="M24 10 35 15v9c0 7-5 12-11 14-6-2-11-7-11-14v-9z" fill="currentColor" fill-opacity=".35"/>
    <text x="24" y="29" text-anchor="middle" font-size="${letter.length > 1 ? 10 : 13}" font-weight="800" fill="currentColor">${letter}</text>
  </svg>`;
}

function emblemHtml(tier, division, style) {
  if (!tier || !TIERS.includes(tier)) return `<div class="emblem unranked-emblem">${fallbackEmblem(null)}</div>`;
  const { src, stage } = emblemSrc(tier, style, division);
  return `<div class="emblem" data-tier="${tier}" data-stage="${stage}"><img src="${esc(src)}" alt="${esc(titleCase(tier))} emblem" title="${esc(titleCase(tier))}"></div>`;
}

// ---- LP cutoff to the next apex tier (Settings → "Show LP cutoff") ----
// Cutoffs are per region and queue, fetched when a Master+ card needs one.
const CUTOFF_REFRESH_MS = 30 * 60_000;
const cutoffKey = (platform, queueType) => `${platform}:${queueType}`;

function ensureCutoffs() {
  if (!state.settings?.showApexCutoff || !state.settings.hasApiKey) return;
  const need = new Set();
  for (const a of state.accounts) {
    for (const [key] of shownQueues()) {
      const q = a.profile?.ranked?.[key];
      if (q && APEX.has(q.tier)) need.add(cutoffKey(a.platform, q.queueType || key));
    }
  }
  for (const key of need) {
    const c = state.cutoffs[key];
    if (c?.loading || (c && Date.now() - c.at < CUTOFF_REFRESH_MS)) continue;
    const [platform, queueType] = key.split(':');
    state.cutoffs[key] = { ...c, loading: true };
    unwrap(api.apexCutoffs(platform, queueType))
      .then((data) => { state.cutoffs[key] = { data, at: Date.now() }; })
      .catch((e) => { state.cutoffs[key] = { error: e.message, at: Date.now() - CUTOFF_REFRESH_MS + 60_000 }; }) // retry in a minute
      .finally(render);
  }
}

function cutoffHtml(q, queueType, platform) {
  if (!state.settings?.showApexCutoff || !q || !APEX.has(q.tier)) return '';
  const c = state.cutoffs[cutoffKey(platform, q.queueType || queueType)];
  if (!c?.data) {
    return c?.error
      ? `<div class="cutoff muted" title="${esc(c.error)}">LP cutoff unavailable</div>`
      : '<div class="cutoff muted">Loading LP cutoff…</div>';
  }
  const d = c.data;
  const toGm = q.tier === 'MASTER';
  const target = Math.round(toGm ? d.grandmaster : d.challenger);
  const short = toGm ? 'GM' : 'Chall';
  const pct = Math.max(0, Math.min(100, Math.round((q.lp / target) * 100)));
  const diff = q.lp - target;
  let note, cls;
  if (q.tier === 'CHALLENGER') {
    [note, cls] = diff >= 0 ? [`+${diff} above`, 'safe'] : [`${-diff} below`, 'risk'];
  } else if (diff >= 0) {
    [note, cls] = [`+${diff}, promoting`, 'safe'];
  } else {
    [note, cls] = [`${-diff} to go`, ''];
  }
  const tip = `${toGm ? 'Grandmaster' : 'Challenger'} cutoff in ${platformName(platform)} ${q.queue || ''}: ${target} LP (estimated from the current ladder; `
    + `${d.challengerSlots} Challenger and ${d.grandmasterSlots} Grandmaster players, minimum ${toGm ? 200 : 500} LP). `
    + 'Riot moves players between Master, Grandmaster and Challenger once a day'
    + (q.tier === 'CHALLENGER' ? (diff >= 0 ? '.' : ', so this account drops to Grandmaster at the next update unless it climbs back above.')
      : diff >= 0 ? `, so this account moves up at the next update if it stays above.` : '.');
  return `<div class="cutoff ${cls}" title="${esc(tip)}">
    <div class="cutoff-text"><span>${short} ${target} LP</span><span>${esc(note)}</span></div>
    <div class="cutoff-bar"><span style="width:${pct}%"></span></div>
  </div>`;
}

// Ranked queues a card can show, picked in Settings → "Ranked queues on cards".
const RANKED_QUEUES = [['RANKED_SOLO_5x5', 'Solo/Duo'], ['RANKED_FLEX_SR', 'Flex'], ['RANKED_5S', '5s']];
function shownQueues() {
  const s = state.settings?.shownQueues;
  return Array.isArray(s) ? RANKED_QUEUES.filter(([k]) => s.includes(k)) : RANKED_QUEUES.slice(0, 2);
}

const platformName = (p) => state.meta?.platforms?.[p]?.label ?? p;

function queueHtml(name, q, queueType, platform) {
  if (!q) return `<div class="queue">${emblemHtml(null)}<div class="queue-info"><div class="queue-name">${name}</div><div class="rank unranked">Unranked</div><div class="lp">&nbsp;</div><div class="wl">&nbsp;</div></div></div>`;
  const div = APEX.has(q.tier) ? '' : ` ${q.division}`;
  return `<div class="queue">
    ${emblemHtml(q.tier, q.division)}
    <div class="queue-info">
      <div class="queue-name">${name}${q.hotStreak ? ' 🔥' : ''}</div>
      <div class="rank tier-${esc(q.tier)}">${esc(titleCase(q.tier))}${esc(div)}</div>
      <div class="lp">${q.lp} LP</div>
      <div class="wl"><b class="w">${q.wins}W</b> <b class="l">${q.losses}L</b> · ${q.winRate}%</div>
      <div class="bar"><span style="width:${q.winRate}%"></span></div>
    </div>
    ${cutoffHtml(q, queueType, platform)}
  </div>`;
}

// Swap any emblem that fails to load (offline, blocked) for the drawn crest.
document.addEventListener('error', (e) => {
  const img = e.target;
  if (img.tagName !== 'IMG') return;
  const box = img.closest('.emblem');
  if (!box) return;
  if (box.dataset.stage === 'official') { box.dataset.stage = 'cdragon'; img.src = cdragonEmblem(box.dataset.tier); return; }
  box.innerHTML = fallbackEmblem(box.dataset.tier);
}, true);

// Stream tracker (LP tracker and OBS overlay), opened in its own window from
// the Twitch button on each card. The browser version doesn't have it.
// Twitch glyph from Simple Icons (CC0 1.0), 24x24 viewBox.
const TWITCH_GLYPH = 'M11.571 4.714h1.715v5.143H11.57zm4.715 0H18v5.143h-1.714zM6 0L1.714 4.286v15.428h5.143V24l4.286-4.286h3.428L22.286 12V0zm14.571 11.143l-3.428 3.428h-3.429l-3 3v-3H6.857V1.714h13.714Z';
function trackerButton(a) {
  if (!window.api.openTracker) return '';
  const on = a.tracker?.on === true;
  const title = on ? 'Stream tracker (on): daily LP and an OBS overlay' : 'Stream tracker: daily LP and an OBS overlay';
  return `<button class="btn small ghost tracker-btn${on ? ' on' : ''}" data-act="tracker" title="${title}" aria-label="Stream tracker"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${TWITCH_GLYPH}"/></svg></button>`;
}

function cardHtml(a) {
  const p = a.profile;
  const loading = state.loading.has(a.id);
  const err = state.errors[a.id];
  const icon = p ? ddUrl('profileicon', p.profileIconId) : '';
  const platformLabel = state.meta.platforms[a.platform]?.label ?? a.platform;
  const recent = p?.recent ?? [];
  const rec = p?.recentRecord;
  const queues = shownQueues();
  return `<article class="card" draggable="true" data-id="${esc(a.id)}">
    <div class="card-head">
      <div class="icon-wrap">
        ${icon ? `<img class="icon" src="${esc(icon)}" alt="">` : '<div class="icon"></div>'}
        ${p ? `<span class="level">${p.level}</span>` : ''}
      </div>
      <div class="names">
        <div class="label">${esc(a.label || a.gameName)}</div>
        <div class="riotid">${esc(p?.gameName ?? a.gameName)}<span class="tag">#${esc(p?.tagLine ?? a.tagLine)}</span></div>
        <span class="region">${esc(platformLabel)}</span>
      </div>
      <div class="head-actions">
        ${trackerButton(a)}
        <button class="btn small ghost" data-act="edit" title="Edit">✎</button>
      </div>
    </div>
    ${queues.length ? `<div class="queues n${queues.length}">
      ${queues.map(([key, name]) => queueHtml(name, p?.ranked?.[key], key, a.platform)).join('')}
    </div>` : ''}
    ${recent.length ? `<div>
      <div class="recent-head"><span>Last ${recent.length} games</span><span><b style="color:var(--win)">${rec.wins}W</b> <b style="color:var(--loss)">${rec.losses}L</b></span></div>
      <div class="recent">${recent.map((m) => {
        const cls = m.remake ? 'remake' : m.win ? 'win' : 'loss';
        const title = `${m.champion} · ${m.kills}/${m.deaths}/${m.assists} · ${m.remake ? 'Remake' : m.win ? 'Win' : 'Loss'} · ${new Date(m.endedAt).toLocaleString()}`;
        return `<div class="m ${cls}" title="${esc(title)}"><img src="${esc(ddUrl('champion', m.champion))}" alt=""></div>`;
      }).join('')}</div>
    </div>` : ''}
    ${a.notes ? `<div class="notes">${esc(a.notes)}</div>` : ''}
    ${err ? `<div class="card-error">${esc(err)}</div>` : ''}
    <div class="card-foot">
      <button class="btn small" data-act="copy-user" ${a.username ? '' : 'disabled'}>Copy username</button>
      <button class="btn small" data-act="copy-pass" ${a.hasPassword ? '' : 'disabled'}>Copy password</button>
      <button class="btn small live-btn" data-act="live" title="Show the game this account is in right now"><span class="live-dot"></span>Live</button>
      <button class="btn small" data-act="refresh" ${loading ? 'disabled' : ''}>${loading ? '<span class="spinner"></span>' : '↻'}</button>
      <span class="updated">${p ? `Updated ${ago(p.fetchedAt)}` : 'Not loaded'}</span>
    </div>
  </article>`;
}

function soloScore(a) {
  const order = ['IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER'];
  const q = a.profile?.ranked?.RANKED_SOLO_5x5;
  return q ? order.indexOf(q.tier) : -1;
}

function render() {
  const f = state.filter.toLowerCase();
  const list = state.accounts.filter((a) => !f || [a.label, a.gameName, a.tagLine, a.username, a.notes].some((v) => (v || '').toLowerCase().includes(f)));
  $('#grid').innerHTML = list.map(cardHtml).join('');
  $('#empty').classList.toggle('hidden', state.accounts.length > 0);
  ensureCutoffs();


  renderSlots();
  const s = state.settings;
  const banner = $('#banner');
  if (s && !s.encryption.available) {
    banner.textContent = 'Your OS keychain is not available, so passwords and the API key cannot be saved. On Linux, install and unlock gnome-keyring or KWallet.';
    banner.classList.remove('hidden');
  } else if (s && !s.hasApiKey) {
    banner.innerHTML = s.connectionMode === 'server'
      ? 'Enter your key server’s access code in <b>Settings (⚙)</b> to load rank, level and match history.'
      : 'Connect your key server or add a Riot API key in <b>Settings (⚙)</b> to load rank, level and match history.';
    banner.classList.remove('hidden');
  } else banner.classList.add('hidden');
}

async function loadAccounts() { state.accounts = await unwrap(api.listAccounts()); render(); }

// The tracker turned on or off, or reloaded an account after a game: redraw the cards.
if (window.api.onTrackerChange) {
  let redraw = null;
  window.api.onTrackerChange((_id, kind) => {
    if (kind !== 'config' && kind !== 'profile') return;
    clearTimeout(redraw);
    redraw = setTimeout(() => { if (!document.querySelector('.card.dragging')) loadAccounts().catch(() => {}); }, 300);
  });
}

async function refresh(id) {
  state.loading.add(id); delete state.errors[id]; render();
  try {
    const updated = await unwrap(api.refreshAccount(id));
    const i = state.accounts.findIndex((a) => a.id === id);
    if (i >= 0) state.accounts[i] = updated;
  } catch (e) {
    state.errors[id] = e.message;
    if (e.status === 401) checkAuth().catch(() => {}); // the server may have ended the Sigil session
    if (e.status === 401 || e.status === 403) throw e; // stop refresh-all on bad key
  } finally { state.loading.delete(id); render(); }
}

async function refreshAll() {
  const btn = $('#refreshAll');
  btn.disabled = true;
  try {
    for (const a of state.accounts) await refresh(a.id); // sequential to respect rate limits
  } catch (e) { toast(e.message, 5000); }
  btn.disabled = false;
}

// ---------- account dialog ----------
function fillPlatforms(select, value) {
  select.innerHTML = Object.entries(state.meta.platforms)
    .map(([k, v]) => `<option value="${k}">${esc(v.label)} (${k.toUpperCase()})</option>`).join('');
  select.value = value;
}

function openAccount(a) {
  const form = $('#accountForm');
  form.reset();
  $('#accountError').textContent = '';
  $('#accountDialogTitle').textContent = a ? 'Edit account' : 'Add account';
  $('#deleteAccount').classList.toggle('hidden', !a);
  fillPlatforms($('#platformSelect'), a?.platform ?? state.settings.defaultRegion);
  for (const f of ['id', 'label', 'gameName', 'tagLine', 'username', 'notes']) form.elements[f].value = a?.[f] ?? '';
  form.elements.password.placeholder = a?.hasPassword ? '•••••••• (leave empty to keep)' : '';
  $('#accountDialog').showModal();
}

$('#accountForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const form = ev.target;
  let gameName = form.elements.gameName.value.trim();
  let tagLine = form.elements.tagLine.value.trim();
  if (gameName.includes('#') && !tagLine) [gameName, tagLine] = gameName.split('#');
  const input = Object.fromEntries(new FormData(form));
  Object.assign(input, { gameName, tagLine });
  if (!input.id) delete input.id;
  try {
    const saved = await unwrap(api.saveAccount(input));
    $('#accountDialog').close();
    await loadAccounts();
    if (state.settings.hasApiKey && !saved.profile) refresh(saved.id).catch((e) => toast(e.message, 5000));
  } catch (e) {
    if (e.status === 402) {
      $('#accountDialog').close();
      await checkAuth().catch(() => {});
      showOutOfSlots();
      return;
    }
    $('#accountError').textContent = e.message;
  }
});

$('#deleteAccount').addEventListener('click', async () => {
  const id = $('#accountForm').elements.id.value;
  const a = state.accounts.find((x) => x.id === id);
  if (!confirm(`Delete "${a?.label || a?.gameName}"? Its saved login will be removed.`)) return;
  await unwrap(api.deleteAccount(id));
  $('#accountDialog').close();
  loadAccounts();
});

// ---------- settings dialog ----------
function openSettings() {
  const form = $('#settingsForm');
  const s = state.settings;
  form.reset();
  form.elements.matchCount.value = s.matchCount;
  fillPlatforms($('#defaultRegionSelect'), s.defaultRegion);
  // builds with a built-in key don't show the API connection options at all
  $('#connSection').classList.toggle('hidden', !!s.hasBuiltinKey);
  $('#builtinOption').classList.toggle('hidden', !s.hasBuiltinKey);
  form.elements.apiMode.value = s.connectionMode === 'builtin' ? 'builtin'
    : s.connectionMode === 'server' || (!s.hasSavedKey && s.apiMode === 'server') ? 'server' : 'key';
  form.elements.serverUrl.value = s.serverUrl || '';
  form.elements.serverCode.placeholder = s.hasServerCode ? '•••••••• (saved — type to replace)' : 'The code from your server’s config';
  form.elements.apiKey.placeholder = s.hasSavedKey ? '•••••••• (saved — paste a new one to replace)' : 'RGAPI-…';
  $('#apiKeyHint').textContent = s.hasSavedKey ? 'A key is saved.' : 'No key saved yet.';
  $('#serverHint').textContent = '';
  syncConnMode();
  form.elements.emblemStyle.value = emblemStyle();
  form.elements.showApexCutoff.checked = !!s.showApexCutoff;
  const shown = shownQueues().map(([k]) => k);
  form.querySelectorAll('input[name="shownQueue"]').forEach((el) => { el.checked = shown.includes(el.value); });
  renderEmblemStatus();
  $('#encryptionHint').textContent = s.encryption.available
    ? `Secrets are encrypted with your OS keychain${s.encryption.backend ? ` (${s.encryption.backend})` : ''}.`
    : 'OS keychain encryption is unavailable; secrets cannot be saved.';
  renderSocials();
  renderAccountSection();
  if (auth.status?.enabled) checkAuth().then(renderAccountSection).catch(() => {});
  $('#checkUpdatesHint').textContent = '';
  $('#appVersion').textContent = updateState?.current ? `Sigil ${updateState.current}` : 'Sigil';
  $('#settingsDialog').showModal();
  settingsSnapshot = snapshotSettingsForm();
}

// ---- closing Settings with unsaved changes ----
// The form's values when Settings opened; closing with the ✕ or Escape compares against it.
let settingsSnapshot = null;
const CONN_FIELDS = ['apiMode', 'serverUrl', 'serverCode', 'apiKey'];
function snapshotSettingsForm() {
  const snap = {};
  for (const el of $('#settingsForm').elements) {
    if (!el.name) continue;
    if (el.type === 'radio') { if (el.checked) snap[el.name] = el.value; }
    else if (el.type === 'checkbox') snap[`${el.name}:${el.value}`] = el.checked;
    else snap[el.name] = el.value;
  }
  return snap;
}
function settingsDirty() {
  if (!settingsSnapshot) return false;
  const now = snapshotSettingsForm();
  const keys = new Set([...Object.keys(now), ...Object.keys(settingsSnapshot)]);
  return [...keys].some((k) => now[k] !== settingsSnapshot[k]);
}
function requestCloseSettings() {
  if (!settingsDirty()) { $('#settingsDialog').close(); return; }
  $('#unsavedDialog').showModal();
  $('#unsavedApply').focus();
}
$('#closeSettings').addEventListener('click', requestCloseSettings);
// Escape asks too, instead of silently dropping the changes
$('#settingsDialog').addEventListener('cancel', (e) => { e.preventDefault(); requestCloseSettings(); });
$('#settingsDialog').addEventListener('close', () => { settingsSnapshot = null; });
$('#unsavedKeep').addEventListener('click', () => $('#unsavedDialog').close());
$('#unsavedDiscard').addEventListener('click', () => { $('#unsavedDialog').close(); $('#settingsDialog').close(); });
$('#unsavedApply').addEventListener('click', () => { $('#unsavedDialog').close(); $('#settingsForm').requestSubmit(); });

// Social icons at the bottom of Settings (list lives in socials.js)
function renderSocials() {
  const icons = window.SIGIL_SOCIAL_ICONS || {};
  const links = (window.SIGIL_SOCIALS || []).filter((s) => icons[s.icon] && (/^https:\/\//.test(s.url || '') || s.copy));
  const box = $('#socials');
  box.classList.toggle('hidden', !links.length);
  box.innerHTML = links.map((s, i) => {
    const ic = icons[s.icon];
    const label = s.label || ic.name;
    const svg = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${esc(ic.d)}"/></svg>`;
    const attrs = `class="social" title="${esc(s.copy ? `${label} (click to copy)` : label)}" aria-label="${esc(label)}" style="--glow:${esc(ic.glow)}"`;
    return s.url
      ? `<a ${attrs} href="${esc(s.url)}" target="_blank">${svg}</a>`
      : `<button type="button" ${attrs} data-copy="${i}">${svg}<span class="social-tip"></span></button>`;
  }).join('');
  box.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', async () => {
    const text = links[Number(b.dataset.copy)].copy;
    const tip = b.querySelector('.social-tip');
    try { await navigator.clipboard.writeText(text); tip.textContent = `Copied ${text}`; }
    catch { tip.textContent = text; }
    b.classList.add('tip-on');
    clearTimeout(b._tipTimer);
    b._tipTimer = setTimeout(() => b.classList.remove('tip-on'), 1600);
  }));
}

$('#settingsForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const form = ev.target;
  try {
    await saveConnection(form);
    state.settings = await unwrap(api.updateSettings({
      matchCount: form.elements.matchCount.value,
      defaultRegion: form.elements.defaultRegion.value,
      emblemStyle: form.elements.emblemStyle.value,
      showApexCutoff: form.elements.showApexCutoff.checked,
      shownQueues: [...form.querySelectorAll('input[name="shownQueue"]:checked')].map((el) => el.value),
    }));
    $('#settingsDialog').close();
    render();
    toast('Settings saved');
  } catch (e) { toast(e.message, 5000); }
});

function syncConnMode() {
  const mode = $('#settingsForm').elements.apiMode.value;
  $('.conn-server').classList.toggle('dim', mode !== 'server');
  $('.conn-key').classList.toggle('dim', mode !== 'key');
}
$('#settingsForm').addEventListener('change', (e) => { if (e.target.name === 'apiMode') syncConnMode(); });

async function saveConnection(form) {
  const key = form.elements.apiKey.value.trim();
  const code = form.elements.serverCode.value.trim();
  if (key) state.settings = await unwrap(api.setApiKey(key));
  if (code) state.settings = await unwrap(api.setServerCode(code));
  state.settings = await unwrap(api.updateSettings({ apiMode: form.elements.apiMode.value, serverUrl: form.elements.serverUrl.value }));
}

$('#testServer').addEventListener('click', async () => {
  const form = $('#settingsForm');
  const hint = $('#serverHint');
  hint.textContent = 'Checking…';
  try {
    form.elements.apiMode.value = 'server';
    syncConnMode();
    await saveConnection(form);
    form.elements.serverCode.value = '';
    form.elements.serverCode.placeholder = state.settings.hasServerCode ? '•••••••• (saved — type to replace)' : '';
    if (settingsSnapshot) { const now = snapshotSettingsForm(); CONN_FIELDS.forEach((k) => { settingsSnapshot[k] = now[k]; }); }
    await unwrap(api.testServer());
    hint.textContent = '✓ Connected';
    render();
  } catch (e) { hint.textContent = '✕ ' + e.message; }
});

// The style picked in the open Settings form (it applies to the cards on Save).
const pickedEmblemStyle = () => {
  const v = $('#settingsForm').elements.emblemStyle.value;
  return BUNDLED_EMBLEMS[v] ? v : 'new';
};
const PREVIEW_TIERS = ['IRON', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND', 'MASTER', 'CHALLENGER'];
const BUNDLED_NOTES = {
  old: 'Classic crests are built in and change with your division. Emerald didn’t exist back then, so it gets a green Platinum crest.',
  legacy: 'Original badges are built in and their gem changes with your division. Iron, Emerald and Grandmaster didn’t exist back then, so they’re recolored Bronze, Platinum and Master badges.',
};

function renderEmblemStatus() {
  const style = pickedEmblemStyle();
  $('#emblemPreview').innerHTML = PREVIEW_TIERS.map((t) => emblemHtml(t, 'I', style)).join('');
  // the classic crests ship with the app, so the pack controls only apply to the current style
  $('#emblemPackControls').classList.toggle('hidden', style !== 'new');
  if (BUNDLED_NOTES[style]) { $('#emblemStatus').textContent = BUNDLED_NOTES[style]; return; }
  const em = state.meta.emblems;
  $('#emblemStatus').textContent = em.downloading ? 'Downloading Riot’s ranked emblem pack…'
    : em.installed ? `Official Riot emblems installed (${em.tiers.length} tiers).`
    : em.error ? em.error
    : 'Official emblem pack not installed yet; using CommunityDragon’s copy of the emblems.';
  $('#downloadEmblems').textContent = em.installed ? 'Re-download' : 'Download now';
}
async function emblemAction(fn) {
  const btns = [$('#downloadEmblems'), $('#importEmblems')];
  btns.forEach((b) => { b.disabled = true; });
  $('#emblemStatus').textContent = 'Working…';
  try {
    const st = await unwrap(fn());
    if (st) { state.meta.emblems = st; render(); toast('Rank emblems updated'); }
  } catch (e) { state.meta.emblems = await unwrap(api.emblemStatus()); }
  btns.forEach((b) => { b.disabled = false; });
  renderEmblemStatus();
}
$('#downloadEmblems').addEventListener('click', () => emblemAction(api.downloadEmblems));
$('#importEmblems').addEventListener('click', () => emblemAction(api.importEmblems));
$('#emblemStyleSelect').addEventListener('change', renderEmblemStatus);

// ---------- card actions ----------
$('#grid').addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-act]');
  if (!btn) return;
  const id = btn.closest('.card').dataset.id;
  const a = state.accounts.find((x) => x.id === id);
  try {
    switch (btn.dataset.act) {
      case 'edit': openAccount(a); break;
      case 'tracker': await unwrap(api.openTracker(id)); break;
      case 'refresh': await refresh(id); break;
      case 'live': openLive(a); break;
      case 'copy-user': await unwrap(api.copy(id, 'username')); toast('Username copied'); break;
      case 'copy-pass': {
        const r = await unwrap(api.copy(id, 'password'));
        toast(`Password copied, clipboard clears in ${r.clearsInMs / 1000}s`);
        break;
      }
    }
  } catch (e) { toast(e.message, 5000); }
});

// ---------- live match ----------
const live = { account: null, game: null, timer: null, loading: false };
let staticData = null;
async function getStatic() {
  if (!staticData) staticData = await unwrap(api.staticData()).catch(() => ({ champions: {}, spells: {}, runes: {} }));
  return staticData;
}
const runeUrl = (icon) => `https://ddragon.leagueoflegends.com/cdn/img/${icon}`;
const fmtClock = (sec) => { sec = Math.max(0, Math.floor(sec)); return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`; };

function liveElapsed(g) {
  if (g.gameStartTime) return (Date.now() - g.gameStartTime) / 1000;
  return null; // still loading in
}

function rankCell(r, p) {
  if (p.bot) return '<span class="lp-rank muted">Bot</span>';
  if (p.rankError) return `<span class="lp-rank muted" title="${esc(p.rankError)}">?</span>`;
  if (!r) return '<span class="lp-rank muted">Unranked</span>';
  const div = APEX.has(r.tier) ? '' : ` ${r.division}`;
  return `<div class="lp-rankbox">
    ${emblemHtml(r.tier, r.division)}
    <div>
      <div class="lp-rank tier-${esc(r.tier)}">${esc(titleCase(r.tier))}${esc(div)} <span class="muted">${r.lp} LP</span></div>
      <div class="lp-wl"><b class="w">${r.wins}W</b> <b class="l">${r.losses}L</b> · <span class="${r.winRate >= 55 ? 'w' : r.winRate < 48 ? 'l' : ''}">${r.winRate}%</span>${r.queue !== 'Solo/Duo' ? ` <span class="muted">(${esc(r.queue)})</span>` : ''}</div>
    </div>
  </div>`;
}

// ----- pro players (found automatically via LoLPros / Leaguepedia) -----
function proBadges(pro) {
  if (!pro) return '';
  const label = pro.retired ? 'Ex-pro' : 'Pro';
  const who = [pro.name, pro.team].filter(Boolean).join(' · ');
  const title = `${pro.name}${pro.team ? ` (${pro.team}${pro.role ? `, ${pro.role}` : ''})` : pro.role ? ` (${pro.role})` : ''}. Source: ${pro.source}${pro.matchedBy === 'name' ? ', matched by account name' : ''}`;
  return `<a class="ptag ptag-pro" href="${esc(pro.link)}" target="_blank" title="${esc(title)}">🏆 ${label} · ${esc(who)}</a>`
    + (pro.stream ? `<a class="ptag ptag-stream" href="${esc(pro.stream)}" target="_blank" title="${esc(pro.stream)}">📺 Stream</a>` : '');
}

function playerRow(p, sd) {
  const champ = sd.champions[p.championId];
  const s1 = sd.spells[p.spell1Id];
  const s2 = sd.spells[p.spell2Id];
  const key = p.perks && sd.runes[p.perks.keystone];
  const sub = p.perks && sd.runes[p.perks.secondary];
  const img = (src, title, cls) => src ? `<img class="${cls}" src="${esc(src)}" alt="" title="${esc(title)}">` : `<span class="${cls} blank"></span>`;
  return `<div class="lp-row${p.isMe ? ' me' : ''}">
    <div class="lp-champ">${img(champ && ddUrl('champion', champ.id), champ?.name ?? `Champion ${p.championId}`, 'lp-champ-img')}</div>
    <div class="lp-spells">${img(s1 && ddUrl('spell', s1.id), s1?.name ?? '', 'lp-icon')}${img(s2 && ddUrl('spell', s2.id), s2?.name ?? '', 'lp-icon')}</div>
    <div class="lp-runes">${img(key && runeUrl(key.icon), key?.name ?? '', 'lp-icon key')}${img(sub && runeUrl(sub.icon), sub?.name ?? '', 'lp-icon sub')}</div>
    <div class="lp-name">
      <div class="lp-riotid" title="${esc(p.gameName)}${p.tagLine ? '#' + esc(p.tagLine) : ''}">${esc(p.gameName)}${p.tagLine ? `<span class="tag">#${esc(p.tagLine)}</span>` : ''}</div>
      <div class="lp-nameline"><span class="lp-champname muted">${esc(champ?.name ?? '')}</span>${proBadges(p.pro)}</div>
    </div>
    <div class="lp-rankcell">${rankCell(p.rank, p)}</div>
  </div>`;
}

function renderLive() {
  const body = $('#liveBody');
  const a = live.account;
  $('#liveTitle').textContent = `Live match · ${a.label || a.gameName}`;
  if (live.loading && !live.game) { body.innerHTML = '<div class="live-empty"><span class="spinner"></span> Looking for a game…</div>'; $('#liveSub').textContent = ''; return; }
  if (live.error) { body.innerHTML = `<div class="live-empty error">${esc(live.error)}</div>`; $('#liveSub').textContent = ''; return; }
  const g = live.game;
  if (!g) return;
  if (!g.inGame) {
    $('#liveSub').textContent = `Checked ${new Date(g.checkedAt).toLocaleTimeString()}`;
    body.innerHTML = `<div class="live-empty">
      <div class="live-empty-title">${esc(a.profile?.gameName ?? a.gameName)} isn’t in a game right now</div>
      <p class="muted">Champion select doesn’t count; the game shows up here once it has loaded. Press Refresh to check again.</p>
    </div>`;
    return;
  }
  const sd = staticData || { champions: {}, spells: {}, runes: {} };
  const el = liveElapsed(g);
  $('#liveSub').innerHTML = `<b>${esc(g.queue)}</b> · <span id="liveClock">${el === null ? 'Loading in…' : fmtClock(el)}</span>`;
  body.innerHTML = g.teams.map((t) => `<section class="lp-team side-${esc(t.side.toLowerCase())}${t.mine ? ' mine' : ''}">
    <div class="lp-team-head">
      <span class="lp-side">${esc(t.side)} side${t.mine ? ' · your team' : g.teams.length === 2 ? ' · enemy team' : ''}</span>
      ${t.bans.length ? `<span class="lp-bans"><span class="muted">Bans</span>${t.bans.map((id) => { const c = sd.champions[id]; return c ? `<img src="${esc(ddUrl('champion', c.id))}" title="${esc(c.name)}" alt="">` : ''; }).join('')}</span>` : ''}
    </div>
    ${t.players.map((p) => playerRow(p, sd)).join('')}
  </section>`).join('');
}

async function loadLive() {
  live.loading = true; live.error = null;
  $('#liveRefresh').disabled = true;
  renderLive();
  try {
    const [game] = await Promise.all([unwrap(api.liveGame(live.account.id)), getStatic()]);
    live.game = game;
  } catch (e) {
    live.error = e.message;
  } finally {
    live.loading = false;
    $('#liveRefresh').disabled = false;
    renderLive();
  }
  // the account's PUUID may have just been looked up
  if (!live.account.puuid) loadAccounts().catch(() => {});
}

function openLive(a) {
  live.account = a; live.game = null; live.error = null;
  $('#liveDialog').showModal();
  loadLive();
  clearInterval(live.timer);
  live.timer = setInterval(() => {
    const g = live.game;
    const clock = $('#liveClock');
    if (g?.inGame && clock && g.gameStartTime) clock.textContent = fmtClock(liveElapsed(g));
  }, 1000);
}
$('#liveRefresh').addEventListener('click', loadLive);
$('#liveDialog').addEventListener('close', () => clearInterval(live.timer));

// drag to reorder
let dragId = null;
$('#grid').addEventListener('dragstart', (e) => { const c = e.target.closest('.card'); if (c) { dragId = c.dataset.id; c.classList.add('dragging'); } });
$('#grid').addEventListener('dragend', (e) => e.target.closest('.card')?.classList.remove('dragging'));
$('#grid').addEventListener('dragover', (e) => e.preventDefault());
$('#grid').addEventListener('drop', async (e) => {
  e.preventDefault();
  const target = e.target.closest('.card');
  if (!target || !dragId || target.dataset.id === dragId) return;
  const ids = state.accounts.map((a) => a.id);
  ids.splice(ids.indexOf(dragId), 1);
  ids.splice(ids.indexOf(target.dataset.id), 0, dragId);
  await unwrap(api.reorderAccounts(ids));
  loadAccounts();
});

document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));
$('#addBtn').addEventListener('click', addAccount);
$('#emptyAdd').addEventListener('click', addAccount);
$('#settingsBtn').addEventListener('click', openSettings);
$('#refreshAll').addEventListener('click', refreshAll);
$('#search').addEventListener('input', (e) => { state.filter = e.target.value; render(); });
setInterval(render, 60_000); // keep "updated Xm ago" fresh

// ================= Sigil account =================
// Builds whose server offers Sigil accounts ask to sign in (email or Discord)
// before the app can be used, and limit how many League accounts can be saved.
const auth = { status: null, busy: false, awaitingPayment: false };

/** { used, total } while slots apply, else null. */
function slotInfo() {
  const st = auth.status;
  if (!st?.enabled || !st.signedIn || !st.profile?.slots) return null;
  return { used: state.accounts.length, total: st.profile.slots.total };
}

function renderSlots() {
  // Discord picture at the right of the top bar while signed in
  const user = auth.status?.enabled && auth.status.signedIn ? auth.status.profile?.user : null;
  $('#profileBtn').classList.toggle('hidden', !user);
  if (user) {
    const img = $('#profileImg');
    const src = /^https:\/\/cdn\.discordapp\.com\//.test(user.avatar || '') ? user.avatar : 'sigil-icon.png';
    if (img.getAttribute('src') !== src) img.src = src;
    $('#profileBtn').title = `Signed in as ${user.name}`;
  }
  const info = slotInfo();
  const btn = $('#addBtn');
  btn.innerHTML = info ? `+ Add account <span class="slot-count">${info.used}/${info.total}</span>` : '+ Add account';
  btn.title = info ? `${info.used} of ${info.total} account slots used` : '';
}

function addAccount() {
  const info = slotInfo();
  if (info && info.used >= info.total) { showOutOfSlots(info); return; }
  openAccount(null);
}

// "Out of account slots" pop-up, with a way to get more.
function showOutOfSlots(info = slotInfo()) {
  const total = info?.total ?? 0;
  const canBuy = (auth.status?.config?.packs || []).length > 0;
  $('#slotsText').textContent = `You've used all ${total} of your account slots. `
    + (canBuy ? 'Get more slots to add another account, or delete one you no longer need.' : 'Delete an account you no longer need to add a new one.');
  $('#slotsGetMore').classList.toggle('hidden', !canBuy);
  $('#slotsDialog').showModal();
}
// Clicking the Discord picture: a small menu with the name, slots, Get more slots and Sign out.
function renderProfileMenu() {
  const st = auth.status;
  const user = st?.profile?.user;
  if (!user) return;
  $('#pmImg').src = $('#profileImg').getAttribute('src');
  $('#pmName').textContent = user.name;
  const used = state.accounts.length;
  const total = st.profile.slots.total;
  $('#pmSlots').textContent = `${used}/${total}`;
  $('#pmFill').style.width = `${total ? Math.min(100, (used / total) * 100) : 100}%`;
  $('#pmFill').classList.toggle('full', used >= total);
  $('#pmGetMore').classList.toggle('hidden', !(st.config?.packs || []).length);
}
const closeProfileMenu = () => $('#profileMenu').classList.add('hidden');
$('#profileBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  const menu = $('#profileMenu');
  if (menu.classList.contains('hidden')) { renderProfileMenu(); menu.classList.remove('hidden'); } else closeProfileMenu();
});
document.addEventListener('click', (e) => { if (!e.target.closest('.profile-wrap')) closeProfileMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeProfileMenu(); });
$('#pmGetMore').addEventListener('click', () => {
  closeProfileMenu();
  openSettings();
  $('#accountSection').scrollIntoView({ block: 'nearest' });
});
$('#pmSignOut').addEventListener('click', () => { closeProfileMenu(); signOut(); });
$('#slotsGetMore').addEventListener('click', () => {
  $('#slotsDialog').close();
  openSettings();
  $('#accountSection').scrollIntoView({ block: 'nearest' });
});

async function checkAuth(refresh = false) {
  auth.status = await unwrap(api.authStatus(refresh));
  renderGate();
  renderSlots();
  return auth.status;
}

function renderGate() {
  const st = auth.status;
  const gate = $('#authGate');
  const show = !!st?.enabled && !st.signedIn;
  gate.classList.toggle('hidden', !show);
  if (!show) return;
  const offline = !st.config;
  const discord = !offline && st.config.discord;
  $('#authTitle').textContent = offline ? 'Can’t reach Sigil’s server' : 'Sign in to Sigil';
  $('#authSub').textContent = offline
    ? 'Sigil needs to reach its server once to sign you in. Check your internet connection.'
    : discord
      ? `Sign in with your Discord account to use Sigil (${st.config.freeSlots} account slots free). Your League logins stay encrypted on this PC.`
      : 'Sign-in isn’t set up on Sigil’s server yet. Try again later.';
  $('#authDiscord').classList.toggle('hidden', !discord);
  $('#authDiscordPath').setAttribute('d', window.SIGIL_SOCIAL_ICONS?.discord?.d || '');
  $('#authRetry').classList.toggle('hidden', !!discord);
}

async function afterSignIn(st) {
  auth.status = st;
  renderGate();
  await loadAccounts();
  const name = st.profile?.user?.name;
  toast(name ? `Signed in as ${name}` : 'Signed in');
}

$('#authRetry').addEventListener('click', () => checkAuth().catch((e) => toast(e.message, 4000)));
$('#authDiscord').addEventListener('click', async () => {
  if (auth.busy) return;
  auth.busy = true;
  $('#authDiscord').disabled = true;
  $('#authError').textContent = 'Finish signing in with Discord in your browser…';
  try {
    await afterSignIn(await unwrap(api.signInDiscord($('#authStay').checked)));
    $('#authError').textContent = '';
  } catch (e) { $('#authError').textContent = e.message; }
  auth.busy = false;
  $('#authDiscord').disabled = false;
});

// Settings → Sigil account: who is signed in, slots, buying more.
function renderAccountSection() {
  const st = auth.status;
  const box = $('#accountSection');
  const on = !!(st?.enabled && st.signedIn && st.profile);
  box.classList.toggle('hidden', !on);
  if (!on) return;
  const p = st.profile;
  const used = state.accounts.length;
  const total = p.slots.total;
  $('#accountName').innerHTML = `Signed in as <b>${esc(p.user.name)}</b> <span class="muted">(Discord)</span>`;
  $('#slotFill').style.width = `${total ? Math.min(100, (used / total) * 100) : 100}%`;
  $('#slotFill').classList.toggle('full', used >= total);
  const parts = [`${p.slots.free} free`];
  if (p.slots.paid) parts.push(`${p.slots.paid} from your subscription`);
  if (p.slots.bonus) parts.push(`${p.slots.bonus} bonus`);
  $('#slotText').textContent = `${used} of ${total} account slots used (${parts.join(', ')}).${used > total ? ' You can keep the accounts you have, but delete some or get more slots to add new ones.' : ''}`;
  const packs = st.config?.packs || [];
  $('#slotPacks').innerHTML = packs.map((x) => `<button type="button" class="btn small primary" data-pack="${esc(x.id)}">${esc(x.label)}</button>`).join('');
  $('#manageRow').classList.toggle('hidden', !p.billing);
  $('#manageSlots').classList.toggle('hidden', !p.billing?.manage);
  if (!auth.awaitingPayment) $('#billingHint').textContent = packs.length ? 'Extra slots are a monthly subscription. Cancel any time under Manage subscription.' : '';
}

$('#slotPacks').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-pack]');
  if (!b) return;
  b.disabled = true;
  try {
    await unwrap(api.buySlots(b.dataset.pack));
    auth.awaitingPayment = true;
    $('#billingHint').textContent = 'Finish paying in your browser. Your new slots show up here when you come back.';
  } catch (err) { $('#billingHint').textContent = err.message; }
  b.disabled = false;
});
$('#manageSlots').addEventListener('click', async () => {
  try { await unwrap(api.manageSlots()); auth.awaitingPayment = true; } catch (e) { $('#billingHint').textContent = e.message; }
});
$('#refreshSlots').addEventListener('click', async () => {
  try { await checkAuth(true); renderAccountSection(); toast('Slots updated'); } catch (e) { $('#billingHint').textContent = e.message; }
});
async function signOut() {
  if (!confirm('Sign out of Sigil? Your saved accounts stay on this PC.')) return;
  try {
    auth.status = await unwrap(api.signOut());
    if ($('#settingsDialog').open) $('#settingsDialog').close();
    renderGate();
    renderSlots();
  } catch (e) { toast(e.message, 4000); }
}
$('#signOut').addEventListener('click', signOut);
// Back from Stripe: look again (asks Stripe, not the cached number).
window.addEventListener('focus', () => {
  if (!auth.awaitingPayment) return;
  auth.awaitingPayment = false;
  checkAuth(true).then(() => { renderAccountSection(); }).catch(() => {});
});

(async () => {
  [state.meta, state.settings] = await Promise.all([unwrap(api.meta()), unwrap(api.getSettings())]);
  await checkAuth().catch(() => {});
  await loadAccounts();
  if (state.meta.emblems && !state.meta.emblems.installed) {
    // the app fetches the official pack in the background on first run
    for (let i = 0; i < 20; i++) {
      await new Promise((res) => setTimeout(res, 3000));
      const st = await unwrap(api.emblemStatus()).catch(() => null);
      if (!st) break;
      if (st.installed) { state.meta.emblems = st; render(); break; }
      if (!st.downloading) break;
    }
  }
})();

// ================= Appearance =================
const bgUrl = (file) => (window.api.bgUrl ? window.api.bgUrl(file) : `lam-bg://${file}`);
const getPath = (obj, path) => path.split('.').reduce((o, k) => o?.[k], obj);
const setPath = (obj, path, v) => { const ks = path.split('.'); const last = ks.pop(); ks.reduce((o, k) => (o[k] ??= {}), obj)[last] = v; };

function applyAppearance(ap) {
  const root = document.documentElement.style;
  for (const [k, v] of Object.entries(ap.colors)) root.setProperty(`--${k}`, v);
  root.setProperty('--card-opacity', ap.cardOpacity / 100);
  root.setProperty('--card-blur', ap.cardOpacity < 100 ? `${ap.cardBlur}px` : '0px');
  root.setProperty('--radius', `${ap.radius}px`);
  root.setProperty('--card-width', `${ap.cardWidth}px`);
  document.body.style.zoom = ap.fontScale / 100;
  document.body.classList.toggle('finish-chrome', ap.finish !== 'flat');

  const bg = ap.background;
  const img = $('#bgImage');
  const vid = $('#bgVideo');
  const dim = $('#bgDim');
  const video = isVideoBg(bg.file);
  const pad = bg.blur ? bg.blur * 2 : 0; // overscan so blurred edges don't show
  if (bg.file && video) {
    img.style.backgroundImage = '';
    img.classList.add('hidden');
    setVideoSrc(vid, bgUrl(bg.file));
    vid.classList.remove('hidden');
    vid.style.objectFit = { cover: 'cover', contain: 'contain', stretch: 'fill', tile: 'cover' }[bg.fit] || 'cover';
    vid.style.filter = bg.blur ? `blur(${bg.blur}px)` : '';
    vid.style.inset = `-${pad}px`;
    vid.style.width = vid.style.height = `calc(100% + ${pad * 2}px)`;
    // Turning loop back on after a play-once video finished starts it again.
    // (Read `ended` first: it always reads false once `loop` is set.)
    const finished = vid.ended;
    vid.loop = bg.loop !== false;
    if (vid.loop && finished) vid.play().catch(() => {});
  } else {
    setVideoSrc(vid, null);
    vid.classList.add('hidden');
    img.classList.remove('hidden');
  }
  if (bg.file && !video) {
    const fit = { cover: ['cover', 'no-repeat'], contain: ['contain', 'no-repeat'], stretch: ['100% 100%', 'no-repeat'], tile: ['auto', 'repeat'] }[bg.fit];
    img.style.backgroundImage = `url("${bgUrl(bg.file)}")`;
    img.style.backgroundSize = fit[0];
    img.style.backgroundRepeat = fit[1];
    img.style.filter = bg.blur ? `blur(${bg.blur}px)` : '';
    img.style.inset = `-${pad}px`;
  } else if (!video) {
    img.style.backgroundImage = '';
  }
  if (bg.file) {
    dim.style.background = `color-mix(in srgb, var(--bg) ${bg.dim}%, transparent)`;
    document.body.classList.add('has-bg');
    document.body.style.background = 'transparent';
  } else {
    dim.style.background = '';
    document.body.classList.remove('has-bg');
    document.body.style.background = '';
  }
  const prev = $('#bgPreview');
  const prevVid = $('#bgPreviewVideo');
  prev.style.backgroundImage = bg.file && !video ? `url("${bgUrl(bg.file)}")` : '';
  setVideoSrc(prevVid, video ? bgUrl(bg.file) : null);
  prevVid.classList.toggle('hidden', !video);
  prev.classList.toggle('has-img', !!bg.file);
  $('#bgLoopRow').classList.toggle('hidden', !video);
}

const isVideoBg = (file) => /\.(mp4|webm)$/i.test(file || '');
// Only reload a <video> when its file actually changes, so moving a slider
// doesn't restart playback.
function setVideoSrc(el, url) {
  if (!url) {
    if (el.getAttribute('src')) { el.pause(); el.removeAttribute('src'); el.load(); }
    return;
  }
  if (el.getAttribute('src') !== url) { el.src = url; el.play().catch(() => {}); }
}

function syncAppearanceControls() {
  const ap = state.appearance;
  document.querySelectorAll('#appearancePanel [data-path]').forEach((el) => {
    if (el.type === 'checkbox') { el.checked = !!getPath(ap, el.dataset.path); return; }
    el.value = getPath(ap, el.dataset.path);
    const out = $(`output[data-for="${el.dataset.path}"]`);
    if (out) out.textContent = el.value + (el.dataset.unit || '');
  });
  document.querySelectorAll('#colorList .color-row').forEach((row) => {
    const v = ap.colors[row.dataset.key];
    row.querySelector('input[type=color]').value = v;
    row.querySelector('input[type=text]').value = v;
  });
}

let saveTimer;
function changeAppearance(mutator) {
  mutator(state.appearance);
  applyAppearance(state.appearance);
  syncAppearanceControls();
  clearTimeout(saveTimer);
  const snapshot = structuredClone(state.appearance);
  delete snapshot.background.file; // background file is only changed via upload/remove
  saveTimer = setTimeout(() => api.updateAppearance(snapshot), 300);
}

function buildAppearancePanel() {
  const { presets, colorKeys } = state.meta;
  $('#presets').innerHTML = Object.entries(presets).map(([name, c]) =>
    `<button class="preset" data-preset="${esc(name)}"><span class="sw">${['bg', 'panel', 'accent', 'gold', 'win', 'loss'].map((k) => `<i style="background:${c[k]}"></i>`).join('')}</span>${esc(name)}</button>`).join('');
  $('#colorList').innerHTML = Object.entries(colorKeys).map(([k, label]) =>
    `<div class="color-row" data-key="${k}"><input type="color"><span>${esc(label)}</span><input type="text" maxlength="7" spellcheck="false"></div>`).join('');

  $('#presets').addEventListener('click', (e) => {
    const b = e.target.closest('[data-preset]');
    if (b) changeAppearance((ap) => { ap.colors = { ...presets[b.dataset.preset] }; Object.assign(ap, state.meta.presetExtras?.[b.dataset.preset] || {}); });
  });
  $('#colorList').addEventListener('input', (e) => {
    const row = e.target.closest('.color-row');
    let v = e.target.value.trim();
    if (e.target.type === 'text') { if (!v.startsWith('#')) v = '#' + v; if (!/^#[0-9a-f]{6}$/i.test(v)) return; }
    changeAppearance((ap) => { ap.colors[row.dataset.key] = v.toLowerCase(); });
  });
  document.querySelectorAll('#appearancePanel [data-path]').forEach((el) => el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', () => {
    const v = el.type === 'checkbox' ? el.checked : el.type === 'range' ? Number(el.value) : el.value;
    changeAppearance((ap) => setPath(ap, el.dataset.path, v));
  }));

  const replaceWith = (ap) => { if (ap) { state.appearance = ap; applyAppearance(ap); syncAppearanceControls(); } };
  $('#pickBg').addEventListener('click', async () => {
    try { const ap = await unwrap(api.pickBackground()); if (ap) { replaceWith(ap); toast('Background updated'); } }
    catch (e) { toast(e.message, 5000); }
  });
  $('#clearBg').addEventListener('click', async () => replaceWith(await unwrap(api.clearBackground())));
  $('#resetTheme').addEventListener('click', async () => {
    if (confirm('Reset colors and layout to the default? Your background is kept.')) replaceWith(await unwrap(api.resetAppearance()));
  });
  $('#exportTheme').addEventListener('click', async () => { try { if (await unwrap(api.exportTheme())) toast('Theme exported'); } catch (e) { toast(e.message, 5000); } });
  $('#importTheme').addEventListener('click', async () => {
    try { const ap = await unwrap(api.importTheme()); if (ap) { replaceWith(ap); toast('Theme imported'); } }
    catch (e) { toast('Could not import theme: ' + e.message, 5000); }
  });

  const toggle = (open) => {
    $('#appearancePanel').classList.toggle('hidden', !open);
    document.body.classList.toggle('drawer-open', open);
    if (open) syncAppearanceControls();
  };
  $('#appearanceBtn').addEventListener('click', () => toggle($('#appearancePanel').classList.contains('hidden')));
  $('#closeAppearance').addEventListener('click', () => toggle(false));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !document.querySelector('dialog[open]')) toggle(false); });
}

(async () => {
  state.appearance = await unwrap(api.getAppearance());
  while (!state.meta) await new Promise((r) => setTimeout(r, 20));
  applyAppearance(state.appearance);
  buildAppearancePanel();
})();

// ================= Updates =================
// A bar says a new version is out; clicking it opens "What's new" with the
// changes and Skip this version / Remind me later / Update.
const REMIND_KEY = 'sigil.updateRemindLater';
const REMIND_MS = 24 * 60 * 60 * 1000;
let updateState = null;

function remindLaterActive(version) {
  try {
    const r = JSON.parse(localStorage.getItem(REMIND_KEY) || 'null');
    return !!r && r.version === version && Date.now() < r.until;
  } catch { return false; }
}

function showUpdate(st) {
  updateState = st;
  if (st?.current) $('#brandVersion').textContent = `v${st.current}`;
  if (st?.version && $('#updateDialog').open) fillWhatsNew(st); // e.g. the download finished
  const bar = $('#updateBar');
  const hidden = !st || !['ready', 'available'].includes(st.status)
    || st.version === st.skippedVersion || remindLaterActive(st.version);
  if (hidden) { bar.classList.add('hidden'); return; }
  $('#updateText').textContent = st.status === 'ready'
    ? `Sigil ${st.version} is ready to install. See what’s new.`
    : `Sigil ${st.version} is out. See what’s new.`;
  bar.dataset.status = st.status;
  bar.classList.remove('hidden');
}

function fillWhatsNew(st) {
  $('#updateTitle').textContent = `What’s new in Sigil ${st.version}`;
  $('#updateSub').textContent = st.current ? `You have ${st.current}.` : '';
  const notes = Array.isArray(st.notes) ? st.notes : [];
  $('#updateNotes').replaceChildren(...(notes.length ? notes : ['Bug fixes and improvements.']).map((n) => {
    const li = document.createElement('li');
    li.textContent = n;
    return li;
  }));
  const downloading = st.status === 'downloading';
  $('#updateHint').textContent = st.status === 'ready' ? 'Update restarts Sigil with the new version.'
    : downloading ? 'The update is downloading. Update unlocks when it’s ready.'
    : st.selfUpdate ? 'Update downloads the new version, swaps it in and restarts Sigil. Your accounts and settings stay as they are.'
    : 'This version can’t update itself, so Update downloads the new one.';
  $('#updateNow').textContent = st.status === 'ready' ? 'Restart & update' : downloading ? 'Downloading…' : st.selfUpdate ? 'Update' : 'Download';
  $('#updateNow').disabled = downloading;
}

function openWhatsNew() {
  const st = updateState;
  if (!st || !st.version) return;
  fillWhatsNew(st);
  $('#updateDialog').showModal();
}

if (window.api.onUpdateStatus) {
  window.api.onUpdateStatus(showUpdate);
  unwrap(api.updateStatus()).then(showUpdate).catch(() => {});
  $('#updateBar').addEventListener('click', openWhatsNew);
  setInterval(() => { if (updateState) showUpdate(updateState); }, 60 * 60_000); // "remind me later" runs out
  $('#updateNow').addEventListener('click', async () => {
    const st = updateState;
    if (st?.status === 'ready') { $('#updateDialog').close(); api.installUpdate(); return; }
    if (!st?.selfUpdate) { $('#updateDialog').close(); api.openReleases(); return; }
    // Portable versions: download, swap in and restart (the app closes itself).
    const btn = $('#updateNow');
    btn.disabled = true;
    btn.textContent = 'Updating…';
    $('#updateHint').textContent = 'Downloading the new version. Sigil restarts by itself when it’s done.';
    try {
      await unwrap(api.installUpdate());
    } catch (e) {
      toast(`Update failed: ${e.message}`, 6000);
      fillWhatsNew(st);
    }
  });
  $('#updateLater').addEventListener('click', () => {
    try { localStorage.setItem(REMIND_KEY, JSON.stringify({ version: updateState?.version, until: Date.now() + REMIND_MS })); } catch {}
    $('#updateDialog').close();
    showUpdate(updateState);
    toast('We’ll remind you tomorrow');
  });
  // Settings → Check for updates. Shows a skipped or snoozed version too.
  $('#checkUpdates').addEventListener('click', async () => {
    const btn = $('#checkUpdates');
    const hint = $('#checkUpdatesHint');
    btn.disabled = true;
    hint.textContent = 'Checking…';
    try {
      const st = await unwrap(api.checkUpdates());
      showUpdate(st);
      if (st.current) $('#appVersion').textContent = `Sigil ${st.current}`;
      if (st.version && ['available', 'downloading', 'ready'].includes(st.status)) {
        hint.textContent = `Sigil ${st.version} is available.`;
        openWhatsNew();
      } else if (st.error) {
        hint.textContent = `Couldn’t check for updates: ${st.error}`;
      } else {
        hint.textContent = `You’re up to date${st.current ? ` (Sigil ${st.current})` : ''}.`;
      }
    } catch (e) {
      hint.textContent = `Couldn’t check for updates: ${e.message}`;
    } finally {
      btn.disabled = false;
    }
  });
  $('#updateSkip').addEventListener('click', async () => {
    const v = updateState?.version;
    $('#updateDialog').close();
    try { await unwrap(api.skipUpdate(v)); } catch {}
    showUpdate({ ...updateState, skippedVersion: v });
    toast(`Skipped Sigil ${v}. You’ll hear about the next one.`);
  });
}
