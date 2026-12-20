'use strict';
// Theme definitions and validation for user customisation.

const COLOR_KEYS = {
  bg: 'App background',
  panel: 'Cards',
  panel2: 'Inner panels & inputs',
  line: 'Borders',
  text: 'Text',
  muted: 'Secondary text',
  gold: 'Titles & level ring',
  accent: 'Buttons & highlights',
  win: 'Wins',
  loss: 'Losses',
};

const PRESETS = {
  'Sigil Chrome (default)': { bg: '#060709', panel: '#0d0f13', panel2: '#14171d', line: '#2a2e36', text: '#eceff3', muted: '#8c929c', gold: '#d5dae1', accent: '#c9d1db', win: '#4fc58f', loss: '#e5575f' },
  'Hextech': { bg: '#0b0f17', panel: '#131a26', panel2: '#1a2333', line: '#263247', text: '#e6ebf3', muted: '#8b97ab', gold: '#c8aa6e', accent: '#0ac8b9', win: '#3fb68b', loss: '#e0525a' },
  'Noxus':        { bg: '#120a0b', panel: '#1d1113', panel2: '#28171a', line: '#3d2226', text: '#f2e6e6', muted: '#a88d90', gold: '#d4a24c', accent: '#d63b3b', win: '#4cb782', loss: '#ff5c5c' },
  'Shadow Isles': { bg: '#061412', panel: '#0c201d', panel2: '#122b27', line: '#1d3f39', text: '#dff5ef', muted: '#7fa59c', gold: '#5ee6c4', accent: '#2fe0a8', win: '#4fd39a', loss: '#e46a7a' },
  'Piltover':     { bg: '#14110b', panel: '#201b12', panel2: '#2a2418', line: '#3e3524', text: '#f6eedc', muted: '#ad9f84', gold: '#e8b04b', accent: '#e8913a', win: '#6ac27a', loss: '#e0604f' },
  'Arcane Violet':{ bg: '#0e0a17', panel: '#181126', panel2: '#211833', line: '#33264a', text: '#ece6f7', muted: '#9a8db3', gold: '#d6a6ff', accent: '#ff4fb4', win: '#52d1a0', loss: '#ff6b81' },
  'Freljord':     { bg: '#0a1119', panel: '#122030', panel2: '#192a3d', line: '#27405a', text: '#e8f3fb', muted: '#8aa6bd', gold: '#9fd8ff', accent: '#4fb1ff', win: '#47c494', loss: '#e66070' },
  'Light':        { bg: '#eef1f6', panel: '#ffffff', panel2: '#f2f4f8', line: '#d6dce6', text: '#18202c', muted: '#5f6b7d', gold: '#9a7a35', accent: '#0a8f86', win: '#1f9d6b', loss: '#cf3d47' },
};

// Presets can also set a few layout values (applied when the preset is clicked).
const PRESET_EXTRAS = {
  'Sigil Chrome (default)': { cardOpacity: 82, cardBlur: 6 },
};

const DEFAULT_APPEARANCE = {
  colors: { ...PRESETS['Sigil Chrome (default)'] },
  finish: 'chrome', // 'chrome' = metallic buttons, borders and titles; 'flat' = plain
  background: { file: null, fit: 'cover', dim: 40, blur: 0, loop: true }, // loop: replay video backgrounds
  cardOpacity: 82,  // %, slightly see-through cards
  cardBlur: 6,      // px, glass effect when cards are transparent
  radius: 12,       // px
  fontScale: 100,   // %
  cardWidth: 340,   // px, minimum card width in the grid
};

const HEX = /^#[0-9a-f]{6}$/i;
// Background files: still images, animated GIF/WEBP, or MP4/WEBM video.
const BG_FILE = /^[\w-]+\.(png|jpe?g|gif|webp|mp4|webm)$/i;
const VIDEO_EXTS = ['.mp4', '.webm'];
const clamp = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };

function sanitize(input = {}, base = DEFAULT_APPEARANCE) {
  const out = structuredClone(base);
  for (const k of Object.keys(COLOR_KEYS)) {
    const c = input.colors?.[k];
    if (typeof c === 'string' && HEX.test(c)) out.colors[k] = c.toLowerCase();
  }
  const bg = input.background || {};
  if ('file' in bg) out.background.file = typeof bg.file === 'string' && BG_FILE.test(bg.file) ? bg.file : null;
  if (['cover', 'contain', 'tile', 'stretch'].includes(bg.fit)) out.background.fit = bg.fit;
  out.background.dim = clamp(bg.dim, 0, 95, out.background.dim);
  out.background.blur = clamp(bg.blur, 0, 30, out.background.blur);
  if (typeof bg.loop === 'boolean') out.background.loop = bg.loop;
  out.cardOpacity = clamp(input.cardOpacity, 20, 100, out.cardOpacity);
  out.cardBlur = clamp(input.cardBlur, 0, 30, out.cardBlur);
  out.radius = clamp(input.radius, 0, 24, out.radius);
  out.fontScale = clamp(input.fontScale, 80, 130, out.fontScale);
  if (['chrome', 'flat'].includes(input.finish)) out.finish = input.finish;
  out.cardWidth = clamp(input.cardWidth, 280, 520, out.cardWidth);
  return out;
}

module.exports = { COLOR_KEYS, PRESETS, PRESET_EXTRAS, DEFAULT_APPEARANCE, BG_FILE, VIDEO_EXTS, sanitize };
