//! VLT Tracker backend — Rust port of server.js. Same HTTP API, same SQLite schema,
//! same session cookie format, so the existing frontend and `data/` directory work unchanged.

mod api;
mod backup;
mod cf;
mod checker;
mod covers;
mod data;
mod net;
mod scrape;
mod session;

use std::{
    collections::HashMap,
    net::SocketAddr,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};

use parking_lot::Mutex;
use axum::{
    extract::{ConnectInfo, DefaultBodyLimit, Path, Request, State},
    http::{header, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Redirect, Response},
    routing::{any, delete, get, post},
    Extension, Json, Router,
};
use rusqlite::Connection;
use serde_json::json;
use session::Sess;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const ABSOLUTE_SESSION_MAX_MS: i64 = 7 * 24 * 60 * 60 * 1000;

pub struct Limiter {
    points: u32,
    window: Duration,
    hits: Mutex<HashMap<String, (u32, Instant)>>,
}

impl Limiter {
    fn new(points: u32, secs: u64) -> Self {
        Self { points, window: Duration::from_secs(secs), hits: Mutex::new(HashMap::new()) }
    }
    /// Returns false when the key is over its quota.
    pub fn consume(&self, key: &str) -> bool {
        let mut m = self.hits.lock();
        let now = Instant::now();
        m.retain(|_, (_, t)| now.duration_since(*t) < self.window);
        let e = m.entry(key.to_string()).or_insert((0, now));
        if e.0 >= self.points {
            return false;
        }
        e.0 += 1;
        true
    }
    pub fn delete(&self, key: &str) {
        self.hits.lock().remove(key);
    }
}

pub struct AppState {
    pub db: Mutex<Connection>,
    pub secret: String,
    pub https_required: bool,
    pub session_ttl_ms: i64,
    pub data_dir: PathBuf,
    pub headless: bool,
    pub login_limit: Limiter,
    pub setup_limit: Limiter,
    pub api_limit: Limiter,
    pub safe: reqwest::Client, // SSRF-guarded, for user-supplied URLs
    pub web: reqwest::Client,  // plain client, for fixed third-party APIs
    pub cf: Mutex<HashMap<String, cf::CfSession>>,
    pub dummy_hash: String,
}
pub type S = Arc<AppState>;

#[derive(Clone)]
pub struct ClientIp(pub String);

fn client_ip(h: &axum::http::HeaderMap, peer: SocketAddr) -> String {
    // `trust proxy 1`: the last X-Forwarded-For entry is the address our proxy saw.
    h.get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.rsplit(',').next())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| peer.ip().to_string())
}

const CSP: &str = "default-src 'self'; script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com; \
script-src-attr 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; \
font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: https:; \
connect-src 'self' https://api.mangadex.org https://graphql.anilist.co https://api.mangaupdates.com https://nhentai.net https://hitomi.la https://cdn.atsu.moe https://atsu.moe https://cloudflareinsights.com; \
object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

/// HTTPS redirect, session load/persist, and the security headers Helmet used to set.
async fn outer_mw(
    State(st): State<S>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    mut req: Request,
    next: Next,
) -> Response {
    let local = session::is_local_host(req.headers());
    let secure = req
        .headers()
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.split(',').next().unwrap_or("").trim() == "https")
        .unwrap_or(false);
    if st.https_required && !secure && !local {
        let host = req
            .headers()
            .get(header::HOST)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("localhost")
            .rsplit_once(':')
            .filter(|(_, p)| p.chars().all(|c| c.is_ascii_digit()))
            .map(|(h, _)| h.to_string())
            .unwrap_or_else(|| req.headers().get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("localhost").to_string());
        let pq = req.uri().path_and_query().map(|p| p.as_str()).unwrap_or("/");
        return Redirect::permanent(&format!("https://{host}{pq}")).into_response();
    }

    let ip = client_ip(req.headers(), peer);
    req.extensions_mut().insert(ClientIp(ip.clone()));
    let sess = Sess::load(&st, req.headers());
    req.extensions_mut().insert(sess.clone());

    let (method, path) = (req.method().clone(), req.uri().path().to_string());
    let started = Instant::now();
    let mut resp = next.run(req).await;
    sess.persist(&st, &mut resp);
    // API calls only (static files are noise, and the heartbeat polls auth/status constantly).
    // Paths are logged without query strings, since proxy URLs can carry tokens.
    if path.starts_with("/api/") && path != "/api/auth/status" {
        let status = resp.status().as_u16();
        let user = sess.user_id().map(|u| u.to_string()).unwrap_or_else(|| "-".into());
        let lvl = if status >= 500 { "error" } else if status >= 400 { "warn" } else { "info" };
        log(lvl, format_args!("{method} {path} {status} {}ms user={user} ip={ip}", started.elapsed().as_millis()));
    }

    let h = resp.headers_mut();
    let mut set = |k: &'static str, v: &'static str| {
        // handlers (e.g. the proxies) may set a stricter CSP of their own
        if !h.contains_key(k) {
            h.insert(k, HeaderValue::from_static(v));
        }
    };
    set("content-security-policy", CSP);
    set("x-frame-options", "DENY");
    set("x-content-type-options", "nosniff");
    set("referrer-policy", "strict-origin-when-cross-origin");
    set("x-dns-prefetch-control", "off");
    set("x-permitted-cross-domain-policies", "none");
    set("origin-agent-cluster", "?1");
    set("x-xss-protection", "0");
    set("x-download-options", "noopen");
    if st.https_required && secure {
        set("strict-transport-security", "max-age=31536000; includeSubDomains; preload");
    }
    if st.https_required && !local {
        // would break plain-http loopback use, where subresources must stay on http
        if let Some(v) = h.get_mut("content-security-policy") {
            if v.as_bytes() == CSP.as_bytes() {
                *v = HeaderValue::from_str(&format!("{CSP}; upgrade-insecure-requests")).unwrap();
            }
        }
    }
    resp
}

/// Equivalent of `requireAuth`: valid session, within the absolute lifetime, user still exists.
async fn require_auth(State(st): State<S>, Extension(sess): Extension<Sess>, req: Request, next: Next) -> Response {
    let is_api = req.uri().path().starts_with("/api/");
    let wants_html = req
        .headers()
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .map(|a| a.contains("html") || a.contains("*/*"))
        .unwrap_or(true);
    if let Some(uid) = sess.user_id() {
        if sess.created_at().map(|c| session::now_ms() - c > ABSOLUTE_SESSION_MAX_MS).unwrap_or(false) {
            sess.destroy();
            if !is_api && wants_html {
                return found("/login");
            }
            return (StatusCode::UNAUTHORIZED, Json(json!({"error": "Session expired. Please log in again.", "sessionExpired": true}))).into_response();
        }
        let exists = st
            .db
            .lock()
            .query_row("SELECT id FROM users WHERE id = ?", [uid], |_| Ok(()))
            .is_ok();
        if exists {
            return next.run(req).await;
        }
        sess.destroy();
    }
    if !is_api && wants_html {
        return found("/login");
    }
    (StatusCode::UNAUTHORIZED, Json(json!({"error": "Unauthenticated", "sessionExpired": true}))).into_response()
}

fn found(to: &str) -> Response {
    (StatusCode::FOUND, [(header::LOCATION, to.to_string())]).into_response()
}

/// Per-user limiter for the proxy / scraper endpoints, so one user's bulk import can't
/// starve another user behind the same proxy or NAT. Runs behind `require_auth`.
async fn rate_limit_api(State(st): State<S>, Extension(sess): Extension<Sess>, Extension(ip): Extension<ClientIp>, req: Request, next: Next) -> Response {
    let key = sess.user_id().map(|u| format!("user:{u}")).unwrap_or(ip.0);
    if !st.api_limit.consume(&key) {
        log("warn", format_args!("rate limit hit key={key} path={}", req.uri().path()));
        let mut r = (StatusCode::TOO_MANY_REQUESTS, Json(json!({"error": "Too many requests. Please slow down."}))).into_response();
        r.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from_static("60"));
        return r;
    }
    next.run(req).await
}

/// One line per event on stdout: `2026-01-01T00:00:00Z INFO  message`.
/// `VLT_LOG` = off | warn | info (default info).
pub fn log(level: &str, msg: std::fmt::Arguments) {
    let min = match std::env::var("VLT_LOG").as_deref() {
        Ok("off") => 3,
        Ok("warn") => 1,
        _ => 0,
    };
    let rank = match level { "warn" => 1, "error" => 2, _ => 0 };
    if rank >= min && min < 3 {
        println!("{} {:<5} {msg}", chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ"), level.to_uppercase());
    }
}

fn static_file(name: &'static str, embedded: &'static str, ctype: &'static str) -> Response {
    // VLT_STATIC_DIR lets you edit the UI without rebuilding the binary.
    let body = std::env::var("VLT_STATIC_DIR")
        .ok()
        .and_then(|d| std::fs::read_to_string(PathBuf::from(d).join(name)).ok())
        .unwrap_or_else(|| embedded.to_string());
    ([(header::CONTENT_TYPE, ctype), (header::CACHE_CONTROL, "no-cache")], body).into_response()
}

const STATIC_FILES: &[(&str, &str)] = &[
    ("css/app.css", include_str!("../../static/css/app.css")),
    ("img/nh-logo.svg", include_str!("../../static/img/nh-logo.svg")),
    ("js/account.js", include_str!("../../static/js/account.js")),
    ("js/batch.js", include_str!("../../static/js/batch.js")),
    ("js/cf.js", include_str!("../../static/js/cf.js")),
    ("js/fetch.js", include_str!("../../static/js/fetch.js")),
    ("js/import.js", include_str!("../../static/js/import.js")),
    ("js/importers.js", include_str!("../../static/js/importers.js")),
    ("js/init.js", include_str!("../../static/js/init.js")),
    ("js/lookup.js", include_str!("../../static/js/lookup.js")),
    ("js/refresh.js", include_str!("../../static/js/refresh.js")),
    ("js/safety.js", include_str!("../../static/js/safety.js")),
    ("js/search.js", include_str!("../../static/js/search.js")),
    ("js/collections.js", include_str!("../../static/js/collections.js")),
    ("js/tags.js", include_str!("../../static/js/tags.js")),
    ("js/stats.js", include_str!("../../static/js/stats.js")),
    ("js/exports.js", include_str!("../../static/js/exports.js")),
    ("js/a11y.js", include_str!("../../static/js/a11y.js")),
    ("js/icons.js", include_str!("../../static/js/icons.js")),
    ("js/dialog.js", include_str!("../../static/js/dialog.js")),
    ("js/modal.js", include_str!("../../static/js/modal.js")),
    ("js/dedupe.js", include_str!("../../static/js/dedupe.js")),
    ("js/render.js", include_str!("../../static/js/render.js")),
    ("js/scrape.js", include_str!("../../static/js/scrape.js")),
    ("js/sites.js", include_str!("../../static/js/sites.js")),
    ("js/state.js", include_str!("../../static/js/state.js")),
    ("js/sync.js", include_str!("../../static/js/sync.js")),
];

// Embedded UI assets (VLT_STATIC_DIR serves them from disk instead, for UI development).
async fn static_asset(Path(path): Path<String>) -> Response {
    let Some((name, embedded)) = STATIC_FILES.iter().find(|(n, _)| *n == path) else { return StatusCode::NOT_FOUND.into_response() };
    let ctype = if name.ends_with(".css") {
        "text/css; charset=utf-8"
    } else if name.ends_with(".svg") {
        "image/svg+xml"
    } else {
        "text/javascript; charset=utf-8"
    };
    let body = std::env::var("VLT_STATIC_DIR")
        .ok()
        .and_then(|d| std::fs::read_to_string(PathBuf::from(d).join("static").join(name)).ok())
        .unwrap_or_else(|| embedded.to_string());
    ([(header::CONTENT_TYPE, ctype), (header::CACHE_CONTROL, "no-cache")], body).into_response()
}

// PWA files are public: browsers fetch the manifest and service worker without credentials.
async fn pwa_manifest() -> Response {
    ([(header::CONTENT_TYPE, "application/manifest+json"), (header::CACHE_CONTROL, "no-cache")], include_str!("../../static/pwa/manifest.webmanifest")).into_response()
}

async fn pwa_sw() -> Response {
    (
        [(header::CONTENT_TYPE, "text/javascript; charset=utf-8"), (header::CACHE_CONTROL, "no-cache"), (header::HeaderName::from_static("service-worker-allowed"), "/")],
        include_str!("../../static/pwa/sw.js"),
    )
        .into_response()
}

async fn pwa_icon(Path(name): Path<String>) -> Response {
    let bytes: &'static [u8] = match name.as_str() {
        "icon-192.png" => include_bytes!("../../static/pwa/icon-192.png"),
        "icon-512.png" => include_bytes!("../../static/pwa/icon-512.png"),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    ([(header::CONTENT_TYPE, "image/png"), (header::CACHE_CONTROL, "public, max-age=86400")], bytes).into_response()
}

async fn index_page() -> Response {
    static_file("index.html", include_str!("../../index.html"), "text/html; charset=utf-8")
}

async fn login_page(Extension(sess): Extension<Sess>) -> Response {
    if sess.user_id().is_some() {
        return found("/");
    }
    static_file("login.html", include_str!("../../login.html"), "text/html; charset=utf-8")
}

async fn favicon() -> Response {
    static_file("favicon.svg", include_str!("../../favicon.svg"), "image/svg+xml")
}

// Unmatched paths 404 behind the auth layer (layers wrap the fallback too).
async fn not_found() -> StatusCode {
    StatusCode::NOT_FOUND
}

fn init_db(dir: &std::path::Path) -> Connection {
    std::fs::create_dir_all(dir).expect("create data dir");
    let db = Connection::open(dir.join("users.db")).expect("open users.db");
    db.pragma_update(None, "journal_mode", "WAL").ok();
    db.pragma_update(None, "foreign_keys", "ON").ok();
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS users (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           username TEXT UNIQUE NOT NULL COLLATE NOCASE,
           hash TEXT NOT NULL,
           is_admin INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
         );
         CREATE TABLE IF NOT EXISTS sessions (sid TEXT PRIMARY KEY, data TEXT NOT NULL, expire INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS secrets (
           user_id INTEGER NOT NULL, key_name TEXT NOT NULL, ciphertext TEXT NOT NULL, iv TEXT NOT NULL,
           PRIMARY KEY (user_id, key_name),
           FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
         );
         CREATE TABLE IF NOT EXISTS user_data (
           user_id INTEGER PRIMARY KEY,
           entries TEXT NOT NULL DEFAULT '[]',
           settings TEXT NOT NULL DEFAULT '{}',
           view TEXT NOT NULL DEFAULT 'grid',
           updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
           FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
         );
         CREATE TABLE IF NOT EXISTS snapshots (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           user_id INTEGER NOT NULL,
           label TEXT NOT NULL,
           created_at INTEGER NOT NULL,
           entries TEXT NOT NULL,
           count INTEGER NOT NULL DEFAULT 0,
           FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
         );
         CREATE TABLE IF NOT EXISTS chapter_checks (
           user_id INTEGER NOT NULL, entry_id TEXT NOT NULL, checked_at INTEGER NOT NULL, unchanged INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (user_id, entry_id),
           FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
         );",
    )
    .expect("create tables");
    // Per-entry sync (added after 2.0): library revision counter and delete markers.
    let _ = db.execute("ALTER TABLE user_data ADD COLUMN rev INTEGER NOT NULL DEFAULT 0", []);
    let _ = db.execute("ALTER TABLE user_data ADD COLUMN tombstones TEXT NOT NULL DEFAULT '[]'", []);
    // Migration for DBs that predate is_admin; the earliest user is always admin.
    let _ = db.execute("ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0", []);
    db.execute("UPDATE users SET is_admin = 1 WHERE id = (SELECT MIN(id) FROM users)", []).ok();
    db
}

fn load_secret(dir: &std::path::Path) -> String {
    let f = dir.join("session.secret");
    if let Ok(s) = std::fs::read_to_string(&f) {
        return s.trim().to_string();
    }
    use rand::Rng;
    let mut bytes = [0u8; 64];
    rand::rng().fill_bytes(&mut bytes);
    let s = hex::encode(bytes);
    std::fs::write(&f, &s).expect("write session.secret");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o600));
    }
    s
}

#[tokio::main]
async fn main() {
    let _ = rustls::crypto::ring::default_provider().install_default();

    let data_dir = std::env::var("VLT_DATA_DIR").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from("data"));
    let idle_min: i64 = std::env::var("SESSION_IDLE_MINUTES").ok().and_then(|v| v.parse().ok()).filter(|v| *v > 0).unwrap_or(60);
    let headless = std::path::Path::new("/.dockerenv").exists()
        || std::env::var("DOCKER").map(|v| v == "1").unwrap_or(false)
        || (cfg!(target_os = "linux") && std::env::var("DISPLAY").is_err());

    let dummy_hash = tokio::task::spawn_blocking(|| bcrypt::hash("vlt-timing-equaliser", 12).unwrap()).await.unwrap();

    let st: S = Arc::new(AppState {
        db: Mutex::new(init_db(&data_dir)),
        secret: load_secret(&data_dir),
        https_required: std::env::var("VLT_HTTPS").map(|v| v != "false").unwrap_or(true),
        session_ttl_ms: idle_min * 60 * 1000,
        data_dir,
        headless,
        login_limit: Limiter::new(10, 15 * 60),
        setup_limit: Limiter::new(5, 15 * 60),
        api_limit: Limiter::new(
            std::env::var("VLT_API_RATE_PER_MIN").ok().and_then(|v| v.parse().ok()).filter(|v| *v > 0).unwrap_or(120),
            60,
        ),
        safe: net::safe_client(),
        web: reqwest::Client::builder().pool_idle_timeout(std::time::Duration::from_secs(20)).tcp_keepalive(std::time::Duration::from_secs(30)).connect_timeout(std::time::Duration::from_secs(9)).build().expect("http client"),
        cf: Mutex::new(HashMap::new()),
        dummy_hash,
    });

    tokio::spawn(backup::scheduler(st.clone()));
    tokio::spawn(checker::scheduler(st.clone()));

    // Purge expired sessions every minute; reap stale Cloudflare browser sessions.
    {
        let st = st.clone();
        tokio::spawn(async move {
            let mut t = tokio::time::interval(Duration::from_secs(60));
            loop {
                t.tick().await;
                st.db.lock().execute("DELETE FROM sessions WHERE expire < ?", [session::now_ms()]).ok();
                cf::reap(&st).await;
            }
        });
    }

    let limited = Router::new()
        .route("/api/proxy", get(scrape::proxy))
        .route("/api/proxy-img", get(scrape::proxy_img))
        .route("/api/hitomi/{id}", get(scrape::hitomi))
        .route("/api/atsu/{id}", get(scrape::atsu))
        .route("/api/mangaupdates/search", any(scrape::mu_search))
        .route("/api/mangaupdates/series/{id}", get(scrape::mu_series))
        .route("/api/mangaupdates/series/{id}/categories", get(scrape::mu_series))
        .route("/api/nh/search", get(scrape::nh_search))
        .route("/api/nh/{id}", get(scrape::nh_gallery))
        .route("/api/cf-open", post(cf::open))
        .route("/api/cf-click/{id}", post(cf::click))
        .route("/api/cf-close/{id}", post(cf::close))
        .layer(middleware::from_fn_with_state(st.clone(), rate_limit_api));

    let authed = Router::new()
        .route("/", get(index_page))
        .route("/index.html", get(index_page))
        .route("/static/{*path}", get(static_asset))
        .route("/api/auth/users", get(api::list_users).post(api::create_user))
        .route("/api/auth/users/{id}", delete(api::delete_user))
        .route("/api/secrets/{name}", post(api::save_secret).delete(api::delete_secret))
        .route("/api/secrets/{name}/status", get(api::secret_status))
        .route("/api/data", get(api::get_data).put(api::save_data).post(api::save_data))
        .route("/api/data/version", get(data::version))
        .route("/api/entries", axum::routing::patch(data::patch_entries))
        .route("/api/me/export", get(data::export_me))
        .route("/api/snapshots", get(data::list_snapshots).post(data::create_snapshot))
        .route("/api/snapshots/{id}", delete(data::delete_snapshot))
        .route("/api/snapshots/{id}/restore", post(data::restore_snapshot))
        .route("/api/admin/backups", get(backup::list_backups).post(backup::create_backup))
        .route("/api/admin/backups/{name}", get(backup::download_backup))
        .route("/api/cf-result/{id}", get(cf::result))
        .merge(limited)
        .fallback(not_found)
        .layer(middleware::from_fn_with_state(st.clone(), require_auth));

    let app = Router::new()
        .route("/api/auth/status", get(api::auth_status))
        .route("/api/auth/setup", post(api::setup))
        .route("/api/auth/login", post(api::login))
        .route("/api/auth/logout", post(api::logout))
        .route("/manifest.webmanifest", get(pwa_manifest))
        .route("/sw.js", get(pwa_sw))
        .route("/icons/{name}", get(pwa_icon))
        .route("/favicon.svg", get(favicon))
        .route("/favicon.ico", get(favicon))
        .route("/login", get(login_page))
        .merge(authed)
        .layer(DefaultBodyLimit::max(10 * 1024 * 1024))
        .layer(middleware::from_fn_with_state(st.clone(), outer_mw))
        .with_state(st.clone());

    let port: u16 = std::env::var("PORT").or_else(|_| std::env::var("VLT_INTERNAL_PORT")).ok().and_then(|p| p.parse().ok()).unwrap_or(3000);
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await.unwrap_or_else(|e| panic!("cannot bind port {port}: {e} (is another copy already running?)"));
    // "localhost" can resolve to ::1 first; best-effort, since some OSes already dual-stack the v4 socket
    let listener6 = tokio::net::TcpListener::bind(("::", port)).await.ok();
    let url = format!("http://localhost:{port}");
    println!("\n📚 VLT Tracker {VERSION} running at {url}\n");
    if !st.headless {
        let _ = if cfg!(windows) {
            std::process::Command::new("cmd").args(["/C", "start", "", &url]).spawn()
        } else if cfg!(target_os = "macos") {
            std::process::Command::new("open").arg(&url).spawn()
        } else {
            std::process::Command::new("xdg-open").arg(&url).spawn()
        };
    }
    let svc = app.into_make_service_with_connect_info::<SocketAddr>();
    if let Some(l6) = listener6 {
        tokio::spawn(std::future::IntoFuture::into_future(axum::serve(l6, svc.clone())));
    }
    axum::serve(listener, svc).await.unwrap();
}
