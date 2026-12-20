// Automatic "Pro Player" detection for the live match view, from Leaguepedia
// (whole list, refreshed daily) and LoLPros (per Riot ID, cached a day).
use crate::util::{enc, get_str, now_ms, AppError, Res};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use unicode_normalization::UnicodeNormalization;

const DAY: u64 = 24 * 60 * 60 * 1000;
const UA: &str = "Sigil/0.4 (personal League account manager)";
const LP_API: &str = "https://lol.fandom.com/api.php";
const LOLPROS_API: &str = "https://api.lolpros.gg/es";

pub fn region_of(platform: &str) -> Option<&'static str> {
    Some(match platform {
        "euw1" => "EUW", "eun1" => "EUNE", "na1" => "NA", "kr" => "KR", "br1" => "BR", "la1" => "LAN", "la2" => "LAS", "oc1" => "OCE",
        "tr1" => "TR", "jp1" => "JP", "ru" => "RU", "vn2" => "VN", "me1" => "ME", "ph2" => "PH", "sg2" => "SG", "th2" => "TH", "tw2" => "TW",
        _ => return None,
    })
}

fn region_alias(s: &str) -> Option<&'static str> {
    Some(match s.to_uppercase().as_str() {
        "EUNE" | "EUN" => "EUNE", "EUW" | "EU" => "EUW", "NA" => "NA", "KR" | "KOREA" => "KR", "BR" => "BR", "LAN" => "LAN", "LAS" => "LAS",
        "OCE" | "OC" => "OCE", "TR" => "TR", "JP" => "JP", "RU" => "RU", "VN" => "VN", "ME" => "ME", "PH" => "PH", "SG" => "SG", "TH" => "TH",
        "TW" => "TW", "CN" => "CN",
        _ => return None,
    })
}

pub fn norm(s: &str) -> String { s.nfkc().collect::<String>().to_lowercase().chars().filter(|c| !c.is_whitespace()).collect() }
pub fn riot_key(name: &str, tag: &str) -> String { format!("{}#{}", norm(name), norm(tag)) }

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct SoloId {
    pub name: String,
    pub tag: Option<String>,
    pub region: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct LpPlayer {
    pub id: String,
    pub page: String,
    #[serde(default)] pub team: String,
    #[serde(default)] pub role: String,
    #[serde(default)] pub retired: bool,
    #[serde(default)] pub stream: String,
    #[serde(default)] pub lolpros: String,
    pub ids: Vec<SoloId>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct LpData {
    #[serde(rename = "fetchedAt")] fetched_at: u64,
    players: Vec<LpPlayer>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct LolprosHit { at: u64, pro: Option<Value> }

fn re(cell: &'static OnceLock<Regex>, pat: &str) -> &'static Regex { cell.get_or_init(|| Regex::new(pat).unwrap()) }

/// Leaguepedia's SoloqueueIds is free text, e.g.
/// "'''EUW:''' G2 Caps#1323 <br>'''NA:''' G2 Caps#1324"
pub fn parse_soloqueue_ids(text: &str) -> Vec<SoloId> {
    static TAG: OnceLock<Regex> = OnceLock::new();
    static BR: OnceLock<Regex> = OnceLock::new();
    static PREFIX: OnceLock<Regex> = OnceLock::new();
    static SUFFIX: OnceLock<Regex> = OnceLock::new();
    static PAREN: OnceLock<Regex> = OnceLock::new();
    let clean = text.replace("'''", "");
    let clean = re(&TAG, r"(?i)</?[a-z][^>]*>").replace_all(&clean, |c: &regex::Captures| {
        if re(&BR, r"(?i)^<br").is_match(&c[0]) { "\n".to_string() } else { String::new() }
    });
    let mut out = Vec::new();
    for line in clean.split(['\n', ';']) {
        let mut line = line.trim().to_string();
        if line.is_empty() { continue; }
        let mut region: Option<&str> = None;
        if let Some(m) = re(&PREFIX, r"^([A-Za-z]{2,5})\s*:\s*(.*)$").captures(&line) {
            if let Some(r) = region_alias(&m[1]) { region = Some(r); line = m[2].to_string(); }
        }
        for item in line.split(',') {
            let mut item = item.trim().to_string();
            let mut item_region = region;
            if let Some(m) = re(&SUFFIX, r"\(([A-Za-z]{2,5})\)\s*$").captures(&item) {
                if let Some(r) = region_alias(&m[1]) {
                    item_region = Some(r);
                    item = item[..m.get(0).unwrap().start()].trim().to_string();
                }
            }
            let item = re(&PAREN, r"\([^)]*\)").replace_all(&item, "").trim().to_string();
            if item.is_empty() || item.encode_utf16().count() > 40 { continue; }
            let region = item_region.map(String::from);
            match item.rfind('#') {
                Some(h) if h > 0 => out.push(SoloId { name: item[..h].trim().into(), tag: Some(item[h + 1..].trim().into()), region }),
                _ => out.push(SoloId { name: item, tag: None, region }),
            }
        }
    }
    out
}

#[derive(Default)]
struct Index {
    by_riot_id: HashMap<String, usize>,
    by_name: HashMap<String, Vec<(usize, Option<String>)>>,
    by_lp_id: HashMap<String, usize>,
}

struct Inner {
    lp: Option<LpData>,
    idx: Index,
    lolpros: serde_json::Map<String, Value>,
    lp_failed_at: u64,
}

pub struct ProDirectory {
    http: reqwest::Client,
    lp_file: PathBuf,
    lolpros_file: PathBuf,
    inner: Mutex<Inner>,
    loading: tokio::sync::Mutex<()>,
}

fn read_json<T: serde::de::DeserializeOwned>(f: &PathBuf) -> Option<T> { serde_json::from_slice(&std::fs::read(f).ok()?).ok() }

impl ProDirectory {
    pub fn new(dir: &std::path::Path, http: reqwest::Client) -> Self {
        let lp_file = dir.join("pros-leaguepedia.json");
        let lolpros_file = dir.join("pros-lolpros.json");
        let lp: Option<LpData> = read_json(&lp_file);
        let lolpros = read_json(&lolpros_file).unwrap_or_default();
        let mut inner = Inner { lp, idx: Index::default(), lolpros, lp_failed_at: 0 };
        Self::build_index(&mut inner);
        Self { http, lp_file, lolpros_file, inner: Mutex::new(inner), loading: Default::default() }
    }

    fn build_index(inner: &mut Inner) {
        let mut idx = Index::default();
        for (i, p) in inner.lp.iter().flat_map(|l| l.players.iter()).enumerate() {
            idx.by_lp_id.insert(norm(&p.id), i);
            for acc in &p.ids {
                if let Some(tag) = acc.tag.as_deref().filter(|t| !t.is_empty()) {
                    idx.by_riot_id.insert(riot_key(&acc.name, tag), i);
                } else if norm(&acc.name).chars().count() >= 4 {
                    idx.by_name.entry(norm(&acc.name)).or_default().push((i, acc.region.clone()));
                }
            }
        }
        inner.idx = idx;
    }

    fn has_lp(&self) -> bool { self.inner.lock().unwrap().lp.is_some() }

    pub async fn refresh_leaguepedia(self: Arc<Self>) -> Res<()> {
        let _g = self.loading.lock().await;
        {
            let i = self.inner.lock().unwrap();
            if let Some(lp) = &i.lp { if now_ms() - lp.fetched_at < DAY { return Ok(()); } }
            if now_ms() - i.lp_failed_at < 60 * 60 * 1000 { return Ok(()); }
        }
        let r = self.download_leaguepedia().await;
        let mut i = self.inner.lock().unwrap();
        match r {
            Ok(players) => {
                let data = LpData { fetched_at: now_ms(), players };
                if let Ok(s) = serde_json::to_string(&data) { let _ = std::fs::write(&self.lp_file, s); }
                i.lp = Some(data);
                Self::build_index(&mut i);
                Ok(())
            }
            Err(e) => { i.lp_failed_at = now_ms(); Err(e) }
        }
    }

    async fn download_leaguepedia(&self) -> Res<Vec<LpPlayer>> {
        static STREAM_SPLIT: OnceLock<Regex> = OnceLock::new();
        let mut players = Vec::new();
        let mut offset = 0;
        while offset < 20000 {
            if offset > 0 { tokio::time::sleep(Duration::from_secs(2)).await; }
            let off = offset.to_string();
            let qs = [
                ("action", "cargoquery"), ("format", "json"), ("tables", "Players"), ("limit", "500"), ("offset", off.as_str()),
                ("fields", "ID,Player,Team,Role,SoloqueueIds,Stream,Lolpros,IsRetired"),
                ("where", "SoloqueueIds IS NOT NULL AND SoloqueueIds != ''"), ("order_by", "Players._pageID"),
            ];
            let mut attempt = 0;
            let rows = loop {
                let res = self.http.get(LP_API).query(&qs).header("User-Agent", UA).send().await?;
                let status = res.status().as_u16();
                if !res.status().is_success() && status != 429 { return Err(format!("Leaguepedia HTTP {status}").into()); }
                let body: Value = if status == 429 { json!({ "error": { "code": "ratelimited" } }) } else { res.json().await? };
                if let Some(rows) = body["cargoquery"].as_array() { break rows.clone(); }
                let code = get_str(&body["error"], "code").to_lowercase();
                let info = get_str(&body["error"], "info").to_string();
                let limited = status == 429 || code.contains("ratelimit") || info.to_lowercase().contains("rate limit");
                if !limited || attempt >= 4 { return Err(AppError::new(if info.is_empty() { "Leaguepedia returned no data".into() } else { info })); }
                attempt += 1;
                tokio::time::sleep(Duration::from_secs(15 * attempt)).await;
            };
            for row in &rows {
                let r = &row["title"];
                let ids = parse_soloqueue_ids(get_str(r, "SoloqueueIds"));
                if ids.is_empty() { continue; }
                let stream = get_str(r, "Stream");
                let lolpros = get_str(r, "Lolpros");
                players.push(LpPlayer {
                    id: get_str(r, "ID").into(),
                    page: get_str(r, "Player").into(),
                    team: get_str(r, "Team").into(),
                    role: get_str(r, "Role").into(),
                    retired: get_str(r, "IsRetired") == "1",
                    stream: if stream.starts_with("https://") { re(&STREAM_SPLIT, r"\s|<|,").split(stream).next().unwrap_or("").into() } else { String::new() },
                    lolpros: if lolpros.starts_with("https://lolpros.gg/") { lolpros.into() } else { String::new() },
                    ids,
                });
            }
            if rows.len() < 500 { break; }
            offset += 500;
        }
        Ok(players)
    }

    async fn lookup_lolpros(&self, game_name: &str, tag_line: &str) -> Res<Option<Value>> {
        let key = riot_key(game_name, tag_line);
        if let Some(hit) = self.inner.lock().unwrap().lolpros.get(&key).and_then(|v| serde_json::from_value::<LolprosHit>(v.clone()).ok()) {
            if now_ms() - hit.at < DAY { return Ok(hit.pro); }
        }
        let url = format!("{LOLPROS_API}/search?query={}", enc(&format!("{game_name}#{tag_line}")));
        let res = self.http.get(url).header("User-Agent", UA).header("Accept", "application/json").send().await?;
        if !res.status().is_success() { return Err(format!("LoLPros HTTP {}", res.status().as_u16()).into()); }
        let list: Value = res.json().await?;
        let mut pro = None;
        for p in list.as_array().into_iter().flatten() {
            let accs = p.pointer("/league_player/accounts").and_then(Value::as_array).cloned().unwrap_or_default();
            if accs.iter().any(|a| riot_key(get_str(a, "gamename"), get_str(a, "tagline")) == key) {
                let twitch = p.pointer("/social_media/twitch").and_then(Value::as_str).filter(|s| !s.is_empty());
                static POS: OnceLock<Regex> = OnceLock::new();
                pro = Some(json!({
                    "name": p["name"], "slug": p["slug"],
                    "role": re(&POS, r"^\d+_").replace(p.pointer("/league_player/position").and_then(Value::as_str).unwrap_or(""), "").to_string(),
                    "twitch": twitch.map(|t| format!("https://www.twitch.tv/{}", enc(t))).unwrap_or_default(),
                    "leaguepedia": p.pointer("/social_media/leaguepedia").and_then(Value::as_str).unwrap_or(""),
                }));
                break;
            }
        }
        let mut i = self.inner.lock().unwrap();
        i.lolpros.insert(key, json!({ "at": now_ms(), "pro": pro }));
        let len = i.lolpros.len();
        if len > 3000 {
            let drop: Vec<String> = i.lolpros.keys().take(len - 3000).cloned().collect();
            for k in drop { i.lolpros.shift_remove(&k); }
        }
        if let Ok(s) = serde_json::to_string(&i.lolpros) { let _ = std::fs::write(&self.lolpros_file, s); }
        Ok(pro)
    }

    fn from_leaguepedia(p: &LpPlayer, matched_by: &str) -> Value {
        let link = if p.lolpros.is_empty() { format!("https://lol.fandom.com/wiki/{}", enc(&p.page.replace(' ', "_"))) } else { p.lolpros.clone() };
        json!({ "name": p.id, "team": p.team, "role": p.role, "retired": p.retired, "stream": p.stream, "link": link, "source": "Leaguepedia", "matchedBy": matched_by })
    }

    /// Find the pro (or null) behind one Riot ID on a platform.
    pub async fn find(&self, game_name: &str, tag_line: &str, platform: &str) -> Value {
        if game_name.is_empty() { return Value::Null; }
        let region = region_of(platform);
        let exact = |i: &Inner| -> Option<LpPlayer> {
            if tag_line.is_empty() { return None; }
            i.idx.by_riot_id.get(&riot_key(game_name, tag_line)).and_then(|&n| i.lp.as_ref()?.players.get(n).cloned())
        };
        let mut lolpros = None;
        if !tag_line.is_empty() {
            if let Ok(Ok(p)) = tokio::time::timeout(Duration::from_secs(5), self.lookup_lolpros(game_name, tag_line)).await { lolpros = p; }
        }
        let i = self.inner.lock().unwrap();
        if let Some(lp_pro) = lolpros {
            let lp_id = get_str(&lp_pro, "leaguepedia");
            let lp = (!lp_id.is_empty()).then(|| i.idx.by_lp_id.get(&norm(lp_id)).and_then(|&n| i.lp.as_ref()?.players.get(n).cloned())).flatten().or_else(|| exact(&i));
            let twitch = get_str(&lp_pro, "twitch");
            return json!({
                "name": lp_pro["name"],
                "team": lp.as_ref().map(|p| p.team.clone()).unwrap_or_default(),
                "role": lp.as_ref().map(|p| p.role.clone()).filter(|r| !r.is_empty()).unwrap_or_else(|| get_str(&lp_pro, "role").into()),
                "retired": lp.as_ref().map(|p| p.retired).unwrap_or(false),
                "stream": if twitch.is_empty() { lp.as_ref().map(|p| p.stream.clone()).unwrap_or_default() } else { twitch.into() },
                "link": format!("https://lolpros.gg/player/{}", enc(get_str(&lp_pro, "slug"))),
                "source": "LoLPros", "matchedBy": "riotId",
            });
        }
        if let Some(p) = exact(&i) { return Self::from_leaguepedia(&p, "riotId"); }
        let cands: Vec<&(usize, Option<String>)> = i.idx.by_name.get(&norm(game_name)).map(|v| v.iter().filter(|(_, r)| r.is_none() || r.as_deref() == region).collect()).unwrap_or_default();
        if cands.len() == 1 {
            if let Some(p) = i.lp.as_ref().and_then(|l| l.players.get(cands[0].0)) { return Self::from_leaguepedia(p, "name"); }
        }
        Value::Null
    }

    /// Adds `pro` to each player of a live game. Never fails.
    pub async fn annotate(self: Arc<Self>, game: &mut Value, platform: &str) {
        if game["inGame"] != json!(true) { return; }
        let wait = if self.has_lp() { Duration::ZERO } else { Duration::from_secs(8) };
        let h = tokio::spawn(self.clone().refresh_leaguepedia());
        let _ = tokio::time::timeout(wait, h).await;

        let mut targets = Vec::new();
        for (ti, t) in game["teams"].as_array().into_iter().flatten().enumerate() {
            for (pi, p) in t["players"].as_array().into_iter().flatten().enumerate() {
                if p["bot"] != json!(true) { targets.push((ti, pi, get_str(p, "gameName").to_string(), get_str(p, "tagLine").to_string())); }
            }
        }
        use futures::stream::{self, StreamExt};
        let results: Vec<(usize, usize, Value)> = stream::iter(targets)
            .map(|(ti, pi, n, t)| { let me = self.clone(); let plat = platform.to_string(); async move { (ti, pi, me.find(&n, &t, &plat).await) } })
            .buffer_unordered(3)
            .collect()
            .await;
        for (ti, pi, pro) in results { game["teams"][ti]["players"][pi]["pro"] = pro; }
    }
}
