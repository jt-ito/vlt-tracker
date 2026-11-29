//! Per-entry library sync, restore points ("snapshots") and the per-user data export.
//!
//! The library is still stored as one JSON array per user, but writes arrive as small
//! `PATCH /api/entries` batches that the server merges entry by entry:
//!   * every entry carries an `updatedAt` (ms). A client sends the `updatedAt` it last saw as
//!     `baseUpdatedAt`; if the server's copy has moved on, the server keeps its copy and says so.
//!   * deletes leave a tombstone for 90 days so other devices learn about them.
//!   * `rev` increases on every library write; clients poll `/api/data/version` for it.

use std::collections::HashMap;

use axum::{
    body::Bytes,
    extract::{Path, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

use crate::{
    api::{parse_body, sanitize_entry},
    session::{now_ms, Sess},
    S,
};

const TOMBSTONE_TTL_MS: i64 = 90 * 24 * 60 * 60 * 1000;
const MAX_SNAPSHOTS: i64 = 10;
const MAX_BATCH: usize = 5000;

pub struct Library {
    pub entries: Vec<Value>,
    pub tombstones: Vec<Value>,
    pub rev: i64,
}

fn parse_array(s: &str) -> Vec<Value> {
    serde_json::from_str::<Value>(s).ok().and_then(|v| v.as_array().cloned()).unwrap_or_default()
}

pub fn load_library(db: &Connection, uid: i64) -> Library {
    let row = db
        .query_row("SELECT entries, tombstones, rev FROM user_data WHERE user_id = ?", [uid], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?))
        })
        .ok();
    match row {
        Some((e, t, rev)) => Library { entries: parse_array(&e), tombstones: parse_array(&t), rev },
        None => Library { entries: vec![], tombstones: vec![], rev: 0 },
    }
}

/// Writes entries + tombstones and bumps `rev`; returns the new rev.
pub fn store_library(db: &Connection, uid: i64, lib: &mut Library) -> i64 {
    let cutoff = now_ms() - TOMBSTONE_TTL_MS;
    lib.tombstones.retain(|t| t["deletedAt"].as_i64().unwrap_or(0) >= cutoff);
    db.execute(
        "INSERT INTO user_data (user_id, entries, tombstones, rev, updated_at) VALUES (?1, ?2, ?3, 1, ?4)
         ON CONFLICT(user_id) DO UPDATE SET entries = excluded.entries, tombstones = excluded.tombstones,
           rev = user_data.rev + 1, updated_at = excluded.updated_at",
        params![uid, Value::Array(lib.entries.clone()).to_string(), Value::Array(lib.tombstones.clone()).to_string(), chrono::Utc::now().timestamp()],
    )
    .ok();
    lib.rev += 1;
    lib.rev
}

fn id_of(e: &Value) -> &str {
    e["id"].as_str().unwrap_or("")
}

fn add_tombstone(lib: &mut Library, id: &str) {
    lib.tombstones.retain(|t| t["id"] != id);
    lib.tombstones.push(json!({ "id": id, "deletedAt": now_ms() }));
}

/// Replace the whole entry list (legacy PUT, restore points): removed ids get tombstones,
/// ids that come back lose theirs.
pub fn replace_entries(lib: &mut Library, new_entries: Vec<Value>) {
    let keep: std::collections::HashSet<String> = new_entries.iter().map(|e| id_of(e).to_string()).collect();
    let removed: Vec<String> = lib.entries.iter().map(|e| id_of(e).to_string()).filter(|id| !keep.contains(id)).collect();
    for id in removed {
        add_tombstone(lib, &id);
    }
    lib.tombstones.retain(|t| !keep.contains(t["id"].as_str().unwrap_or("")));
    lib.entries = new_entries;
}

// ── GET /api/data/version ───────────────────────────────────────────────────

pub async fn version(State(st): State<S>, Extension(sess): Extension<Sess>) -> Response {
    let lib = load_library(&st.db.lock(), sess.user_id().unwrap());
    Json(json!({ "rev": lib.rev })).into_response()
}

// ── PATCH /api/entries ──────────────────────────────────────────────────────

pub async fn patch_entries(State(st): State<S>, Extension(sess): Extension<Sess>, body: Bytes) -> Response {
    let body = match parse_body(&body) { Ok(b) => b, Err(r) => return r };
    let upserts = body["upserts"].as_array().cloned().unwrap_or_default();
    let deletes: Vec<String> = body["deletes"].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect()).unwrap_or_default();
    if upserts.len() > MAX_BATCH || deletes.len() > MAX_BATCH {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "Too many entries in one request." }))).into_response();
    }
    let uid = sess.user_id().unwrap();
    let mut db = st.db.lock();
    let tx = db.transaction().unwrap();
    let mut lib = load_library(&tx, uid);
    let now = now_ms();

    let mut index: HashMap<String, usize> = lib.entries.iter().enumerate().map(|(i, e)| (id_of(e).to_string(), i)).collect();
    let (mut applied, mut conflicts, mut deleted) = (Vec::new(), Vec::new(), Vec::new());

    for raw in &upserts {
        let Some(mut clean) = sanitize_entry(raw) else { continue };
        let id = id_of(&clean).to_string();
        let base = raw["baseUpdatedAt"].as_i64().unwrap_or(0);
        let tombstoned = lib.tombstones.iter().any(|t| t["id"] == id.as_str());
        let existing = index.get(&id).copied();

        if existing.is_none() && tombstoned && base > 0 {
            // someone deleted it after this client last saw it
            conflicts.push(json!({ "id": id, "server": null }));
            continue;
        }
        let server_updated = existing.map(|i| lib.entries[i]["updatedAt"].as_i64().unwrap_or(0)).unwrap_or(0);
        if let Some(i) = existing {
            if base != server_updated {
                conflicts.push(json!({ "id": id, "server": lib.entries[i].clone() }));
                continue;
            }
        }
        // client clocks only order edits; never trust a timestamp from the future, and always move forward
        let claimed = clean["updatedAt"].as_i64().filter(|t| *t > 0 && *t <= now + 5 * 60 * 1000).unwrap_or(now);
        clean["updatedAt"] = json!(claimed.max(server_updated + 1));
        match existing {
            Some(i) => lib.entries[i] = clean.clone(),
            None => {
                index.insert(id.clone(), lib.entries.len());
                lib.entries.push(clean.clone());
            }
        }
        lib.tombstones.retain(|t| t["id"] != id.as_str());
        applied.push(clean);
    }

    let mut removed_ids = Vec::new();
    for id in &deletes {
        if index.contains_key(id) {
            removed_ids.push(id.clone());
        }
    }
    if !removed_ids.is_empty() {
        let gone: std::collections::HashSet<&str> = removed_ids.iter().map(String::as_str).collect();
        lib.entries.retain(|e| !gone.contains(id_of(e)));
        for id in &removed_ids {
            add_tombstone(&mut lib, id);
            deleted.push(id.clone());
        }
    }

    let rev = if applied.is_empty() && deleted.is_empty() { lib.rev } else { store_library(&tx, uid, &mut lib) };
    tx.commit().unwrap();
    Json(json!({ "ok": true, "rev": rev, "applied": applied, "deleted": deleted, "conflicts": conflicts })).into_response()
}

// ── Restore points ──────────────────────────────────────────────────────────

pub fn snapshot_now(db: &Connection, uid: i64, label: &str) -> Option<i64> {
    let lib = load_library(db, uid);
    db.execute(
        "INSERT INTO snapshots (user_id, label, created_at, entries, count) VALUES (?, ?, ?, ?, ?)",
        params![uid, label.chars().take(120).collect::<String>(), now_ms(), Value::Array(lib.entries.clone()).to_string(), lib.entries.len() as i64],
    )
    .ok()?;
    let id = db.last_insert_rowid();
    db.execute(
        "DELETE FROM snapshots WHERE user_id = ?1 AND id NOT IN (SELECT id FROM snapshots WHERE user_id = ?1 ORDER BY id DESC LIMIT ?2)",
        params![uid, MAX_SNAPSHOTS],
    )
    .ok();
    Some(id)
}

pub async fn create_snapshot(State(st): State<S>, Extension(sess): Extension<Sess>, body: Bytes) -> Response {
    let body = match parse_body(&body) { Ok(b) => b, Err(r) => return r };
    let label = body["label"].as_str().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("Restore point");
    let uid = sess.user_id().unwrap();
    let db = st.db.lock();
    let Some(id) = snapshot_now(&db, uid, label) else {
        return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": "Could not create restore point." }))).into_response();
    };
    Json(json!({ "ok": true, "id": id })).into_response()
}

pub async fn list_snapshots(State(st): State<S>, Extension(sess): Extension<Sess>) -> Response {
    let db = st.db.lock();
    let mut stmt = db.prepare("SELECT id, label, created_at, count FROM snapshots WHERE user_id = ? ORDER BY id DESC").unwrap();
    let rows: Vec<Value> = stmt
        .query_map([sess.user_id().unwrap()], |r| Ok(json!({ "id": r.get::<_, i64>(0)?, "label": r.get::<_, String>(1)?, "createdAt": r.get::<_, i64>(2)?, "count": r.get::<_, i64>(3)? })))
        .unwrap()
        .filter_map(Result::ok)
        .collect();
    Json(json!({ "snapshots": rows })).into_response()
}

pub async fn delete_snapshot(State(st): State<S>, Extension(sess): Extension<Sess>, Path(id): Path<i64>) -> Response {
    st.db.lock().execute("DELETE FROM snapshots WHERE id = ? AND user_id = ?", params![id, sess.user_id().unwrap()]).ok();
    Json(json!({ "ok": true })).into_response()
}

pub async fn restore_snapshot(State(st): State<S>, Extension(sess): Extension<Sess>, Path(id): Path<i64>) -> Response {
    let uid = sess.user_id().unwrap();
    let mut db = st.db.lock();
    let tx = db.transaction().unwrap();
    let row: Option<(String, String)> = tx
        .query_row("SELECT entries, label FROM snapshots WHERE id = ? AND user_id = ?", params![id, uid], |r| Ok((r.get(0)?, r.get(1)?)))
        .ok();
    let Some((entries, label)) = row else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "Restore point not found." }))).into_response();
    };
    // restoring is itself undoable
    snapshot_now(&tx, uid, &format!("Before restoring \"{label}\""));
    let mut lib = load_library(&tx, uid);
    let restored = parse_array(&entries);
    let count = restored.len();
    replace_entries(&mut lib, restored);
    let rev = store_library(&tx, uid, &mut lib);
    tx.commit().unwrap();
    Json(json!({ "ok": true, "rev": rev, "count": count })).into_response()
}

// ── Download my data ────────────────────────────────────────────────────────

pub async fn export_me(State(st): State<S>, Extension(sess): Extension<Sess>) -> Response {
    let uid = sess.user_id().unwrap();
    let db = st.db.lock();
    let username: String = db.query_row("SELECT username FROM users WHERE id = ?", [uid], |r| r.get(0)).unwrap_or_default();
    let lib = load_library(&db, uid);
    let (settings, view): (String, String) = db
        .query_row("SELECT settings, view FROM user_data WHERE user_id = ?", [uid], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap_or_else(|_| ("{}".into(), "grid".into()));
    let body = json!({
        "app": "vlt-tracker",
        "version": crate::VERSION,
        "exportedAt": now_ms(),
        "username": username,
        "entries": lib.entries,
        "settings": serde_json::from_str::<Value>(&settings).unwrap_or(json!({})),
        "view": view,
    });
    let safe: String = username.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').collect();
    let name = format!("vlt-tracker-{}-{}.json", if safe.is_empty() { "user" } else { &safe }, chrono::Utc::now().format("%Y-%m-%d"));
    (
        [(header::CONTENT_TYPE, "application/json".to_string()), (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}\""))],
        serde_json::to_string_pretty(&body).unwrap(),
    )
        .into_response()
}
