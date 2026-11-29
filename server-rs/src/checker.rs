//! Background new-chapter checks, so `latestChapter` (and the new-chapter badge) is current even
//! when nobody has the app open. Uses the same AniList / MangaUpdates rules as `static/js/refresh.js`.
//!
//! Results go through the normal library write path (`store_library`: bumps `rev`, moves the
//! entry's `updatedAt` forward), so clients pick them up like any other server-side change.
//! Check times and backoff live in the `chapter_checks` table, not on the entries, so a check that
//! finds nothing never causes client sync traffic.
//!
//! `VLT_CHECK_HOURS` (default 24, `0` = off) is the base re-check delay per entry. Each unchanged
//! result doubles that delay, capped at 30 days. Calls are sequential with a pause between them.

use std::{collections::HashMap, sync::LazyLock, time::Duration};

use regex::Regex;
use serde_json::{json, Value};

use crate::{
    data::{load_library, store_library},
    log,
    session::now_ms,
    S,
};

const DAY_MS: i64 = 86_400_000;
const MAX_BACKOFF_MS: i64 = 30 * DAY_MS;
const PAUSE: Duration = Duration::from_millis(2500);

static ONESHOT_TITLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\bone[\s-]?shot\b").unwrap());
static MU_VOLUMES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(\d+)\s*Volumes?").unwrap());

/// False for entries that can never gain chapters or that the user opted out.
pub fn is_checkable(e: &Value) -> bool {
    if e["noCheck"].as_bool() == Some(true) || (e["anilistId"].is_null() && e["muId"].is_null()) {
        return false;
    }
    if matches!(e["pubStatus"].as_str(), Some("finished" | "completed" | "cancelled")) || e["chaptersTotal"].as_i64() == Some(1) {
        return false;
    }
    let tagged = e["tags"].as_array().is_some_and(|t| {
        t.iter().filter_map(Value::as_str).any(|t| matches!(t.trim().to_ascii_lowercase().as_str(), "oneshot" | "one-shot" | "one shot"))
    });
    !tagged && !ONESHOT_TITLE.is_match(e["title"].as_str().unwrap_or(""))
}

/// Delay before the next check after `unchanged` results in a row with no change.
fn delay_ms(base: i64, unchanged: u32) -> i64 {
    base.saturating_mul(1i64 << unchanged.min(20)).min(MAX_BACKOFF_MS.max(base))
}

fn pos(v: &Value) -> Option<i64> {
    v.as_f64().filter(|n| *n >= 1.0 && *n < 1_000_000.0).map(|n| n as i64)
}

fn ani_status(s: &str) -> Option<&'static str> {
    Some(match s { "RELEASING" => "releasing", "FINISHED" => "finished", "HIATUS" => "hiatus", "CANCELLED" => "cancelled", "NOT_YET_RELEASED" => "upcoming", _ => return None })
}

fn mu_status(series: &Value) -> Option<&'static str> {
    let t = series["status"].as_str().unwrap_or("").to_ascii_lowercase();
    if t.contains("hiatus") { Some("hiatus") }
    else if t.contains("cancel") || t.contains("discontinu") { Some("cancelled") }
    else if series["completed"].as_bool() == Some(true) || t.contains("(complete") { Some("finished") }
    else if t.contains("ongoing") { Some("releasing") }
    else { None }
}

/// Mirrors `remoteInfo` + `applyRemoteInfo` in refresh.js. Returns true when the entry changed.
fn apply(entry: &mut Value, media: &Value, series: &Value) -> bool {
    let mu_latest = pos(&series["latest_chapter"]);
    let mu_vols = series["status"].as_str().and_then(|s| MU_VOLUMES.captures(s)).and_then(|c| c[1].parse::<i64>().ok()).filter(|n| *n >= 1);
    let new = [
        ("chaptersTotal", pos(&media["chapters"]).or(mu_latest).map(Value::from)),
        ("latestChapter", mu_latest.or(pos(&media["chapters"])).map(Value::from)),
        ("volumesTotal", pos(&media["volumes"]).or(mu_vols).map(Value::from)),
        ("pubStatus", media["status"].as_str().and_then(ani_status).or_else(|| mu_status(series)).map(Value::from)),
    ];
    let mut changed = false;
    for (k, v) in new {
        if let Some(v) = v.filter(|v| *v != entry[k]) {
            entry[k] = v;
            changed = true;
        }
    }
    if entry["malId"].is_null() {
        if let Some(m) = pos(&media["idMal"]) { entry["malId"] = m.into(); }
    }
    if changed {
        let prev = entry["updatedAt"].as_i64().unwrap_or(0);
        entry["updatedAt"] = json!(now_ms().max(prev + 1));
    }
    changed
}

struct Due {
    id: String,
    anilist: Option<i64>,
    mu: Option<i64>,
    unchanged: u32,
}

fn due_entries(st: &S, uid: i64, base: i64) -> Vec<Due> {
    let db = st.db.lock();
    let lib = load_library(&db, uid);
    let mut seen: HashMap<String, (i64, u32)> = HashMap::new();
    if let Ok(mut stmt) = db.prepare("SELECT entry_id, checked_at, unchanged FROM chapter_checks WHERE user_id = ?") {
        if let Ok(rows) = stmt.query_map([uid], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, u32>(2)?))) {
            seen = rows.flatten().map(|(id, at, n)| (id, (at, n))).collect();
        }
    }
    // forget rows of deleted entries
    for id in seen.keys().filter(|id| !lib.entries.iter().any(|e| e["id"] == id.as_str())) {
        db.execute("DELETE FROM chapter_checks WHERE user_id = ? AND entry_id = ?", rusqlite::params![uid, id]).ok();
    }
    let now = now_ms();
    lib.entries
        .iter()
        // the badge only counts chapters for series being read
        .filter(|e| is_checkable(e) && matches!(e["status"].as_str(), Some("reading" | "rereading")) && e["progressType"].as_str().unwrap_or("chapters") == "chapters")
        .filter_map(|e| {
            let id = e["id"].as_str()?.to_string();
            let (at, n) = seen.get(&id).copied().unwrap_or((0, 0));
            (now - at >= delay_ms(base, n)).then(|| Due { id, anilist: e["anilistId"].as_i64(), mu: e["muId"].as_i64(), unchanged: n })
        })
        .collect()
}

async fn fetch_anilist(st: &S, id: i64) -> Result<Value, String> {
    let q = "query($ids:[Int]){Page(perPage:1){media(id_in:$ids,type:MANGA){id idMal chapters volumes status}}}";
    let r = st
        .web
        .post("https://graphql.anilist.co")
        .timeout(Duration::from_secs(15))
        .json(&json!({ "query": q, "variables": { "ids": [id] } }))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !r.status().is_success() {
        return Err(format!("AniList HTTP {}", r.status().as_u16()));
    }
    let j: Value = r.json().await.map_err(|e| e.to_string())?;
    Ok(j["data"]["Page"]["media"][0].clone())
}

async fn fetch_mu(st: &S, id: i64) -> Result<Value, String> {
    let r = st
        .web
        .get(format!("https://api.mangaupdates.com/v1/series/{id}"))
        .timeout(Duration::from_secs(10))
        .header("Accept", "application/json")
        .header("User-Agent", crate::scrape::mu_ua())
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !r.status().is_success() {
        return Err(format!("MangaUpdates HTTP {}", r.status().as_u16()));
    }
    r.json().await.map_err(|e| e.to_string())
}

/// Checks one entry. Err means the pass should stop (rate limited); Ok(changed, fetched_anything).
async fn check_one(st: &S, uid: i64, d: &Due) -> Result<(bool, bool), String> {
    let mut media = Value::Null;
    let mut series = Value::Null;
    let mut ok = false;
    if let Some(a) = d.anilist {
        match fetch_anilist(st, a).await {
            Ok(m) => { media = m; ok = true; }
            Err(e) if e.ends_with("429") => return Err(e),
            Err(e) => log("warn", format_args!("chapter check {}: {e}", d.id)),
        }
    }
    let ani_chapters = pos(&media["chapters"]).is_some();
    if let Some(m) = d.mu.filter(|_| !ani_chapters || media["status"] == "RELEASING") {
        match fetch_mu(st, m).await {
            Ok(s) => { series = s; ok = true; }
            Err(e) if e.ends_with("429") => return Err(e),
            Err(e) => log("warn", format_args!("chapter check {}: {e}", d.id)),
        }
    }
    let db = st.db.lock();
    let mut lib = load_library(&db, uid);
    let mut changed = false;
    if ok {
        // re-read under the lock: the user may have edited or deleted the entry meanwhile
        if let Some(e) = lib.entries.iter_mut().find(|e| e["id"] == d.id.as_str()).filter(|e| is_checkable(e)) {
            changed = apply(e, &media, &series);
        }
        if changed {
            store_library(&db, uid, &mut lib);
        }
    }
    let unchanged = if changed { 0 } else if ok { d.unchanged + 1 } else { d.unchanged };
    db.execute(
        "INSERT INTO chapter_checks (user_id, entry_id, checked_at, unchanged) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(user_id, entry_id) DO UPDATE SET checked_at = excluded.checked_at, unchanged = excluded.unchanged",
        rusqlite::params![uid, d.id, now_ms(), unchanged],
    )
    .ok();
    Ok((changed, ok))
}

async fn pass(st: &S, base: i64) {
    let users: Vec<i64> = {
        let db = st.db.lock();
        let Ok(mut stmt) = db.prepare("SELECT user_id FROM user_data") else { return };
        let rows = stmt.query_map([], |r| r.get(0)).map(|r| r.flatten().collect()).unwrap_or_default();
        rows
    };
    let (mut checked, mut updated) = (0, 0);
    for uid in users {
        for d in due_entries(st, uid, base) {
            match check_one(st, uid, &d).await {
                Ok((changed, _)) => { checked += 1; updated += changed as u32; }
                Err(e) => { log("warn", format_args!("chapter check stopped: {e}")); return; }
            }
            tokio::time::sleep(PAUSE).await;
        }
    }
    if checked > 0 {
        log("info", format_args!("chapter check: {checked} checked, {updated} updated"));
    }
}

/// Waits a minute after start-up, then looks for due entries every 30 minutes.
pub async fn scheduler(st: S) {
    let hours = std::env::var("VLT_CHECK_HOURS").ok().and_then(|v| v.parse::<i64>().ok()).unwrap_or(24);
    if hours <= 0 {
        return;
    }
    tokio::time::sleep(Duration::from_secs(60)).await;
    loop {
        pass(&st, hours.saturating_mul(3_600_000)).await;
        tokio::time::sleep(Duration::from_secs(1800)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ongoing() -> Value {
        json!({"title":"Some Series","anilistId":1,"muId":2,"pubStatus":"releasing","chaptersTotal":null,"tags":["action"]})
    }

    #[test]
    fn checkable_rules() {
        assert!(is_checkable(&ongoing()));
        assert!(is_checkable(&json!({"title":"x","muId":5})));
        for patch in [
            json!({"tags":["Oneshot"]}), json!({"tags":[" One-Shot "]}), json!({"tags":["one shot"]}),
            json!({"chaptersTotal":1}), json!({"pubStatus":"finished"}), json!({"pubStatus":"cancelled"}), json!({"pubStatus":"completed"}),
            json!({"anilistId":null,"muId":null}), json!({"noCheck":true}), json!({"title":"Foo (One-Shot)"}), json!({"title":"Bar oneshot"}),
        ] {
            let mut e = ongoing();
            for (k, v) in patch.as_object().unwrap() { e[k] = v.clone(); }
            assert!(!is_checkable(&e), "{patch}");
        }
        assert!(is_checkable(&json!({"title":"Shot Caller","anilistId":1,"noCheck":false,"chaptersTotal":2})));
    }

    #[test]
    fn backoff_doubles_and_caps() {
        let h = 24 * 3_600_000;
        assert_eq!((delay_ms(h, 0), delay_ms(h, 1), delay_ms(h, 3)), (h, 2 * h, 8 * h));
        assert_eq!(delay_ms(h, 10), MAX_BACKOFF_MS);
        assert_eq!(delay_ms(h, 99), MAX_BACKOFF_MS);
    }

    #[test]
    fn apply_sets_latest_chapter_once() {
        let mut e = json!({"title":"t","anilistId":1,"muId":2,"updatedAt":5});
        let media = json!({"status":"RELEASING","chapters":null,"idMal":9});
        let series = json!({"latest_chapter":120,"status":"Ongoing"});
        assert!(apply(&mut e, &media, &series));
        assert_eq!((e["latestChapter"].clone(), e["pubStatus"].clone(), e["malId"].clone()), (json!(120), json!("releasing"), json!(9)));
        assert!(e["updatedAt"].as_i64().unwrap() > 5);
        let before = e["updatedAt"].clone();
        assert!(!apply(&mut e, &media, &series));
        assert_eq!(e["updatedAt"], before);
    }
}
