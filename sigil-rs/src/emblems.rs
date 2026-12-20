// Official ranked emblems from Riot's developer site. The pack is downloaded
// once and unpacked into the app's data folder.
use crate::util::{now_ms, Res};
use serde_json::{json, Value};
use std::io::Read;
use std::path::PathBuf;
use std::sync::Mutex;

pub const TIERS: &[&str] = &["IRON", "BRONZE", "SILVER", "GOLD", "PLATINUM", "EMERALD", "DIAMOND", "MASTER", "GRANDMASTER", "CHALLENGER"];
const PACK_URLS: &[&str] = &[
    "https://static.developer.riotgames.com/docs/lol/ranked-emblems-latest.zip",
    "https://static.developer.riotgames.com/docs/lol/ranked-emblems.zip",
];
const MANIFEST_FORMAT: i64 = 2;
const MAX_ZIP: u64 = 150 * 1024 * 1024;

pub fn tier_from_name(name: &str) -> Option<&'static str> {
    let base = name.rsplit('/').next().unwrap_or(name).to_lowercase();
    if !base.ends_with(".png") || base.starts_with("._") || name.contains("__MACOSX") { return None; }
    let lower = name.to_lowercase();
    if ["mini", "crest", "wing", "plate", "regalia", "division"].iter().any(|w| lower.contains(w)) { return None; }
    std::iter::once("GRANDMASTER")
        .chain(TIERS.iter().copied().filter(|t| *t != "GRANDMASTER"))
        .find(|t| base.contains(&t.to_lowercase()))
}

pub struct Emblems {
    dir: PathBuf,
    manifest_file: PathBuf,
    state: Mutex<(bool, Option<String>)>, // (downloading, last error)
    lock: tokio::sync::Mutex<()>,
}

impl Emblems {
    pub fn new(data_dir: &std::path::Path) -> Self {
        let dir = data_dir.join("emblems");
        Self { manifest_file: dir.join("manifest.json"), dir, state: Mutex::new((false, None)), lock: Default::default() }
    }

    fn manifest(&self) -> Option<Value> {
        let m: Value = serde_json::from_slice(&std::fs::read(&self.manifest_file).ok()?).ok()?;
        (m["format"].as_i64() == Some(MANIFEST_FORMAT)).then_some(m)
    }

    pub fn status(&self) -> Value {
        let m = self.manifest();
        let (downloading, error) = self.state.lock().unwrap().clone();
        json!({
            "installed": m.is_some(),
            "tiers": m.as_ref().map(|m| m["tiers"].clone()).unwrap_or(json!([])),
            "source": m.as_ref().map(|m| m["source"].clone()).unwrap_or(Value::Null),
            "installedAt": m.as_ref().map(|m| m["installedAt"].clone()).unwrap_or(Value::Null),
            "downloading": downloading,
            "error": error,
        })
    }

    pub fn file(&self, tier: &str) -> Option<PathBuf> {
        let t = tier.to_uppercase();
        if !TIERS.contains(&t.as_str()) { return None; }
        let p = self.dir.join(format!("{}.png", t.to_lowercase()));
        p.exists().then_some(p)
    }

    pub fn install_zip(&self, buf: &[u8], source: &str) -> Res<Value> {
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(buf)).map_err(|_| "Not a zip file")?;
        let mut found: std::collections::HashMap<&str, (usize, String, u64)> = Default::default();
        let score = |name: &str, size: u64| -> f64 {
            let re = regex::Regex::new(r"(?i)(^|/)(rank=|emblem)").unwrap();
            (if re.is_match(name) { 1e12 } else { 0.0 }) + size as f64
        };
        for i in 0..zip.len() {
            let Ok(f) = zip.by_index_raw(i) else { continue };
            let name = f.name().to_string();
            let Some(tier) = tier_from_name(&name) else { continue };
            let size = f.size();
            if found.get(tier).map(|(_, n, s)| score(&name, size) > score(n, *s)).unwrap_or(true) {
                found.insert(tier, (i, name, size));
            }
        }
        if found.len() < 5 { return Err("That zip doesn’t look like the ranked emblem pack".into()); }
        std::fs::create_dir_all(&self.dir)?;
        let mut tiers = Vec::new();
        for (tier, (i, _, size)) in &found {
            if *size > 64 * 1024 * 1024 { return Err("Emblem image is unexpectedly large".into()); }
            let mut f = zip.by_index(*i).map_err(|e| e.to_string())?;
            let mut out = Vec::with_capacity(*size as usize);
            f.read_to_end(&mut out)?;
            std::fs::write(self.dir.join(format!("{}.png", tier.to_lowercase())), out)?;
            tiers.push(*tier);
        }
        std::fs::write(&self.manifest_file, serde_json::to_string_pretty(&json!({ "format": MANIFEST_FORMAT, "tiers": tiers, "source": source, "installedAt": now_ms() }))?)?;
        self.state.lock().unwrap().1 = None;
        Ok(self.status())
    }

    pub async fn download(&self, http: &reqwest::Client) -> Res<Value> {
        let _guard = match self.lock.try_lock() {
            Ok(g) => g,
            Err(_) => {
                // already downloading: wait for it and report
                let _ = self.lock.lock().await;
                return Ok(self.status());
            }
        };
        self.state.lock().unwrap().0 = true;
        let mut last_err = String::new();
        let mut result = None;
        for url in PACK_URLS {
            let r: Res<Value> = async {
                let res = http.get(*url).send().await?;
                if !res.status().is_success() { return Err(format!("HTTP {}", res.status().as_u16()).into()); }
                if res.content_length().unwrap_or(0) > MAX_ZIP { return Err("Emblem pack is unexpectedly large".into()); }
                let buf = res.bytes().await?;
                self.install_zip(&buf, url)
            }
            .await;
            match r {
                Ok(s) => { result = Some(s); break; }
                Err(e) => last_err = e.msg,
            }
        }
        let mut st = self.state.lock().unwrap();
        st.0 = false;
        match result {
            Some(_) => { drop(st); Ok(self.status()) }
            None => {
                let msg = format!("Couldn’t download the emblem pack ({last_err}). You can download it from developer.riotgames.com/docs/lol and import the zip in Settings.");
                st.1 = Some(msg.clone());
                Err(msg.into())
            }
        }
    }

    pub fn installed(&self) -> bool { self.manifest().is_some() }
}
