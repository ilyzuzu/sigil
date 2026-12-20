// Local storage for accounts and settings (same accounts.json layout as the
// Electron build). Secrets are encrypted with the OS (see crypto.rs).
use crate::appearance;
use crate::crypto;
use crate::riot::{ClientOptions, ServerOpts};
use crate::util::{get_str, js_number, js_string, write_atomic, AppError, Res};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

/// Ranked queues a card can show (Settings → Ranked queues on cards), in display order.
const RANKED_QUEUE_KEYS: [&str; 3] = ["RANKED_SOLO_5x5", "RANKED_FLEX_SR", "RANKED_5S"];

pub struct Store {
    pub builtin_key: String,
    /// Built-in key server ("server <url> <code>" as the built-in value).
    builtin_server: Option<ServerOpts>,
    file: PathBuf,
    match_file: PathBuf,
    pub bg_dir: PathBuf,
    pub data: Value,
    pub match_cache: Map<String, Value>,
}

fn default_data() -> Value {
    json!({
        "version": 1,
        "settings": { "matchCount": 10, "defaultRegion": "euw1", "apiMode": "builtin", "serverUrl": "", "emblemStyle": "new", "showApexCutoff": false, "shownQueues": ["RANKED_SOLO_5x5", "RANKED_FLEX_SR"] },
        "apiKey": null, "serverCode": null, "accounts": []
    })
}

impl Store {
    pub fn new(dir: &Path, builtin_key: String) -> Self {
        let _ = std::fs::create_dir_all(dir);
        let file = dir.join("accounts.json");
        let match_file = dir.join("match-cache.json");
        let mut data = default_data();
        if let Some(saved) = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) {
            if let Some(obj) = saved.as_object() {
                for (k, v) in obj {
                    if k == "settings" {
                        if let Some(s) = v.as_object() {
                            for (sk, sv) in s { data["settings"][sk] = sv.clone(); }
                        }
                    } else {
                        data[k] = v.clone();
                    }
                }
            }
        }
        let match_cache = std::fs::read(&match_file)
            .ok()
            .and_then(|b| serde_json::from_slice::<Map<String, Value>>(&b).ok())
            .unwrap_or_default();
        // The built-in value is either a Riot key, or "server <url> <code>" for a
        // built-in key server (then the Riot key stays on that server).
        let builtin = builtin_key.trim();
        let parts: Vec<&str> = builtin.split_whitespace().collect();
        let builtin_server = match parts.as_slice() {
            ["server", url, code] => normalize_server_url(url).ok().filter(|u| !u.is_empty())
                .map(|url| ServerOpts { url, code: code.to_string() }),
            _ => None,
        };
        let builtin_key = if parts.first() == Some(&"server") { String::new() } else { builtin.to_string() };
        Self { builtin_key, builtin_server, file, match_file, bg_dir: dir.join("backgrounds"), data, match_cache }
    }

    pub fn encryption_status() -> Value {
        json!({ "available": crypto::available(), "backend": crypto::backend() })
    }

    fn encrypt(plain: &str) -> Res<String> { crypto::encrypt(plain).map_err(AppError::new) }
    fn decrypt(v: &Value) -> Res<String> { crypto::decrypt(v.as_str().unwrap_or("")).map_err(AppError::new) }

    pub fn save(&self) -> Res<()> {
        write_atomic(&self.file, serde_json::to_string_pretty(&self.data)?.as_bytes())?;
        Ok(())
    }

    pub fn save_match_cache(&mut self) {
        let len = self.match_cache.len();
        if len > 2000 {
            let drop: Vec<String> = self.match_cache.keys().take(len - 2000).cloned().collect();
            for k in drop { self.match_cache.shift_remove(&k); }
        }
        if let Ok(s) = serde_json::to_string(&self.match_cache) {
            let _ = std::fs::write(&self.match_file, s);
        }
    }

    // ---- appearance ----
    pub fn get_appearance(&self) -> Value { appearance::sanitize(self.data.get("appearance").unwrap_or(&json!({}))) }

    pub fn update_appearance(&mut self, patch: &Value) -> Res<Value> {
        let mut merged = self.get_appearance();
        if let Some(p) = patch.as_object() {
            for (k, v) in p {
                if (k == "colors" || k == "background") && v.is_object() {
                    for (ik, iv) in v.as_object().unwrap() { merged[k][ik] = iv.clone(); }
                } else if k != "colors" && k != "background" {
                    merged[k] = v.clone();
                }
            }
        }
        self.data["appearance"] = appearance::sanitize(&merged);
        self.save()?;
        Ok(self.data["appearance"].clone())
    }

    pub fn reset_appearance(&mut self) -> Res<Value> {
        let file = self.get_appearance()["background"]["file"].clone();
        self.data["appearance"] = appearance::sanitize(&json!({ "background": { "file": file } }));
        self.save()?;
        Ok(self.data["appearance"].clone())
    }

    pub fn export_theme(&self) -> Value {
        let mut t = self.get_appearance();
        if let Some(bg) = t["background"].as_object_mut() { bg.remove("file"); }
        t
    }

    pub fn import_theme(&mut self, mut theme: Value) -> Res<Value> {
        if !theme.is_object() { return Err("Not a theme file".into()); }
        if let Some(bg) = theme.get_mut("background").and_then(Value::as_object_mut) { bg.remove("file"); }
        self.update_appearance(&theme)
    }

    pub fn set_background_from(&mut self, src: &Path) -> Res<Value> {
        let ext = src.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
        let is_video = appearance::VIDEO_EXTS.contains(&ext.as_str());
        if !is_video && !["png", "jpg", "jpeg", "gif", "webp"].contains(&ext.as_str()) {
            return Err("Use a PNG, JPG, GIF, WEBP image or an MP4/WEBM video".into());
        }
        let max_mb = if is_video { appearance::MAX_BG_VIDEO_MB } else { appearance::MAX_BG_IMAGE_MB };
        if std::fs::metadata(src)?.len() > max_mb * 1024 * 1024 {
            return Err(format!("{} is larger than {max_mb} MB", if is_video { "Video" } else { "Image" }).into());
        }
        std::fs::create_dir_all(&self.bg_dir)?;
        let name = format!("{}.{ext}", uuid::Uuid::new_v4());
        std::fs::copy(src, self.bg_dir.join(&name))?;
        self.remove_background_file();
        self.update_appearance(&json!({ "background": { "file": name } }))
    }

    fn remove_background_file(&self) {
        if let Some(old) = self.get_appearance()["background"]["file"].as_str() {
            let _ = std::fs::remove_file(self.bg_dir.join(old));
        }
    }

    pub fn clear_background(&mut self) -> Res<Value> {
        self.remove_background_file();
        self.update_appearance(&json!({ "background": { "file": null } }))
    }

    pub fn background_path(&self, name: &str) -> Option<PathBuf> {
        if !appearance::bg_file_re().is_match(name) { return None; }
        let p = self.bg_dir.join(name);
        p.exists().then_some(p)
    }

    // ---- settings / api key ----
    fn connection(&self) -> (&'static str, bool) {
        let s = &self.data["settings"];
        if !self.builtin_key.is_empty() || self.builtin_server.is_some() { return ("builtin", true); }
        if get_str(s, "apiMode") == "server" && !get_str(s, "serverUrl").is_empty() {
            return ("server", truthy(&self.data["serverCode"]));
        }
        ("key", truthy(&self.data["apiKey"]))
    }

    pub fn get_settings(&self) -> Value {
        let (mode, ready) = self.connection();
        let mut s = self.data["settings"].clone();
        s["hasApiKey"] = json!(ready);
        s["connectionMode"] = json!(mode);
        s["hasSavedKey"] = json!(truthy(&self.data["apiKey"]));
        s["hasServerCode"] = json!(truthy(&self.data["serverCode"]));
        s["hasBuiltinKey"] = json!(!self.builtin_key.is_empty() || self.builtin_server.is_some());
        s["encryption"] = Self::encryption_status();
        s
    }

    pub fn update_settings(&mut self, patch: &Value) -> Res<Value> {
        let st = |k: &str| patch.get(k).and_then(Value::as_str);
        if let Some(b) = patch.get("showApexCutoff").and_then(Value::as_bool) { self.data["settings"]["showApexCutoff"] = json!(b); }
        if let Some(list) = patch.get("shownQueues").and_then(Value::as_array) {
            let picked: Vec<&str> = RANKED_QUEUE_KEYS.iter().copied().filter(|k| list.iter().any(|v| v.as_str() == Some(*k))).collect();
            self.data["settings"]["shownQueues"] = json!(picked);
        }
        if let Some(e) = st("emblemStyle").filter(|e| ["new", "old", "legacy"].contains(e)) { self.data["settings"]["emblemStyle"] = json!(e); }
        if let Some(mc) = patch.get("matchCount") {
            let n = js_number(Some(mc)).unwrap_or(0.0).clamp(0.0, 20.0);
            self.data["settings"]["matchCount"] = if n.fract() == 0.0 { json!(n as i64) } else { json!(n) };
        }
        if let Some(r) = st("defaultRegion").filter(|r| !r.is_empty()) { self.data["settings"]["defaultRegion"] = json!(r); }
        if let Some(m) = st("apiMode").filter(|m| ["builtin", "server", "key"].contains(m)) { self.data["settings"]["apiMode"] = json!(m); }
        if let Some(u) = patch.get("serverUrl") { self.data["settings"]["serverUrl"] = json!(normalize_server_url(&js_string(u))?); }
        self.save()?;
        Ok(self.get_settings())
    }

    /// The app version the user chose to skip in the update prompt.
    pub fn skipped_version(&self) -> Option<String> {
        self.data.get("skippedVersion").and_then(Value::as_str).map(str::to_string)
    }

    pub fn set_skipped_version(&mut self, version: Option<String>) -> Res<()> {
        self.data["skippedVersion"] = json!(version);
        self.save()
    }

    pub fn set_api_key(&mut self, key: &Value) -> Res<()> {
        let k = key.as_str().unwrap_or("").trim().to_string();
        self.data["apiKey"] = if k.is_empty() { Value::Null } else { json!(Self::encrypt(&k)?) };
        self.save()
    }

    pub fn set_server_code(&mut self, code: &Value) -> Res<()> {
        let c = code.as_str().unwrap_or("").trim().to_string();
        self.data["serverCode"] = if c.is_empty() { Value::Null } else { json!(Self::encrypt(&c)?) };
        self.save()
    }

    pub fn client_options(&self) -> Res<ClientOptions> {
        Ok(match self.connection().0 {
            "builtin" => match &self.builtin_server {
                Some(srv) => ClientOptions { api_key: None, server: Some(srv.clone()) },
                None => ClientOptions { api_key: Some(self.builtin_key.clone()), server: None },
            },
            "server" => ClientOptions {
                api_key: None,
                server: Some(ServerOpts { url: get_str(&self.data["settings"], "serverUrl").to_string(), code: Self::decrypt(&self.data["serverCode"])? }),
            },
            _ => ClientOptions { api_key: Some(Self::decrypt(&self.data["apiKey"])?), server: None },
        })
    }

    /// Address of the built-in key server, if this build has one (it also hosts updates).
    pub fn builtin_server_url(&self) -> Option<String> {
        self.builtin_server.as_ref().map(|s| s.url.clone())
    }

    /// The built-in key server: the one that signs Verify stamps for the tracker.
    pub fn builtin_server(&self) -> Option<ServerOpts> {
        self.builtin_server.clone()
    }

    pub fn server_options(&self) -> Option<ServerOpts> {
        self.client_options().ok().and_then(|o| o.server)
    }

    // ---- accounts ----
    fn public_account(a: &Value) -> Value {
        let mut p = a.clone();
        let has = p.as_object_mut().and_then(|o| o.remove("password")).map(|v| truthy(&v)).unwrap_or(false);
        p["hasPassword"] = json!(has);
        p
    }

    pub(crate) fn accounts(&self) -> &Vec<Value> {
        static EMPTY: Vec<Value> = Vec::new();
        self.data["accounts"].as_array().unwrap_or(&EMPTY)
    }

    /// Saves an account's stream tracker setup (on, link token, queue, style, verified account).
    pub fn set_tracker(&mut self, id: &str, config: Value) -> Res<()> {
        let idx = self.index(id)?;
        self.accounts_mut()[idx]["tracker"] = config;
        self.save()
    }

    fn accounts_mut(&mut self) -> &mut Vec<Value> {
        if !self.data["accounts"].is_array() { self.data["accounts"] = json!([]); }
        self.data["accounts"].as_array_mut().unwrap()
    }

    pub fn list_accounts(&self) -> Value { Value::Array(self.accounts().iter().map(Self::public_account).collect()) }

    pub fn find(&self, id: &str) -> Res<&Value> {
        self.accounts().iter().find(|a| get_str(a, "id") == id).ok_or_else(|| "Account not found".into())
    }

    fn index(&self, id: &str) -> Res<usize> {
        self.accounts().iter().position(|a| get_str(a, "id") == id).ok_or_else(|| "Account not found".into())
    }

    pub fn upsert_account(&mut self, input: &Value) -> Res<Value> {
        let password = input.get("password").and_then(Value::as_str).filter(|p| !p.is_empty()).map(Self::encrypt).transpose()?;
        let idx = match input.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            Some(id) => self.index(id)?,
            None => {
                let a = json!({ "id": uuid::Uuid::new_v4().to_string(), "createdAt": crate::util::now_ms(), "profile": null });
                self.accounts_mut().push(a);
                self.accounts().len() - 1
            }
        };
        let a = &mut self.accounts_mut()[idx];
        let null = Value::Null;
        let changed = ["gameName", "tagLine", "platform"].iter().any(|k| a.get(*k).unwrap_or(&null) != input.get(*k).unwrap_or(&null));
        for f in ["label", "username", "gameName", "tagLine", "platform", "notes"] {
            if let Some(v) = input.get(f) { a[f] = json!(js_string(v).trim()); }
        }
        let tag = get_str(a, "tagLine").trim_start_matches('#').to_string();
        a["tagLine"] = json!(tag);
        if changed { a["puuid"] = Value::Null; a["profile"] = Value::Null; }
        if let Some(p) = password { a["password"] = json!(p); }
        let out = Self::public_account(a);
        self.save()?;
        Ok(out)
    }

    pub fn delete_account(&mut self, id: &str) -> Res<()> {
        self.accounts_mut().retain(|a| get_str(a, "id") != id);
        self.save()
    }

    pub fn reorder(&mut self, ids: &Value) -> Res<()> {
        let ids: Vec<String> = ids.as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect()).unwrap_or_default();
        let mut all = std::mem::take(self.accounts_mut());
        let mut ordered = Vec::with_capacity(all.len());
        for id in &ids {
            if let Some(i) = all.iter().position(|a| get_str(a, "id") == id) { ordered.push(all.remove(i)); }
        }
        ordered.extend(all);
        *self.accounts_mut() = ordered;
        self.save()
    }

    pub fn get_password(&self, id: &str) -> Res<String> { Self::decrypt(self.find(id)?.get("password").unwrap_or(&Value::Null)) }

    pub fn set_profile(&mut self, id: &str, profile: Value) -> Res<Value> {
        let idx = self.index(id)?;
        let a = &mut self.accounts_mut()[idx];
        a["puuid"] = profile["puuid"].clone();
        a["profile"] = profile;
        let out = Self::public_account(a);
        self.save()?;
        Ok(out)
    }
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::String(s) => !s.is_empty(),
        Value::Number(n) => n.as_f64().map(|f| f != 0.0).unwrap_or(false),
        _ => true,
    }
}

pub fn normalize_server_url(u: &str) -> Res<String> {
    let mut u = u.trim().trim_end_matches('/').to_string();
    if u.is_empty() { return Ok(u); }
    let scheme = regex::Regex::new(r"(?i)^[a-z][a-z0-9+.-]*://").unwrap();
    let http = regex::Regex::new(r"(?i)^https?://").unwrap();
    if scheme.is_match(&u) && !http.is_match(&u) { return Err("Server address must start with http:// or https://".into()); }
    if !http.is_match(&u) { u = format!("http://{u}"); }
    let parsed = reqwest::Url::parse(&u).map_err(|_| AppError::new("Server address is not a valid URL"))?;
    if !["http", "https"].contains(&parsed.scheme()) { return Err("Server address must start with http:// or https://".into()); }
    let origin = parsed.origin().ascii_serialization();
    Ok(format!("{origin}{}", parsed.path().trim_end_matches('/')))
}
