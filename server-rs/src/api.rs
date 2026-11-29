//! Auth, user management, secrets vault and the per-user library (`/api/data`).

use aes_gcm::{aead::{Aead, KeyInit}, Aes256Gcm, Nonce};
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Extension, Json,
};
use hmac::Mac;
use rand::Rng;
use rusqlite::{params, ErrorCode};
use serde_json::{json, Map, Value};

use crate::{session::{now_ms, Sess}, ClientIp, S};

fn err(code: StatusCode, msg: &str) -> Response {
    (code, Json(json!({ "error": msg }))).into_response()
}

fn ok() -> Response {
    Json(json!({ "ok": true })).into_response()
}

/// `req.body ?? {}`: an absent or empty body is an empty object; malformed JSON is a 400.
pub(crate) fn parse_body(b: &Bytes) -> Result<Value, Response> {
    if b.iter().all(|c| c.is_ascii_whitespace()) {
        return Ok(json!({}));
    }
    match serde_json::from_slice::<Value>(b) {
        Ok(v) if v.is_object() => Ok(v),
        Ok(_) => Ok(json!({})),
        Err(_) => Err(err(StatusCode::BAD_REQUEST, "Invalid JSON body.")),
    }
}

fn is_unique_violation(e: &rusqlite::Error) -> bool {
    matches!(e, rusqlite::Error::SqliteFailure(f, _) if f.code == ErrorCode::ConstraintViolation)
}

fn setup_required(st: &S) -> bool {
    st.db.lock().query_row("SELECT COUNT(*) FROM users", [], |r| r.get::<_, i64>(0)).unwrap_or(0) == 0
}

fn valid_credentials(v: &Value) -> Option<(String, String)> {
    let u = v.get("username")?.as_str()?.trim();
    let p = v.get("password")?.as_str()?;
    // bcrypt only reads 72 bytes; JS compared UTF-16 length, bytes is the safe reading
    if u.is_empty() || u.chars().count() > 64 || p.chars().count() < 8 || p.len() > 72 {
        return None;
    }
    Some((u.to_string(), p.to_string()))
}

async fn bcrypt_hash(p: String) -> String {
    tokio::task::spawn_blocking(move || bcrypt::hash(p, 12).unwrap()).await.unwrap()
}

// ─── Auth ───────────────────────────────────────────────────────────────────

pub async fn auth_status(State(st): State<S>, Extension(sess): Extension<Sess>) -> Response {
    let mut out = json!({ "authenticated": false, "userId": null, "username": null, "isAdmin": false });
    if let Some(uid) = sess.user_id() {
        let row = st
            .db
            .lock()
            .query_row("SELECT username, is_admin FROM users WHERE id = ?", [uid], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? != 0)))
            .ok();
        match row {
            Some((username, admin)) => out = json!({ "authenticated": true, "userId": uid, "username": username, "isAdmin": admin }),
            None => sess.destroy(),
        }
    }
    out["setupRequired"] = json!(setup_required(&st));
    Json(out).into_response()
}

pub async fn setup(State(st): State<S>, Extension(ip): Extension<ClientIp>, Extension(sess): Extension<Sess>, body: Bytes) -> Response {
    if !st.setup_limit.consume(&ip.0) {
        return err(StatusCode::TOO_MANY_REQUESTS, "Too many setup attempts. Try again in 15 minutes.");
    }
    if !setup_required(&st) {
        return err(StatusCode::FORBIDDEN, "Setup already complete.");
    }
    let body = match parse_body(&body) { Ok(b) => b, Err(r) => return r };
    let Some((username, password)) = valid_credentials(&body) else {
        return err(StatusCode::BAD_REQUEST, "Invalid username or password (min 8, max 72 chars).");
    };
    let hash = bcrypt_hash(password).await;
    let res = st.db.lock().query_row(
        "INSERT INTO users (username, hash, is_admin) VALUES (?, ?, 1) RETURNING id, username",
        params![username, hash],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
    );
    match res {
        Ok((id, name)) => {
            sess.login(id, &name);
            ok()
        }
        Err(e) if is_unique_violation(&e) => err(StatusCode::CONFLICT, "Username already taken."),
        Err(_) => err(StatusCode::INTERNAL_SERVER_ERROR, "Server error."),
    }
}

pub async fn login(State(st): State<S>, Extension(ip): Extension<ClientIp>, Extension(sess): Extension<Sess>, body: Bytes) -> Response {
    if !st.login_limit.consume(&ip.0) {
        return err(StatusCode::TOO_MANY_REQUESTS, "Too many login attempts. Try again in 15 minutes.");
    }
    let body = match parse_body(&body) { Ok(b) => b, Err(r) => return r };
    let (Some(username), Some(password)) = (body.get("username").and_then(Value::as_str), body.get("password").and_then(Value::as_str)) else {
        return err(StatusCode::BAD_REQUEST, "Invalid request.");
    };
    if password.len() > 72 {
        return err(StatusCode::BAD_REQUEST, "Invalid request.");
    }
    let user: Option<(i64, String, String)> = st
        .db
        .lock()
        .query_row("SELECT id, username, hash FROM users WHERE username = ?", [username.trim()], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .ok();
    // Always run bcrypt so unknown usernames cost the same as wrong passwords.
    let hash = user.as_ref().map(|u| u.2.clone()).unwrap_or_else(|| st.dummy_hash.clone());
    let pw = password.to_string();
    let matched = tokio::task::spawn_blocking(move || bcrypt::verify(pw, &hash).unwrap_or(false)).await.unwrap();
    match user {
        Some((id, name, _)) if matched => {
            st.login_limit.delete(&ip.0); // only failed attempts count toward the lockout
            sess.login(id, &name);
            ok()
        }
        _ => err(StatusCode::UNAUTHORIZED, "Invalid username or password."),
    }
}

pub async fn logout(Extension(sess): Extension<Sess>) -> Response {
    sess.destroy();
    ok()
}

// ─── Users (admin only) ─────────────────────────────────────────────────────

pub(crate) fn require_admin(st: &S, sess: &Sess) -> Result<i64, Response> {
    let Some(uid) = sess.user_id() else { return Err(err(StatusCode::UNAUTHORIZED, "Unauthenticated")) };
    let admin = st.db.lock().query_row("SELECT is_admin FROM users WHERE id = ?", [uid], |r| r.get::<_, i64>(0)).unwrap_or(0);
    if admin == 0 {
        return Err(err(StatusCode::FORBIDDEN, "Admin access required."));
    }
    Ok(uid)
}

pub async fn list_users(State(st): State<S>, Extension(sess): Extension<Sess>) -> Response {
    if let Err(r) = require_admin(&st, &sess) { return r; }
    let db = st.db.lock();
    let mut stmt = db.prepare("SELECT id, username, is_admin, created_at FROM users ORDER BY created_at ASC").unwrap();
    let users: Vec<Value> = stmt
        .query_map([], |r| Ok(json!({ "id": r.get::<_, i64>(0)?, "username": r.get::<_, String>(1)?, "isAdmin": r.get::<_, i64>(2)? != 0, "createdAt": r.get::<_, i64>(3)? })))
        .unwrap()
        .filter_map(Result::ok)
        .collect();
    Json(json!({ "users": users })).into_response()
}

pub async fn create_user(State(st): State<S>, Extension(sess): Extension<Sess>, body: Bytes) -> Response {
    if let Err(r) = require_admin(&st, &sess) { return r; }
    let body = match parse_body(&body) { Ok(b) => b, Err(r) => return r };
    let Some((username, password)) = valid_credentials(&body) else {
        return err(StatusCode::BAD_REQUEST, "Invalid username or password (min 8, max 72 chars).");
    };
    let hash = bcrypt_hash(password).await;
    let res = st.db.lock().query_row(
        "INSERT INTO users (username, hash) VALUES (?, ?) RETURNING id, username",
        params![username, hash],
        |r| Ok(json!({ "id": r.get::<_, i64>(0)?, "username": r.get::<_, String>(1)? })),
    );
    match res {
        Ok(u) => Json(json!({ "ok": true, "user": u })).into_response(),
        Err(e) if is_unique_violation(&e) => err(StatusCode::CONFLICT, "Username already taken."),
        Err(_) => err(StatusCode::INTERNAL_SERVER_ERROR, "Server error."),
    }
}

pub async fn delete_user(State(st): State<S>, Extension(sess): Extension<Sess>, Path(id): Path<String>) -> Response {
    let me = match require_admin(&st, &sess) { Ok(u) => u, Err(r) => return r };
    let Ok(target) = id.parse::<i64>() else { return err(StatusCode::BAD_REQUEST, "Invalid user ID.") };
    if target == me {
        return err(StatusCode::BAD_REQUEST, "You cannot delete your own account.");
    }
    let db = st.db.lock();
    let min: Option<i64> = db.query_row("SELECT MIN(id) FROM users", [], |r| r.get(0)).ok().flatten();
    if Some(target) == min {
        return err(StatusCode::BAD_REQUEST, "The primary admin account cannot be deleted.");
    }
    db.execute("DELETE FROM sessions WHERE json_extract(data, '$.userId') = ?", [target]).ok();
    db.execute("DELETE FROM secrets WHERE user_id = ?", [target]).ok();
    db.execute("DELETE FROM user_data WHERE user_id = ?", [target]).ok();
    match db.execute("DELETE FROM users WHERE id = ?", [target]) {
        Ok(0) => err(StatusCode::NOT_FOUND, "User not found."),
        _ => ok(),
    }
}

// ─── Secrets vault: AES-256-GCM, per-user scrypt key ────────────────────────

fn derive_key(st: &S, uid: i64) -> [u8; 32] {
    // scrypt N=2^14 r=8 p=1 — Node's scryptSync defaults, so Node-written rows decrypt here.
    let mut k = [0u8; 32];
    let p = scrypt::Params::new(14, 8, 1).unwrap();
    scrypt::scrypt(st.secret.as_bytes(), format!("vlt-secrets:{uid}").as_bytes(), &p, &mut k).unwrap();
    k
}

/// Pre-2.0.2 rows used HMAC-SHA256(session_secret, user_id); read once, then re-encrypted.
fn legacy_key(st: &S, uid: i64) -> [u8; 32] {
    let mut m = <hmac::Hmac<sha2::Sha256> as hmac::KeyInit>::new_from_slice(st.secret.as_bytes()).unwrap();
    m.update(uid.to_string().as_bytes());
    m.finalize().into_bytes().into()
}

fn encrypt(key: &[u8; 32], plain: &str) -> (String, String) {
    let mut iv = [0u8; 12];
    rand::rng().fill_bytes(&mut iv);
    let ct = Aes256Gcm::new(key.into()).encrypt(&Nonce::try_from(&iv[..]).unwrap(), plain.as_bytes()).unwrap(); // ciphertext || tag
    (hex::encode(ct), hex::encode(iv))
}

fn decrypt(key: &[u8; 32], ct_hex: &str, iv_hex: &str) -> Option<String> {
    let ct = hex::decode(ct_hex).ok()?;
    let iv = hex::decode(iv_hex).ok()?;
    if iv.len() != 12 {
        return None;
    }
    let plain = Aes256Gcm::new(key.into()).decrypt(&Nonce::try_from(&iv[..]).ok()?, ct.as_ref()).ok()?;
    String::from_utf8(plain).ok()
}

pub fn get_secret_value(st: &S, uid: i64, name: &str) -> Option<String> {
    let (ct, iv): (String, String) = st
        .db
        .lock()
        .query_row("SELECT ciphertext, iv FROM secrets WHERE user_id = ? AND key_name = ?", params![uid, name], |r| Ok((r.get(0)?, r.get(1)?)))
        .ok()?;
    if let Some(p) = decrypt(&derive_key(st, uid), &ct, &iv) {
        return Some(p);
    }
    let plain = decrypt(&legacy_key(st, uid), &ct, &iv)?;
    let (nct, niv) = encrypt(&derive_key(st, uid), &plain);
    st.db.lock().execute("UPDATE secrets SET ciphertext = ?, iv = ? WHERE user_id = ? AND key_name = ?", params![nct, niv, uid, name]).ok();
    Some(plain)
}

fn secret_name_ok(n: &str) -> bool {
    n == "nh-key"
}

pub async fn save_secret(State(st): State<S>, Extension(sess): Extension<Sess>, Path(name): Path<String>, body: Bytes) -> Response {
    if !secret_name_ok(&name) { return err(StatusCode::BAD_REQUEST, "Unknown secret name."); }
    let body = match parse_body(&body) { Ok(b) => b, Err(r) => return r };
    let Some(value) = body.get("value").and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty()) else {
        return err(StatusCode::BAD_REQUEST, "Value is required.");
    };
    let uid = sess.user_id().unwrap();
    let (ct, iv) = encrypt(&derive_key(&st, uid), value);
    match st.db.lock().execute("INSERT OR REPLACE INTO secrets (user_id, key_name, ciphertext, iv) VALUES (?, ?, ?, ?)", params![uid, name, ct, iv]) {
        Ok(_) => ok(),
        Err(_) => err(StatusCode::INTERNAL_SERVER_ERROR, "Failed to save secret."),
    }
}

pub async fn delete_secret(State(st): State<S>, Extension(sess): Extension<Sess>, Path(name): Path<String>) -> Response {
    if !secret_name_ok(&name) { return err(StatusCode::BAD_REQUEST, "Unknown secret name."); }
    st.db.lock().execute("DELETE FROM secrets WHERE user_id = ? AND key_name = ?", params![sess.user_id().unwrap(), name]).ok();
    ok()
}

pub async fn secret_status(State(st): State<S>, Extension(sess): Extension<Sess>, Path(name): Path<String>) -> Response {
    if !secret_name_ok(&name) { return err(StatusCode::BAD_REQUEST, "Unknown secret name."); }
    let saved = st.db.lock().query_row("SELECT 1 FROM secrets WHERE user_id = ? AND key_name = ?", params![sess.user_id().unwrap(), name], |_| Ok(())).is_ok();
    Json(json!({ "saved": saved })).into_response()
}

// ─── Library data ───────────────────────────────────────────────────────────

pub async fn get_data(State(st): State<S>, Extension(sess): Extension<Sess>) -> Response {
    let row: Option<(String, String, String, i64, String, i64)> = st
        .db
        .lock()
        .query_row("SELECT entries, settings, view, updated_at, tombstones, rev FROM user_data WHERE user_id = ?", [sess.user_id().unwrap()], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))
        .ok();
    let Some((entries, settings, view, updated, tombstones, rev)) = row else {
        return Json(json!({ "entries": [], "tombstones": [], "rev": 0, "settings": {}, "view": "grid", "updatedAt": 0, "isNew": true })).into_response();
    };
    Json(json!({
        "entries": serde_json::from_str::<Value>(&entries).unwrap_or(json!([])),
        "settings": serde_json::from_str::<Value>(&settings).unwrap_or(json!({})),
        "view": if view.is_empty() { "grid".to_string() } else { view },
        "tombstones": serde_json::from_str::<Value>(&tombstones).unwrap_or(json!([])),
        "rev": rev,
        "updatedAt": updated,
        "isNew": false,
    }))
    .into_response()
}

fn sanitize_settings(v: &Value) -> Value {
    let mut out = Map::new();
    if let Some(o) = v.as_object() {
        for (k, v) in o {
            if matches!(k.as_str(), "__proto__" | "constructor" | "prototype") { continue; }
            if v.is_boolean() || v.is_string() || v.is_number() {
                out.insert(k.clone(), v.clone());
            }
        }
    }
    Value::Object(out)
}

fn clip(v: Option<&Value>, max: usize) -> String {
    let s = match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    };
    s.trim().chars().take(max).collect()
}

fn to_int_or_null(v: Option<&Value>) -> Value {
    let n = match v {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => {
            let s = s.trim();
            if s.is_empty() || s == "?" { None } else { s.parse::<f64>().ok() }
        }
        _ => None,
    };
    match n {
        Some(n) if n.is_finite() && n.floor() >= 0.0 => json!(n.floor().min(999_999.0) as i64),
        _ => Value::Null,
    }
}

fn to_total_or_null(v: Option<&Value>) -> Value {
    match to_int_or_null(v) {
        Value::Number(n) if n.as_i64().unwrap_or(0) > 0 => Value::Number(n),
        _ => Value::Null,
    }
}

fn string_list(v: Option<&Value>, item_max: usize, max: usize) -> Vec<String> {
    v.and_then(Value::as_array)
        .map(|a| a.iter().map(|t| clip(Some(t), item_max)).filter(|s| !s.is_empty()).take(max).collect())
        .unwrap_or_default()
}

fn one_of(v: Option<&Value>, allowed: &[&str], default: &str) -> String {
    v.and_then(Value::as_str).filter(|s| allowed.contains(s)).unwrap_or(default).to_string()
}

pub(crate) fn sanitize_entry(raw: &Value) -> Option<Value> {
    let o = raw.as_object()?;
    let id = o
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| (1..=64).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-'))
        .map(String::from)
        .unwrap_or_else(|| {
            let mut b = [0u8; 8];
            rand::rng().fill_bytes(&mut b);
            hex::encode(b)
        });
    let title = clip(o.get("title"), 500);
    if title.is_empty() {
        return None;
    }
    let link = clip(o.get("link"), usize::MAX);
    let link = if link.len() >= 7 && (link[..7].eq_ignore_ascii_case("http://") || (link.len() >= 8 && link[..8].eq_ignore_ascii_case("https://"))) {
        link.chars().take(2000).collect()
    } else {
        String::new()
    };
    let thumb = clip(o.get("thumb"), usize::MAX);
    let tl = thumb.to_ascii_lowercase();
    let thumb = if ["http://", "https://", "/api/proxy-img?", "data:image/", "blob:"].iter().any(|p| tl.starts_with(p)) {
        thumb.chars().take(4000).collect()
    } else {
        String::new()
    };
    let date_added = o.get("dateAdded").filter(|v| v.as_f64().map(|n| n > 0.0).unwrap_or(false)).cloned().unwrap_or_else(|| json!(now_ms()));
    Some(json!({
        "id": id,
        "title": title,
        "author": clip(o.get("author"), 300),
        "link": link,
        "thumb": thumb,
        "status": one_of(o.get("status"), &["reading", "planning", "completed", "paused", "rereading", "dropped"], "planning"),
        "notes": clip(o.get("notes"), 5000),
        "progressType": one_of(o.get("progressType"), &["chapters", "volumes", "pages"], "chapters"),
        "chaptersRead": to_int_or_null(o.get("chaptersRead")),
        "chaptersTotal": to_total_or_null(o.get("chaptersTotal")),
        "volumesRead": to_int_or_null(o.get("volumesRead")),
        "volumesTotal": to_total_or_null(o.get("volumesTotal")),
        "pagesRead": to_int_or_null(o.get("pagesRead")),
        "pagesTotal": to_total_or_null(o.get("pagesTotal")),
        "tags": string_list(o.get("tags"), 100, 100),
        "altTitles": string_list(o.get("altTitles"), 500, 50),
        "lists": string_list(o.get("lists"), 40, 20),
        "latestChapter": o.get("latestChapter").and_then(Value::as_f64).filter(|n| n.is_finite() && *n >= 0.0 && *n < 1_000_000.0).map(|n| n.floor() as i64),
        "anilistId": o.get("anilistId").and_then(Value::as_i64).filter(|n| (1..2_147_483_648).contains(n)),
        "muId": o.get("muId").and_then(Value::as_i64).filter(|n| (1..=9_007_199_254_740_991).contains(n)),
        "malId": o.get("malId").and_then(Value::as_i64).filter(|n| (1..=9_007_199_254_740_991).contains(n)),
        "completedAt": o.get("completedAt").and_then(Value::as_f64).filter(|n| n.is_finite() && *n > 0.0).map(|n| n as i64),
        "pubStatus": o.get("pubStatus").and_then(Value::as_str).filter(|s| ["releasing", "finished", "hiatus", "cancelled", "upcoming"].contains(s)),
        "updatedAt": o.get("updatedAt").and_then(Value::as_f64).filter(|n| n.is_finite() && *n > 0.0).map(|n| n as i64),
        "noCheck": o.get("noCheck").and_then(Value::as_bool).unwrap_or(false),
        "dateAdded": date_added,
    }))
}

pub async fn save_data(State(st): State<S>, Extension(sess): Extension<Sess>, body: Bytes) -> Response {
    let body = match parse_body(&body) { Ok(b) => b, Err(r) => return r };
    let entries = body.get("entries");
    let settings = body.get("settings");
    let view = body.get("view");
    if entries.is_some_and(|e| !e.is_array()) {
        return err(StatusCode::BAD_REQUEST, "Entries must be an array.");
    }
    if settings.is_some_and(|s| !s.is_object()) {
        return err(StatusCode::BAD_REQUEST, "Settings must be an object.");
    }
    if view.is_some_and(|v| !matches!(v.as_str(), Some("list" | "compact" | "grid" | "links"))) {
        return err(StatusCode::BAD_REQUEST, "Invalid view value.");
    }
    let uid = sess.user_id().unwrap();
    let db = st.db.lock();
    let existing: Option<(String, String, String, i64)> = db
        .query_row("SELECT entries, settings, view, updated_at FROM user_data WHERE user_id = ?", [uid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .ok();

    // Optimistic concurrency: refuse to overwrite a library that changed since the client last saw it.
    if let (Some(_), Some((_, _, _, updated)), Some(base)) = (entries, &existing, body.get("baseUpdatedAt").and_then(Value::as_f64)) {
        if (*updated as f64) > base {
            return (StatusCode::CONFLICT, Json(json!({ "error": "Library changed on another device.", "conflict": true, "updatedAt": updated }))).into_response();
        }
    }

    let mut lib = crate::data::load_library(&db, uid);
    if let Some(Value::Array(a)) = entries {
        crate::data::replace_entries(&mut lib, a.iter().filter_map(sanitize_entry).collect());
    }
    let new_entries = Value::Array(lib.entries.clone()).to_string();
    let new_tombstones = Value::Array(lib.tombstones.clone()).to_string();
    let new_settings = match settings {
        Some(s) => sanitize_settings(s).to_string(),
        None => existing.as_ref().map(|e| e.1.clone()).unwrap_or_else(|| "{}".into()),
    };
    let new_view = match view {
        Some(v) => v.as_str().unwrap().to_string(),
        None => existing.as_ref().map(|e| e.2.clone()).unwrap_or_else(|| "grid".into()),
    };
    let now = chrono::Utc::now().timestamp();
    db.execute(
        "INSERT INTO user_data (user_id, entries, settings, view, updated_at, tombstones, rev) VALUES (?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT(user_id) DO UPDATE SET entries = excluded.entries, settings = excluded.settings,
           view = excluded.view, updated_at = excluded.updated_at, tombstones = excluded.tombstones,
           rev = user_data.rev + 1",
        params![uid, new_entries, new_settings, new_view, now, new_tombstones],
    )
    .ok();
    Json(json!({ "ok": true, "updatedAt": now, "rev": lib.rev + 1 })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entry_sanitising() {
        let e = sanitize_entry(&json!({"id":"a b","title":"  T  ","chaptersRead":"12","chaptersTotal":"?","volumesTotal":0,"status":"nope","link":"javascript:x","tags":[" a ",""]})).unwrap();
        assert_eq!(e["title"], "T");
        assert_eq!(e["chaptersRead"], 12);
        assert!(e["chaptersTotal"].is_null() && e["volumesTotal"].is_null());
        assert_eq!(e["status"], "planning");
        assert_eq!(e["link"], "");
        assert_eq!(e["tags"], json!(["a"]));
        assert_eq!(e["id"].as_str().unwrap().len(), 16);
        assert_eq!(sanitize_entry(&json!({"title":"t","anilistId":30013})).unwrap()["anilistId"], 30013);
        assert!(sanitize_entry(&json!({"title":"t","anilistId":-1})).unwrap()["anilistId"].is_null());
        let e = sanitize_entry(&json!({"title":"t","muId":51239621230i64,"pubStatus":"hiatus","updatedAt":1700000000000i64})).unwrap();
        assert_eq!((e["muId"].clone(), e["pubStatus"].clone(), e["updatedAt"].clone()), (json!(51239621230i64), json!("hiatus"), json!(1700000000000i64)));
        let e = sanitize_entry(&json!({"title":"t","muId":0,"pubStatus":"weird","updatedAt":-1})).unwrap();
        assert!(e["muId"].is_null() && e["pubStatus"].is_null() && e["updatedAt"].is_null());
        let e = sanitize_entry(&json!({"title":"t","lists":[" Favourites ","", "To buy"],"latestChapter":412.7,"malId":2,"completedAt":1700000000000i64})).unwrap();
        assert_eq!((e["lists"].clone(), e["latestChapter"].clone(), e["malId"].clone(), e["completedAt"].clone()), (json!(["Favourites", "To buy"]), json!(412), json!(2), json!(1700000000000i64)));
        let e = sanitize_entry(&json!({"title":"t","lists":"x","latestChapter":-1,"malId":0,"completedAt":0})).unwrap();
        assert!(e["lists"] == json!([]) && e["latestChapter"].is_null() && e["malId"].is_null() && e["completedAt"].is_null());
        assert!(sanitize_entry(&json!({"title":" "})).is_none());
        assert_eq!(sanitize_entry(&json!({"title":"t","noCheck":true})).unwrap()["noCheck"], true);
        assert_eq!(sanitize_entry(&json!({"title":"t","noCheck":"yes"})).unwrap()["noCheck"], false);
    }

    #[test]
    fn secret_roundtrip() {
        let k = [7u8; 32];
        let (ct, iv) = encrypt(&k, "abc123");
        assert_eq!(decrypt(&k, &ct, &iv).as_deref(), Some("abc123"));
        assert!(decrypt(&[8u8; 32], &ct, &iv).is_none());
    }
}
