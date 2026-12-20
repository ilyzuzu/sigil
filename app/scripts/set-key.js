#!/usr/bin/env node
'use strict';
// Sets (or clears) what the build has built in, stored in src/builtin-key.local.js
// (git ignores that file). Rebuild the app afterwards to include it.
//   node scripts/set-key.js RGAPI-xxxxxxxx-...          a built-in Riot API key
//   node scripts/set-key.js --server <address> <code>   a built-in key server
//                                                       (the Riot key stays on the server)
//   node scripts/set-key.js --clear
// It also writes ../sigil-rs/builtin-key.txt (git-ignored) so the Rust build matches.
const fs = require('fs');
const path = require('path');
const { normalizeServerUrl } = require('../src/store');

const usage = 'Usage: node scripts/set-key.js RGAPI-... | --server <address> <code> | --clear';
const [arg, a2, a3] = process.argv.slice(2);
if (!arg) { console.error(usage); process.exit(1); }
const file = path.join(__dirname, '..', 'src', 'builtin-key.local.js');
const rustDir = path.join(__dirname, '..', '..', 'sigil-rs');
const rustFile = path.join(rustDir, 'builtin-key.txt');
if (arg === '--clear') {
  fs.rmSync(file, { force: true });
  if (fs.existsSync(rustDir)) fs.rmSync(rustFile, { force: true });
  console.log('Built-in key cleared.');
  process.exit(0);
}
let value;
if (arg === '--server') {
  let url;
  try { url = normalizeServerUrl(a2); } catch (e) { console.error(e.message); process.exit(1); }
  const code = String(a3 || '').trim();
  if (!url || !code || /\s/.test(code)) { console.error(usage); process.exit(1); }
  value = `server ${url} ${code}`;
} else {
  value = arg.trim();
  if (!/^RGAPI-[0-9a-f-]{36}$/i.test(value)) { console.error('That does not look like a Riot API key'); process.exit(1); }
}
const scrambled = Buffer.from(value.split('').reverse().join('')).toString('base64');
fs.writeFileSync(file, `'use strict';\n// Written by scripts/set-key.js. Git ignores this file, so it never lands in the repo.\nmodule.exports = '${scrambled}';\n`);
if (fs.existsSync(rustDir)) fs.writeFileSync(rustFile, scrambled + '\n');
console.log(arg === '--server' ? `Built-in key server set to ${value.split(' ')[1]}. Rebuild the app to include it.` : 'Built-in key set. Rebuild the app to include it.');
