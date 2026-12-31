// Sigil account: signing in to Sigil (with Discord only) and how
// many League account slots that account has. Only builds with a built-in key
// server have this, and only when that server offers accounts (key server
// 1.5.0 and newer): it keeps the accounts and knows each one's slots.
//
// The session token is encrypted with the OS (crypto.rs) in sigil-account.json,
// together with the last answer from the server, so Sigil still opens (with the
// same slots) when the server can't be reached for a moment.
use crate::crypto;
use crate::riot::{ServerOpts, APP_TAG};
use crate::util::{get_str, write_atomic, AppError, Res};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// The session for the built-in server (its address, the token), sent with every
/// Riot call to that server so it can tell a signed-in Sigil from one that isn't.
static SESSION: Mutex<Option<(String, String)>> = Mutex::new(None);

/// The X-Sigil-Session value for calls to `server_url`, if signed in to it.
pub fn session_for(server_url: &str) -> Option<String> {
    SESSION.lock().unwrap().as_ref().filter(|(url, _)| url == server_url).map(|(_, t)| t.clone())
}

const DISCORD_WAIT: Duration = Duration::from_secs(180);

pub struct SigilAccount {
    file: PathBuf,
    state: Mutex<Saved>,
}

#[derive(Default, Clone)]
struct Saved {
    token: Option<String>,
    /// The server's last answer to /auth/me (user, slots, billing).
    profile: Option<Value>,
    /// Whether the built-in server offered accounts the last time it was asked.
    enabled: bool,
    /// "Stay signed in" was off at sign-in: the session is kept in memory only,
    /// so the next start asks to sign in again.
    forget: bool,
}

impl SigilAccount {
    pub fn new(dir: &Path, server: Option<&ServerOpts>) -> Self {
        let file = dir.join("sigil-account.json");
        // Until the server has answered once, a build with a built-in server
        // asks to sign in (so a first start offline can't skip it); a server
        // without accounts turns this off on its first answer.
        let mut saved = Saved { enabled: server.is_some(), ..Saved::default() };
        if let Some(v) = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) {
            saved.token = v.get("token").and_then(Value::as_str).and_then(|t| crypto::decrypt(t).ok()).filter(|t| !t.is_empty());
            saved.profile = v.get("profile").filter(|p| p.is_object()).cloned();
            saved.enabled = v.get("enabled").and_then(Value::as_bool).unwrap_or(saved.enabled);
        }
        if let (Some(s), Some(t)) = (server, &saved.token) { *SESSION.lock().unwrap() = Some((s.url.clone(), t.clone())); }
        Self { file, state: Mutex::new(saved) }
    }

    fn save(&self, s: &Saved) {
        let token = if s.forget { None } else { s.token.as_deref().and_then(|t| crypto::encrypt(t).ok()) };
        let v = json!({ "token": token, "profile": s.profile, "enabled": s.enabled });
        let _ = write_atomic(&self.file, serde_json::to_string_pretty(&v).unwrap_or_default().as_bytes());
    }

    fn set(&self, server: &ServerOpts, f: impl FnOnce(&mut Saved)) {
        let mut s = self.state.lock().unwrap();
        f(&mut s);
        *SESSION.lock().unwrap() = s.token.clone().map(|t| (server.url.clone(), t));
        self.save(&s);
    }

    /// How many League accounts may be saved, or None when there's no limit
    /// (no built-in server, or it doesn't offer accounts).
    pub fn slot_limit(&self) -> Option<usize> {
        let s = self.state.lock().unwrap();
        if !s.enabled { return None; }
        if s.token.is_none() { return Some(0); }
        Some(s.profile.as_ref().and_then(|p| p["slots"]["total"].as_u64()).unwrap_or(0) as usize)
    }

    /// Signed out by the server (its session ended): forget the token.
    pub fn signed_out(&self, server: &ServerOpts) {
        self.set(server, |s| { s.token = None; s.profile = None; });
    }

    fn view(&self, config: Option<&Value>, offline: Option<String>, used: usize) -> Value {
        let s = self.state.lock().unwrap();
        json!({
            "enabled": s.enabled,
            "signedIn": s.token.is_some(),
            "profile": s.profile,
            "config": config,
            "offline": offline,
            "used": used,
        })
    }

    /// Sign-in state for the page: whether a Sigil account is needed, who is
    /// signed in, the slots, and what the server offers (Discord, slot packs).
    pub async fn status(&self, http: &reqwest::Client, server: Option<&ServerOpts>, used: usize, refresh: bool) -> Value {
        let Some(server) = server else { return json!({ "enabled": false }) };
        let config = match request(http, server, None, reqwest::Method::GET, "/auth/config", None).await {
            Ok(c) => c,
            // An older server without accounts: Sigil works as before.
            Err(e) if e.status == Some(404) => {
                self.set(server, |s| s.enabled = false);
                return json!({ "enabled": false });
            }
            // Can't reach it: go by what we knew last time.
            Err(e) => return self.view(None, Some(e.msg), used),
        };
        self.set(server, |s| s.enabled = config["accounts"].as_bool().unwrap_or(false));
        let token = self.state.lock().unwrap().token.clone();
        if let Some(token) = token {
            let path = if refresh { "/auth/me?refresh=1" } else { "/auth/me" };
            match request(http, server, Some(&token), reqwest::Method::GET, path, None).await {
                Ok(p) => self.set(server, |s| s.profile = Some(p)),
                Err(e) if e.status == Some(401) => self.signed_out(server),
                Err(e) => return self.view(Some(&config), Some(e.msg), used),
            }
        }
        self.view(Some(&config), None, used)
    }

    fn signed_in(&self, server: &ServerOpts, answer: Value, stay: bool) -> Res<()> {
        let token = get_str(&answer, "token").to_string();
        if token.is_empty() { return Err("Sigil’s server didn’t sign you in. Try again.".into()); }
        let mut profile = answer;
        if let Some(o) = profile.as_object_mut() { o.remove("token"); }
        self.set(server, |s| { s.token = Some(token); s.profile = Some(profile); s.enabled = true; s.forget = !stay; });
        Ok(())
    }

    /// Discord: opens Discord's sign-in page in the browser and waits for it to
    /// come back to a small page on this PC (the redirect address the server
    /// names, e.g. http://127.0.0.1:53134/discord), then hands the code to the
    /// server, which swaps it for the Discord profile with its client secret.
    /// With stay false ("Stay signed in" off) the session isn't saved to disk.
    pub async fn with_discord(&self, http: &reqwest::Client, server: &ServerOpts, stay: bool) -> Res<()> {
        let config = request(http, server, None, reqwest::Method::GET, "/auth/config", None).await?;
        let client_id = config["discord"]["clientId"].as_str().unwrap_or("");
        let redirect = config["discord"]["redirectUri"].as_str().unwrap_or("");
        if client_id.is_empty() || redirect.is_empty() { return Err("Sign-in isn’t set up on Sigil’s server yet. Try again later.".into()); }
        let (port, path) = loopback(redirect).ok_or_else(|| AppError::new("Sigil’s server has a Discord address this app can’t use"))?;
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await
            .map_err(|e| AppError::new(format!("Couldn’t open the Discord sign-in (port {port} is busy: {e})")))?;
        let state = uuid::Uuid::new_v4().simple().to_string();
        let url = format!(
            "https://discord.com/oauth2/authorize?response_type=code&scope=identify&prompt=none&client_id={}&redirect_uri={}&state={}",
            enc(client_id), enc(redirect), state
        );
        let _ = open::that_detached(&url);
        let code = tokio::time::timeout(DISCORD_WAIT, wait_for_code(&listener, &path, &state)).await
            .map_err(|_| AppError::new("Discord sign-in timed out. Try again."))??;
        let answer = request(http, server, None, reqwest::Method::POST, "/auth/discord", Some(json!({ "code": code, "redirectUri": redirect }))).await?;
        self.signed_in(server, answer, stay)
    }

    pub async fn sign_out(&self, http: &reqwest::Client, server: &ServerOpts) {
        let token = self.state.lock().unwrap().token.clone();
        if let Some(t) = token { let _ = request(http, server, Some(&t), reqwest::Method::POST, "/auth/logout", None).await; }
        self.signed_out(server);
    }

    /// Opens Stripe's checkout (a slot pack) or subscription settings in the browser.
    pub async fn billing(&self, http: &reqwest::Client, server: &ServerOpts, pack: Option<&str>) -> Res<()> {
        let token = self.state.lock().unwrap().token.clone().ok_or_else(|| AppError::status(401, "Sign in to Sigil first"))?;
        let (path, body) = match pack {
            Some(p) => ("/billing/checkout", Some(json!({ "pack": p }))),
            None => ("/billing/portal", None),
        };
        let answer = match request(http, server, Some(&token), reqwest::Method::POST, path, body).await {
            Err(e) if e.status == Some(401) => { self.signed_out(server); return Err(e); }
            r => r?,
        };
        let url = get_str(&answer, "url");
        if !url.starts_with("https://") { return Err("Sigil’s server sent a payment link that isn’t https".into()); }
        let _ = open::that_detached(url);
        Ok(())
    }
}

fn enc(s: &str) -> String { percent_encoding::utf8_percent_encode(s, percent_encoding::NON_ALPHANUMERIC).to_string() }

/// Port and path of a loopback redirect address (http://127.0.0.1:<port>/<path> or localhost).
fn loopback(uri: &str) -> Option<(u16, String)> {
    let rest = uri.strip_prefix("http://")?;
    let (host_port, path) = rest.split_once('/').map(|(h, p)| (h, format!("/{p}"))).unwrap_or((rest, "/".into()));
    let (host, port) = host_port.rsplit_once(':')?;
    if host != "127.0.0.1" && host != "localhost" { return None; }
    Some((port.parse().ok()?, path))
}

const DISCORD_DONE: &str = "<!doctype html><meta charset=utf-8><title>Sigil</title><body style=\"font-family:system-ui;background:#0b0f17;color:#e8e6e3;display:grid;place-items:center;height:100vh;margin:0\"><div style=text-align:center><h1>Signed in</h1><p>You can close this tab and go back to Sigil.</p></div>";
const DISCORD_FAILED: &str = "<!doctype html><meta charset=utf-8><title>Sigil</title><body style=\"font-family:system-ui;background:#0b0f17;color:#e8e6e3;display:grid;place-items:center;height:100vh;margin:0\"><div style=text-align:center><h1>Not signed in</h1><p>Discord sign-in was cancelled. Go back to Sigil to try again.</p></div>";

/// Waits for the browser to land on the redirect page with our `state`, answers
/// it with a small page and returns Discord's code.
async fn wait_for_code(listener: &tokio::net::TcpListener, path: &str, state: &str) -> Res<String> {
    loop {
        let Ok((mut sock, _)) = listener.accept().await else { continue };
        let mut buf = vec![0u8; 4096];
        let n = match tokio::time::timeout(Duration::from_secs(5), sock.read(&mut buf)).await { Ok(Ok(n)) => n, _ => continue };
        let head = String::from_utf8_lossy(&buf[..n]).to_string();
        let target = head.split_whitespace().nth(1).unwrap_or("");
        let (p, query) = target.split_once('?').unwrap_or((target, ""));
        let params = parse_query(query);
        let get = |k: &str| params.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        if p != path || get("state") != Some(state) {
            let _ = sock.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
            continue;
        }
        let code = get("code").map(str::to_string);
        let page = if code.is_some() { DISCORD_DONE } else { DISCORD_FAILED };
        let reply = format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}", page.len());
        let _ = sock.write_all(reply.as_bytes()).await;
        let _ = sock.shutdown().await;
        return code.ok_or_else(|| AppError::new("Discord sign-in was cancelled"));
    }
}

fn parse_query(q: &str) -> Vec<(String, String)> {
    q.split('&').filter(|p| !p.is_empty()).map(|p| {
        let (k, v) = p.split_once('=').unwrap_or((p, ""));
        let dec = |s: &str| percent_encoding::percent_decode_str(&s.replace('+', " ")).decode_utf8_lossy().to_string();
        (dec(k), dec(v))
    }).collect()
}

/// One call to the built-in server's /auth or /billing routes.
async fn request(http: &reqwest::Client, server: &ServerOpts, token: Option<&str>, method: reqwest::Method, path: &str, body: Option<Value>) -> Res<Value> {
    let mut req = http.request(method, format!("{}{path}", server.url))
        .header("Authorization", format!("Bearer {}", server.code))
        .header("X-Sigil-App", APP_TAG)
        .timeout(Duration::from_secs(20));
    if let Some(t) = token { req = req.header("X-Sigil-Session", t); }
    if let Some(b) = body { req = req.json(&b); }
    let res = req.send().await.map_err(|_| AppError::status(0, "Can’t reach Sigil’s server. Check your internet connection."))?;
    let status = res.status().as_u16();
    let v: Value = res.json().await.unwrap_or(json!({}));
    if (200..300).contains(&status) { return Ok(v); }
    let msg = v.get("error").and_then(Value::as_str).map(String::from).unwrap_or_else(|| format!("Sigil’s server answered HTTP {status}"));
    Err(AppError::status(status, msg))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stay_signed_in_off_keeps_the_session_off_disk() {
        let dir = std::env::temp_dir().join(format!("sigil-acct-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let server = ServerOpts { url: "https://s.example".into(), code: "c".into() };
        let a = SigilAccount::new(&dir, Some(&server));
        a.signed_in(&server, json!({ "token": "secret-token", "user": {} }), false).unwrap();
        assert_eq!(session_for("https://s.example").as_deref(), Some("secret-token"));
        let saved = std::fs::read_to_string(dir.join("sigil-account.json")).unwrap();
        assert!(saved.contains("\"token\": null"), "{saved}");
        assert!(SigilAccount::new(&dir, Some(&server)).state.lock().unwrap().token.is_none());
        a.signed_in(&server, json!({ "token": "secret-token", "user": {} }), true).unwrap();
        assert!(SigilAccount::new(&dir, Some(&server)).state.lock().unwrap().token.is_some() || !crate::crypto::available());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn reads_loopback_redirects() {
        assert_eq!(loopback("http://127.0.0.1:53134/discord"), Some((53134, "/discord".into())));
        assert_eq!(loopback("http://localhost:8080"), Some((8080, "/".into())));
        assert_eq!(loopback("https://127.0.0.1:53134/discord"), None);
        assert_eq!(loopback("http://evil.example:80/x"), None);
        assert_eq!(loopback("http://127.0.0.1/discord"), None);
    }

    #[test]
    fn parses_query() {
        let q = parse_query("code=a%2Fb&state=xyz&empty=");
        assert_eq!(q, vec![("code".into(), "a/b".into()), ("state".into(), "xyz".into()), ("empty".into(), "".into())]);
    }

    #[test]
    fn slot_limit_follows_the_server() {
        let dir = std::env::temp_dir().join(format!("sigil-acc-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = SigilAccount::new(&dir, None);
        assert_eq!(a.slot_limit(), None); // the server doesn't offer accounts
        a.state.lock().unwrap().enabled = true;
        assert_eq!(a.slot_limit(), Some(0)); // signed out: nothing can be added
        {
            let mut s = a.state.lock().unwrap();
            s.token = Some("t".into());
            s.profile = Some(json!({ "slots": { "total": 3 } }));
        }
        assert_eq!(a.slot_limit(), Some(3));
    }

    #[tokio::test]
    async fn catches_the_discord_redirect() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let browser = tokio::spawn(async move {
            for target in ["/favicon.ico", "/discord?code=wrong&state=other", "/discord?code=c0de&state=s1"] {
                let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
                s.write_all(format!("GET {target} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes()).await.unwrap();
                let mut out = String::new();
                let _ = s.read_to_string(&mut out).await;
                if target.contains("c0de") { assert!(out.contains("Signed in")); } else { assert!(out.starts_with("HTTP/1.1 404")); }
            }
        });
        assert_eq!(wait_for_code(&listener, "/discord", "s1").await.unwrap(), "c0de");
        browser.await.unwrap();
    }
}
