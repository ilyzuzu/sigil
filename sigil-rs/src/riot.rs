// Riot API client. Runs in the Rust process only, so the API key never
// reaches the page.
use crate::util::{enc, get_str, now_ms, AppError, Res};
use futures::future::join_all;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::OnceCell;

/// (platform, label, account route, match route), in the Electron app's order.
pub const PLATFORMS: &[(&str, &str, &str, &str)] = &[
    ("na1", "North America", "americas", "americas"),
    ("br1", "Brazil", "americas", "americas"),
    ("la1", "LAN", "americas", "americas"),
    ("la2", "LAS", "americas", "americas"),
    ("euw1", "EU West", "europe", "europe"),
    ("eun1", "EU Nordic & East", "europe", "europe"),
    ("tr1", "Turkey", "europe", "europe"),
    ("ru", "Russia", "europe", "europe"),
    ("me1", "Middle East", "europe", "europe"),
    ("kr", "Korea", "asia", "asia"),
    ("jp1", "Japan", "asia", "asia"),
    ("oc1", "Oceania", "asia", "sea"),
    ("ph2", "Philippines", "asia", "sea"),
    ("sg2", "Singapore", "asia", "sea"),
    ("th2", "Thailand", "asia", "sea"),
    ("tw2", "Taiwan", "asia", "sea"),
    ("vn2", "Vietnam", "asia", "sea"),
];

pub fn platforms_json() -> Value {
    let mut m = Map::new();
    for (p, label, account, matchr) in PLATFORMS {
        m.insert((*p).into(), json!({ "label": label, "account": account, "match": matchr }));
    }
    Value::Object(m)
}

fn routes(platform: &str) -> Res<(&'static str, &'static str)> {
    PLATFORMS
        .iter()
        .find(|p| p.0 == platform)
        .map(|p| (p.2, p.3))
        .ok_or_else(|| AppError::new(format!("Unknown region \"{platform}\"")))
}

fn queue_label(q: &str) -> Option<&'static str> {
    match q {
        "RANKED_SOLO_5x5" => Some("Solo/Duo"),
        "RANKED_FLEX_SR" => Some("Flex"),
        "RANKED_5S" => Some("5s"),
        _ => None,
    }
}

/// Ranked 5s (queue 710) is newer than Riot's docs and its league-v4
/// queueType name isn't documented, so any other Summoner's Rift ranked
/// queue Riot returns is filed under RANKED_5S. The real name is kept on the
/// entry (queueType) for the apex cutoff lookup.
fn ranked_key(q: &str) -> Option<&'static str> {
    match q {
        "RANKED_SOLO_5x5" => Some("RANKED_SOLO_5x5"),
        "RANKED_FLEX_SR" => Some("RANKED_FLEX_SR"),
        "RANKED_5S" => Some("RANKED_5S"),
        _ => {
            let up = q.to_ascii_uppercase();
            let other = ["TFT", "FLEX_TT", "CHERRY", "ARENA"].iter().any(|x| up.contains(x));
            (q.starts_with("RANKED_") && !other).then_some("RANKED_5S")
        }
    }
}

fn explain_status(status: u16) -> String {
    match status {
        400 => "Bad request".into(),
        401 => "API key missing or invalid".into(),
        403 => "API key rejected (dev keys expire every 24 hours — get a new one at developer.riotgames.com)".into(),
        404 => "Not found (check the Riot ID, tag and region)".into(),
        429 => "Rate limited by Riot, try again in a minute".into(),
        s if s >= 500 => "Riot API is having problems".into(),
        s => format!("HTTP {s}"),
    }
}

#[derive(Clone, Debug)]
pub struct ServerOpts {
    pub url: String,
    pub code: String,
}

/// Sent to the key server with every call, so it can tell which app and
/// version is asking (it can refuse versions that are too old).
pub const APP_TAG: &str = concat!("rust/", env!("CARGO_PKG_VERSION"));

#[derive(Clone, Debug)]
pub struct ClientOptions {
    pub api_key: Option<String>,
    pub server: Option<ServerOpts>,
}

pub struct Client {
    http: reqwest::Client,
    opts: ClientOptions,
}

fn cause(e: &reqwest::Error) -> String {
    let mut src: Option<&dyn std::error::Error> = std::error::Error::source(e);
    let mut last = e.to_string();
    while let Some(s) = src {
        last = s.to_string();
        src = s.source();
    }
    last
}

impl Client {
    pub fn new(http: reqwest::Client, opts: ClientOptions) -> Self { Self { http, opts } }

    async fn get(&self, host: &str, path: &str) -> Res<Value> {
        let (url, header, value) = if let Some(s) = &self.opts.server {
            if s.url.is_empty() { return Err(AppError::status(400, "Set the key server address in Settings")); }
            if s.code.is_empty() { return Err(AppError::status(401, "Enter the key server’s access code in Settings")); }
            (format!("{}/riot/{host}{path}", s.url), "Authorization", format!("Bearer {}", s.code))
        } else {
            let key = self.opts.api_key.clone().unwrap_or_default();
            if key.is_empty() { return Err(AppError::status(401, explain_status(401))); }
            (format!("https://{host}.api.riotgames.com{path}"), "X-Riot-Token", key)
        };
        let mut attempt = 0;
        loop {
            let mut req = self.http.get(&url).header(header, &value);
            if let Some(s) = &self.opts.server {
                req = req.header("X-Sigil-App", APP_TAG);
                if let Some(t) = crate::account::session_for(&s.url) { req = req.header("X-Sigil-Session", t); }
            }
            let res = match req.send().await {
                Ok(r) => r,
                Err(e) => {
                    if let Some(s) = &self.opts.server {
                        return Err(AppError::status(0, format!("Can’t reach the key server at {} ({})", s.url, cause(&e))));
                    }
                    return Err(AppError::new(format!("fetch failed ({})", cause(&e))));
                }
            };
            let status = res.status().as_u16();
            if res.status().is_success() { return Ok(res.json().await?); }
            if status == 429 && attempt < 3 {
                let after = res.headers().get("retry-after").and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<f64>().ok()).filter(|n| *n > 0.0).unwrap_or(2.0);
                tokio::time::sleep(Duration::from_secs_f64(after)).await;
                attempt += 1;
                continue;
            }
            if self.opts.server.is_some() {
                if res.headers().contains_key("x-lam-proxy") {
                    let msg = res.json::<Value>().await.ok().and_then(|b| b.get("error").and_then(Value::as_str).map(String::from)).filter(|s| !s.is_empty());
                    return Err(AppError::status(status, format!("Key server: {}", msg.unwrap_or_else(|| format!("HTTP {status}")))));
                }
                if status == 401 || status == 403 {
                    return Err(AppError::status(status, "The key server’s Riot API key was rejected. Update RIOT_API_KEY on the server and restart it."));
                }
            }
            return Err(AppError::status(status, explain_status(status)));
        }
    }

    pub async fn get_account(&self, name: &str, tag: &str, platform: &str) -> Res<Value> {
        self.get(routes(platform)?.0, &format!("/riot/account/v1/accounts/by-riot-id/{}/{}", enc(name), enc(tag))).await
    }
    pub async fn get_summoner(&self, puuid: &str, platform: &str) -> Res<Value> {
        self.get(platform, &format!("/lol/summoner/v4/summoners/by-puuid/{}", enc(puuid))).await
    }
    pub async fn get_league_entries(&self, puuid: &str, platform: &str) -> Res<Value> {
        self.get(platform, &format!("/lol/league/v4/entries/by-puuid/{}", enc(puuid))).await
    }
    pub async fn get_match_ids(&self, puuid: &str, platform: &str, count: i64) -> Res<Value> {
        self.get(routes(platform)?.1, &format!("/lol/match/v5/matches/by-puuid/{}/ids?start=0&count={count}", enc(puuid))).await
    }
    pub async fn get_match(&self, id: &str, platform: &str) -> Res<Value> {
        self.get(routes(platform)?.1, &format!("/lol/match/v5/matches/{}", enc(id))).await
    }
    pub async fn get_active_game(&self, puuid: &str, platform: &str) -> Res<Value> {
        routes(platform)?;
        self.get(platform, &format!("/lol/spectator/v5/active-games/by-summoner/{}", enc(puuid))).await
    }
    /// League-V4: everyone in Challenger, Grandmaster or Master for one queue.
    pub async fn get_apex_league(&self, league: &str, queue: &str, platform: &str) -> Res<Value> {
        routes(platform)?;
        self.get(platform, &format!("/lol/league/v4/{league}/by-queue/{}", enc(queue))).await
    }
}

/// Riot's minimum LP to be placed in Grandmaster / Challenger at the daily update.
pub const GM_MIN_LP: i64 = 200;
pub const CHALLENGER_MIN_LP: i64 = 500;

/// LP needed for Grandmaster and Challenger. Riot fills the apex tiers once a
/// day from the top of the ladder: Challenger takes the best N players of
/// Master+, Grandmaster the next M (the region's slot counts, read here from
/// how many players each tier holds now), with a minimum LP for each.
pub fn compute_apex_cutoffs(challenger: &[Value], grandmaster: &[Value], master: &[Value]) -> Value {
    let mut lps: Vec<i64> = challenger.iter().chain(grandmaster).chain(master).map(|e| i(e, "leaguePoints")).collect();
    lps.sort_unstable_by(|a, b| b.cmp(a));
    let lp_at = |n: usize| if n > 0 && n <= lps.len() { lps[n - 1] } else { 0 };
    json!({
        "challenger": CHALLENGER_MIN_LP.max(lp_at(challenger.len())),
        "grandmaster": GM_MIN_LP.max(lp_at(challenger.len() + grandmaster.len())),
        "challengerSlots": challenger.len(),
        "grandmasterSlots": grandmaster.len(),
        "apexPlayers": lps.len(),
    })
}

pub async fn fetch_apex_cutoffs(client: &Client, platform: &str, queue: &str) -> Res<Value> {
    if ranked_key(queue).is_none() { return Err(AppError::new(format!("Unknown queue \"{queue}\""))); }
    let (c, g, m) = tokio::try_join!(
        client.get_apex_league("challengerleagues", queue, platform),
        client.get_apex_league("grandmasterleagues", queue, platform),
        client.get_apex_league("masterleagues", queue, platform),
    )?;
    let list = |v: &Value| v.get("entries").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut out = compute_apex_cutoffs(&list(&c), &list(&g), &list(&m));
    out["platform"] = json!(platform);
    out["queue"] = json!(queue);
    out["fetchedAt"] = json!(now_ms());
    Ok(out)
}

/// Apex cutoffs per "platform:queue", with when they were fetched (ms).
pub type CutoffCache = Mutex<HashMap<String, (Value, u64)>>;
pub const CUTOFF_TTL_MS: u64 = 30 * 60_000;

pub(crate) fn summarize_match(m: &Value, puuid: &str) -> Option<Value> {
    let me = m.pointer("/info/participants")?.as_array()?.iter().find(|p| get_str(p, "puuid") == puuid)?;
    let info = &m["info"];
    let ended = match info.get("gameEndTimestamp") {
        Some(v) if v.as_f64().map(|n| n != 0.0).unwrap_or(false) => v.clone(),
        _ => info.get("gameCreation").cloned().unwrap_or(Value::Null),
    };
    Some(json!({
        "id": m.pointer("/metadata/matchId"),
        "win": me.get("win").and_then(Value::as_bool).unwrap_or(false),
        "remake": me.get("gameEndedInEarlySurrender").and_then(Value::as_bool).unwrap_or(false),
        "champion": me.get("championName"),
        "championId": me.get("championId"),
        "kills": me.get("kills"), "deaths": me.get("deaths"), "assists": me.get("assists"),
        "queueId": info.get("queueId"),
        "endedAt": ended,
    }))
}

fn win_rate(w: i64, l: i64) -> i64 {
    if w + l == 0 { 0 } else { ((w as f64 / (w + l) as f64) * 100.0).round() as i64 }
}

fn i(v: &Value, k: &str) -> i64 { v.get(k).and_then(Value::as_i64).unwrap_or(0) }

/// The account's profile, ranks and recent games. `cache_get` / `cache_put`
/// read and write the match cache (finished matches never change).
pub async fn fetch_profile(
    client: &Client,
    account: &Value,
    match_count: i64,
    known_puuid: Option<String>,
    cache_get: impl Fn(&str) -> Option<Value>,
    cache_put: impl Fn(&str, Value),
) -> Res<Value> {
    let (game_name, tag_line, platform) = (get_str(account, "gameName"), get_str(account, "tagLine"), get_str(account, "platform"));
    let mut acc = Value::Null;
    let puuid = match known_puuid.filter(|p| !p.is_empty()) {
        Some(p) => p,
        None => {
            acc = client.get_account(game_name, tag_line, platform).await?;
            get_str(&acc, "puuid").to_string()
        }
    };
    let (summoner, entries) = tokio::try_join!(client.get_summoner(&puuid, platform), client.get_league_entries(&puuid, platform))?;

    let mut ranked = Map::new();
    for e in entries.as_array().into_iter().flatten() {
        let qt = get_str(e, "queueType");
        let Some(key) = ranked_key(qt) else { continue };
        let label = queue_label(key).unwrap_or(key);
        let (w, l) = (i(e, "wins"), i(e, "losses"));
        ranked.insert(key.into(), json!({
            "queue": label, "queueType": qt, "tier": e.get("tier"), "division": e.get("rank"), "lp": e.get("leaguePoints"),
            "wins": w, "losses": l, "winRate": win_rate(w, l),
            "hotStreak": e.get("hotStreak").and_then(Value::as_bool).unwrap_or(false),
        }));
    }

    let mut recent = Vec::new();
    if match_count > 0 {
        let ids = client.get_match_ids(&puuid, platform, match_count).await?;
        for id in ids.as_array().into_iter().flatten().filter_map(Value::as_str) {
            let s = match cache_get(id) {
                Some(s) => Some(s),
                None => {
                    let s = summarize_match(&client.get_match(id, platform).await?, &puuid);
                    if let Some(s) = &s { cache_put(id, s.clone()); }
                    s
                }
            };
            if let Some(s) = s { recent.push(s); }
        }
    }
    let counted: Vec<&Value> = recent.iter().filter(|m| !m["remake"].as_bool().unwrap_or(false)).collect();
    let wins = counted.iter().filter(|m| m["win"].as_bool().unwrap_or(false)).count();
    let pick = |k: &str, fallback: &str| acc.get(k).filter(|v| !v.is_null()).cloned().unwrap_or_else(|| json!(fallback));

    Ok(json!({
        "puuid": puuid,
        "gameName": pick("gameName", game_name),
        "tagLine": pick("tagLine", tag_line),
        "level": summoner.get("summonerLevel"),
        "profileIconId": summoner.get("profileIconId"),
        "ranked": ranked,
        "recent": recent,
        "recentRecord": { "wins": wins, "losses": counted.len() - wins },
        "fetchedAt": now_ms(),
    }))
}

fn game_queue(id: i64) -> Option<&'static str> {
    Some(match id {
        0 => "Custom", 400 => "Normal Draft", 420 => "Ranked Solo/Duo", 430 => "Normal Blind", 440 => "Ranked Flex",
        450 => "ARAM", 480 => "Swiftplay", 490 => "Quickplay", 700 => "Clash", 710 => "Ranked 5s", 720 => "ARAM Clash", 830 => "Co-op vs AI (Intro)",
        840 => "Co-op vs AI (Beginner)", 850 => "Co-op vs AI (Intermediate)", 870 => "Co-op vs AI (Intro)",
        880 => "Co-op vs AI (Beginner)", 890 => "Co-op vs AI (Intermediate)", 900 => "ARURF", 1020 => "One for All",
        1300 => "Nexus Blitz", 1400 => "Ultimate Spellbook", 1700 | 1710 => "Arena", 1900 => "URF",
        2300 => "Brawl", 2400 => "ARAM: Mayhem", 3100 => "Custom",
        _ => return None,
    })
}

fn queue_name(id: i64, mode: &str) -> String {
    if let Some(q) = game_queue(id) { return q.into(); }
    if !mode.is_empty() {
        let mut c = mode.chars();
        let first = c.next().unwrap();
        return format!("{first}{}", c.as_str().to_lowercase());
    }
    "Game".into()
}

fn solo_rank(entries: &Value) -> Value {
    let arr = entries.as_array().cloned().unwrap_or_default();
    let pick = arr.iter().find(|e| get_str(e, "queueType") == "RANKED_SOLO_5x5").or_else(|| arr.iter().find(|e| get_str(e, "queueType") == "RANKED_FLEX_SR"));
    let Some(p) = pick else { return Value::Null };
    let (w, l) = (i(p, "wins"), i(p, "losses"));
    json!({
        "queue": queue_label(get_str(p, "queueType")), "tier": p.get("tier"), "division": p.get("rank"), "lp": p.get("leaguePoints"),
        "wins": w, "losses": l, "winRate": win_rate(w, l),
    })
}

pub type RankCache = Mutex<HashMap<String, (Value, u64)>>;
const RANK_TTL_MS: u64 = 5 * 60_000;

/// The live game a player is in, with both teams and each player's rank.
pub async fn fetch_live_game(client: &Client, puuid: &str, platform: &str, rank_cache: &RankCache) -> Res<Value> {
    if puuid.is_empty() { return Err("Refresh this account first so the app knows its PUUID".into()); }
    let game = match client.get_active_game(puuid, platform).await {
        Ok(g) => g,
        Err(e) if e.status == Some(404) => return Ok(json!({ "inGame": false, "checkedAt": now_ms() })),
        Err(e) => return Err(e),
    };

    let parts = game["participants"].as_array().cloned().unwrap_or_default();
    let players = join_all(parts.iter().map(|p| async move {
        let ppuuid = get_str(p, "puuid").to_string();
        let bot = p.get("bot").and_then(Value::as_bool).unwrap_or(false);
        let (mut rank, mut rank_error) = (Value::Null, Value::Null);
        if !ppuuid.is_empty() && !bot {
            let hit = rank_cache.lock().unwrap().get(&ppuuid).filter(|(_, at)| now_ms() - at < RANK_TTL_MS).map(|(r, _)| r.clone());
            match hit {
                Some(r) => rank = r,
                None => match client.get_league_entries(&ppuuid, platform).await {
                    Ok(entries) => {
                        rank = solo_rank(&entries);
                        rank_cache.lock().unwrap().insert(ppuuid.clone(), (rank.clone(), now_ms()));
                    }
                    Err(e) => rank_error = json!(e.msg),
                },
            }
        }
        let riot_id = get_str(p, "riotId");
        let mut split = riot_id.splitn(2, '#');
        let gn = split.next().unwrap_or("");
        let tl = split.next().unwrap_or("").split('#').next().unwrap_or("");
        let perks = p.get("perks").filter(|v| v.is_object()).map(|pk| json!({
            "keystone": pk.pointer("/perkIds/0").cloned().unwrap_or(Value::Null),
            "primary": pk.get("perkStyle").cloned().unwrap_or(Value::Null),
            "secondary": pk.get("perkSubStyle").cloned().unwrap_or(Value::Null),
            "ids": pk.get("perkIds").cloned().unwrap_or(json!([])),
        })).unwrap_or(Value::Null);
        json!({
            "puuid": if ppuuid.is_empty() { Value::Null } else { json!(ppuuid) },
            "gameName": if gn.is_empty() { if bot { "Bot" } else { "Hidden" } } else { gn },
            "tagLine": tl,
            "teamId": p.get("teamId"),
            "championId": p.get("championId"),
            "spell1Id": p.get("spell1Id"),
            "spell2Id": p.get("spell2Id"),
            "profileIconId": p.get("profileIconId"),
            "bot": bot,
            "perks": perks,
            "rank": rank,
            "rankError": rank_error,
            "isMe": get_str(p, "puuid") == puuid,
        })
    }))
    .await;

    let mut team_ids: Vec<i64> = players.iter().filter_map(|p| p["teamId"].as_i64()).collect();
    team_ids.sort();
    team_ids.dedup();
    let my_team = players.iter().find(|p| p["isMe"] == json!(true)).and_then(|p| p["teamId"].as_i64());
    let bans = game["bannedChampions"].as_array().cloned().unwrap_or_default();
    let teams: Vec<Value> = team_ids.iter().map(|&id| {
        let mut b: Vec<&Value> = bans.iter().filter(|b| i(b, "teamId") == id && i(b, "championId") > 0).collect();
        b.sort_by_key(|b| i(b, "pickTurn"));
        json!({
            "teamId": id,
            "side": match id { 100 => "Blue".to_string(), 200 => "Red".to_string(), _ => format!("Team {id}") },
            "mine": Some(id) == my_team,
            "players": players.iter().filter(|p| p["teamId"].as_i64() == Some(id)).collect::<Vec<_>>(),
            "bans": b.iter().map(|b| b["championId"].clone()).collect::<Vec<_>>(),
        })
    }).collect();

    let qid = i(&game, "gameQueueConfigId");
    let start = game.get("gameStartTime").filter(|v| v.as_f64().map(|n| n != 0.0).unwrap_or(false)).cloned().unwrap_or(Value::Null);
    Ok(json!({
        "inGame": true,
        "gameId": game.get("gameId"),
        "queueId": game.get("gameQueueConfigId"),
        "queue": queue_name(qid, get_str(&game, "gameMode")),
        "gameMode": game.get("gameMode"),
        "mapId": game.get("mapId"),
        "gameStartTime": start,
        "gameLength": game.get("gameLength").filter(|v| !v.is_null()).cloned().unwrap_or(json!(0)),
        "teams": teams,
        "checkedAt": now_ms(),
    }))
}

/// Data Dragon lookups (champion/spell/rune id -> image), fetched once per version.
pub struct StaticData {
    version: OnceCell<String>,
    cache: tokio::sync::Mutex<HashMap<String, Value>>,
}

impl StaticData {
    pub fn new() -> Self { Self { version: OnceCell::new(), cache: Default::default() } }

    pub async fn ddragon_version(&self, http: &reqwest::Client) -> String {
        self.version
            .get_or_init(|| async {
                let v = async {
                    let r = http.get("https://ddragon.leagueoflegends.com/api/versions.json").send().await.ok()?;
                    let list: Value = r.json().await.ok()?;
                    list.get(0)?.as_str().map(String::from)
                }
                .await;
                v.unwrap_or_else(|| "14.24.1".into())
            })
            .await
            .clone()
    }

    pub async fn get(&self, http: &reqwest::Client) -> Res<Value> {
        let version = self.ddragon_version(http).await;
        let mut cache = self.cache.lock().await;
        if let Some(d) = cache.get(&version) { return Ok(d.clone()); }
        let base = format!("https://ddragon.leagueoflegends.com/cdn/{version}/data/en_US");
        let load = |url: String| async move {
            let r = http.get(&url).send().await?;
            if !r.status().is_success() { return Err(AppError::new(format!("Data Dragon HTTP {}", r.status().as_u16()))); }
            Ok::<Value, AppError>(r.json().await?)
        };
        let (champs, spells, runes) = tokio::try_join!(
            load(format!("{base}/champion.json")),
            load(format!("{base}/summoner.json")),
            load(format!("{base}/runesReforged.json"))
        )?;
        let (mut c, mut s, mut r) = (Map::new(), Map::new(), Map::new());
        for v in champs["data"].as_object().into_iter().flat_map(|m| m.values()) {
            c.insert(get_str(v, "key").into(), json!({ "id": v["id"], "name": v["name"] }));
        }
        for v in spells["data"].as_object().into_iter().flat_map(|m| m.values()) {
            s.insert(get_str(v, "key").into(), json!({ "id": v["id"], "name": v["name"] }));
        }
        for tree in runes.as_array().into_iter().flatten() {
            r.insert(tree["id"].to_string(), json!({ "name": tree["name"], "icon": tree["icon"] }));
            for slot in tree["slots"].as_array().into_iter().flatten() {
                for rune in slot["runes"].as_array().into_iter().flatten() {
                    r.insert(rune["id"].to_string(), json!({ "name": rune["name"], "icon": rune["icon"] }));
                }
            }
        }
        let data = json!({ "champions": c, "spells": s, "runes": r });
        cache.insert(version, data.clone());
        Ok(data)
    }
}

/// Settings "Test connection": checks the server is up and the code is right.
pub async fn check_server(http: &reqwest::Client, server: Option<ServerOpts>) -> Res<Value> {
    let Some(s) = server.filter(|s| !s.url.is_empty()) else { return Err("Set the key server address first".into()) };
    let res = http
        .get(format!("{}/check", s.url))
        .header("Authorization", format!("Bearer {}", s.code))
        .header("X-Sigil-App", APP_TAG)
        .send()
        .await
        .map_err(|e| AppError::new(format!("Can’t reach {} ({})", s.url, cause(&e))))?;
    let ok = res.status().is_success();
    let status = res.status().as_u16();
    let body: Value = res.json().await.unwrap_or(json!({}));
    if !ok {
        return Err(AppError::new(body.get("error").and_then(Value::as_str).map(String::from).unwrap_or_else(|| format!("HTTP {status}"))));
    }
    Ok(body)
}

/// Verify (stream tracker): Sigil's key server asks Riot which icon the account
/// has on and, for the Ancient Golem, signs a stamp for it. Returns
/// { ok, iconId, stamp } or { ok: false, iconId }.
pub async fn verify_account(http: &reqwest::Client, server: &ServerOpts, puuid: &str, platform: &str) -> Res<Value> {
    let res = http
        .get(format!("{}/verify?platform={}&puuid={}", server.url, enc(platform), enc(puuid)))
        .header("Authorization", format!("Bearer {}", server.code))
        .header("X-Sigil-Session", crate::account::session_for(&server.url).unwrap_or_default())
        .header("X-Sigil-App", APP_TAG)
        .send()
        .await
        .map_err(|e| AppError::status(0, format!("Can’t reach Sigil’s server ({})", cause(&e))))?;
    let status = res.status().as_u16();
    // Every answer from /verify says so; a server without it is older than Verify.
    let from_verify = res.headers().contains_key("x-sigil-verify");
    let body: Value = res.json().await.unwrap_or(json!({}));
    if status == 200 && from_verify && body.get("ok").and_then(Value::as_bool).is_some() { return Ok(body); }
    let error = body.get("error").and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from);
    if !from_verify && status != 426 {
        return Err(AppError::status(status, "Sigil’s server can’t verify accounts yet. Try again later."));
    }
    Err(AppError::status(status, error.unwrap_or_else(|| format!("Sigil’s server couldn’t verify the account (HTTP {status})"))))
}

#[cfg(test)]
mod ranked_key_tests {
    use super::ranked_key;

    #[test]
    fn files_queues_under_the_card_keys() {
        assert_eq!(ranked_key("RANKED_SOLO_5x5"), Some("RANKED_SOLO_5x5"));
        assert_eq!(ranked_key("RANKED_FLEX_SR"), Some("RANKED_FLEX_SR"));
        assert_eq!(ranked_key("RANKED_TEAM_5x5"), Some("RANKED_5S"));
        assert_eq!(ranked_key("RANKED_TFT"), None);
        assert_eq!(ranked_key("RANKED_FLEX_TT"), None);
        assert_eq!(ranked_key("CHERRY"), None);
    }
}
