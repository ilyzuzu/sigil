# Sigil

**Sigil** is a League of Legends account manager and tracker for Windows: your logins in one place, rank / W-L / level for every account, a live match view with pro player detection, a stream tracker with OBS overlays, and a customisable look.

## Download (Windows)

1. Download `Sigil-Rust-<version>-Windows.zip` from [Releases](../../releases/latest).
2. Unzip it anywhere (for example your Desktop or Documents) and run `Sigil-Rust.exe`. Nothing to install.
3. Keep `WebView2Loader.dll` next to the exe.

Sigil updates itself: when a new version is out, it offers the update inside the app.

"Windows protected your PC"? The app isn't code-signed. Click **More info** → **Run anyway**.

### Coming from the old Sigil?

The old Sigil (`Sigil-Setup.exe`) gets no more updates. Its last version shows a **Switch to Sigil-Rust** bar: one click installs Sigil-Rust and brings your accounts, saved passwords, theme and tracker along. After that you can uninstall the old Sigil in Windows Settings → Apps.

## Stream tracker (OBS)

Click the Twitch icon on an account's card to open its tracker. Verify the account once (put the Ancient Golem icon on in the League client, click **Verify**, then change back), turn tracking on, and copy the overlay link into an OBS **Browser source**. The overlay shows your rank, LP and today's wins, losses and LP.

## What's in this repository

| Folder | What it is |
|---|---|
| `sigil-rs/` | Sigil-Rust, the app (Rust + Tauri 2) |
| `key-server/` | The small Node.js server that keeps the Riot API key off users' PCs, signs tracker verification and hosts updates |
| `app/` | The old Electron version (no longer updated) |

Secrets (the Riot API key, the server's access code and the verify signing key) are not in this repository. See `.gitignore`.
