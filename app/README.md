# Sigil

_Formerly League Account Manager. Your accounts and settings carry over: the data folder is still `league-account-manager`._

A desktop app (Windows, macOS, Linux) that keeps your League of Legends logins in one place and shows each account's **rank, win/loss, level and profile icon** using the Riot API.

## Features
- Account cards with profile icon, level, Solo/Duo and Flex rank, LP, season W/L and win rate
- **Three rank emblem styles** (Settings): Current (2023 onward, Riot's official pack, downloaded on first run), Classic (2019–2022 crests) or Original (2013–2018 badges). The two older sets are built in and change with your division
- **LP cutoff bar** (optional, Settings): on Master, Grandmaster and Challenger ranks, a progress bar toward the LP the next tier needs in that region (Grandmaster for Master, Challenger for Grandmaster), or how far a Challenger account sits above the cutoff. Worked out from Riot's current apex ladders, since Riot only promotes and demotes apex players once a day
- Last 0–20 games per account (champion, K/D/A, win/loss/remake), cached so each match is downloaded once
- Logins stored **encrypted with your OS keychain** (Windows DPAPI, macOS Keychain, Linux libsecret/KWallet). Passwords are never shown in the UI or sent to the page; "Copy password" puts it on the clipboard and wipes it after 20 seconds
- **Live match** button on every account: shows the game that account is in right now (like op.gg / deeplol): both teams, champions, summoner spells, keystone + secondary rune tree, each player's rank, LP and win rate, bans, queue type and a running game clock. Shows "not in a game" otherwise (champ select doesn't count)
- **Pro players are tagged automatically** in the live match view (🏆 Pro · name · team, plus a 📺 stream link when known). Sigil checks [LoLPros](https://lolpros.gg), which follows pros' account renames, and [Leaguepedia](https://lol.fandom.com)'s list of pros' solo queue accounts (downloaded once a day). Coverage is best for EU and major-league pros; a pro on a brand-new or unlisted account won't be caught
- **Updates itself** from this repo's GitHub Releases (installed version only)
- Refresh one account or all, filter, drag to reorder, notes per account
- **Fully customisable look** (🎨 button): 7 theme presets, a color picker for every color, upload your own background image (fill, fit, stretch or tile, with darken and blur), see-through "glass" cards, corner roundness, card width and UI scale. Changes preview live, and themes can be exported/imported as a file to share
- Supports every region (EUW, EUNE, NA, KR, OCE, BR, LAN, LAS, TR, JP, ME, SEA…)

## Install (Windows)
No Node.js needed. Download from [Releases](../../releases/latest) and pick one:
- **Installer:** run `Sigil-Setup-<version>.exe`. It installs for your user only (no admin prompt), lets you choose the folder, and adds Start menu and desktop shortcuts. Uninstall from Windows Settings > Apps.
- **Portable:** run `Sigil-Portable-<version>.exe` from anywhere (e.g. a USB stick). Nothing is installed; it takes a few seconds to unpack on each start.

Both use the same data folder (see "Where data lives"), so you can switch between them, or between them and `npm start`, without losing accounts.

**"Windows protected your PC" warning:** the app isn't code-signed (a certificate costs money every year), so SmartScreen warns the first time. Click **More info**, then **Run anyway**. Your browser may also flag the download as "not commonly downloaded"; choose Keep.

Linux: `Sigil-<version>.AppImage`, then `chmod +x` it and run it. Passwords need gnome-keyring or KWallet.

macOS: build it on a Mac with `npm install && npm run dist:mac` (see Building below).

## Run from source
1. Install Node.js 20+ from https://nodejs.org
2. In this folder run:
   ```
   npm install
   npm start
   ```
3. Add a Riot API key. Either:
   - **Built into the build** (what the releases do, so friends don't need their own): `node scripts/set-key.js RGAPI-...`. This writes `src/builtin-key.local.js`, which git ignores, so the key never lands in the repo. It's only scrambled, not secret: anyone who digs into a build can recover it, so only share builds with people you trust.
   - **Or a built-in key server** (the Riot key stays on your server, see `key-server/`): `node scripts/set-key.js --server http://your-server:port <access-code>`. Builds then go through that server automatically and Settings stays as simple as with a built-in key.
   - **Or in the app:** without a built-in key, **Settings (⚙)** asks for one. Get it at https://developer.riotgames.com.
   - A **development key** works immediately but expires every 24 hours. For one that doesn't expire, register a **Personal API Key** product on the same site (free for personal tools like this; approval takes a few days).
4. Add your accounts: Riot ID (name + tag), region, and optionally username/password.

## Browser version
Prefer your browser? Run:
```
npm install
npm run web
```
It opens http://localhost:4777 in your default browser (Chrome, Edge, Firefox, Brave…). Same features and customisation as the desktop app, with a few differences:
- **Master password instead of the OS keychain.** The first time, you create a master password; your logins and API key are encrypted with it (scrypt + AES-256-GCM). It can't be recovered if forgotten. The vault locks after 30 minutes idle (change with `LAM_AUTOLOCK_MIN`) or with the 🔒 button.
- **Only your computer can reach it.** The server listens on 127.0.0.1 only and rejects requests from other websites. Don't host it on a public server: it holds your passwords.
- **Separate data** from the desktop app, in a `league-account-manager-web` folder next to the desktop one. Override with `LAM_DATA_DIR`, and the port with `LAM_PORT`.
- No Electron download needed: `npm install --omit=dev` is enough for the browser version.

## Building
`npm run dist:win`, `npm run dist:mac` or `npm run dist:linux` (outputs to `dist/`). Build each OS on that OS for the least trouble:
- **Windows** gives an NSIS installer and a portable .exe. The app icon and version info are written by `build/after-pack.js` in plain JavaScript, so this also works from Linux/macOS, except that electron-builder runs the installer under Wine once to extract its uninstaller, so cross-building the installer needs a working Wine.
- **macOS** gives zips for Intel and Apple Silicon. Building on a Mac signs the app ad-hoc automatically; a mac build made on Linux is unsigned, and Apple Silicon Macs refuse to open it ("is damaged").
- **Linux** gives an AppImage.

The app icon is `build/icon.png` (1024×1024) and `build/icon.ico` (16–256 px).

**Publishing an update:** bump `version` in `package.json`, write what changed in `build/release-notes.md` (one `- ` line per change; the app shows them in its "What's new" window, where people can update, be reminded later or skip that version), run `npm run dist:win`, then create a GitHub release with a new tag (e.g. `v0.4.7`) and attach `Sigil-Setup-<version>.exe`, its `.blockmap`, `latest.yml` and the portable `.exe`. Installed copies pick it up within a few hours, or on their next start.

## A note on Riot's rules
The app deliberately **does not** auto-type or inject logins into the Riot Client. Automating the client login isn't permitted by Riot's terms and risks your accounts; copy-to-clipboard is the safe route. All stats come from the official API.

Also note that sharing or buying accounts is against Riot's ToS; this tool is meant for managing your own accounts.

## Rate limits
Development keys allow 20 requests/second and 100 per 2 minutes. The LP cutoff bar costs 3 calls per region and queue with a Master+ account, at most every 30 minutes. Opening **Live match** costs 1 call plus 1 per player (10 for a normal game); ranks are cached for 5 minutes, so pressing Refresh in the same game costs 1. A refresh costs 3 calls per account plus 1 per *new* match (plus 1 more the first time, to look up the Riot ID). With 10 recent matches the first full refresh of ~6 accounts uses most of the 2‑minute budget; later refreshes are much cheaper. The app retries automatically when rate limited.

## Where data lives
`accounts.json`, `match-cache.json` and your uploaded `backgrounds/` in the app's data folder:
- Windows: `%APPDATA%\league-account-manager`
- macOS: `~/Library/Application Support/league-account-manager`
- Linux: `~/.config/league-account-manager`

Set `LAM_DATA_DIR` to use a different folder.

## Development
- `npm test` runs the unit tests (Riot API client with mocked responses, encrypted storage)
- `src/server.js` browser version server, `src/vault.js` master-password encryption, `src/web/web-api.js` browser adapter, `src/backend.js` shared handlers
- `src/riot.js` Riot API client, `src/store.js` encrypted storage, `src/main.js` Electron main process, `src/renderer/` UI

## Credits
- Rank emblems and crests are Riot Games art: the current pack from developer.riotgames.com, the Classic and Original sets rendered from the League client's own files via [CommunityDragon](https://communitydragon.org) (see `src/renderer/emblems-*/SOURCE.txt`)
- Social icons from [Simple Icons](https://simpleicons.org) (CC0), title font [Cinzel](https://fonts.google.com/specimen/Cinzel) (SIL Open Font License, `src/renderer/fonts/Cinzel-LICENSE.txt`)
- Pro player data from [LoLPros](https://lolpros.gg) and [Leaguepedia](https://lol.fandom.com)

Sigil isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone officially involved in producing or managing Riot Games properties. Riot Games, and all associated properties are trademarks or registered trademarks of Riot Games, Inc.
