'use strict';
// Built-in Riot API key, so friends using a build don't need their own.
// The key itself lives in src/builtin-key.local.js, which git ignores, so it
// never ends up in the public repo. Set it with: node scripts/set-key.js RGAPI-...
// It's only lightly scrambled, NOT secret: anyone who digs into a build can
// recover it. Without the file, the app asks for a key in Settings instead.
let SCRAMBLED = '';
try { SCRAMBLED = require('./builtin-key.local.js'); } catch { /* no built-in key */ }

module.exports = SCRAMBLED ? Buffer.from(SCRAMBLED, 'base64').toString('utf8').split('').reverse().join('') : '';
