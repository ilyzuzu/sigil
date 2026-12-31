// Stream tracker boxes on Sigil's server (tracker.sigilapp.net/box/<token>).
//
// Sigil still does the tracking here; this sends each box's look and data
// ({ style, state }, the same JSON the local overlay serves) to the built-in
// server, which shows the latest copy at its own address. So the box link works
// in OBS on any PC and over HTTPS, as long as Sigil is open.
//
// The server says in /health whether it hosts boxes ("boxes": { "url" }), and
// the address to show. Until it does (or without a built-in server), links stay
// the local http://127.0.0.1:<port>/box/<token>.
//
// Each install has a random box key (sigil-box-key.txt); the first push claims
// a token with it, so nobody else can overwrite this streamer's box.
use crate::riot::{ServerOpts, APP_TAG};
use crate::tracker;
use crate::AppState;
use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Sends an unchanged box again this often, so the server knows it's alive.
const HEARTBEAT: Duration = Duration::from_secs(120);
/// How often to ask the server whether it hosts boxes, while it doesn't.
const RECHECK: Duration = Duration::from_secs(300);

pub struct BoxRelay {
    key: String,
    /// The public address for box links, once the server said it hosts them.
    base: Mutex<Option<String>>,
    checked: Mutex<Option<Instant>>,
    sent: Mutex<HashMap<String, (String, Instant)>>,
}

impl BoxRelay {
    pub fn new(dir: &Path) -> Self {
        let file = dir.join("sigil-box-key.txt");
        let key = std::fs::read_to_string(&file).ok().map(|s| s.trim().to_string()).filter(|k| k.len() >= 32).unwrap_or_else(|| {
            let k = format!("{}{}", tracker::new_token(), tracker::new_token());
            let _ = std::fs::create_dir_all(dir);
            let _ = std::fs::write(&file, &k);
            k
        });
        BoxRelay { key, base: Mutex::new(None), checked: Mutex::new(None), sent: Mutex::new(HashMap::new()) }
    }

    /// The public link for a box, if the server hosts boxes.
    pub fn link(&self, token: &str) -> Option<String> {
        self.base.lock().unwrap().as_ref().map(|b| format!("{b}/box/{token}"))
    }

    /// One round: find out whether the server hosts boxes, then send the boxes that changed.
    pub async fn tick(&self, st: &Arc<AppState>) {
        let Some(server) = st.store.lock().unwrap().builtin_server() else { return };
        if self.base.lock().unwrap().is_none() {
            let due = self.checked.lock().unwrap().is_none_or(|t| t.elapsed() >= RECHECK);
            if !due { return; }
            *self.checked.lock().unwrap() = Some(Instant::now());
            let base = hosted_base(&st.http, &server).await;
            *self.base.lock().unwrap() = base;
            if self.base.lock().unwrap().is_none() { return; }
            self.sent.lock().unwrap().clear();
        }
        let tokens: Vec<String> = st.store.lock().unwrap().accounts().iter()
            .filter_map(|a| a.pointer("/tracker/token").and_then(Value::as_str).filter(|t| tracker::valid_token(t)).map(str::to_string))
            .collect();
        for token in tokens {
            let Some(data) = tracker::overlay(st, &token) else { continue };
            let body = data.to_string();
            let fresh = self.sent.lock().unwrap().get(&token).is_some_and(|(b, at)| *b == body && at.elapsed() < HEARTBEAT);
            if fresh { continue; }
            match self.push(&st.http, &server, &token, &body).await {
                Some(200) => { self.sent.lock().unwrap().insert(token, (body, Instant::now())); }
                // The server stopped hosting boxes: back to local links, ask again later.
                Some(404) => { *self.base.lock().unwrap() = None; return; }
                _ => {}
            }
        }
    }

    async fn push(&self, http: &reqwest::Client, server: &ServerOpts, token: &str, body: &str) -> Option<u16> {
        let res = http.post(format!("{}/box-push/{token}", server.url))
            .header("Authorization", format!("Bearer {}", server.code))
            .header("X-Sigil-App", APP_TAG)
            .header("X-Sigil-Box-Key", &self.key)
            .header("Content-Type", "application/json")
            .body(body.to_string())
            .timeout(Duration::from_secs(15))
            .send().await.ok()?;
        Some(res.status().as_u16())
    }
}

/// The box address from the server's /health, when it hosts boxes.
async fn hosted_base(http: &reqwest::Client, server: &ServerOpts) -> Option<String> {
    let v: Value = http.get(format!("{}/health", server.url)).timeout(Duration::from_secs(15)).send().await.ok()?.json().await.ok()?;
    base_from_health(&v, &server.url)
}

fn base_from_health(v: &Value, server_url: &str) -> Option<String> {
    let boxes = v.get("boxes")?.as_object()?;
    let url = boxes.get("url").and_then(Value::as_str).filter(|u| u.starts_with("https://") || u.starts_with("http://")).unwrap_or(server_url);
    Some(url.trim_end_matches('/').to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn box_address_comes_from_health() {
        let s = "https://api.example";
        assert_eq!(base_from_health(&json!({ "ok": true }), s), None);
        assert_eq!(base_from_health(&json!({ "boxes": { "url": null } }), s), Some("https://api.example".into()));
        assert_eq!(base_from_health(&json!({ "boxes": { "url": "https://tracker.example/" } }), s), Some("https://tracker.example".into()));
        assert_eq!(base_from_health(&json!({ "boxes": { "url": "javascript:x" } }), s), Some("https://api.example".into()));
    }

    #[test]
    fn keeps_its_box_key() {
        let dir = std::env::temp_dir().join(format!("sigil-relay-{}", tracker::new_token()));
        let a = BoxRelay::new(&dir);
        assert_eq!(a.key.len(), 32);
        assert_eq!(BoxRelay::new(&dir).key, a.key);
        assert_eq!(a.link("AbCdEfGh12345678"), None);
        *a.base.lock().unwrap() = Some("https://tracker.example".into());
        assert_eq!(a.link("AbCdEfGh12345678").as_deref(), Some("https://tracker.example/box/AbCdEfGh12345678"));
        let _ = std::fs::remove_dir_all(dir);
    }
}
