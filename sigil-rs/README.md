# Sigil-Rust (test port)

Sigil rebuilt on Tauri 2: the backend (`src/*.rs`) is a Rust port of the Electron app's
Node code (store, DPAPI encryption, Riot client, live match, LoLPros/Leaguepedia pro
detection, emblem pack, themes). The UI in `ui/` is the Electron renderer unchanged, plus
`ui/tauri-api.js`, which provides the same `window.api` over one `call` command.

- Data folder: `%APPDATA%\sigil-rs` (override with `SIGIL_RS_DATA_DIR`). On first run it
  imports the Electron app's data, decrypting saved secrets with Electron's key and
  re-encrypting them with DPAPI. The Electron data is only read.
- Built-in Riot key or key server: `node app/scripts/set-key.js RGAPI-...` (or
  `--server <address> <code>`) also writes `builtin-key.txt` (git-ignored) here. Or put
  the scrambled string from `app/src/builtin-key.local.js` in it by hand before building.
- Build for Windows from Linux: `rustup target add x86_64-pc-windows-gnu`, install
  `mingw-w64`, then `cargo build --release --target x86_64-pc-windows-gnu`. Ship
  `WebView2Loader.dll` next to the exe. On Windows itself, `cargo build --release` works.
- Updates: builds with a built-in key server read `<server>/updates/sigil-rust.json` and show an update bar; Update downloads the new zip, swaps `Sigil-Rust.exe` and `WebView2Loader.dll` in place (the old ones become `.old` and are removed on the next start) and restarts. It stays portable. Secrets can't be saved on macOS/Linux yet (DPAPI only).
