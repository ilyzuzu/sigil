// Stream tracker: follows the ranked games of the accounts you turn it on for,
// keeps a session (LP and wins/losses since it started, "Today" by default)
// and works out how much LP each game gave. Its overlay is a page OBS shows as
// a Browser source; overlay.rs serves it on this PC. Same logic and saved
// files as the Electron build's tracker.js.
//
// Riot doesn't say how much LP a game gave, so the tracker watches LP while
// Sigil runs: when exactly one game finishes between two checks, the LP
// difference is that game's. Games played while Sigil was closed show W or L.
//
// Tracking can only be turned on for an account that proved it's yours: it
// had the Ancient Golem icon on when you clicked Verify (see verify()). Sigil's
// key server checks the icon with Riot and signs a stamp for the account; only
// a stamp with a valid signature turns tracking on, so editing Sigil's files
// can't (see stamp_puuid()).
use crate::riot;
use crate::util::{get_str, now_ms, write_atomic, AppError, Res};
use crate::AppState;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Emitter};

const TIERS: [&str; 10] = ["IRON", "BRONZE", "SILVER", "GOLD", "PLATINUM", "EMERALD", "DIAMOND", "MASTER", "GRANDMASTER", "CHALLENGER"];
const MAX_GAMES: usize = 10; // recent games an overlay can show
const MATCH_LOOKBACK: i64 = 20; // match ids read to find them (other queues are skipped)
const PENDING_MS: u64 = 20 * 60_000; // how long to wait for Riot's match list to show a finished game
const MAX_LP_HISTORY: usize = 300;
pub const DEFAULT_PORT: u16 = 7980;
/// Ancient Golem: every account has it (it comes with a new account), and only
/// the account's owner can put it on.
pub const VERIFY_ICON: i64 = 8;
/// Public half of the key Sigil's key server signs Verify stamps with (its
/// private half is verify-key.pem on the server). Ed25519, base64url.
const STAMP_KEY: &str = "0xXM476NZZj493ogEg08p-AtYRedHla2DH4zTp8insk";
const STAMP_PREFIX: &str = "sigil-verify-1";

/// The account (PUUID) a stamp was signed for, or None when Sigil's key server
/// didn't sign it. A stamp is "<puuid>.<unix seconds>.<signature>", the
/// signature an Ed25519 one of "sigil-verify-1:<puuid>:<unix seconds>".
pub fn stamp_puuid(stamp: &str) -> Option<String> {
    let key = URL_SAFE_NO_PAD.decode(STAMP_KEY).ok()?;
    check_stamp(stamp, &key)
}

fn check_stamp(stamp: &str, key: &[u8]) -> Option<String> {
    let mut parts = stamp.split('.');
    let (puuid, at, sig) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() || puuid.is_empty() || at.is_empty() || !at.bytes().all(|b| b.is_ascii_digit()) { return None; }
    let sig = URL_SAFE_NO_PAD.decode(sig).ok()?;
    let msg = format!("{STAMP_PREFIX}:{puuid}:{at}");
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, key).verify(msg.as_bytes(), &sig).ok()?;
    Some(puuid.to_string())
}

fn is_apex(tier: &str) -> bool { matches!(tier, "MASTER" | "GRANDMASTER" | "CHALLENGER") }

/// (league-v4 queueType, match-v5 queueId) for "solo" / "flex".
fn queue_info(queue: &str) -> (&'static str, i64) {
    if queue == "flex" { ("RANKED_FLEX_SR", 440) } else { ("RANKED_SOLO_5x5", 420) }
}

fn num(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) if !s.trim().is_empty() => s.trim().parse::<f64>().ok(),
        _ => None,
    }
    .filter(|n| n.is_finite())
}
fn clamp(v: &Value, lo: f64, hi: f64, d: f64) -> f64 { num(v).map(|n| n.clamp(lo, hi)).unwrap_or(d) }
fn round2(n: f64) -> f64 { (n * 100.0).round() / 100.0 }
fn is_hex(s: &str) -> bool { s.len() == 7 && s.starts_with('#') && s[1..].chars().all(|c| c.is_ascii_hexdigit()) }
pub fn valid_token(t: &str) -> bool { t.len() == 16 && t.chars().all(|c| c.is_ascii_alphanumeric()) }

pub fn default_style() -> Value {
    json!({
        "layout": "card", "games": 5, "accent": "#7cf0c5", "sessionLabel": "Today", "panel": "#0c0f16", "panelOpacity": 0.82,
        "scale": 1.0, "radius": 18, "animate": true, "showName": true, "showLevel": false, "showRecord": true, "showLpBar": true,
        "showSession": true, "showRecent": true, "showLive": true, "transparent": false,
    })
}
const STYLE_FLAGS: [&str; 9] = ["animate", "showName", "showLevel", "showRecord", "showLpBar", "showSession", "showRecent", "showLive", "transparent"];

pub fn sanitize_style(s: &Value) -> Value {
    let mut o = default_style();
    let get = |k: &str| s.get(k).unwrap_or(&Value::Null);
    if let Some(l) = get("layout").as_str().filter(|l| ["card", "profile", "bar"].contains(l)) { o["layout"] = json!(l); }
    o["games"] = json!(clamp(get("games"), 0.0, MAX_GAMES as f64, 5.0).round() as i64);
    if let Some(c) = get("accent").as_str().filter(|c| is_hex(c)) { o["accent"] = json!(c.to_lowercase()); }
    if let Some(c) = get("panel").as_str().filter(|c| is_hex(c)) { o["panel"] = json!(c.to_lowercase()); }
    if let Some(l) = get("sessionLabel").as_str() { o["sessionLabel"] = json!(l.trim().chars().take(24).collect::<String>()); }
    o["panelOpacity"] = json!(round2(clamp(get("panelOpacity"), 0.0, 1.0, 0.82)));
    o["scale"] = json!(round2(clamp(get("scale"), 0.5, 2.0, 1.0)));
    o["radius"] = json!(clamp(get("radius"), 0.0, 40.0, 18.0).round() as i64);
    for k in STYLE_FLAGS {
        if let Some(b) = get(k).as_bool() { o[k] = json!(b); }
    }
    o
}

/// How often to check, after how many hours off a new session starts, and the
/// overlay's port. The same for everyone: changing them takes a Sigil update.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Settings {
    pub poll_seconds: u64,
    pub session_reset_hours: u64,
    pub port: u16,
}

pub const SETTINGS: Settings = Settings { poll_seconds: 60, session_reset_hours: 8, port: DEFAULT_PORT };

#[derive(Clone, Debug)]
pub struct Config {
    pub on: bool,
    pub token: Option<String>,
    pub queue: String,
    pub style: Value,
    /// The stamp Sigil's key server signed when the account showed the Ancient
    /// Golem icon, see verify(). (0.6.1's unsigned "verifiedPuuid" isn't used.)
    pub stamp: Option<String>,
}

impl Config {
    pub fn of(account: &Value) -> Self {
        let t = account.get("tracker").unwrap_or(&Value::Null);
        Self {
            on: t.get("on").and_then(Value::as_bool) == Some(true),
            token: t.get("token").and_then(Value::as_str).filter(|s| valid_token(s)).map(str::to_string),
            queue: if get_str(t, "queue") == "flex" { "flex".into() } else { "solo".into() },
            style: sanitize_style(t.get("style").unwrap_or(&Value::Null)),
            stamp: t.get("stamp").and_then(Value::as_str).filter(|s| !s.is_empty() && s.len() < 400).map(str::to_string),
        }
    }
    pub fn json(&self) -> Value {
        json!({ "on": self.on, "token": self.token, "queue": self.queue, "style": self.style, "stamp": self.stamp })
    }
}

/// Whether the account proved it's yours: a stamp from Sigil's key server for
/// the account its Riot ID points to now.
pub fn is_verified(account: &Value) -> bool { is_verified_with(account, stamp_puuid) }

fn is_verified_with(account: &Value, read: impl Fn(&str) -> Option<String>) -> bool {
    let puuid = get_str(account, "puuid");
    !puuid.is_empty() && Config::of(account).stamp.as_deref().and_then(read).as_deref() == Some(puuid)
}

/// An account that's turned on stops without a valid stamp, or when its Riot ID
/// now points to another account. An unknown PUUID waits for the lookup.
fn must_stop(c: &Config, puuid: &str) -> bool { must_stop_with(c, puuid, stamp_puuid) }

fn must_stop_with(c: &Config, puuid: &str, read: impl Fn(&str) -> Option<String>) -> bool {
    match c.stamp.as_deref().and_then(read) {
        None => true,
        Some(v) => !puuid.is_empty() && v != puuid,
    }
}

pub fn new_token() -> String {
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let mut t = String::with_capacity(16);
    while t.len() < 16 {
        // Random bytes from the OS (UUID v4); bytes 6 and 8 hold its version bits.
        let id = uuid::Uuid::new_v4();
        for (i, b) in id.as_bytes().iter().enumerate() {
            if i == 6 || i == 8 || *b >= 248 { continue; } // 248 = 4 × 62 keeps every letter equally likely
            if t.len() < 16 { t.push(CHARS[*b as usize % CHARS.len()] as char); }
        }
    }
    t
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Rank {
    pub tier: String,
    pub division: Option<String>,
    pub lp: i64,
    pub wins: i64,
    pub losses: i64,
}

/// The account's rank in one queue from league-v4 entries, or None when unranked there.
pub fn rank_from_entries(entries: &Value, queue: &str) -> Option<Rank> {
    let (qt, _) = queue_info(queue);
    let e = entries.as_array()?.iter().find(|e| get_str(e, "queueType") == qt)?;
    let tier = get_str(e, "tier");
    if !TIERS.contains(&tier) { return None; }
    let i = |k: &str| e.get(k).and_then(Value::as_i64).unwrap_or(0);
    Some(Rank {
        tier: tier.to_string(),
        division: if is_apex(tier) { None } else { e.get("rank").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string) },
        lp: i("leaguePoints"),
        wins: i("wins"),
        losses: i("losses"),
    })
}

/// One number for a rank, so LP gained across divisions and tiers is a subtraction.
pub fn total_lp(r: Option<&Rank>) -> Option<i64> {
    let r = r?;
    if is_apex(&r.tier) { return Some(2800 + r.lp); } // Master, GM and Challenger share one LP ladder
    let t = TIERS.iter().position(|x| *x == r.tier)? as i64;
    let d = match r.division.as_deref() { Some("III") => 1, Some("II") => 2, Some("I") => 3, _ => 0 };
    Some(t * 400 + d * 100 + r.lp)
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Session {
    pub started_at: u64,
    pub queue: String,
    pub puuid: String,
    pub start_total: Option<i64>,
    pub start_wins: i64,
    pub start_losses: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Snapshot {
    pub total: Option<i64>,
    pub games: i64,
    pub wins: i64,
    pub losses: i64,
    pub puuid: String,
    pub queue: String,
    pub at: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Pending {
    pub delta: i64,
    pub win: bool,
    pub at: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Live {
    pub game_id: Value,
    pub queue_id: Value,
    pub started_at: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Game {
    pub id: String,
    pub champion_id: Option<i64>,
    pub champion_name: String,
    pub kills: i64,
    pub deaths: i64,
    pub assists: i64,
    pub win: bool,
    pub remake: bool,
    pub ended_at: Option<u64>,
}

/// What the tracker keeps per account (tracker.json, same layout as the Electron build).
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct AccState {
    pub session: Option<Session>,
    pub last: Option<Snapshot>,
    pub pending: Option<Pending>,
    pub rank: Option<Rank>,
    pub live: Option<Live>,
    pub games: Option<Vec<Game>>,
    pub known_ids: Option<Vec<String>>,
    pub lp_by_match: Map<String, Value>,
    pub queue: Option<String>,
    pub puuid: Option<String>,
    pub updated_at: Option<u64>,
    pub last_seen: Option<u64>,
    pub error: Option<String>,
}

pub struct Tracker {
    file: PathBuf,
    states: Mutex<HashMap<String, AccState>>,
    next_at: Mutex<HashMap<String, u64>>,
    ticking: AtomicBool,
    pub dd_version: Mutex<Option<String>>,
    app: OnceLock<AppHandle>,
}

impl Tracker {
    pub fn new(dir: &Path) -> Self {
        let file = dir.join("tracker.json");
        // One account's unreadable data only loses that account's session.
        let states = std::fs::read(&file)
            .ok()
            .and_then(|b| serde_json::from_slice::<HashMap<String, Value>>(&b).ok())
            .unwrap_or_default()
            .into_iter()
            .map(|(id, v)| (id, serde_json::from_value::<AccState>(v).unwrap_or_default()))
            .collect();
        Self { file, states: Mutex::new(states), next_at: Default::default(), ticking: AtomicBool::new(false), dd_version: Mutex::new(None), app: OnceLock::new() }
    }

    pub fn set_app(&self, app: AppHandle) { let _ = self.app.set(app); }

    fn save_locked(&self, states: &HashMap<String, AccState>) {
        if let Ok(s) = serde_json::to_vec(states) { let _ = write_atomic(&self.file, &s); }
    }

    fn save(&self) {
        let states = self.states.lock().unwrap();
        self.save_locked(&states);
    }

    /// Tell the windows that an account's tracker changed: "config", "state" or "profile".
    fn changed(&self, id: &str, kind: &str) {
        if let Some(app) = self.app.get() { let _ = app.emit("tracker:changed", json!({ "id": id, "kind": kind })); }
    }

    fn with<T>(&self, id: &str, f: impl FnOnce(&mut AccState) -> T) -> T {
        let mut states = self.states.lock().unwrap();
        f(states.entry(id.to_string()).or_default())
    }
}

// ---- settings, and per-account config (kept in accounts.json, like the Electron build) ----
/// Fixed (see SETTINGS); what 0.6.0 saved in settings.tracker isn't used.
pub fn settings(_st: &AppState) -> Settings { SETTINGS }

pub fn config(st: &AppState, id: &str) -> Res<Config> {
    Ok(Config::of(st.store.lock().unwrap().find(id)?))
}

/// The config, with a link token made the first time it's needed.
pub fn ensure_config(st: &AppState, id: &str) -> Res<Config> {
    let mut s = st.store.lock().unwrap();
    let mut c = Config::of(s.find(id)?);
    if c.token.is_none() {
        c.token = Some(new_token());
        s.set_tracker(id, c.json())?;
    }
    Ok(c)
}

pub fn update(st: &Arc<AppState>, id: &str, patch: &Value) -> Res<Config> {
    let before = ensure_config(st, id)?;
    let mut c = before.clone();
    if let Some(on) = patch.get("on").and_then(Value::as_bool) {
        let verified = is_verified(st.store.lock().unwrap().find(id)?);
        if on && !before.on && !verified {
            return Err("Verify this account first: put the Ancient Golem icon on it, then click Verify.".into());
        }
        c.on = on;
    }
    if let Some(q) = patch.get("queue").and_then(Value::as_str).filter(|q| *q == "solo" || *q == "flex") { c.queue = q.to_string(); }
    if let Some(style) = patch.get("style").filter(|v| v.is_object()) {
        let mut merged = c.style.clone();
        for (k, v) in style.as_object().unwrap() { merged[k] = v.clone(); }
        c.style = sanitize_style(&merged);
    }
    st.store.lock().unwrap().set_tracker(id, c.json())?;
    if c.queue != before.queue {
        // Another queue is another ladder: start over, keep the per-game LP history.
        let mut states = st.tracker.states.lock().unwrap();
        let lp = states.get(id).map(|s| s.lp_by_match.clone()).unwrap_or_default();
        states.insert(id.to_string(), AccState { lp_by_match: lp, ..Default::default() });
        st.tracker.save_locked(&states);
    }
    if c.on && (!before.on || c.queue != before.queue) { poll_soon(st, id); }
    if c.on != before.on || c.queue != before.queue { st.tracker.changed(id, "config"); }
    Ok(c)
}

/// Checks that the account is yours before tracking can be turned on: it must
/// have the Ancient Golem icon on. Riot shows the icon a player has on right
/// now, and only the owner can change it. Sigil's key server asks Riot and, for
/// the Ancient Golem, signs a stamp for the account. Once verified, tracking
/// turns on and any icon can be used again. Returns { ok, iconId }: the icon
/// Riot showed.
pub async fn verify(st: &Arc<AppState>, id: &str) -> Res<Value> {
    let mut a = st.store.lock().unwrap().find(id)?.clone();
    if get_str(&a, "gameName").is_empty() || get_str(&a, "tagLine").is_empty() {
        return Err("Set a Riot ID (name#tag) on this account first".into());
    }
    if get_str(&a, "puuid").is_empty() {
        st.refresh_account(id).await?;
        a = st.store.lock().unwrap().find(id)?.clone();
        st.tracker.changed(id, "profile");
    }
    let puuid = get_str(&a, "puuid").to_string();
    if puuid.is_empty() { return Err("Load this account once (↻ on its card) so Sigil knows who it is".into()); }
    let server = st.store.lock().unwrap().builtin_server()
        .ok_or_else(|| AppError::new("Verify needs Sigil’s server, and this copy of Sigil doesn’t have one"))?;
    let check = riot::verify_account(&st.http, &server, &puuid, get_str(&a, "platform")).await?;
    let icon = check.get("iconId").and_then(Value::as_i64);
    if check.get("ok").and_then(Value::as_bool) != Some(true) { return Ok(json!({ "ok": false, "iconId": icon })); }
    let stamp = get_str(&check, "stamp").to_string();
    if stamp_puuid(&stamp).as_deref() != Some(puuid.as_str()) {
        return Err("Sigil’s server answered with a stamp this Sigil can’t check. Update Sigil, then try again.".into());
    }
    let mut c = ensure_config(st, id)?;
    c.stamp = Some(stamp);
    c.on = true;
    st.store.lock().unwrap().set_tracker(id, c.json())?;
    poll_soon(st, id);
    st.tracker.changed(id, "config");
    Ok(json!({ "ok": true, "iconId": icon }))
}

/// Tracking off for an account that isn't verified (any more).
fn turn_off(st: &AppState, id: &str) {
    {
        let mut s = st.store.lock().unwrap();
        let Ok(a) = s.find(id) else { return };
        let mut c = Config::of(a);
        c.on = false;
        let _ = s.set_tracker(id, c.json());
    }
    st.tracker.changed(id, "config");
}

pub fn new_link(st: &AppState, id: &str) -> Res<Config> {
    let mut c = ensure_config(st, id)?;
    c.token = Some(new_token());
    st.store.lock().unwrap().set_tracker(id, c.json())?;
    Ok(c)
}

pub fn reset_session(st: &AppState, id: &str) -> Res<()> {
    let c = config(st, id)?;
    let now = now_ms();
    st.tracker.with(id, |s| {
        s.session = match &s.last {
            Some(l) if l.queue == c.queue => Some(Session {
                started_at: now, queue: c.queue.clone(), puuid: l.puuid.clone(),
                start_total: l.total, start_wins: l.wins, start_losses: l.losses,
            }),
            _ => None, // the next check starts one
        };
    });
    st.tracker.save();
    st.tracker.changed(id, "state");
    Ok(())
}

/// Account id for an overlay link.
pub fn find_token(st: &AppState, token: &str) -> Option<String> {
    if !valid_token(token) { return None; }
    let s = st.store.lock().unwrap();
    s.accounts().iter().find(|a| a.pointer("/tracker/token").and_then(Value::as_str) == Some(token)).map(|a| get_str(a, "id").to_string())
}

// ---- what the overlay and the tracker window show ----
pub fn state(st: &AppState, id: &str) -> Res<Value> {
    let (a, c) = {
        let s = st.store.lock().unwrap();
        let a = s.find(id)?.clone();
        let c = Config::of(&a);
        (a, c)
    };
    let p = &a["profile"];
    let pick = |k: &str, fallback: &str| p.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).or_else(|| a.get(fallback).and_then(Value::as_str)).unwrap_or("").to_string();
    let account = json!({
        "gameName": pick("gameName", "gameName"),
        "tagLine": pick("tagLine", "tagLine"),
        "profileIconId": p.get("profileIconId").cloned().unwrap_or(Value::Null),
        "summonerLevel": p.get("level").cloned().unwrap_or(Value::Null),
    });
    let dd = st.tracker.dd_version.lock().unwrap().clone();
    let acc = st.tracker.states.lock().unwrap().get(id).cloned().unwrap_or_default();
    let mut out = json!({ "queue": c.queue, "account": account, "updatedAt": acc.updated_at, "error": acc.error, "ddVersion": dd });
    if !c.on {
        out["status"] = json!("off");
        return Ok(out);
    }
    if acc.updated_at.is_none() || acc.queue.as_deref() != Some(c.queue.as_str()) {
        out["status"] = json!(if acc.error.is_some() { "error" } else { "starting" });
        return Ok(out);
    }
    let rank = acc.rank.clone();
    let total = total_lp(rank.as_ref());
    let session = match (&acc.session, &rank) {
        (Some(s), Some(r)) => json!({
            "lpChange": match (s.start_total, total) { (Some(a), Some(b)) => b - a, _ => 0 },
            "wins": (r.wins - s.start_wins).max(0),
            "losses": (r.losses - s.start_losses).max(0),
            "startedAt": s.started_at,
        }),
        (s, _) => json!({ "lpChange": 0, "wins": 0, "losses": 0, "startedAt": s.as_ref().map(|s| s.started_at) }),
    };
    let recent: Vec<Value> = acc.games.clone().unwrap_or_default().into_iter().map(|g| {
        let lp = acc.lp_by_match.get(&g.id).and_then(Value::as_i64);
        json!({
            "id": g.id, "championId": g.champion_id, "championName": g.champion_name,
            "kills": g.kills, "deaths": g.deaths, "assists": g.assists, "win": g.win, "remake": g.remake,
            "endedAt": g.ended_at, "lpChange": lp,
        })
    }).collect();
    out["status"] = json!(if acc.error.is_some() { "error" } else { "ok" });
    out["rank"] = json!(rank);
    out["session"] = session;
    out["recent"] = json!(recent);
    out["live"] = json!(acc.live);
    Ok(out)
}

/// Everything the tracker window shows.
pub fn view(st: &AppState, id: &str) -> Res<Value> {
    let config = ensure_config(st, id)?;
    let a = st.store.lock().unwrap().find(id)?.clone();
    let p = &a["profile"];
    let pick = |k: &str| p.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or_else(|| get_str(&a, k)).to_string();
    let server = st.overlay.status();
    // The server's https link when it hosts boxes (relay.rs), else this PC's own.
    let local = if server["running"] == json!(true) { config.token.as_ref().map(|t| st.overlay.link(t)) } else { None };
    let link = config.token.as_ref().and_then(|t| st.boxes.link(t)).or_else(|| local.clone());
    Ok(json!({
        "account": { "id": get_str(&a, "id"), "label": get_str(&a, "label"), "gameName": pick("gameName"), "tagLine": pick("tagLine"), "platform": get_str(&a, "platform") },
        "config": config.json(),
        "verified": is_verified(&a),
        "verifyIconId": VERIFY_ICON,
        "server": server,
        "link": link,
        // the window's own preview stays on this PC (instant, no internet needed)
        "preview": local,
        "state": state(st, id)?,
    }))
}

/// { style, state } for an overlay link, or None for an unknown link.
pub fn overlay(st: &AppState, token: &str) -> Option<Value> {
    let id = find_token(st, token)?;
    let c = config(st, &id).ok()?;
    Some(json!({ "style": c.style, "state": state(st, &id).ok()? }))
}

// ---- polling ----
pub fn poll_soon(st: &Arc<AppState>, id: &str) {
    st.tracker.next_at.lock().unwrap().insert(id.to_string(), 0);
    let st = st.clone();
    tauri::async_runtime::spawn(async move { tick(&st).await });
}

/// Checks every tracked account that's due. Runs every few seconds.
pub async fn tick(st: &Arc<AppState>) {
    if st.tracker.ticking.swap(true, Ordering::SeqCst) { return; }
    let poll_ms = settings(st).poll_seconds * 1000;
    let ids: Vec<String> = st.store.lock().unwrap().accounts().iter()
        .filter(|a| a.pointer("/tracker/on").and_then(Value::as_bool) == Some(true))
        .map(|a| get_str(a, "id").to_string())
        .collect();
    for id in ids {
        let due = {
            let mut next = st.tracker.next_at.lock().unwrap();
            let at = next.get(&id).copied().unwrap_or(0);
            if now_ms() < at { false } else { next.insert(id.clone(), now_ms() + poll_ms); true }
        };
        if due { poll(st, &id).await; }
    }
    // Forget sessions of accounts that were deleted.
    let all: Vec<String> = st.store.lock().unwrap().accounts().iter().map(|a| get_str(a, "id").to_string()).collect();
    {
        let mut states = st.tracker.states.lock().unwrap();
        let before = states.len();
        states.retain(|k, _| all.contains(k));
        if states.len() != before { st.tracker.save_locked(&states); }
    }
    st.tracker.ticking.store(false, Ordering::SeqCst);
}

async fn live_game(client: &riot::Client, puuid: &str, platform: &str, prev: Option<Live>) -> Option<Live> {
    match client.get_active_game(puuid, platform).await {
        Ok(g) => {
            let game_id = g.get("gameId").cloned().unwrap_or(Value::Null);
            let same = prev.filter(|p| p.game_id == game_id);
            // gameStartTime is 0 while players are still loading in.
            let started = g.get("gameStartTime").and_then(Value::as_u64).filter(|n| *n > 0)
                .or(same.map(|p| p.started_at)).unwrap_or_else(now_ms);
            Some(Live { game_id, queue_id: g.get("gameQueueConfigId").cloned().unwrap_or(Value::Null), started_at: started })
        }
        Err(e) if e.status == Some(404) => None,
        Err(_) => prev, // keep showing what we knew if only this call failed
    }
}

pub async fn poll(st: &Arc<AppState>, id: &str) {
    let Ok(c) = config(st, id) else { return };
    if !c.on { return; }
    // Only an account that proved it's yours is tracked (see verify()).
    let puuid_now = st.store.lock().unwrap().find(id).map(|a| get_str(a, "puuid").to_string()).unwrap_or_default();
    if must_stop(&c, &puuid_now) { turn_off(st, id); return; }
    let now = now_ms();
    let last_seen = st.tracker.with(id, |s| s.last_seen.unwrap_or(0));
    let mut kind = "state";
    let mut stop = false;
    let result: Res<()> = async {
        let mut a = st.store.lock().unwrap().find(id)?.clone();
        if get_str(&a, "gameName").is_empty() || get_str(&a, "tagLine").is_empty() {
            return Err("Set a Riot ID (name#tag) on this account first".into());
        }
        if get_str(&a, "puuid").is_empty() || a["profile"].is_null() {
            st.refresh_account(id).await?;
            a = st.store.lock().unwrap().find(id)?.clone();
            kind = "profile";
        }
        let puuid = get_str(&a, "puuid").to_string();
        let platform = get_str(&a, "platform").to_string();
        if puuid.is_empty() { return Err("Load this account once (↻ on its card) so Sigil knows who it is".into()); }
        if must_stop(&c, &puuid) { stop = true; return Ok(()); } // the Riot ID now belongs to another account
        let client = st.client()?;
        let prev_live = st.tracker.with(id, |s| s.live.clone());
        let (entries, live) = tokio::join!(client.get_league_entries(&puuid, &platform), live_game(&client, &puuid, &platform, prev_live));
        let entries = entries?;
        let rank = rank_from_entries(&entries, &c.queue);
        let total = total_lp(rank.as_ref());
        let games = rank.as_ref().map(|r| r.wins + r.losses).unwrap_or(0);
        let reset_ms = settings(st).session_reset_hours * 3_600_000;

        let (need_games, played) = st.tracker.with(id, |s| {
            // Session: starts again after the tracker has been off for a while.
            let fresh = match &s.session {
                None => true,
                Some(ss) => ss.queue != c.queue || ss.puuid != puuid || (last_seen > 0 && now.saturating_sub(last_seen) > reset_ms),
            };
            if fresh {
                s.session = Some(Session {
                    started_at: now, queue: c.queue.clone(), puuid: puuid.clone(), start_total: total,
                    start_wins: rank.as_ref().map(|r| r.wins).unwrap_or(0), start_losses: rank.as_ref().map(|r| r.losses).unwrap_or(0),
                });
            } else if let (Some(ss), Some(r), Some(t)) = (s.session.as_mut(), rank.as_ref(), total) {
                if ss.start_total.is_none() { ss.start_total = Some(t); ss.start_wins = r.wins; ss.start_losses = r.losses; } // placements just finished
            }
            // One game finished since the last check: its LP is the difference.
            let last = s.last.clone();
            let same_ladder = last.as_ref().is_some_and(|l| l.puuid == puuid && l.queue == c.queue);
            let played = same_ladder && last.as_ref().is_some_and(|l| games > l.games);
            if let (true, Some(l), Some(r), Some(t)) = (played, last.as_ref(), rank.as_ref(), total) {
                if let Some(lt) = l.total {
                    s.pending = (games - l.games == 1).then(|| Pending { delta: t - lt, win: r.wins > l.wins, at: now });
                }
            }
            let changed = !same_ladder || last.as_ref().is_some_and(|l| l.games != games || l.total != total);
            s.last = Some(Snapshot {
                total, games, wins: rank.as_ref().map(|r| r.wins).unwrap_or(0), losses: rank.as_ref().map(|r| r.losses).unwrap_or(0),
                puuid: puuid.clone(), queue: c.queue.clone(), at: now,
            });
            if s.pending.as_ref().is_some_and(|p| now.saturating_sub(p.at) > PENDING_MS) { s.pending = None; }
            // The match list only changes after a game.
            (changed || s.pending.is_some() || s.games.is_none(), played)
        });
        if need_games { load_games(st, &client, id, &puuid, &platform, &c.queue).await?; }
        if played {
            // Level and the card's ranks change after a game; failures don't matter here.
            let (st2, id2) = (st.clone(), id.to_string());
            tauri::async_runtime::spawn(async move {
                if st2.refresh_account(&id2).await.is_ok() { st2.tracker.changed(&id2, "profile"); }
            });
        }
        st.tracker.with(id, |s| {
            s.rank = rank;
            s.live = live;
            s.queue = Some(c.queue.clone());
            s.puuid = Some(puuid.clone());
            s.updated_at = Some(now);
            s.error = None;
        });
        Ok(())
    }
    .await;
    if stop { turn_off(st, id); return; }
    st.tracker.with(id, |s| {
        if let Err(e) = &result { s.error = Some(e.msg.clone()); }
        s.last_seen = Some(now);
    });
    st.tracker.save();
    st.tracker.changed(id, kind);
}

async fn load_games(st: &Arc<AppState>, client: &riot::Client, id: &str, puuid: &str, platform: &str, queue: &str) -> Res<()> {
    let (_, queue_id) = queue_info(queue);
    let ids = client.get_match_ids(puuid, platform, MATCH_LOOKBACK).await?;
    let mut games: Vec<Value> = vec![];
    let mut fetched = false;
    for mid in ids.as_array().into_iter().flatten().filter_map(Value::as_str) {
        let cached = st.store.lock().unwrap().match_cache.get(mid).cloned().filter(|m| m.get("queueId").is_some());
        let m = match cached {
            Some(m) => m,
            None => {
                let full = client.get_match(mid, platform).await?;
                let Some(s) = riot::summarize_match(&full, puuid) else { continue };
                st.store.lock().unwrap().match_cache.insert(mid.to_string(), s.clone());
                fetched = true;
                s
            }
        };
        if m.get("queueId").and_then(Value::as_i64) == Some(queue_id) { games.push(m); }
        if games.len() >= MAX_GAMES { break; }
    }
    if fetched { st.store.lock().unwrap().save_match_cache(); }
    let games: Vec<Game> = games.iter().map(|g| Game {
        id: get_str(g, "id").to_string(),
        champion_id: g.get("championId").and_then(Value::as_i64),
        champion_name: get_str(g, "champion").to_string(),
        kills: g.get("kills").and_then(Value::as_i64).unwrap_or(0),
        deaths: g.get("deaths").and_then(Value::as_i64).unwrap_or(0),
        assists: g.get("assists").and_then(Value::as_i64).unwrap_or(0),
        win: g.get("win").and_then(Value::as_bool).unwrap_or(false),
        remake: g.get("remake").and_then(Value::as_bool).unwrap_or(false),
        ended_at: g.get("endedAt").and_then(Value::as_u64),
    }).collect();
    st.tracker.with(id, |s| attribute(s, games));
    Ok(())
}

/// Gives a pending LP change to the one new game in the list, then keeps the list.
pub fn attribute(s: &mut AccState, games: Vec<Game>) {
    if let (Some(p), Some(known)) = (s.pending.clone(), s.known_ids.as_ref()) {
        let fresh: Vec<&Game> = games.iter().filter(|g| !known.contains(&g.id) && !g.remake).collect();
        if fresh.len() == 1 {
            if fresh[0].win == p.win { s.lp_by_match.insert(fresh[0].id.clone(), json!(p.delta)); }
            s.pending = None;
        } else if fresh.len() > 1 {
            s.pending = None; // several games at once: can't tell them apart
        } // none yet: Riot's match list is a little behind, look again next time
    }
    let n = s.lp_by_match.len();
    if n > MAX_LP_HISTORY {
        let drop: Vec<String> = s.lp_by_match.keys().take(n - MAX_LP_HISTORY).cloned().collect();
        for k in drop { s.lp_by_match.shift_remove(&k); }
    }
    s.known_ids = Some(games.iter().map(|g| g.id.clone()).collect());
    s.games = Some(games);
}

/// The link to the overlay of an account, or why there isn't one.
pub fn link(st: &AppState, id: &str) -> Res<String> {
    let c = ensure_config(st, id)?;
    if let Some(l) = c.token.as_deref().and_then(|t| st.boxes.link(t)) { return Ok(l); }
    let server = st.overlay.status();
    if server["running"] != json!(true) {
        return Err(AppError::new(server["error"].as_str().unwrap_or("The overlay server isn’t running").to_string()));
    }
    Ok(st.overlay.link(c.token.as_deref().unwrap_or_default()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rank(tier: &str, div: Option<&str>, lp: i64) -> Rank {
        Rank { tier: tier.into(), division: div.map(str::to_string), lp, wins: 0, losses: 0 }
    }

    #[test]
    fn rank_math_spans_divisions_tiers_and_apex() {
        assert_eq!(total_lp(Some(&rank("IRON", Some("IV"), 0))), Some(0));
        assert_eq!(total_lp(Some(&rank("GOLD", Some("III"), 10))).unwrap() - total_lp(Some(&rank("GOLD", Some("IV"), 90))).unwrap(), 20);
        assert_eq!(total_lp(Some(&rank("MASTER", None, 15))).unwrap() - total_lp(Some(&rank("DIAMOND", Some("I"), 85))).unwrap(), 30);
        assert_eq!(total_lp(Some(&rank("GRANDMASTER", None, 400))), total_lp(Some(&rank("MASTER", None, 400))));
        assert_eq!(total_lp(None), None);
        let entries = json!([{ "queueType": "RANKED_FLEX_SR", "tier": "CHALLENGER", "rank": "I", "leaguePoints": 900, "wins": 1, "losses": 0 }]);
        assert_eq!(rank_from_entries(&entries, "flex"), Some(Rank { tier: "CHALLENGER".into(), division: None, lp: 900, wins: 1, losses: 0 }));
        assert_eq!(rank_from_entries(&json!([]), "solo"), None);
    }

    #[test]
    fn cleans_style_and_settings() {
        let s = sanitize_style(&json!({ "layout": "nope", "games": 99, "scale": 9, "radius": -4, "panelOpacity": "0.5", "accent": "red", "panel": "#ABCDEF", "animate": false, "sessionLabel": "  Stream session with a very long name  " }));
        assert_eq!(s["layout"], "card");
        assert_eq!(s["games"], 10);
        assert_eq!(s["scale"], 2.0);
        assert_eq!(s["radius"], 0);
        assert_eq!(s["panelOpacity"], 0.5);
        assert_eq!(s["accent"], "#7cf0c5");
        assert_eq!(s["panel"], "#abcdef");
        assert_eq!(s["animate"], false);
        assert_eq!(s["sessionLabel"], "Stream session with a ve");
        // The same for everyone (as in the Electron build).
        assert_eq!(SETTINGS, Settings { poll_seconds: 60, session_reset_hours: 8, port: 7980 });
        let t = new_token();
        assert!(valid_token(&t), "{t}");
        assert_ne!(t, new_token());
    }

    fn game(id: &str, win: bool) -> Game {
        Game { id: id.into(), champion_id: Some(103), champion_name: "Ahri".into(), kills: 1, deaths: 2, assists: 3, win, remake: false, ended_at: Some(1) }
    }

    #[test]
    fn gives_lp_to_the_one_new_game_only() {
        let mut s = AccState::default();
        attribute(&mut s, vec![game("A", true)]);
        // a win for +21 that Riot's match list doesn't show yet
        s.pending = Some(Pending { delta: 21, win: true, at: 0 });
        attribute(&mut s, vec![game("A", true)]);
        assert!(s.pending.is_some());
        attribute(&mut s, vec![game("B", true), game("A", true)]);
        assert_eq!(s.lp_by_match.get("B"), Some(&json!(21)));
        assert!(s.pending.is_none());
        // a loss in league-v4 but a win in the list: not given that LP
        s.pending = Some(Pending { delta: -18, win: false, at: 0 });
        attribute(&mut s, vec![game("C", true), game("B", true), game("A", true)]);
        assert!(s.lp_by_match.get("C").is_none());
        // two new games at once: unknown
        s.pending = Some(Pending { delta: 5, win: true, at: 0 });
        attribute(&mut s, vec![game("E", true), game("D", false), game("C", true)]);
        assert!(s.lp_by_match.get("E").is_none() && s.pending.is_none());
        assert_eq!(s.known_ids.as_ref().unwrap(), &vec!["E".to_string(), "D".into(), "C".into()]);
    }

    // A made-up key (seed = 32 bytes of 7) and a stamp the key server's code
    // signed with it: key-server/test/server.test.js has the same vector.
    const TEST_SEED: [u8; 32] = [7; 32];
    const TEST_KEY: &str = "6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw";
    const TEST_PUUID: &str = "Test_PUUID-abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_xyz12";
    const TEST_STAMP: &str = "Test_PUUID-abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_xyz12.1766275200._3eI22JZagbKZARQTEVn7CGA0lpYw1p-2EqrU_iw34Fsy_g_K1Z8CH_jeCyB_2THR_V-2iDYXDjOwa7CImseAw";

    fn test_key() -> Vec<u8> { URL_SAFE_NO_PAD.decode(TEST_KEY).unwrap() }
    fn read_test(stamp: &str) -> Option<String> { check_stamp(stamp, &test_key()) }
    fn sign_test(puuid: &str, at: u64) -> String {
        use ring::signature::{Ed25519KeyPair, KeyPair};
        let pair = Ed25519KeyPair::from_seed_unchecked(&TEST_SEED).unwrap();
        assert_eq!(pair.public_key().as_ref(), test_key().as_slice());
        let sig = pair.sign(format!("{STAMP_PREFIX}:{puuid}:{at}").as_bytes());
        format!("{puuid}.{at}.{}", URL_SAFE_NO_PAD.encode(sig.as_ref()))
    }

    #[test]
    fn reads_stamps_signed_by_the_key_server() {
        assert_eq!(VERIFY_ICON, 8);
        assert_eq!(URL_SAFE_NO_PAD.decode(STAMP_KEY).unwrap().len(), 32);
        // Signed by Node (the key server's code); Ed25519 gives the same signature here.
        assert_eq!(read_test(TEST_STAMP).as_deref(), Some(TEST_PUUID));
        assert_eq!(sign_test(TEST_PUUID, 1766275200), TEST_STAMP);
        // Another account, another time, a changed signature or another key: not valid.
        assert_eq!(read_test(&format!("X{}", &TEST_STAMP[1..])), None);
        assert_eq!(read_test(&TEST_STAMP.replace(".1766275200.", ".1766275201.")), None);
        assert_eq!(read_test(&format!("{}AAA", &TEST_STAMP[..TEST_STAMP.len() - 3])), None);
        assert_eq!(stamp_puuid(TEST_STAMP), None, "Sigil's real key didn't sign the test stamp");
        for s in ["", "nope", "a.1.", "a..x", "a.1.x.y", &format!("{TEST_PUUID}.x.{}", &TEST_STAMP[TEST_STAMP.len() - 86..])] {
            assert_eq!(read_test(s), None, "{s}");
        }
    }

    #[test]
    fn only_a_verified_account_can_be_tracked() {
        let stamp = sign_test("P-1", 1);
        let a = json!({ "puuid": "P-1", "tracker": { "on": true, "token": "AAAAAAAAAAAAAAAA", "stamp": stamp } });
        assert!(is_verified_with(&a, read_test));
        assert!(!is_verified(&a), "only stamps from Sigil's own key count");
        let c = Config::of(&a);
        assert_eq!(c.stamp.as_deref(), Some(stamp.as_str()));
        assert_eq!(c.json()["stamp"], json!(stamp), "kept whenever the config is saved again");
        assert!(!must_stop_with(&c, "P-1", read_test));
        assert!(!must_stop_with(&c, "", read_test), "unknown PUUID: wait for the lookup");
        // The card's Riot ID now leads to another account.
        assert!(must_stop_with(&c, "P-2", read_test));
        assert!(!is_verified_with(&json!({ "puuid": "P-2", "tracker": { "stamp": stamp } }), read_test));
        assert!(!is_verified_with(&json!({ "puuid": null, "tracker": { "stamp": stamp } }), read_test));
        // A stamp made up by editing the file, or one for another account moved over.
        let fake = json!({ "puuid": "P-1", "tracker": { "on": true, "stamp": "P-1.1.AAAA" } });
        assert!(!is_verified_with(&fake, read_test) && must_stop_with(&Config::of(&fake), "P-1", read_test));
        let moved = json!({ "puuid": "P-2", "tracker": { "on": true, "stamp": stamp } });
        assert!(must_stop_with(&Config::of(&moved), "P-2", read_test));
        // Verified in 0.6.1 (no signature) or turned on before verification existed.
        for t in [json!({ "on": true, "verifiedPuuid": "P-1" }), json!({ "on": true, "token": "AAAAAAAAAAAAAAAA" })] {
            let old = Config::of(&json!({ "puuid": "P-1", "tracker": t }));
            assert!(old.on && old.stamp.is_none() && must_stop_with(&old, "P-1", read_test));
            assert_eq!(old.json()["stamp"], Value::Null);
            assert!(old.json().get("verifiedPuuid").is_none());
        }
    }

    #[test]
    fn reads_the_electron_builds_tracker_file() {
        let saved = json!({ "a1": { "session": { "startedAt": 1, "queue": "solo", "puuid": "P", "startTotal": 1440, "startWins": 10, "startLosses": 10 },
            "last": { "total": 1461, "games": 21, "wins": 11, "losses": 10, "puuid": "P", "queue": "solo", "at": 2 },
            "pending": null, "rank": { "tier": "GOLD", "division": "II", "lp": 61, "wins": 11, "losses": 10 },
            "live": { "gameId": 77, "queueId": 420, "startedAt": 5 },
            "games": [{ "id": "EUW1_2", "championId": null, "championName": "Ahri", "kills": 1, "deaths": 2, "assists": 3, "win": true, "remake": false, "endedAt": 1000 }],
            "knownIds": ["EUW1_2"], "lpByMatch": { "EUW1_2": 21 }, "queue": "solo", "puuid": "P", "updatedAt": 3, "lastSeen": 3, "error": null } });
        let m: HashMap<String, AccState> = serde_json::from_value(saved).unwrap();
        let a = &m["a1"];
        assert_eq!(a.session.as_ref().unwrap().start_total, Some(1440));
        assert_eq!(a.rank.as_ref().unwrap().division.as_deref(), Some("II"));
        assert_eq!(a.games.as_ref().unwrap()[0].champion_id, None);
        assert_eq!(a.lp_by_match["EUW1_2"], 21);
    }
}
