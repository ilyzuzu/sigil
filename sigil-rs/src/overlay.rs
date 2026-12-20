// Serves the stream tracker's overlay to OBS on this PC only (same routes as
// the Electron build's overlay-server.js):
//   http://127.0.0.1:<port>/box/<token>   the overlay page (an OBS Browser source)
//   /api/overlay/<token>                  its look and data, read every few seconds
//   /assets/emblem-<tier>.webp, /assets/wings-<tier>.webp   rank artwork
// Nothing else is served, and only to this computer. The page and artwork are
// built into the exe, so the release zip stays two files.
use crate::tracker;
use crate::AppState;
use serde_json::{json, Value};
use std::borrow::Cow;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::async_runtime::JoinHandle;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const HTML: &[u8] = include_bytes!("../overlay/overlay.html");

macro_rules! artwork {
    ($($tier:literal),*) => {
        &[$(
            (concat!("emblem-", $tier, ".webp"), include_bytes!(concat!("../overlay/assets/emblem-", $tier, ".webp")) as &[u8]),
            (concat!("wings-", $tier, ".webp"), include_bytes!(concat!("../overlay/assets/wings-", $tier, ".webp")) as &[u8]),
        )*]
    };
}
static ASSETS: &[(&str, &[u8])] = artwork!("iron", "bronze", "silver", "gold", "platinum", "emerald", "diamond", "master", "grandmaster", "challenger");

pub struct Reply {
    pub status: u16,
    pub content_type: &'static str,
    pub body: Cow<'static, [u8]>,
    pub cache: Option<&'static str>,
}

fn text(status: u16, body: &'static str) -> Reply {
    Reply { status, content_type: "text/plain", body: Cow::Borrowed(body.as_bytes()), cache: None }
}

/// The answer to one request. overlay(token) gives { style, state } for a known link.
pub fn route(method: &str, target: &str, host: &str, port: u16, overlay: impl Fn(&str) -> Option<Value>) -> Reply {
    let host = host.trim().to_ascii_lowercase();
    // Only addresses that mean this computer (stops other web pages reaching it through DNS tricks).
    if host != format!("127.0.0.1:{port}") && host != format!("localhost:{port}") { return text(403, "Forbidden"); }
    if method != "GET" && method != "HEAD" { return text(405, "Method not allowed"); }
    let mut path = target;
    if let Some(rest) = path.strip_prefix("http://") { path = rest.find('/').map(|i| &rest[i..]).unwrap_or("/"); }
    if !path.starts_with('/') { return text(400, "Bad request"); }
    let path = path.split(['?', '#']).next().unwrap_or("");

    if let Some(t) = path.strip_prefix("/box/") {
        let t = t.strip_suffix('/').unwrap_or(t);
        if tracker::valid_token(t) {
            return Reply { status: 200, content_type: "text/html; charset=utf-8", body: Cow::Borrowed(HTML), cache: Some("no-store") };
        }
    }
    if let Some(t) = path.strip_prefix("/api/overlay/") {
        if !t.contains('/') {
            let data = if tracker::valid_token(t) { overlay(t) } else { None };
            return match data {
                Some(d) => Reply { status: 200, content_type: "application/json; charset=utf-8", body: Cow::Owned(d.to_string().into_bytes()), cache: Some("no-store") },
                None => Reply { status: 404, content_type: "application/json", body: Cow::Borrowed(br#"{"error":"This link isn't active"}"#), cache: Some("no-store") },
            };
        }
    }
    if let Some(name) = path.strip_prefix("/assets/") {
        if let Some((_, bytes)) = ASSETS.iter().find(|(n, _)| *n == name) {
            return Reply { status: 200, content_type: "image/webp", body: Cow::Borrowed(bytes), cache: Some("max-age=86400") };
        }
    }
    text(404, "Not found")
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        431 => "Request Header Fields Too Large",
        _ => "Error",
    }
}

#[derive(Default)]
struct Inner {
    port: Option<u16>,
    error: Option<String>,
    task: Option<JoinHandle<()>>,
}

#[derive(Default)]
pub struct OverlayServer {
    inner: Mutex<Inner>,
}

impl OverlayServer {
    pub fn status(&self) -> Value {
        let i = self.inner.lock().unwrap();
        json!({ "port": i.port, "running": i.task.is_some(), "error": i.error })
    }

    pub fn link(&self, token: &str) -> String {
        let port = self.inner.lock().unwrap().port.unwrap_or(tracker::DEFAULT_PORT);
        format!("http://127.0.0.1:{port}/box/{token}")
    }

    /// Starts (or moves) the server. Errors end up in status().
    pub fn start(&self, st: &Arc<AppState>, port: u16) -> Value {
        {
            let mut i = self.inner.lock().unwrap();
            if i.task.is_some() && i.port == Some(port) { drop(i); return self.status(); }
            if let Some(t) = i.task.take() { t.abort(); }
            i.port = Some(port);
            i.error = None;
            match std::net::TcpListener::bind(("127.0.0.1", port)).and_then(|l| l.set_nonblocking(true).map(|_| l)) {
                Ok(listener) => {
                    let st = st.clone();
                    i.task = Some(tauri::async_runtime::spawn(async move { serve(st, listener, port).await }));
                }
                Err(e) => {
                    i.error = Some(if e.kind() == std::io::ErrorKind::AddrInUse {
                        format!("Port {port} is already used by another program (is a second Sigil open?). Close it, then restart Sigil.")
                    } else {
                        format!("The overlay server couldn't start: {e}")
                    });
                }
            }
        }
        self.status()
    }
}

async fn serve(st: Arc<AppState>, listener: std::net::TcpListener, port: u16) {
    let listener = match tokio::net::TcpListener::from_std(listener) {
        Ok(l) => l,
        Err(e) => {
            let mut i = st.overlay.inner.lock().unwrap();
            i.error = Some(format!("The overlay server couldn't start: {e}"));
            i.task = None;
            return;
        }
    };
    loop {
        let Ok((sock, _)) = listener.accept().await else {
            tokio::time::sleep(Duration::from_millis(200)).await;
            continue;
        };
        let st = st.clone();
        tauri::async_runtime::spawn(async move {
            let _ = tokio::time::timeout(Duration::from_secs(15), handle(&st, sock, port)).await;
        });
    }
}

async fn handle(st: &AppState, mut sock: tokio::net::TcpStream, port: u16) -> std::io::Result<()> {
    let mut buf: Vec<u8> = Vec::with_capacity(1024);
    let mut chunk = [0u8; 2048];
    let head_end = loop {
        let n = sock.read(&mut chunk).await?;
        if n == 0 { return Ok(()); }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") { break i; }
        if buf.len() > 16 * 1024 { return respond(&mut sock, "GET", text(431, "Request header fields too large")).await; }
    };
    let head = String::from_utf8_lossy(&buf[..head_end]);
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or("").split(' ');
    let method = first.next().unwrap_or("").to_string();
    let target = first.next().unwrap_or("").to_string();
    let host = lines
        .filter_map(|l| l.split_once(':'))
        .find(|(k, _)| k.trim().eq_ignore_ascii_case("host"))
        .map(|(_, v)| v.trim().to_string())
        .unwrap_or_default();
    let reply = route(&method, &target, &host, port, |t| tracker::overlay(st, t));
    respond(&mut sock, &method, reply).await
}

async fn respond(sock: &mut tokio::net::TcpStream, method: &str, r: Reply) -> std::io::Result<()> {
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n",
        r.status, reason(r.status), r.content_type, r.body.len()
    );
    if let Some(c) = r.cache { head.push_str(&format!("Cache-Control: {c}\r\n")); }
    head.push_str("\r\n");
    sock.write_all(head.as_bytes()).await?;
    if method != "HEAD" { sock.write_all(&r.body).await?; }
    sock.flush().await?;
    sock.shutdown().await
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "AbCdEfGh12345678";

    fn ask(method: &str, target: &str, host: &str) -> Reply {
        route(method, target, host, 7980, |t| (t == TOKEN).then(|| json!({ "style": {}, "state": { "status": "ok" } })))
    }

    #[test]
    fn only_this_pc_only_known_links_and_the_rank_artwork() {
        assert_eq!(ask("GET", &format!("/box/{TOKEN}"), "evil.example:7980").status, 403);
        assert_eq!(ask("GET", &format!("/box/{TOKEN}"), "127.0.0.1:7981").status, 403);
        assert_eq!(ask("POST", &format!("/box/{TOKEN}"), "127.0.0.1:7980").status, 405);
        let page = ask("GET", &format!("/box/{TOKEN}?x=1"), "127.0.0.1:7980");
        assert_eq!((page.status, page.content_type, page.cache), (200, "text/html; charset=utf-8", Some("no-store")));
        assert!(String::from_utf8_lossy(&page.body).contains("<html"));
        assert_eq!(ask("GET", &format!("/box/{TOKEN}/"), "LOCALHOST:7980").status, 200);
        assert_eq!(ask("GET", "/box/short", "127.0.0.1:7980").status, 404);
        let api = ask("GET", &format!("/api/overlay/{TOKEN}"), "127.0.0.1:7980");
        assert_eq!(api.status, 200);
        assert_eq!(serde_json::from_slice::<Value>(&api.body).unwrap()["state"]["status"], "ok");
        let gone = ask("GET", "/api/overlay/ZZZZZZZZZZZZZZZZ", "127.0.0.1:7980");
        assert_eq!(gone.status, 404);
        assert_eq!(serde_json::from_slice::<Value>(&gone.body).unwrap()["error"], "This link isn't active");
        let art = ask("GET", "/assets/wings-challenger.webp", "127.0.0.1:7980");
        assert_eq!((art.status, art.content_type), (200, "image/webp"));
        assert_eq!(&art.body[..4], b"RIFF");
        assert_eq!(ask("GET", "/assets/../overlay.html", "127.0.0.1:7980").status, 404);
        assert_eq!(ask("GET", "/assets/emblem-unranked.webp", "127.0.0.1:7980").status, 404);
        assert_eq!(ask("GET", "/", "127.0.0.1:7980").status, 404);
        assert_eq!(ASSETS.len(), 20);
    }
}
