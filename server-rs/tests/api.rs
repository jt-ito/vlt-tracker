//! Black-box API tests: each test boots the real binary on a free port with a throwaway data dir.
//! Everything here is offline — no test depends on third-party sites.

use std::{
    process::{Child, Command, Stdio},
    sync::Once,
    time::Duration,
};

use reqwest::{redirect::Policy, Client, Method, StatusCode};
use serde_json::{json, Value};

static PROVIDER: Once = Once::new();

struct Server {
    child: Child,
    base: String,
    _dir: tempfile::TempDir,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Server {
    /// `https_required = false` is the normal test mode (plain http, like local dev).
    async fn start(https_required: bool) -> Server {
        Server::start_with(https_required, &[]).await
    }

    async fn start_with(https_required: bool, env: &[(&str, &str)]) -> Server {
        PROVIDER.call_once(|| {
            let _ = rustls::crypto::ring::default_provider().install_default();
        });
        let dir = tempfile::tempdir().unwrap();
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_vlt-tracker"));
        cmd.env("VLT_DATA_DIR", dir.path())
            .env("PORT", port.to_string())
            .env("DOCKER", "1") // headless: never tries to open a browser window
            .stdout(Stdio::from(std::fs::File::create(dir.path().join("server.log")).unwrap()))
            .stderr(Stdio::null());
        for (k, v) in env {
            cmd.env(k, v);
        }
        if https_required {
            cmd.env_remove("VLT_HTTPS");
        } else {
            cmd.env("VLT_HTTPS", "false");
        }
        let child = cmd.spawn().expect("spawn server");
        let s = Server { child, base: format!("http://127.0.0.1:{port}"), _dir: dir };
        let c = Client::new();
        for _ in 0..100 {
            if c.get(format!("{}/login", s.base)).send().await.is_ok() {
                return s;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("server did not start");
    }

    /// Everything the server has printed so far.
    fn log(&self) -> String {
        std::fs::read_to_string(self._dir.path().join("server.log")).unwrap_or_default()
    }

    fn url(&self, p: &str) -> String {
        format!("{}{p}", self.base)
    }
}

/// A client with its own cookie jar, i.e. one browser.
fn browser() -> Client {
    PROVIDER.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
    Client::builder().cookie_store(true).redirect(Policy::none()).build().unwrap()
}

async fn send(c: &Client, m: Method, url: String, body: Option<Value>) -> (StatusCode, Value) {
    let mut r = c.request(m, url);
    if let Some(b) = body {
        r = r.json(&b);
    }
    let resp = r.send().await.unwrap();
    let status = resp.status();
    let text = resp.text().await.unwrap();
    (status, serde_json::from_str(&text).unwrap_or(Value::String(text)))
}

async fn get(c: &Client, s: &Server, p: &str) -> (StatusCode, Value) {
    send(c, Method::GET, s.url(p), None).await
}
async fn post(c: &Client, s: &Server, p: &str, b: Value) -> (StatusCode, Value) {
    send(c, Method::POST, s.url(p), Some(b)).await
}
async fn put(c: &Client, s: &Server, p: &str, b: Value) -> (StatusCode, Value) {
    send(c, Method::PUT, s.url(p), Some(b)).await
}

/// First-run setup, returning a logged-in admin browser.
async fn admin(s: &Server) -> Client {
    let c = browser();
    let (st, _) = post(&c, s, "/api/auth/setup", json!({"username": "Admin", "password": "password123"})).await;
    assert_eq!(st, StatusCode::OK);
    c
}

#[tokio::test]
async fn setup_login_logout() {
    let s = Server::start(false).await;
    let c = browser();

    let (_, v) = get(&c, &s, "/api/auth/status").await;
    assert_eq!(v["setupRequired"], true);
    assert_eq!(v["authenticated"], false);

    let (st, _) = post(&c, &s, "/api/auth/setup", json!({"username": "x", "password": "short"})).await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, _) = post(&c, &s, "/api/auth/setup", json!({"username": "Admin", "password": "password123"})).await;
    assert_eq!(st, StatusCode::OK);
    let (_, v) = get(&c, &s, "/api/auth/status").await;
    assert_eq!((v["authenticated"].clone(), v["isAdmin"].clone(), v["setupRequired"].clone()), (json!(true), json!(true), json!(false)));
    assert_eq!(v["username"], "Admin");

    // setup is one-shot
    let (st, _) = post(&browser(), &s, "/api/auth/setup", json!({"username": "b", "password": "password123"})).await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // login: wrong password, then right password with different username case
    let c2 = browser();
    let (st, _) = post(&c2, &s, "/api/auth/login", json!({"username": "Admin", "password": "wrongpass1"})).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    let (st, _) = post(&c2, &s, "/api/auth/login", json!({"username": "admin", "password": "password123"})).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(get(&c2, &s, "/api/data").await.0, StatusCode::OK);

    let (st, _) = post(&c2, &s, "/api/auth/logout", json!({})).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(get(&c2, &s, "/api/data").await.0, StatusCode::UNAUTHORIZED);
    // the other browser's session is untouched
    assert_eq!(get(&c, &s, "/api/data").await.0, StatusCode::OK);
}

#[tokio::test]
async fn unauthenticated_requests_are_rejected() {
    let s = Server::start(false).await;
    let c = browser();
    let (st, v) = get(&c, &s, "/api/data").await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    assert_eq!(v["sessionExpired"], true);

    for p in ["/api/proxy?url=https://example.com", "/api/secrets/nh-key/status", "/api/auth/users", "/api/nh/search?q=x", "/static/js/state.js"] {
        let r = c.get(s.url(p)).header("Accept", "application/json").send().await.unwrap();
        assert!(matches!(r.status(), StatusCode::UNAUTHORIZED | StatusCode::FOUND), "{p} -> {}", r.status());
    }

    // pages redirect to /login for browsers, and /login itself is public
    let r = c.get(s.url("/")).header("Accept", "text/html").send().await.unwrap();
    assert_eq!(r.status(), StatusCode::FOUND);
    assert_eq!(r.headers()["location"], "/login");
    assert_eq!(c.get(s.url("/login")).send().await.unwrap().status(), StatusCode::OK);
}

#[tokio::test]
async fn tampered_session_cookie_is_ignored() {
    let s = Server::start(false).await;
    let raw = Client::new();
    post(&raw, &s, "/api/auth/setup", json!({"username": "Admin", "password": "password123"})).await;
    let resp = raw
        .post(s.url("/api/auth/login"))
        .json(&json!({"username": "Admin", "password": "password123"}))
        .send()
        .await
        .unwrap();
    let cookie = resp.headers()["set-cookie"].to_str().unwrap().split(';').next().unwrap().to_string();
    let ok = raw.get(s.url("/api/data")).header("Cookie", &cookie).send().await.unwrap();
    assert_eq!(ok.status(), StatusCode::OK);

    let mut bad = cookie.clone();
    let last = bad.pop().unwrap();
    bad.push(if last == 'A' { 'B' } else { 'A' });
    let r = raw.get(s.url("/api/data")).header("Cookie", &bad).send().await.unwrap();
    assert_eq!(r.status(), StatusCode::UNAUTHORIZED);
    // unsigned sid
    let r = raw.get(s.url("/api/data")).header("Cookie", "vlt.sid=s%3Aabc.def").send().await.unwrap();
    assert_eq!(r.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn login_lockout_counts_only_failures() {
    let s = Server::start(false).await;
    admin(&s).await;
    let c = browser();
    let bad = json!({"username": "Admin", "password": "wrongpass1"});
    for _ in 0..9 {
        assert_eq!(post(&c, &s, "/api/auth/login", bad.clone()).await.0, StatusCode::UNAUTHORIZED);
    }
    // a good login clears the counter...
    assert_eq!(post(&c, &s, "/api/auth/login", json!({"username": "Admin", "password": "password123"})).await.0, StatusCode::OK);
    // ...so nine more failures are still plain 401s
    for _ in 0..9 {
        assert_eq!(post(&c, &s, "/api/auth/login", bad.clone()).await.0, StatusCode::UNAUTHORIZED);
    }
    // the tenth failure in a row locks the address out
    assert_eq!(post(&c, &s, "/api/auth/login", bad.clone()).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(post(&c, &s, "/api/auth/login", bad).await.0, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn library_data_is_sanitised_and_versioned() {
    let s = Server::start(false).await;
    let c = admin(&s).await;

    let (_, v) = get(&c, &s, "/api/data").await;
    assert_eq!((v["isNew"].clone(), v["view"].clone(), v["updatedAt"].clone()), (json!(true), json!("grid"), json!(0)));

    let body = json!({
        "entries": [
            {"id": "a1", "title": " One ", "chaptersRead": "12", "chaptersTotal": "?", "status": "bogus",
             "link": "javascript:alert(1)", "tags": [" t ", ""], "thumb": "/api/proxy-img?u=1", "anilistId": 30002},
            {"title": ""},
            {"title": "NoId", "pagesTotal": 0, "volumesRead": 3.7, "anilistId": -5}
        ],
        "settings": {"a": 1, "b": "x", "c": {"nested": true}, "keepScrapedImage": true},
        "view": "list"
    });
    let (st, v) = put(&c, &s, "/api/data", body).await;
    assert_eq!(st, StatusCode::OK);
    let updated = v["updatedAt"].as_i64().unwrap();

    let (_, v) = get(&c, &s, "/api/data").await;
    let e = v["entries"].as_array().unwrap();
    assert_eq!(e.len(), 2, "empty-title entry dropped");
    assert_eq!(e[0]["title"], "One");
    assert_eq!(e[0]["chaptersRead"], 12);
    assert!(e[0]["chaptersTotal"].is_null());
    assert_eq!(e[0]["status"], "planning");
    assert_eq!(e[0]["link"], "");
    assert_eq!(e[0]["tags"], json!(["t"]));
    assert_eq!(e[0]["anilistId"], 30002);
    assert_eq!(e[1]["volumesRead"], 3);
    assert!(e[1]["pagesTotal"].is_null() && e[1]["anilistId"].is_null());
    assert_eq!(e[1]["id"].as_str().unwrap().len(), 16, "server assigns an id");
    assert_eq!(v["settings"], json!({"a": 1, "b": "x", "keepScrapedImage": true}));
    assert_eq!(v["view"], "list");
    assert_eq!(v["updatedAt"], updated);

    // validation
    assert_eq!(put(&c, &s, "/api/data", json!({"view": "nope"})).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(put(&c, &s, "/api/data", json!({"entries": {}})).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(put(&c, &s, "/api/data", json!({"settings": []})).await.0, StatusCode::BAD_REQUEST);
    // a partial update keeps everything it doesn't mention
    assert_eq!(put(&c, &s, "/api/data", json!({"view": "compact"})).await.0, StatusCode::OK);
    let (_, v) = get(&c, &s, "/api/data").await;
    assert_eq!((v["view"].clone(), v["entries"].as_array().unwrap().len()), (json!("compact"), 2));

    // POST is accepted too (used by sendBeacon-style unload saves)
    assert_eq!(post(&c, &s, "/api/data", json!({"view": "grid"})).await.0, StatusCode::OK);
}

#[tokio::test]
async fn stale_library_writes_are_rejected() {
    let s = Server::start(false).await;
    let c = admin(&s).await;
    let (_, v) = put(&c, &s, "/api/data", json!({"entries": [{"id": "a", "title": "A"}]})).await;
    let t1 = v["updatedAt"].as_i64().unwrap();

    // another device saves later (timestamps are whole seconds)
    tokio::time::sleep(Duration::from_millis(1100)).await;
    let (st, v) = put(&c, &s, "/api/data", json!({"entries": [{"id": "a", "title": "A"}, {"id": "b", "title": "B"}], "baseUpdatedAt": t1})).await;
    assert_eq!(st, StatusCode::OK);
    let t2 = v["updatedAt"].as_i64().unwrap();
    assert!(t2 > t1);

    // a device still holding t1 must not overwrite it
    let (st, v) = put(&c, &s, "/api/data", json!({"entries": [{"id": "z", "title": "Stale"}], "baseUpdatedAt": t1})).await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!((v["conflict"].clone(), v["updatedAt"].clone()), (json!(true), json!(t2)));
    let (_, v) = get(&c, &s, "/api/data").await;
    assert_eq!(v["entries"].as_array().unwrap().len(), 2);

    // settings/view-only writes aren't version-checked
    assert_eq!(put(&c, &s, "/api/data", json!({"view": "list", "baseUpdatedAt": t1})).await.0, StatusCode::OK);
}

#[tokio::test]
async fn user_management() {
    let s = Server::start(false).await;
    let a = admin(&s).await;

    let (_, v) = get(&a, &s, "/api/auth/users").await;
    assert_eq!(v["users"][0]["username"], "Admin");

    let (st, _) = post(&a, &s, "/api/auth/users", json!({"username": "bob", "password": "short"})).await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, v) = post(&a, &s, "/api/auth/users", json!({"username": "bob", "password": "password456"})).await;
    assert_eq!(st, StatusCode::OK);
    let bob_id = v["user"]["id"].as_i64().unwrap();
    assert_eq!(post(&a, &s, "/api/auth/users", json!({"username": "BOB", "password": "password456"})).await.0, StatusCode::CONFLICT);

    // bob is not an admin and has his own library
    let b = browser();
    assert_eq!(post(&b, &s, "/api/auth/login", json!({"username": "bob", "password": "password456"})).await.0, StatusCode::OK);
    assert_eq!(get(&b, &s, "/api/auth/users").await.0, StatusCode::FORBIDDEN);
    assert_eq!(post(&b, &s, "/api/auth/users", json!({"username": "eve", "password": "password789"})).await.0, StatusCode::FORBIDDEN);
    put(&b, &s, "/api/data", json!({"entries": [{"id": "b1", "title": "Bob's"}]})).await;
    assert_eq!(get(&a, &s, "/api/data").await.1["entries"], json!([]), "libraries are per-user");

    // protections
    let del = |c: &Client, id: String| {
        let (c, url) = (c.clone(), s.url(&format!("/api/auth/users/{id}")));
        async move { send(&c, Method::DELETE, url, None).await }
    };
    assert_eq!(del(&a, "1".into()).await.0, StatusCode::BAD_REQUEST, "cannot delete yourself / the primary admin");
    assert_eq!(del(&a, "abc".into()).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(del(&a, "99".into()).await.0, StatusCode::NOT_FOUND);
    assert_eq!(del(&b, "1".into()).await.0, StatusCode::FORBIDDEN);

    // deleting bob kills his live session
    assert_eq!(del(&a, bob_id.to_string()).await.0, StatusCode::OK);
    assert_eq!(get(&b, &s, "/api/data").await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(post(&browser(), &s, "/api/auth/login", json!({"username": "bob", "password": "password456"})).await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn secrets_vault_never_returns_values() {
    let s = Server::start(false).await;
    let c = admin(&s).await;

    assert_eq!(post(&c, &s, "/api/secrets/other", json!({"value": "k"})).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(get(&c, &s, "/api/secrets/other/status").await.0, StatusCode::BAD_REQUEST);
    assert_eq!(post(&c, &s, "/api/secrets/nh-key", json!({"value": "   "})).await.0, StatusCode::BAD_REQUEST);

    assert_eq!(get(&c, &s, "/api/secrets/nh-key/status").await.1, json!({"saved": false}));
    let (st, body) = post(&c, &s, "/api/secrets/nh-key", json!({"value": " key123 "})).await;
    assert_eq!(st, StatusCode::OK);
    assert!(!body.to_string().contains("key123"));
    let (_, v) = get(&c, &s, "/api/secrets/nh-key/status").await;
    assert_eq!(v, json!({"saved": true}));

    let (st, _) = send(&c, Method::DELETE, s.url("/api/secrets/nh-key"), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(get(&c, &s, "/api/secrets/nh-key/status").await.1, json!({"saved": false}));
}

#[tokio::test]
async fn nh_routes_are_wired_in_the_right_order() {
    let s = Server::start(false).await;
    let c = admin(&s).await;
    // regression: "search" used to be swallowed by /api/nh/:id and answered 400 "Invalid ID"
    let (st, v) = get(&c, &s, "/api/nh/search?q=x").await;
    assert_eq!((st, v["error"].clone()), (StatusCode::UNAUTHORIZED, json!("No NH API key saved")));
    assert_eq!(get(&c, &s, "/api/nh/search").await.0, StatusCode::BAD_REQUEST);
    assert_eq!(get(&c, &s, "/api/nh/abc").await.0, StatusCode::BAD_REQUEST);
    assert_eq!(get(&c, &s, "/api/nh/123").await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn input_validation_on_scraper_endpoints() {
    let s = Server::start(false).await;
    let c = admin(&s).await;
    assert_eq!(get(&c, &s, "/api/hitomi/abc").await.0, StatusCode::BAD_REQUEST);
    assert_eq!(get(&c, &s, "/api/atsu/bad%20id").await.0, StatusCode::BAD_REQUEST);
    assert_eq!(get(&c, &s, "/api/mangaupdates/series/abc").await.0, StatusCode::BAD_REQUEST);
    assert_eq!(get(&c, &s, "/api/mangaupdates/search").await.0, StatusCode::BAD_REQUEST);
    assert_eq!(post(&c, &s, "/api/mangaupdates/search", json!({"search": "  "})).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(get(&c, &s, "/api/cf-result/nope").await.1, json!({"status": "notfound"}));
    assert_eq!(post(&c, &s, "/api/cf-close/nope", json!({})).await.1, json!({"ok": true}));
    assert_eq!(post(&c, &s, "/api/cf-click/nope", json!({"x": 1, "y": 2})).await.0, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn ssrf_targets_are_refused() {
    let s = Server::start(false).await;
    let c = admin(&s).await;
    let blocked = [
        "http://127.0.0.1/",
        "http://localhost/",
        "http://app.localhost/",
        "http://printer.local/",
        "http://db.internal/",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1/",
        "http://172.16.0.1/",
        "http://192.168.1.1/",
        "http://100.64.0.1/",
        "http://[::1]/",
        "http://[::ffff:7f00:1]/",
        "http://[fd00::1]/",
        "ftp://example.com/",
        "file:///etc/passwd",
    ];
    for u in blocked {
        let enc = reqwest::Url::parse_with_params("http://x/?", [("url", u)]).unwrap().query().unwrap().to_string();
        for route in ["/api/proxy", "/api/proxy-img"] {
            let (st, _) = get(&c, &s, &format!("{route}?{}", enc.trim_start_matches('?'))).await;
            assert_eq!(st, StatusCode::BAD_REQUEST, "{route} must refuse {u}");
        }
        let (st, _) = post(&c, &s, "/api/cf-open", json!({"url": u})).await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "cf-open must refuse {u}");
    }
    assert_eq!(get(&c, &s, "/api/proxy").await.0, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn static_assets_and_pages() {
    let s = Server::start(false).await;
    let c = admin(&s).await;

    let page = c.get(s.url("/")).send().await.unwrap();
    assert_eq!(page.status(), StatusCode::OK);
    let html = page.text().await.unwrap();

    // every asset the page references must be served with the right type
    let mut n = 0;
    for line in html.lines() {
        for attr in ["src=\"/static/", "href=\"/static/"] {
            if let Some(i) = line.find(attr) {
                let rest = &line[i + attr.len() - "/static/".len()..];
                let path = &rest[..rest.find('"').unwrap()];
                let r = c.get(s.url(path)).send().await.unwrap();
                assert_eq!(r.status(), StatusCode::OK, "{path}");
                let ct = r.headers()["content-type"].to_str().unwrap().to_string();
                let want = if path.ends_with(".css") { "text/css" } else if path.ends_with(".svg") { "image/svg+xml" } else { "text/javascript" };
                assert!(ct.starts_with(want), "{path}: {ct}");
                assert!(!r.text().await.unwrap().is_empty());
                n += 1;
            }
        }
    }
    assert!(n >= 14, "expected the stylesheet and all scripts, found {n}");

    assert_eq!(c.get(s.url("/static/js/nope.js")).send().await.unwrap().status(), StatusCode::NOT_FOUND);
    assert_eq!(c.get(s.url("/static/..%2findex.html")).send().await.unwrap().status(), StatusCode::NOT_FOUND);
    // logged-in users are sent away from the login page
    assert_eq!(c.get(s.url("/login")).send().await.unwrap().status(), StatusCode::FOUND);
    assert_eq!(c.get(s.url("/favicon.svg")).send().await.unwrap().status(), StatusCode::OK);
}

#[tokio::test]
async fn security_headers() {
    let s = Server::start(false).await;
    let r = Client::new().get(s.url("/login")).send().await.unwrap();
    let h = r.headers();
    assert_eq!(h["x-frame-options"], "DENY");
    assert_eq!(h["x-content-type-options"], "nosniff");
    let csp = h["content-security-policy"].to_str().unwrap();
    assert!(csp.contains("default-src 'self'") && csp.contains("frame-ancestors 'none'"));
    assert!(!csp.contains("upgrade-insecure-requests"), "plain-http loopback must not be upgraded");
    assert!(h.get("strict-transport-security").is_none());
}

#[tokio::test]
async fn https_is_required_except_on_loopback() {
    let s = Server::start(true).await;
    let c = browser();

    // a real hostname over plain http is bounced to https
    let r = c.get(s.url("/login")).header("Host", "tracker.example.com").send().await.unwrap();
    assert_eq!(r.status(), StatusCode::PERMANENT_REDIRECT);
    assert_eq!(r.headers()["location"], "https://tracker.example.com/login");

    // behind a TLS-terminating proxy it is served, with HSTS and a Secure cookie
    let r = c.get(s.url("/login")).header("Host", "tracker.example.com").header("X-Forwarded-Proto", "https").send().await.unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    assert!(r.headers()["strict-transport-security"].to_str().unwrap().contains("max-age=31536000"));
    assert!(r.headers()["content-security-policy"].to_str().unwrap().contains("upgrade-insecure-requests"));
    let r = c
        .post(s.url("/api/auth/setup"))
        .header("Host", "tracker.example.com")
        .header("X-Forwarded-Proto", "https")
        .json(&json!({"username": "Admin", "password": "password123"}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    let cookie = r.headers()["set-cookie"].to_str().unwrap().to_string();
    assert!(cookie.contains("Secure") && cookie.contains("HttpOnly") && cookie.contains("SameSite=Strict"), "{cookie}");

    // loopback stays on plain http: no redirect, no Secure flag (the browser would drop it)
    let r = Client::new().get(s.url("/login")).send().await.unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    let r = Client::new().post(s.url("/api/auth/login")).json(&json!({"username": "Admin", "password": "password123"})).send().await.unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    assert!(!r.headers()["set-cookie"].to_str().unwrap().contains("Secure"));
}

#[tokio::test]
async fn api_rate_limit_is_per_user() {
    let s = Server::start_with(false, &[("VLT_API_RATE_PER_MIN", "5")]).await;
    let a = admin(&s).await;
    post(&a, &s, "/api/auth/users", json!({"username": "bob", "password": "password456"})).await;
    let b = browser();
    post(&b, &s, "/api/auth/login", json!({"username": "bob", "password": "password456"})).await;

    // /api/hitomi/abc is rejected on validation, so it costs a request but touches no network
    for i in 0..5 {
        assert_eq!(get(&a, &s, "/api/hitomi/abc").await.0, StatusCode::BAD_REQUEST, "request {i}");
    }
    let r = a.get(s.url("/api/hitomi/abc")).send().await.unwrap();
    assert_eq!(r.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(r.headers()["retry-after"], "60");

    // same IP, different user: unaffected
    assert_eq!(get(&b, &s, "/api/hitomi/abc").await.0, StatusCode::BAD_REQUEST);
    // the limit only covers the proxy/scraper endpoints, not the library
    assert_eq!(get(&a, &s, "/api/data").await.0, StatusCode::OK);
    assert!(s.log().contains("WARN  rate limit hit key=user:1 path=/api/hitomi/abc"), "{}", s.log());
}

#[tokio::test]
async fn requests_are_logged_without_query_strings() {
    let s = Server::start(false).await;
    let c = admin(&s).await;
    post(&browser(), &s, "/api/auth/login", json!({"username": "Admin", "password": "wrongpass1"})).await;
    get(&c, &s, "/api/data").await;
    get(&c, &s, "/api/proxy?url=http://127.0.0.1/?token=hunter2").await;
    get(&c, &s, "/api/auth/status").await;
    get(&c, &s, "/static/js/state.js").await;

    let log = s.log();
    assert!(log.contains("INFO  GET /api/data 200") && log.contains("user=1"), "{log}");
    assert!(log.contains("WARN  POST /api/auth/login 401"), "{log}");
    assert!(log.contains("WARN  GET /api/proxy 400"), "{log}");
    assert!(!log.contains("hunter2") && !log.contains("127.0.0.1/?"), "query strings must not be logged");
    assert!(!log.contains("/api/auth/status") && !log.contains("/static/"), "heartbeat and static files are not logged");
}

#[tokio::test]
async fn logging_can_be_turned_off() {
    let s = Server::start_with(false, &[("VLT_LOG", "off")]).await;
    let c = admin(&s).await;
    get(&c, &s, "/api/data").await;
    assert!(!s.log().contains("/api/data"), "{}", s.log());
}

#[tokio::test]
async fn pwa_files_are_public_and_consistent() {
    let s = Server::start(false).await;
    let anon = browser(); // browsers fetch these without cookies

    let r = anon.get(s.url("/manifest.webmanifest")).send().await.unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    assert!(r.headers()["content-type"].to_str().unwrap().starts_with("application/manifest+json"));
    let m: Value = r.json().await.unwrap();
    assert_eq!((m["start_url"].clone(), m["scope"].clone(), m["display"].clone()), (json!("/"), json!("/"), json!("standalone")));
    assert!(m["name"].as_str().unwrap().len() > 2);

    // every icon the manifest names is served, is a PNG, and has the size it claims
    for icon in m["icons"].as_array().unwrap() {
        let r = anon.get(s.url(icon["src"].as_str().unwrap())).send().await.unwrap();
        assert_eq!(r.status(), StatusCode::OK, "{icon}");
        assert_eq!(r.headers()["content-type"], "image/png");
        let b = r.bytes().await.unwrap();
        assert_eq!(&b[1..4], b"PNG");
        let (w, h) = (u32::from_be_bytes(b[16..20].try_into().unwrap()), u32::from_be_bytes(b[20..24].try_into().unwrap()));
        assert_eq!(icon["sizes"], format!("{w}x{h}"));
    }
    assert_eq!(anon.get(s.url("/icons/nope.png")).send().await.unwrap().status(), StatusCode::NOT_FOUND);

    let r = anon.get(s.url("/sw.js")).send().await.unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    assert!(r.headers()["content-type"].to_str().unwrap().starts_with("text/javascript"));
    assert_eq!(r.headers()["service-worker-allowed"], "/");
    assert!(r.text().await.unwrap().contains("addEventListener('fetch'"));

    // both pages link the manifest
    assert!(anon.get(s.url("/login")).send().await.unwrap().text().await.unwrap().contains("rel=\"manifest\""));
    let c = admin(&s).await;
    let html = c.get(s.url("/")).send().await.unwrap().text().await.unwrap();
    assert!(html.contains("rel=\"manifest\" href=\"/manifest.webmanifest\"") && html.contains("viewport-fit=cover"));
}

// ── per-entry sync ──────────────────────────────────────────────────────────

async fn patch(c: &Client, s: &Server, body: Value) -> Value {
    let (st, v) = send(c, Method::PATCH, s.url("/api/entries"), Some(body)).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    v
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64
}

fn ids(v: &Value) -> Vec<String> {
    let mut out: Vec<String> = v.as_array().unwrap().iter().map(|e| e["id"].as_str().unwrap().to_string()).collect();
    out.sort();
    out
}

#[tokio::test]
async fn per_entry_sync_merges_and_detects_conflicts() {
    let s = Server::start(false).await;
    let c = admin(&s).await;

    let r = patch(&c, &s, json!({"upserts": [{"id": "a", "title": "A"}, {"id": "b", "title": "B"}]})).await;
    assert_eq!(r["applied"].as_array().unwrap().len(), 2);
    let a1 = r["applied"][0]["updatedAt"].as_i64().unwrap();
    assert!(a1 > 0, "server stamps updatedAt");
    assert_eq!(get(&c, &s, "/api/data/version").await.1["rev"], r["rev"]);

    // an edit based on the version the client saw is applied and moves updatedAt forward
    let r2 = patch(&c, &s, json!({"upserts": [{"id": "a", "title": "A2", "baseUpdatedAt": a1}]})).await;
    assert_eq!(r2["applied"][0]["title"], "A2");
    assert!(r2["applied"][0]["updatedAt"].as_i64().unwrap() > a1);

    // a second device still on the old version loses: the server copy is returned, nothing changes
    let r3 = patch(&c, &s, json!({"upserts": [{"id": "a", "title": "A-stale", "baseUpdatedAt": a1}]})).await;
    assert_eq!(r3["applied"], json!([]));
    assert_eq!((r3["conflicts"][0]["id"].clone(), r3["conflicts"][0]["server"]["title"].clone()), (json!("a"), json!("A2")));
    assert_eq!(r3["rev"], r2["rev"], "a rejected write does not bump the revision");

    // entries it didn't mention are untouched
    let (_, v) = get(&c, &s, "/api/data").await;
    assert_eq!(ids(&v["entries"]), ["a", "b"]);

    // deleting leaves a tombstone
    let r4 = patch(&c, &s, json!({"deletes": ["b", "does-not-exist"]})).await;
    assert_eq!(r4["deleted"], json!(["b"]));
    let (_, v) = get(&c, &s, "/api/data").await;
    assert_eq!(ids(&v["entries"]), ["a"]);
    assert_eq!(ids(&v["tombstones"]), ["b"]);
    assert!(v["rev"].as_i64().unwrap() > r2["rev"].as_i64().unwrap());

    // a device that last saw "b" can't quietly resurrect it
    let r5 = patch(&c, &s, json!({"upserts": [{"id": "b", "title": "B2", "baseUpdatedAt": 5}]})).await;
    assert_eq!((r5["applied"].clone(), r5["conflicts"][0]["server"].clone()), (json!([]), Value::Null));
    // but creating an entry that happens to reuse the id is fine and clears the tombstone
    let r6 = patch(&c, &s, json!({"upserts": [{"id": "b", "title": "B3"}]})).await;
    assert_eq!(r6["applied"].as_array().unwrap().len(), 1);
    assert_eq!(get(&c, &s, "/api/data").await.1["tombstones"], json!([]));

    // timestamps from the future are clamped; invalid entries are skipped
    let r7 = patch(&c, &s, json!({"upserts": [{"id": "c", "title": "C", "updatedAt": 99999999999999i64}, {"title": ""}]})).await;
    assert_eq!(r7["applied"].as_array().unwrap().len(), 1);
    assert!(r7["applied"][0]["updatedAt"].as_i64().unwrap() <= now_ms() + 6 * 60 * 1000);

    // the whole-library PUT still works and leaves tombstones for what it dropped
    assert_eq!(put(&c, &s, "/api/data", json!({"entries": [{"id": "a", "title": "A2"}]})).await.0, StatusCode::OK);
    let (_, v) = get(&c, &s, "/api/data").await;
    assert_eq!((ids(&v["entries"]), ids(&v["tombstones"])), (vec!["a".to_string()], vec!["b".to_string(), "c".to_string()]));

    let big: Vec<Value> = (0..5001).map(|i| json!({"id": format!("x{i}"), "title": "t"})).collect();
    let (st, _) = send(&c, Method::PATCH, s.url("/api/entries"), Some(json!({"upserts": big}))).await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn libraries_are_isolated_per_user_in_entry_sync() {
    let s = Server::start(false).await;
    let a = admin(&s).await;
    post(&a, &s, "/api/auth/users", json!({"username": "bob", "password": "password456"})).await;
    let b = browser();
    post(&b, &s, "/api/auth/login", json!({"username": "bob", "password": "password456"})).await;
    patch(&a, &s, json!({"upserts": [{"id": "same", "title": "Admin's"}]})).await;
    // same id in another account is a different entry, not a conflict
    let r = patch(&b, &s, json!({"upserts": [{"id": "same", "title": "Bob's"}]})).await;
    assert_eq!(r["conflicts"], json!([]));
    assert_eq!(get(&a, &s, "/api/data").await.1["entries"][0]["title"], "Admin's");
    assert_eq!(get(&b, &s, "/api/data").await.1["entries"][0]["title"], "Bob's");
}

// ── restore points ──────────────────────────────────────────────────────────

#[tokio::test]
async fn restore_points_undo_bulk_changes() {
    let s = Server::start(false).await;
    let c = admin(&s).await;
    patch(&c, &s, json!({"upserts": [{"id": "a", "title": "A"}, {"id": "b", "title": "B"}]})).await;

    let (st, v) = post(&c, &s, "/api/snapshots", json!({"label": "Before import"})).await;
    assert_eq!(st, StatusCode::OK);
    let snap = v["id"].as_i64().unwrap();
    let (_, l) = get(&c, &s, "/api/snapshots").await;
    assert_eq!((l["snapshots"][0]["label"].clone(), l["snapshots"][0]["count"].clone()), (json!("Before import"), json!(2)));

    // the "bulk import": one entry added, one removed
    patch(&c, &s, json!({"upserts": [{"id": "c", "title": "C"}], "deletes": ["a"]})).await;

    let (st, r) = post(&c, &s, &format!("/api/snapshots/{snap}/restore"), json!({})).await;
    assert_eq!((st, r["count"].clone()), (StatusCode::OK, json!(2)));
    let (_, v) = get(&c, &s, "/api/data").await;
    assert_eq!(ids(&v["entries"]), ["a", "b"]);
    assert_eq!(ids(&v["tombstones"]), ["c"], "other devices learn that c is gone, and a is back");

    // restoring is itself undoable
    let (_, l) = get(&c, &s, "/api/snapshots").await;
    let before_restore = &l["snapshots"][0];
    assert!(before_restore["label"].as_str().unwrap().starts_with("Before restoring"));
    post(&c, &s, &format!("/api/snapshots/{}/restore", before_restore["id"]), json!({})).await;
    assert_eq!(ids(&get(&c, &s, "/api/data").await.1["entries"]), ["b", "c"]);

    assert_eq!(post(&c, &s, "/api/snapshots/99999/restore", json!({})).await.0, StatusCode::NOT_FOUND);

    // only the newest ten are kept
    for i in 0..12 {
        post(&c, &s, "/api/snapshots", json!({"label": format!("p{i}")})).await;
    }
    let (_, l) = get(&c, &s, "/api/snapshots").await;
    assert_eq!(l["snapshots"].as_array().unwrap().len(), 10);
    assert_eq!(l["snapshots"][0]["label"], "p11");

    let id = l["snapshots"][0]["id"].as_i64().unwrap();
    assert_eq!(send(&c, Method::DELETE, s.url(&format!("/api/snapshots/{id}")), None).await.0, StatusCode::OK);
    assert_eq!(get(&c, &s, "/api/snapshots").await.1["snapshots"].as_array().unwrap().len(), 9);
}

#[tokio::test]
async fn restore_points_belong_to_one_user() {
    let s = Server::start(false).await;
    let a = admin(&s).await;
    post(&a, &s, "/api/auth/users", json!({"username": "bob", "password": "password456"})).await;
    let b = browser();
    post(&b, &s, "/api/auth/login", json!({"username": "bob", "password": "password456"})).await;
    let snap = post(&a, &s, "/api/snapshots", json!({"label": "mine"})).await.1["id"].as_i64().unwrap();
    assert_eq!(get(&b, &s, "/api/snapshots").await.1["snapshots"], json!([]));
    assert_eq!(post(&b, &s, &format!("/api/snapshots/{snap}/restore"), json!({})).await.0, StatusCode::NOT_FOUND);
}

// ── data export ─────────────────────────────────────────────────────────────

#[tokio::test]
async fn users_can_download_their_own_data() {
    let s = Server::start(false).await;
    let a = admin(&s).await;
    put(&a, &s, "/api/data", json!({"entries": [{"id": "a", "title": "Mine"}], "settings": {"lightTheme": true}, "view": "compact"})).await;
    post(&a, &s, "/api/auth/users", json!({"username": "bob", "password": "password456"})).await;
    let b = browser();
    post(&b, &s, "/api/auth/login", json!({"username": "bob", "password": "password456"})).await;

    let r = a.get(s.url("/api/me/export")).send().await.unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    let cd = r.headers()["content-disposition"].to_str().unwrap().to_string();
    assert!(cd.starts_with("attachment; filename=\"vlt-tracker-Admin-") && cd.ends_with(".json\""), "{cd}");
    let v: Value = r.json().await.unwrap();
    assert_eq!((v["app"].clone(), v["username"].clone(), v["view"].clone(), v["settings"]["lightTheme"].clone()), (json!("vlt-tracker"), json!("Admin"), json!("compact"), json!(true)));
    assert_eq!(v["entries"][0]["title"], "Mine");

    let v: Value = b.get(s.url("/api/me/export")).send().await.unwrap().json().await.unwrap();
    assert_eq!((v["username"].clone(), v["entries"].clone()), (json!("bob"), json!([])));
    assert!(!v.to_string().contains("Mine") && !v.to_string().contains("hash"));
    assert_eq!(Client::new().get(s.url("/api/me/export")).send().await.unwrap().status(), StatusCode::UNAUTHORIZED);
}

// ── database backups ────────────────────────────────────────────────────────

async fn backups(c: &Client, s: &Server) -> Vec<String> {
    let (st, v) = get(c, s, "/api/admin/backups").await;
    assert_eq!(st, StatusCode::OK);
    v["backups"].as_array().unwrap().iter().map(|b| b["name"].as_str().unwrap().to_string()).collect()
}

#[tokio::test]
async fn database_is_backed_up_and_pruned() {
    let s = Server::start_with(false, &[("VLT_BACKUP_KEEP", "2")]).await;
    let c = admin(&s).await;

    // a backup is taken at start-up
    for _ in 0..50 {
        if !backups(&c, &s).await.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(backups(&c, &s).await.len(), 1);

    let (st, v) = send(&c, Method::POST, s.url("/api/admin/backups"), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["backups"].as_array().unwrap().len(), 2);
    send(&c, Method::POST, s.url("/api/admin/backups"), None).await;
    let names = backups(&c, &s).await;
    assert_eq!(names.len(), 2, "only VLT_BACKUP_KEEP copies are kept");

    // the download is a real SQLite file that contains the accounts
    let r = c.get(s.url(&format!("/api/admin/backups/{}", names[0]))).send().await.unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    assert!(r.headers()["content-disposition"].to_str().unwrap().contains(&names[0]));
    let bytes = r.bytes().await.unwrap();
    assert_eq!(&bytes[..16], b"SQLite format 3\0");
    let tmp = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(tmp.path(), &bytes).unwrap();
    let db = rusqlite::Connection::open(tmp.path()).unwrap();
    assert_eq!(db.query_row("SELECT COUNT(*) FROM users WHERE username = 'Admin'", [], |r| r.get::<_, i64>(0)).unwrap(), 1);

    // nothing outside the backup folder is reachable
    for bad in ["..%2Fusers.db", "users-x.txt", "session.secret", "users-..%2F..%2Fsession.secret.db"] {
        assert_eq!(c.get(s.url(&format!("/api/admin/backups/{bad}"))).send().await.unwrap().status(), StatusCode::NOT_FOUND, "{bad}");
    }

    // regular users can't see or take backups
    post(&c, &s, "/api/auth/users", json!({"username": "bob", "password": "password456"})).await;
    let b = browser();
    post(&b, &s, "/api/auth/login", json!({"username": "bob", "password": "password456"})).await;
    assert_eq!(get(&b, &s, "/api/admin/backups").await.0, StatusCode::FORBIDDEN);
    assert_eq!(send(&b, Method::POST, s.url("/api/admin/backups"), None).await.0, StatusCode::FORBIDDEN);
    assert_eq!(b.get(s.url(&format!("/api/admin/backups/{}", names[0]))).send().await.unwrap().status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn backups_can_be_switched_off() {
    let s = Server::start_with(false, &[("VLT_BACKUP_HOURS", "0")]).await;
    let c = admin(&s).await;
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert!(backups(&c, &s).await.is_empty());
}
