# League Account Manager key server

A tiny Node.js server (no dependencies) that keeps your Riot API key **on the server**. The desktop app sends its Riot requests here with an access code; the server adds your key and forwards them to Riot. The key never ships inside the app, so nobody can pull it out of the .exe.

It only allows the read-only calls the app uses (Riot ID lookup, summoner, rank, match history, live game, and the Master/Grandmaster/Challenger ladders for the LP cutoff bar). Everything else is refused, and an address that sends 20 wrong access codes is blocked for 10 minutes.

## Config
Set these in `config.json` next to `index.js` (copy `config.example.json`), or as environment variables (they win over the file):

| Setting | config.json | Env var |
|---|---|---|
| Your Riot API key | `riotApiKey` | `RIOT_API_KEY` |
| Access codes the app must send (one per person, so you can revoke one) | `accessCodes` (list) | `ACCESS_CODES` (comma-separated) |
| Port | `port` | `PORT` or `SERVER_PORT` (set automatically on Pterodactyl panels) |
| Verify signing key (Ed25519, PKCS8 PEM). Default: the file `verify-key.pem` next to `index.js` | `verifyKey` | `VERIFY_KEY` |
| Oldest Sigil-Rust allowed (optional; also blocks the old Electron Sigil). Default: none | `minRustVersion` (e.g. `"0.6.2"`) | `MIN_RUST_VERSION` |

Requires Node.js 18 or newer.

## Deploy on Kinetic Hosting
Kinetic's Discord bot servers run Node.js on their Pterodactyl-based panel, which gives each server an IP and port. Everything for Sigil lives in one folder called `Sigil`:

```
/home/container/
└── Sigil/
    ├── index.js        this key server
    ├── package.json
    ├── config.json     your Riot key and access codes (from config.example.json)
    ├── verify-key.pem  signs the stream tracker's Verify step (secret: never in updates/)
    ├── updates/        Sigil's app updates (only the newest version)
    ├── launch.js       optional: starts the LoL Rank Tracker server next to this one
    └── tracker/        optional: the LoL Rank Tracker server (its own updates go in tracker/updates/)
```

The server reads `config.json` and `updates/` from the folder `index.js` is in, so nothing outside `Sigil` is needed.

1. In the Kinetic panel, create or open a **Discord Bot (Node.js)** server.
2. **Files:** make a folder `Sigil` and upload `index.js`, `package.json` and `config.json` (with your key and access code filled in) into it. Don't upload the `test` folder; it's not needed.
3. **Startup:** set the main file / "JS file" to `Sigil/launch.js` (with the tracker) or `Sigil/index.js` (key server only). Node 18 or newer (pick the newest version if there's a choice). No packages to install.
4. **Start** the server. The console should say `listening on 0.0.0.0:<port>` and which Sigil versions the updates folder offers.
5. **Network** (or the address at the top of the Console page) shows the server's **IP:port**, e.g. `123.45.67.89:25565`. The server automatically listens on that port.
6. In the app: **Settings (⚙) → My key server**, enter `http://123.45.67.89:25565` and your access code, then press **Test connection**. You should see "✓ Connected".

Check it from a browser: `http://<ip>:<port>/health` shows `{"ok":true,...}` and the versions on offer (`"updates":{"app":"0.6.0","rust":"0.6.0"}`).

### Moving an older setup into the Sigil folder
Before 1.3.0 the files sat in the server's root folder. To move them (the apps' addresses don't change):
1. **Files:** make a folder `Sigil`. Tick `index.js`, `package.json`, `config.json`, `launch.js`, `updates` and `tracker` (whichever you have), choose **Move** and enter `Sigil`.
2. Upload the new `index.js` and `package.json` into `Sigil`, replacing the old ones.
3. **Startup:** change the main file from `launch.js` to `Sigil/launch.js` (or from `index.js` to `Sigil/index.js`).
4. **Restart.** If `config.json` or `updates` was left behind in the root folder, the console warns and still uses it until you move it.

## Host Sigil's app updates
The server also hands out app updates, so Sigil doesn't need GitHub. Anything in the `Sigil/updates` folder is served at `http://<ip>:<port>/updates/<file name>` (no access code needed, only plain file names, nothing outside that folder). Builds with this server built in check `latest.yml` (installed version, updates itself) and `sigil-rust.json` (Rust version). The portable and Rust versions update themselves too: Update downloads the new file, swaps it in and restarts, so no browser opens every few hours.

**To publish a new version** (e.g. 0.6.0), in the Kinetic panel **Files → Sigil → updates**:
1. Upload the new files first: `Sigil-Setup-0.6.0.exe`, `Sigil-Setup-0.6.0.exe.blockmap`, `Sigil-Portable-0.6.0.exe`, `Sigil-Rust-0.6.0-Windows.zip`.
2. Then replace `latest.yml` (from the same build) and `sigil-rust.json`, set to `{"version": "0.6.0", "file": "Sigil-Rust-0.6.0-Windows.zip", "notes": ["What changed", "..."]}`. These two tell the apps a new version exists, so they go last. The app's "What's new" window lists the release notes: `latest.yml` gets them from `app/build/release-notes.md` at build time, and `sigil-rust.json` from its `notes` list.
3. Delete the previous version's .exe/.zip files so the folder only holds the newest version. No restart needed.

If the panel refuses one big zip, upload the files one at a time (each is under 90 MB). Check it from a browser: `http://<ip>:<port>/health` (or `/updates/latest.yml`) should show the new version. On start the console also warns about any file that `latest.yml` or `sigil-rust.json` lists but that isn't uploaded.

## Verify for the stream tracker (1.4.0)
Sigil-Rust asks `/verify?platform=<region>&puuid=<id>` (with the access code) when someone clicks Verify in the tracker window. The server asks Riot which profile icon the account has on; for the Ancient Golem icon (8) it answers with a stamp signed by `verify-key.pem`, which Sigil-Rust checks with the public key built into it. Editing Sigil's files can't fake a stamp, so only the account's owner can turn tracking on. Each address gets 15 tries per 10 minutes.

- `/health` shows `"verify":true` and the key's id (`verifyKeyId`) when the key is loaded. Without the key, Verify answers 503.
- **Keep `verify-key.pem` secret.** Anyone with it could sign stamps. Don't put it in `updates/` (the server never serves `.pem` files anyway). A new key needs a new Sigil-Rust release, because the public key is built into the app.
- Apps send `X-Sigil-App` (`rust/<version>` or `electron/<version>`). With `minRustVersion` set, older Sigil-Rust and the old Electron Sigil get a message to update or switch instead of Riot data; `/updates` and `/health` stay open to everyone.

## Stream tracker boxes on the server (1.5.0)

Sigil keeps doing the tracking on the streamer's PC, and sends each tracker box (its look and data) to the server every few seconds while it changes (`POST /box-push/<token>`, with the access code and the install's own box key). The server shows the latest copy at `/box/<token>`, so the OBS link is `https://tracker.sigilapp.net/box/…`: it works on any PC and over HTTPS, as long as Sigil is open. Boxes are kept in memory only (a restart just waits for Sigil's next push) and dropped after 10 minutes without updates (a closed Sigil, or an old link after "New link"). The first push claims a box with that install's key, so nobody else can overwrite it.

- **Files:** copy Sigil's `overlay/overlay.html` and `overlay/assets/*.webp` into an `overlay` folder next to `index.js`. Without them the box routes are off and Sigil keeps local links.
- **Address:** `"boxUrl": "https://tracker.sigilapp.net"` in `config.json` (or `BOX_URL`) is what Sigil shows. Point that hostname at this server (the tunnel route for `tracker.sigilapp.net` → `http://localhost:25597`).
- The separate LoL Rank Tracker is no longer needed for this.

## Sigil accounts and account slots (1.5.0)
Sigil-Rust (with this server built in) asks people to sign in with **Discord** before they can use it. Discord is the only way in, so extra free slots take extra Discord accounts. Each Sigil account has a number of **League account slots** (3 free), and more slots can be bought as a monthly subscription through Stripe. The League logins themselves never leave the PC; the server only knows the Sigil account and its slots.

Accounts live in `Sigil/users.json` next to `index.js` (the Discord id and name, and only a hash of each session). **Back it up, and never put it in `updates/`.** To give someone extra slots by hand, stop the server, add `"bonusSlots": 5` to their entry in `users.json`, and start it again.

Settings in `config.json` (all optional):

| Setting | config.json | Env var | Default |
|---|---|---|---|
| Free slots per Sigil account | `freeSlots` | `FREE_SLOTS` | `3` |
| Riot data and Verify only for signed-in Sigil accounts | `requireAccount` | `REQUIRE_ACCOUNT` | `false` |
| Discord app's Client ID / Client Secret | `discordClientId` / `discordClientSecret` | `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` | off |
| Discord redirect (must match the Discord app) | `discordRedirectUri` | `DISCORD_REDIRECT_URI` | `http://127.0.0.1:53134/discord` |
| Stripe secret key | `stripeSecretKey` | `STRIPE_SECRET_KEY` | off |
| This server's public address (Stripe sends people back here) | `publicUrl` | `PUBLIC_URL` | none |
| Slot packs: `[{ "id": "plus5", "slots": 5, "price": "price_…", "label": "+5 slots · €2/month" }]` | `slotPacks` | | none |

- **Rolling out:** with `requireAccount` left `false`, older Sigil versions keep working and only new builds ask to sign in. Turn it on (together with `minRustVersion`) once everyone has the new version, so the sign-in can't be skipped by using an old build.
- **Discord** (needed, there's no other way to sign in): on [discord.com/developers/applications](https://discord.com/developers/applications) open the Sigil application (the one that built the Discord server works; its bot token isn't used), open **OAuth2**, add the redirect `http://127.0.0.1:53134/discord` and copy the Client ID and Client Secret into `config.json`. Sigil opens Discord in the browser and catches the answer on that address on the PC itself; the secret stays on the server.
- **Paid slots:** in Stripe make a product per pack with a **recurring** price and put its price id (`price_…`) in `slotPacks`. Set `publicUrl` to this server's address. Sigil opens Stripe's checkout in the browser; the server asks Stripe which subscriptions are active (no webhook needed), and cancelled ones stop counting. Turn on the [customer portal](https://dashboard.stripe.com/settings/billing/portal) so people can cancel under **Manage subscription**. Prices are set in Stripe, not here. Riot's [developer policies](https://developer.riotgames.com/policies/general) allow subscriptions as long as there's a free tier and the product is registered (Approved or Acknowledged) on the Developer Portal.
- People who already have more League accounts than slots keep them all; they just can't add new ones until they delete some or get more slots.
- **HTTPS (api.sigilapp.net):** `https://api.sigilapp.net` runs through a free **Cloudflare Tunnel** (`sigil-kinetic`, public hostname `api.sigilapp.net` → `http://localhost:25597`). `launch.js` on Kinetic starts `cloudflared` next to the key server and reads the tunnel token from `cloudflared-token.txt` (secret, never commit or paste it; `launch.js.bak` is the version without the tunnel). cloudflared connects out to Cloudflare over an encrypted link, so the whole way is HTTPS, there's no request limit, and no port needs to be open. The old `http://<ip>:25597` address keeps working for older Sigil versions. Tunnel requests reach the server from loopback, so the server takes the visitor address from `CF-Connecting-IP` for loopback connections only (rate limits stay per visitor). Fallback: `cloudflare/sigil-api-worker.js` (kept, with no route) can forward to a DNS-only origin record instead; that needs `proxySecret`/`PROXY_SECRET` and leaves the last hop plain http, and the free plan caps it at 100,000 requests a day. `origin-cert.pem`/`origin-key.pem` next to `index.js` additionally turn on HTTPS on the same port, for setups that can use it.

## When to touch it again
- **New Riot key:** edit `riotApiKey` in `Sigil/config.json`, restart the server. The app needs no change. (A Personal API key doesn't expire; a development key does every 24 h.)
- **Give a friend access:** add another code to `accessCodes`, restart. Remove it to revoke.
- **"The key server's Riot API key was rejected"** in the app means Riot refused the key: renew it on developer.riotgames.com.

## Good to know
- Kinetic gives plain `http://`, so the access code travels unencrypted. It only lets someone use your key's rate limit through this server, never see the key, and you can change it any time. Put the server behind HTTPS (e.g. a domain with Cloudflare) if you want it encrypted.
- Everyone using the server shares your key's Riot rate limit (Personal keys: 20 requests/s, 100 per 2 min).
- Riot's terms still apply to your key: keep it for personal use and don't share access widely.

## Run locally / test
```
node index.js        # uses config.json or env vars
npm test
```
