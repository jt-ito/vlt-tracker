//! Cloudflare challenge solving through a managed Chromium instance.
//! Desktop: a visible window the user can interact with. Docker/headless: runs silently,
//! auto-clicks the Turnstile checkbox, and streams screenshots the UI can click on.

use std::{
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

use axum::{
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Extension, Json,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use chromiumoxide::{
    browser::{Browser, BrowserConfig},
    cdp::browser_protocol::page::CaptureScreenshotFormat,
    handler::viewport::Viewport,
    layout::Point,
    page::{Page, ScreenshotParams},
};
use futures::StreamExt;
use serde_json::{json, Value};
use tokio::sync::Mutex as AsyncMutex;

use crate::{net::is_safe_url, scrape::is_cloudflare_page, session::{now_ms, Sess}, S};

const MAX_AGE_MS: i64 = 10 * 60 * 1000;

pub struct CfSession {
    user_id: i64,
    status: String,
    message: Option<String>,
    error: Option<String>,
    screenshot: Option<String>,
    html: Option<String>,
    created_at: i64,
    browser: Option<Arc<AsyncMutex<Browser>>>,
    page: Option<Page>,
}

fn upd(st: &S, id: &str, f: impl FnOnce(&mut CfSession)) {
    if let Some(s) = st.cf.lock().get_mut(id) {
        f(s);
    }
}

fn exists(st: &S, id: &str) -> bool {
    st.cf.lock().contains_key(id)
}

async fn close_browser(b: Option<Arc<AsyncMutex<Browser>>>) {
    if let Some(b) = b {
        let _ = b.lock().await.close().await;
    }
}

/// Close and forget sessions that outlived any plausible solve attempt.
pub async fn reap(st: &S) {
    let stale: Vec<_> = {
        let mut m = st.cf.lock();
        let ids: Vec<String> = m.iter().filter(|(_, s)| now_ms() - s.created_at > MAX_AGE_MS).map(|(k, _)| k.clone()).collect();
        ids.into_iter().filter_map(|k| m.remove(&k)).collect()
    };
    for s in stale {
        close_browser(s.browser).await;
    }
}

fn find_chrome(st: &S) -> Option<PathBuf> {
    if let Ok(p) = std::env::var("CHROME_PATH") {
        if std::path::Path::new(&p).exists() {
            return Some(p.into());
        }
    }
    let exe = if cfg!(windows) { "chrome.exe" } else { "chrome" };
    // Auto-downloaded copy: data/.chromium/chrome/<platform-version>/<chrome-folder>/chrome[.exe]
    if let Ok(vers) = std::fs::read_dir(st.data_dir.join(".chromium").join("chrome")) {
        for ver in vers.flatten().filter(|v| v.path().is_dir()) {
            if let Ok(subs) = std::fs::read_dir(ver.path()) {
                for sub in subs.flatten() {
                    let c = sub.path().join(exe);
                    if c.exists() {
                        return Some(c);
                    }
                }
            }
        }
    }
    let env = |k: &str| std::env::var(k).unwrap_or_default();
    let (local, pf, pf86) = (env("LOCALAPPDATA"), r"C:\Program Files", r"C:\Program Files (x86)");
    [
        format!(r"{local}\Google\Chrome\Application\chrome.exe"),
        format!(r"{pf}\Google\Chrome\Application\chrome.exe"),
        format!(r"{pf86}\Google\Chrome\Application\chrome.exe"),
        format!(r"{local}\Chromium\Application\chrome.exe"),
        format!(r"{pf86}\Microsoft\Edge\Application\msedge.exe"),
        format!(r"{pf}\Microsoft\Edge\Application\msedge.exe"),
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".into(),
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge".into(),
        "/usr/bin/chromium-browser".into(),
        "/usr/bin/chromium".into(),
        "/usr/bin/google-chrome".into(),
    ]
    .into_iter()
    .map(PathBuf::from)
    .find(|p| p.exists())
}

/// Downloads stable Chrome-for-Testing into data/.chromium/ (same layout puppeteer used).
async fn download_chrome(st: &S, id: &str) -> Result<PathBuf, String> {
    let platform = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", _) => "win64",
        ("linux", "x86_64") => "linux64",
        ("macos", "aarch64") => "mac-arm64",
        ("macos", _) => "mac-x64",
        _ => return Err("Unsupported platform for Chrome download".into()),
    };
    let meta: Value = st
        .web
        .get("https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json")
        .send()
        .await
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    let stable = &meta["channels"]["Stable"];
    let version = stable["version"].as_str().ok_or("No stable Chrome version")?;
    let url = stable["downloads"]["chrome"]
        .as_array()
        .and_then(|a| a.iter().find(|d| d["platform"] == platform))
        .and_then(|d| d["url"].as_str())
        .ok_or("No Chrome build for this platform")?
        .to_string();

    let root = st.data_dir.join(".chromium");
    let dest = root.join("chrome").join(format!("{platform}-{version}"));
    let _ = std::fs::remove_dir_all(&dest); // partial extraction from a failed run
    std::fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
    let zip_path = root.join("chrome-download.zip");

    let mut resp = st.web.get(&url).send().await.map_err(|e| e.to_string())?;
    let total = resp.content_length().unwrap_or(0);
    let mut file = tokio::fs::File::create(&zip_path).await.map_err(|e| e.to_string())?;
    let (mut done, mut last_pct) = (0u64, 101u64);
    upd(st, id, |s| { s.status = "downloading".into(); s.message = Some("Downloading browser (0%)…".into()); });
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
        tokio::io::AsyncWriteExt::write_all(&mut file, &chunk).await.map_err(|e| e.to_string())?;
        done += chunk.len() as u64;
        let pct = if total > 0 { done * 100 / total } else { 0 };
        if pct != last_pct {
            last_pct = pct;
            upd(st, id, |s| s.message = Some(format!("Downloading browser ({pct}%)…")));
        }
    }
    drop(file);
    upd(st, id, |s| s.message = Some("Unpacking browser…".into()));
    let (zp, d) = (zip_path.clone(), dest.clone());
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let f = std::fs::File::open(&zp).map_err(|e| e.to_string())?;
        zip::ZipArchive::new(f).map_err(|e| e.to_string())?.extract(&d).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    let _ = std::fs::remove_file(&zip_path);
    find_chrome(st).ok_or_else(|| "Browser downloaded but executable not found".into())
}

// ─── Routes ─────────────────────────────────────────────────────────────────

pub async fn open(State(st): State<S>, Extension(sess): Extension<Sess>, body: Bytes) -> Response {
    let url = serde_json::from_slice::<Value>(&body).ok().and_then(|v| v.get("url").and_then(Value::as_str).map(String::from));
    let Some(url) = url else { return bad("Invalid or restricted URL") };
    if !is_safe_url(&url).await {
        return bad("Invalid or restricted URL");
    }
    let uid = sess.user_id().unwrap();
    let id = {
        let mut m = st.cf.lock();
        // Prevent DoS via concurrent browser instances per user
        if m.values().filter(|s| s.user_id == uid && (s.status == "open" || s.status == "downloading")).count() >= 2 {
            return (StatusCode::TOO_MANY_REQUESTS, Json(json!({ "error": "Too many concurrent browser sessions. Please wait." }))).into_response();
        }
        let id = uuid();
        m.insert(id.clone(), CfSession { user_id: uid, status: "open".into(), message: None, error: None, screenshot: None, html: None, created_at: now_ms(), browser: None, page: None });
        id
    };
    let (st2, id2) = (st.clone(), id.clone());
    tokio::spawn(async move {
        if let Err(e) = run(&st2, &id2, &url).await {
            let browser = st2.cf.lock().get_mut(&id2).and_then(|s| s.browser.take());
            close_browser(browser).await;
            upd(&st2, &id2, |s| { s.status = "error".into(); s.error = Some(e); });
        }
    });
    Json(json!({ "sessionId": id, "headless": st.headless })).into_response()
}

fn bad(msg: &str) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({ "error": msg }))).into_response()
}

fn uuid() -> String {
    use rand::Rng;
    let mut b = [0u8; 16];
    rand::rng().fill_bytes(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = hex::encode(b);
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

async fn run(st: &S, id: &str, url: &str) -> Result<(), String> {
    let exe = match find_chrome(st) {
        Some(p) => p,
        None => {
            upd(st, id, |s| { s.status = "downloading".into(); s.message = Some("Downloading browser (first time only)…".into()); });
            download_chrome(st, id).await.map_err(|e| format!("Could not download browser automatically: {e}"))?
        }
    };
    upd(st, id, |s| { s.status = "open".into(); s.message = None; });

    let profile = std::env::temp_dir().join(format!("vlt-cf-{id}"));
    let mut cfg = BrowserConfig::builder()
        .chrome_executable(exe)
        .user_data_dir(&profile)
        .arg("--disable-blink-features=AutomationControlled");
    cfg = if st.headless {
        cfg.new_headless_mode()
            .no_sandbox()
            .args(["--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"])
            .window_size(1280, 800)
            .viewport(Viewport { width: 1280, height: 800, device_scale_factor: None, emulating_mobile: false, is_landscape: false, has_touch: false })
    } else {
        cfg.with_head().window_size(1100, 800).arg("--window-position=80,80").viewport(None)
    };
    let (browser, mut handler) = Browser::launch(cfg.build()?).await.map_err(|e| e.to_string())?;
    tokio::spawn(async move {
        while let Some(h) = handler.next().await {
            if h.is_err() {
                break;
            }
        }
    });
    let browser = Arc::new(AsyncMutex::new(browser));
    let page = browser.lock().await.new_page("about:blank").await.map_err(|e| e.to_string())?;
    upd(st, id, |s| { s.browser = Some(browser.clone()); s.page = Some(page.clone()); });

    // Mask automation signals to improve bypass success
    page.evaluate_on_new_document("Object.defineProperty(navigator, 'webdriver', { get: () => undefined });").await.map_err(|e| e.to_string())?;
    tokio::time::timeout(Duration::from_secs(90), page.goto(url)).await.map_err(|_| "Navigation timed out".to_string())?.map_err(|e| e.to_string())?;

    let max_tries = if st.headless { 60 } else { 150 }; // 2 min headless, 5 min interactive
    let mut result: Result<(), String> = Err(if st.headless {
        "Automatic bypass timed out. You can open the URL in your browser and paste the HTML below to import.".into()
    } else {
        "Timed out waiting for Cloudflare bypass".into()
    });
    for _ in 0..max_tries {
        tokio::time::sleep(Duration::from_secs(2)).await;
        if !exists(st, id) {
            result = Ok(()); // closed by the user
            break;
        }
        // 1. Click the Turnstile checkbox (left side of the widget iframe) if present
        let rect = page
            .evaluate("(() => { const f = document.querySelector('iframe[src*=\"challenges.cloudflare.com\"]'); if (!f) return null; const r = f.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; })()")
            .await
            .ok()
            .and_then(|r| r.into_value::<Option<Vec<f64>>>().ok().flatten());
        if let Some([x, y, w, h]) = rect.as_deref().and_then(|r| <&[f64; 4]>::try_from(r).ok()).copied() {
            if w > 0.0 && h > 0.0 {
                let _ = page.click(Point::new(x + 30.0, y + h / 2.0)).await;
            }
        }
        // 2. Screenshot for the remote interactive view
        if let Ok(buf) = shot(&page).await {
            upd(st, id, |s| s.screenshot = Some(buf));
        }
        // 3. Has the challenge resolved?
        let title = page.get_title().await.ok().flatten().unwrap_or_default();
        if title.to_lowercase().contains("just a moment") {
            continue;
        }
        let html = page.content().await.map_err(|e| e.to_string())?;
        if is_cloudflare_page(&html) {
            continue;
        }
        upd(st, id, |s| { s.status = "done".into(); s.html = Some(html); });
        result = Ok(());
        break;
    }
    tokio::time::sleep(Duration::from_secs(1)).await;
    close_browser(Some(browser)).await;
    let _ = std::fs::remove_dir_all(&profile);
    result
}

async fn shot(page: &Page) -> Result<String, String> {
    let buf = page
        .screenshot(ScreenshotParams::builder().format(CaptureScreenshotFormat::Jpeg).quality(55).build())
        .await
        .map_err(|e| e.to_string())?;
    Ok(STANDARD.encode(buf))
}

fn owned(st: &S, id: &str, uid: i64) -> Result<bool, Response> {
    match st.cf.lock().get(id) {
        None => Ok(false),
        Some(s) if s.user_id != uid => Err((StatusCode::FORBIDDEN, Json(json!({ "error": "Unauthorized access." }))).into_response()),
        Some(_) => Ok(true),
    }
}

pub async fn click(State(st): State<S>, Extension(sess): Extension<Sess>, Path(id): Path<String>, body: Bytes) -> Response {
    let page = st.cf.lock().get(&id).and_then(|s| s.page.clone());
    let Some(page) = page else { return (StatusCode::NOT_FOUND, Json(json!({ "error": "Session not active" }))).into_response() };
    if let Err(r) = owned(&st, &id, sess.user_id().unwrap()) { return r; }
    let v: Value = serde_json::from_slice(&body).unwrap_or(json!({}));
    let (Some(x), Some(y)) = (v["x"].as_f64(), v["y"].as_f64()) else { return bad("Invalid coordinates") };
    let res = async {
        page.click(Point::new(x.round(), y.round())).await.map_err(|e| e.to_string())?;
        tokio::time::sleep(Duration::from_millis(600)).await;
        shot(&page).await
    }
    .await;
    match res {
        Ok(s) => {
            upd(&st, &id, |c| c.screenshot = Some(s.clone()));
            Json(json!({ "success": true, "screenshot": s })).into_response()
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))).into_response(),
    }
}

pub async fn close(State(st): State<S>, Extension(sess): Extension<Sess>, Path(id): Path<String>) -> Response {
    match owned(&st, &id, sess.user_id().unwrap()) {
        Err(r) => return r,
        Ok(false) => return Json(json!({ "ok": true })).into_response(),
        Ok(true) => {}
    }
    let s = st.cf.lock().remove(&id);
    if let Some(s) = s {
        close_browser(s.browser).await;
    }
    Json(json!({ "ok": true })).into_response()
}

pub async fn result(State(st): State<S>, Extension(sess): Extension<Sess>, Path(id): Path<String>) -> Response {
    let uid = sess.user_id().unwrap();
    let out = {
        let m = st.cf.lock();
        let Some(s) = m.get(&id) else { return Json(json!({ "status": "notfound" })).into_response() };
        if s.user_id != uid {
            return (StatusCode::FORBIDDEN, Json(json!({ "error": "Unauthorized access to session." }))).into_response();
        }
        json!({
            "status": s.status, "message": s.message, "error": s.error, "screenshot": s.screenshot,
            "html": if s.status == "done" { json!(s.html) } else { Value::Null },
        })
    };
    // Clean up a few seconds after delivering the final state
    if matches!(out["status"].as_str(), Some("done" | "error")) {
        let st2 = st.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(10)).await;
            st2.cf.lock().remove(&id);
        });
    }
    Json(out).into_response()
}
