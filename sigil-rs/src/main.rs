// Sigil, Rust/Tauri build. Same UI as the Electron app (src/renderer), with the
// Node backend (store, Riot client, emblems, pro detection) ported to Rust.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod account;
mod appearance;
mod crypto;
mod emblems;
mod import;
mod media;
mod overlay;
mod relay;
mod pros;
mod riot;
mod store;
mod tracker;
mod update;
mod util;

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::http::{Response, StatusCode};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use util::{get_str, js_string, AppError, Res};

const CLIPBOARD_CLEAR_MS: u64 = 20_000;

pub struct AppState {
    store: Mutex<store::Store>,
    emblems: emblems::Emblems,
    pros: Arc<pros::ProDirectory>,
    http: reqwest::Client,
    statics: riot::StaticData,
    rank_cache: riot::RankCache,
    cutoff_cache: riot::CutoffCache,
    clip_gen: AtomicU64,
    update: update::Updater,
    tracker: tracker::Tracker,
    overlay: overlay::OverlayServer,
    boxes: relay::BoxRelay,
    account: account::SigilAccount,
}

fn builtin_key() -> String {
    // Test builds only: point Sigil at a test key server ("server <url> <code>").
    #[cfg(debug_assertions)]
    if let Ok(k) = std::env::var("SIGIL_TEST_BUILTIN") { return k; }
    let scrambled = env!("SIGIL_SCRAMBLED_KEY");
    B64.decode(scrambled).ok().and_then(|b| String::from_utf8(b).ok()).map(|s| s.chars().rev().collect()).unwrap_or_default()
}

fn data_dir() -> PathBuf {
    if let Ok(d) = std::env::var("SIGIL_RS_DATA_DIR") { return PathBuf::from(d); }
    dirs::config_dir().unwrap_or_else(|| PathBuf::from(".")).join("sigil-rs")
}

fn electron_dir() -> PathBuf {
    if let Ok(d) = std::env::var("LAM_DATA_DIR") { return PathBuf::from(d); }
    dirs::config_dir().unwrap_or_else(|| PathBuf::from(".")).join("league-account-manager")
}

fn arg(args: &[Value], i: usize) -> &Value { args.get(i).unwrap_or(&Value::Null) }

impl AppState {
    fn client(&self) -> Res<riot::Client> {
        let opts = self.store.lock().unwrap().client_options()?;
        Ok(riot::Client::new(self.http.clone(), opts))
    }

    async fn refresh_account(&self, id: &str) -> Res<Value> {
        let (account, match_count) = {
            let s = self.store.lock().unwrap();
            (s.find(id)?.clone(), s.data["settings"]["matchCount"].as_f64().unwrap_or(10.0) as i64)
        };
        if get_str(&account, "gameName").is_empty() || get_str(&account, "tagLine").is_empty() {
            return Err("Set a Riot ID (name#tag) to load stats".into());
        }
        let client = self.client()?;
        let puuid = account.get("puuid").and_then(Value::as_str).map(String::from);
        let profile = riot::fetch_profile(
            &client,
            &account,
            match_count,
            puuid,
            |mid| self.store.lock().unwrap().match_cache.get(mid).cloned(),
            |mid, v| { self.store.lock().unwrap().match_cache.insert(mid.to_string(), v); },
        )
        .await?;
        let mut s = self.store.lock().unwrap();
        s.save_match_cache();
        s.set_profile(id, profile)
    }

    async fn live_game(&self, id: &str) -> Res<Value> {
        let has_puuid = self.store.lock().unwrap().find(id)?.get("puuid").and_then(Value::as_str).is_some_and(|p| !p.is_empty());
        if !has_puuid { self.refresh_account(id).await?; }
        let acc = self.store.lock().unwrap().find(id)?.clone();
        let client = self.client()?;
        let platform = get_str(&acc, "platform").to_string();
        let mut game = riot::fetch_live_game(&client, get_str(&acc, "puuid"), &platform, &self.rank_cache).await?;
        self.pros.clone().annotate(&mut game, &platform).await;
        Ok(game)
    }

    /// LP cutoffs for Grandmaster/Challenger in one region and queue. Riot only
    /// moves players between apex tiers once a day and the Master list is big,
    /// so each is fetched at most every 30 minutes.
    async fn apex_cutoffs(&self, platform: &str, queue: &str) -> Res<Value> {
        let key = format!("{platform}:{queue}");
        if let Some((v, at)) = self.cutoff_cache.lock().unwrap().get(&key) {
            if util::now_ms().saturating_sub(*at) < riot::CUTOFF_TTL_MS { return Ok(v.clone()); }
        }
        let v = riot::fetch_apex_cutoffs(&self.client()?, platform, queue).await?;
        self.cutoff_cache.lock().unwrap().insert(key, (v.clone(), util::now_ms()));
        Ok(v)
    }

    /// Sign-in state (see account.rs), with how many League accounts are saved.
    async fn account_status(&self, refresh: bool) -> Value {
        let (server, used) = { let s = self.store.lock().unwrap(); (s.builtin_server(), s.accounts().len()) };
        self.account.status(&self.http, server.as_ref(), used, refresh).await
    }

    fn account_server(&self) -> Res<riot::ServerOpts> {
        self.store.lock().unwrap().builtin_server().ok_or_else(|| AppError::new("This build of Sigil has no account server"))
    }

    /// New League accounts only fit while there are free slots.
    fn save_account(&self, input: &Value) -> Res<Value> {
        let mut s = self.store.lock().unwrap();
        let is_new = input.get("id").and_then(Value::as_str).is_none_or(|id| id.is_empty());
        if is_new {
            if let Some(limit) = self.account.slot_limit() {
                if s.accounts().len() >= limit {
                    return Err(AppError::status(402, if limit == 0 {
                        "Sign in to Sigil to add accounts".to_string()
                    } else {
                        format!("All {limit} account slots are in use. Get more slots in Settings → Sigil account, or delete an account first.")
                    }));
                }
            }
        }
        s.upsert_account(input)
    }

    async fn copy(self: &Arc<Self>, id: &str, field: &str) -> Res<Value> {
        let value = {
            let s = self.store.lock().unwrap();
            if field == "password" { s.get_password(id)? } else { get_str(s.find(id)?, "username").to_string() }
        };
        let mut cb = arboard::Clipboard::new().map_err(|e| AppError::new(e.to_string()))?;
        cb.set_text(value.clone()).map_err(|e| AppError::new(e.to_string()))?;
        let generation = self.clip_gen.fetch_add(1, Ordering::SeqCst) + 1;
        if field == "password" {
            let state = self.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(CLIPBOARD_CLEAR_MS)).await;
                if state.clip_gen.load(Ordering::SeqCst) != generation { return; }
                if let Ok(mut cb) = arboard::Clipboard::new() {
                    if cb.get_text().ok().as_deref() == Some(value.as_str()) { let _ = cb.clear(); }
                }
            });
        }
        Ok(json!({ "clearsInMs": if field == "password" { json!(CLIPBOARD_CLEAR_MS) } else { Value::Null } }))
    }
}

/// The stream tracker for one account, in its own window (one per account).
fn open_tracker_window(app: &AppHandle, st: &AppState, id: &str) -> Res<()> {
    let name = {
        let s = st.store.lock().unwrap();
        let a = s.find(id)?;
        let name = [get_str(a, "label"), get_str(a, "gameName")].into_iter().find(|n| !n.trim().is_empty()).unwrap_or("Account").trim().to_string();
        name
    };
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("This account can't have a tracker window".into());
    }
    let label = format!("tracker-{id}");
    if let Some(w) = app.get_webview_window(&label) {
        let _ = w.unminimize();
        let _ = w.set_focus();
        return Ok(());
    }
    let init = format!("window.__SIGIL_TRACKER_ID = {};", serde_json::to_string(id)?);
    tauri::WebviewWindowBuilder::new(app, &label, tauri::WebviewUrl::App("tracker.html".into()))
        .title(format!("{name} · Stream tracker · Sigil"))
        .inner_size(1180.0, 840.0)
        .min_inner_size(760.0, 560.0)
        .background_color(tauri::window::Color(11, 15, 23, 255))
        .initialization_script(&init)
        .build()
        .map_err(|e| AppError::new(e.to_string()))?;
    Ok(())
}

async fn dispatch(app: &AppHandle, st: &Arc<AppState>, channel: &str, args: &[Value]) -> Res<Value> {
    let a0 = arg(args, 0);
    let id = a0.as_str().unwrap_or("");
    let window = app.get_webview_window("main");
    let dialog = || {
        let mut d = app.dialog().file();
        if let Some(w) = &window { d = d.set_parent(w); }
        d
    };
    Ok(match channel {
        "meta:get" => json!({
            "colorKeys": appearance::color_keys(),
            "presets": appearance::presets(),
            "presetExtras": appearance::preset_extras(),
            "defaults": appearance::default_appearance(),
            "platforms": riot::platforms_json(),
            "ddragonVersion": st.statics.ddragon_version(&st.http).await,
            "emblems": st.emblems.status(),
        }),
        "emblems:status" => st.emblems.status(),
        "emblems:download" => st.emblems.download(&st.http).await?,
        "emblems:import" => {
            let Some(f) = dialog().set_title("Import Riot ranked emblem pack").add_filter("Zip", &["zip"]).blocking_pick_file() else { return Ok(Value::Null) };
            let p = f.into_path().map_err(|e| AppError::new(e.to_string()))?;
            let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            st.emblems.install_zip(&std::fs::read(&p)?, &name)?
        }
        "settings:get" => st.store.lock().unwrap().get_settings(),
        "settings:update" => st.store.lock().unwrap().update_settings(a0)?,
        "settings:setApiKey" => { let mut s = st.store.lock().unwrap(); s.set_api_key(a0)?; s.get_settings() }
        "settings:setServerCode" => { let mut s = st.store.lock().unwrap(); s.set_server_code(a0)?; s.get_settings() }
        "settings:testServer" => { let srv = st.store.lock().unwrap().server_options(); riot::check_server(&st.http, srv).await? }
        "static:get" => st.statics.get(&st.http).await?,

        "appearance:get" => st.store.lock().unwrap().get_appearance(),
        "appearance:update" => st.store.lock().unwrap().update_appearance(a0)?,
        "appearance:reset" => st.store.lock().unwrap().reset_appearance()?,
        "appearance:clearBackground" => st.store.lock().unwrap().clear_background()?,
        "appearance:pickBackground" => {
            let Some(f) = dialog()
                .set_title("Choose a background image or video")
                .add_filter("Images and videos", &["png", "jpg", "jpeg", "gif", "webp", "mp4", "webm"])
                .add_filter("Images", &["png", "jpg", "jpeg", "gif", "webp"])
                .add_filter("Videos", &["mp4", "webm"])
                .blocking_pick_file() else { return Ok(Value::Null) };
            let p = f.into_path().map_err(|e| AppError::new(e.to_string()))?;
            if let Some(warning) = appearance::big_gif_warning(&p) {
                let mut m = app.dialog().message(warning).title("Large GIF").kind(MessageDialogKind::Warning)
                    .buttons(MessageDialogButtons::OkCancelCustom("Use anyway".into(), "Cancel".into()));
                if let Some(w) = &window { m = m.parent(w); }
                if !m.blocking_show() { return Ok(Value::Null); }
            }
            st.store.lock().unwrap().set_background_from(&p)?
        }
        "appearance:export" => {
            let Some(f) = dialog().set_title("Export theme").set_file_name("league-theme.json").add_filter("Theme", &["json"]).blocking_save_file() else { return Ok(json!(false)) };
            let p = f.into_path().map_err(|e| AppError::new(e.to_string()))?;
            let theme = st.store.lock().unwrap().export_theme();
            std::fs::write(p, serde_json::to_string_pretty(&theme)?)?;
            json!(true)
        }
        "appearance:import" => {
            let Some(f) = dialog().set_title("Import theme").add_filter("Theme", &["json"]).blocking_pick_file() else { return Ok(Value::Null) };
            let p = f.into_path().map_err(|e| AppError::new(e.to_string()))?;
            let theme: Value = serde_json::from_slice(&std::fs::read(p)?)?;
            st.store.lock().unwrap().import_theme(theme)?
        }

        "accounts:list" => st.store.lock().unwrap().list_accounts(),
        "accounts:save" => st.save_account(a0)?,
        "accounts:delete" => { st.store.lock().unwrap().delete_account(id)?; Value::Null }
        "accounts:reorder" => { st.store.lock().unwrap().reorder(a0)?; Value::Null }
        "accounts:refresh" => st.refresh_account(id).await?,
        "accounts:live" => st.live_game(id).await?,
        "ladder:cutoffs" => st.apex_cutoffs(id, &js_string(arg(args, 1))).await?,
        "accounts:copy" => st.copy(id, &js_string(arg(args, 1))).await?,

        // Sigil account: sign-in and League account slots (account.rs).
        "auth:status" => st.account_status(a0.as_bool().unwrap_or(false)).await,
        "auth:discord" => {
            let stay = a0.as_bool().unwrap_or(true);
            st.account.with_discord(&st.http, &st.account_server()?, stay).await?;
            if let Some(w) = &window { let _ = w.unminimize(); let _ = w.set_focus(); }
            st.account_status(false).await
        }
        "auth:signOut" => {
            st.account.sign_out(&st.http, &st.account_server()?).await;
            st.account_status(false).await
        }
        "billing:buy" => { st.account.billing(&st.http, &st.account_server()?, Some(id)).await?; json!(true) }
        "billing:manage" => { st.account.billing(&st.http, &st.account_server()?, None).await?; json!(true) }

        "update:status" => st.update.status(st.store.lock().unwrap().skipped_version()),
        // Settings → Check for updates.
        "update:check" => {
            let server = st.store.lock().unwrap().builtin_server_url();
            let skipped = st.store.lock().unwrap().skipped_version();
            match server {
                Some(server) => { st.update.check(&st.http, &server).await; st.update.status(skipped) }
                None => {
                    let mut v = st.update.status(skipped);
                    v["error"] = json!("this build has no update server");
                    v
                }
            }
        }
        "update:skip" => {
            let v = a0.as_str().map(|v| v.chars().take(40).collect::<String>()).filter(|v| !v.is_empty());
            st.store.lock().unwrap().set_skipped_version(v)?;
            json!(true)
        }
        "update:openReleases" => {
            if let Some(url) = st.update.download_url() { let _ = open::that_detached(url); }
            json!(true)
        }
        "update:install" => {
            let url = st.update.download_url().ok_or_else(|| AppError::new("No update to install"))?;
            update::self_update(&st.http, &url).await.map_err(AppError::new)?;
            app.exit(0);
            json!(true)
        }
        "shell:open" => {
            let url = a0.as_str().unwrap_or("");
            if url.starts_with("https://") { let _ = open::that_detached(url); }
            json!(true)
        }

        // Stream tracker: LP sessions for the accounts it's turned on for, and their OBS overlays.
        "tracker:open" => { open_tracker_window(app, st, id)?; json!(true) }
        "tracker:get" => tracker::view(st, id)?,
        "tracker:update" => { tracker::update(st, id, arg(args, 1))?; tracker::view(st, id)? }
        "tracker:verify" => {
            let check = tracker::verify(st, id).await?;
            let mut v = tracker::view(st, id)?;
            v["check"] = check;
            v
        }
        "tracker:reset" => { tracker::reset_session(st, id)?; tracker::view(st, id)? }
        "tracker:newLink" => { tracker::new_link(st, id)?; tracker::view(st, id)? }
        "tracker:copyLink" => {
            let link = tracker::link(st, id)?;
            let mut cb = arboard::Clipboard::new().map_err(|e| AppError::new(e.to_string()))?;
            cb.set_text(link.clone()).map_err(|e| AppError::new(e.to_string()))?;
            json!(link)
        }
        "tracker:openLink" => {
            let link = tracker::link(st, id)?;
            let _ = open::that_detached(link);
            json!(true)
        }
        other => return Err(AppError::new(format!("Unknown call {other}"))),
    })
}

#[tauri::command]
async fn call(app: AppHandle, state: State<'_, Arc<AppState>>, channel: String, args: Vec<Value>) -> Result<Value, String> {
    let st = state.inner().clone();
    Ok(match dispatch(&app, &st, &channel, &args).await {
        Ok(data) => json!({ "ok": true, "data": data }),
        Err(e) => json!({ "ok": false, "error": e.msg, "status": e.status }),
    })
}

fn file_response(path: Option<PathBuf>) -> Response<Vec<u8>> {
    let Some(bytes) = path.as_ref().and_then(|p| std::fs::read(p).ok()) else {
        return Response::builder().status(StatusCode::NOT_FOUND).body(b"not found".to_vec()).unwrap();
    };
    let ext = path.unwrap().extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    let mime = match ext.as_str() { "png" => "image/png", "jpg" | "jpeg" => "image/jpeg", "gif" => "image/gif", "webp" => "image/webp", _ => "application/octet-stream" };
    Response::builder().header("Content-Type", mime).header("Cache-Control", "no-cache").body(bytes).unwrap()
}

/// File name from lam-emblem://localhost/gold or http://lam-emblem.localhost/gold
fn proto_name(uri: &tauri::http::Uri) -> String {
    let p = uri.path().trim_start_matches('/');
    let p = if p.is_empty() { uri.host().unwrap_or("") } else { p };
    percent_encoding::percent_decode_str(p).decode_utf8_lossy().to_string()
}

fn main() {
    let http = reqwest::Client::builder().timeout(Duration::from_secs(30)).build().expect("http client");
    let dir = data_dir();
    let imported = import::import_from_electron(&electron_dir(), &dir);
    if let Some(note) = &imported { eprintln!("{note}"); }
    let store = store::Store::new(&dir, builtin_key());
    let account = account::SigilAccount::new(&dir, store.builtin_server().as_ref());
    let state = Arc::new(AppState {
        store: Mutex::new(store),
        emblems: emblems::Emblems::new(&dir),
        pros: Arc::new(pros::ProDirectory::new(&dir, http.clone())),
        http,
        statics: riot::StaticData::new(),
        rank_cache: Default::default(),
        cutoff_cache: Default::default(),
        clip_gen: AtomicU64::new(0),
        update: update::Updater::default(),
        tracker: tracker::Tracker::new(&dir),
        overlay: overlay::OverlayServer::default(),
        boxes: relay::BoxRelay::new(&dir),
        account,
    });

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .manage(state.clone())
        .register_uri_scheme_protocol("lam-bg", |ctx, req| {
            let st = ctx.app_handle().state::<Arc<AppState>>();
            let path = st.store.lock().unwrap().background_path(&proto_name(req.uri()));
            // Byte ranges let video backgrounds seek and loop.
            let range = req.headers().get("range").and_then(|v| v.to_str().ok());
            media::ranged_file_response(path.as_deref(), range)
        })
        .register_uri_scheme_protocol("lam-emblem", |ctx, req| {
            let st = ctx.app_handle().state::<Arc<AppState>>();
            let name = proto_name(req.uri());
            file_response(st.emblems.file(name.trim_end_matches(".png")))
        })
        .setup(move |app| {
            update::clean_up_old_files();
            // Stream tracker: checks the tracked accounts, serves their OBS overlays.
            state.tracker.set_app(app.handle().clone());
            state.overlay.start(&state, tracker::settings(&state).port);
            let st = state.clone();
            tauri::async_runtime::spawn(async move {
                let v = st.statics.ddragon_version(&st.http).await;
                *st.tracker.dd_version.lock().unwrap() = Some(v);
            });
            let st = state.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_secs(2)).await;
                loop {
                    tracker::tick(&st).await;
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
            });
            // Sends the tracker boxes to the server when it hosts them (relay.rs).
            let st = state.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_secs(3)).await;
                loop {
                    st.boxes.tick(&st).await;
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
            });
            let st = state.clone();
            if !st.emblems.installed() {
                tauri::async_runtime::spawn(async move { let _ = st.emblems.download(&st.http).await; });
            }
            let pros = state.pros.clone();
            tauri::async_runtime::spawn(async move { let _ = pros.refresh_leaguepedia().await; });
            // Builds with a built-in key server check it for new versions.
            let server = state.store.lock().unwrap().builtin_server_url();
            if let Some(server) = server {
                let st = state.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    loop {
                        st.update.check(&st.http, &server).await;
                        tokio::time::sleep(update::CHECK_EVERY).await;
                    }
                });
            }
            Ok(())
        })
        // Closing the main window closes Sigil, tracker windows included.
        .on_window_event(|window, event| {
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                window.app_handle().exit(0);
            }
        })
        .invoke_handler(tauri::generate_handler![call])
        .run(tauri::generate_context!())
        .expect("error while running Sigil");
}
