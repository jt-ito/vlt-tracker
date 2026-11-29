//! Automatic database backups (SQLite `VACUUM INTO`, a consistent copy taken while the server runs)
//! and the admin endpoints to list, create and download them.
//!
//! Backups hold every user's library and password hashes, so they are admin-only.
//! They do not include `session.secret`; without it the saved NH key cannot be decrypted
//! (re-enter it after a restore), and nobody can forge a session from a backup.

use std::{path::PathBuf, time::Duration};

use axum::{
    extract::{Path, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde_json::{json, Value};

use crate::{api::require_admin, log, session::Sess, S};

fn env_num(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

fn dir(st: &S) -> PathBuf {
    st.data_dir.join("backups")
}

/// `users-YYYYMMDD-HHMMSS-mmm.db` only: keeps downloads from reaching any other file.
fn valid_name(n: &str) -> bool {
    n.starts_with("users-") && n.ends_with(".db") && n.len() < 64 && n.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'.')
}

/// (name, size, modified ms), newest first.
fn list(st: &S) -> Vec<(String, u64, i64)> {
    let mut out: Vec<(String, u64, i64)> = std::fs::read_dir(dir(st))
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| {
                    let name = e.file_name().to_string_lossy().into_owned();
                    let meta = e.metadata().ok()?;
                    let ms = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as i64;
                    valid_name(&name).then_some((name, meta.len(), ms))
                })
                .collect()
        })
        .unwrap_or_default();
    out.sort_by(|a, b| b.0.cmp(&a.0));
    out
}

pub fn run_backup(st: &S) -> Result<String, String> {
    let d = dir(st);
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    let name = format!("users-{}.db", chrono::Utc::now().format("%Y%m%d-%H%M%S-%3f"));
    let path = d.join(&name);
    st.db.lock().execute("VACUUM INTO ?1", [path.to_string_lossy().as_ref()]).map_err(|e| e.to_string())?;
    let keep = env_num("VLT_BACKUP_KEEP", 14).max(1) as usize;
    for (old, _, _) in list(st).into_iter().skip(keep) {
        let _ = std::fs::remove_file(d.join(old));
    }
    log("info", format_args!("backup written {name}"));
    Ok(name)
}

/// Back up on start-up if the newest copy is older than the interval, then re-check every 10 minutes.
/// `VLT_BACKUP_HOURS=0` turns this off.
pub async fn scheduler(st: S) {
    let hours = env_num("VLT_BACKUP_HOURS", 24);
    if hours == 0 {
        return;
    }
    let interval_ms = (hours * 3600 * 1000) as i64;
    loop {
        let newest = list(&st).first().map(|b| b.2);
        if newest.map(|t| crate::session::now_ms() - t >= interval_ms).unwrap_or(true) {
            let st2 = st.clone();
            match tokio::task::spawn_blocking(move || run_backup(&st2)).await {
                Ok(Err(e)) => log("error", format_args!("backup failed: {e}")),
                Err(e) => log("error", format_args!("backup task failed: {e}")),
                _ => {}
            }
        }
        tokio::time::sleep(Duration::from_secs(600)).await;
    }
}

fn listing(st: &S) -> Value {
    json!({ "backups": list(st).into_iter().map(|(name, size, modified)| json!({ "name": name, "size": size, "createdAt": modified })).collect::<Vec<_>>() })
}

pub async fn list_backups(State(st): State<S>, Extension(sess): Extension<Sess>) -> Response {
    if let Err(r) = require_admin(&st, &sess) { return r; }
    Json(listing(&st)).into_response()
}

pub async fn create_backup(State(st): State<S>, Extension(sess): Extension<Sess>) -> Response {
    if let Err(r) = require_admin(&st, &sess) { return r; }
    match run_backup(&st) {
        Ok(name) => {
            let mut l = listing(&st);
            l["created"] = json!(name);
            Json(l).into_response()
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": format!("Backup failed: {e}") }))).into_response(),
    }
}

pub async fn download_backup(State(st): State<S>, Extension(sess): Extension<Sess>, Path(name): Path<String>) -> Response {
    if let Err(r) = require_admin(&st, &sess) { return r; }
    if !valid_name(&name) {
        return StatusCode::NOT_FOUND.into_response();
    }
    match std::fs::read(dir(&st).join(&name)) {
        Ok(bytes) => ([(header::CONTENT_TYPE, "application/octet-stream".to_string()), (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}\""))], bytes).into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}
