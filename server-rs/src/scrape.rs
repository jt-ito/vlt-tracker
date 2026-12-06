//! CORS proxy, image proxy and the per-source metadata endpoints.

use std::{collections::HashMap, sync::Arc, time::Duration};

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{Method, StatusCode, Uri},
    response::{IntoResponse, Response},
    Extension, Json,
};
use http_body_util::{BodyExt, Empty};
use hyper::Request;
use hyper_util::rt::TokioIo;
use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::net::TcpStream;
use tokio_rustls::{
    rustls::{
        self,
        client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
        pki_types::{CertificateDer, ServerName, UnixTime},
        ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme,
    },
    TlsConnector,
};

use crate::{
    api::get_secret_value,
    net::{is_safe_url, safe_fetch, FetchError, FetchOpts, UA},
    session::Sess,
    covers, log, S, VERSION,
};

const SANDBOX_CSP: &str = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";

fn jerr(code: u16, msg: impl Into<String>) -> Response {
    (StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY), Json(json!({ "error": msg.into() }))).into_response()
}

fn upstream_err(e: &reqwest::Error) -> Response {
    log("warn", format_args!("upstream error url={} err={e} cause={}", e.url().map(|u| u.host_str().unwrap_or("?").to_string() + u.path()).unwrap_or_default(), error_causes(e)));
    if e.is_timeout() { jerr(504, "Request timed out") } else { jerr(502, e.to_string()) }
}

/// reqwest only prints "error sending request"; the reason (DNS, connect, TLS, timeout) is further down the chain.
fn error_causes(e: &dyn std::error::Error) -> String {
    std::iter::successors(e.source(), |e| e.source()).map(|e| e.to_string()).collect::<Vec<_>>().join(": ")
}

fn host_of(url: &str) -> String {
    url::Url::parse(url).ok().and_then(|u| u.host_str().map(String::from)).unwrap_or_else(|| "?".into())
}

fn fetch_err_text(url: &str, e: FetchError) -> Response {
    // Host only: the full URL may carry tokens, and the host is what you need to spot a blocked site.
    log("warn", format_args!("fetch failed host={} err={e:?}", host_of(url)));
    match e {
        FetchError::Timeout => (StatusCode::GATEWAY_TIMEOUT, "Request timed out").into_response(),
        FetchError::Other(_) => (StatusCode::BAD_GATEWAY, "Upstream request failed").into_response(),
    }
}

fn h(k: &str, v: &str) -> (String, String) {
    (k.to_string(), v.to_string())
}

pub fn is_cloudflare_page(html: &str) -> bool {
    html.contains("__cf_chl_opt")
        || html.contains("cf-browser-verification")
        || html.contains("cloudflare.com/cdn-cgi/challenge")
        || html.contains("window._cf_chl_ctx")
        || Regex::new(r"(?i)<title>[^<]*Just a moment").unwrap().is_match(html)
        || html.to_lowercase().contains("checking your browser before accessing")
}

fn is_hcdn_page(html: &str) -> bool {
    html.contains("/hcdn-cgi/jschallenge")
}

// ─── HCDN proof-of-work solver ──────────────────────────────────────────────
// GET page → GET /hcdn-cgi/jschallenge (cjs, challengeUrl) → SHA-256(cjs) → POST → bypass cookies → GET page.

async fn solve_hcdn(st: &S, target: &str, base: &[(String, String)]) -> Option<String> {
    let origin = url::Url::parse(target).ok()?.origin().ascii_serialization();
    let mut jar: Vec<(String, String)> = Vec::new();
    let harvest = |jar: &mut Vec<(String, String)>, f: &crate::net::Fetched| {
        for c in f.set_cookies() {
            if let Some((k, v)) = c.split(';').next().and_then(|p| p.trim().split_once('=')) {
                jar.retain(|(n, _)| n != k.trim());
                jar.push((k.trim().into(), v.trim().into()));
            }
        }
    };
    let cookie = |jar: &Vec<(String, String)>| jar.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("; ");
    let with = |extra: Vec<(String, String)>, jar: &Vec<(String, String)>| {
        let mut v = base.to_vec();
        v.push(("Cookie".into(), cookie(jar)));
        v.extend(extra);
        v
    };
    let opts = |headers| FetchOpts::get(headers, 20_000, 5 * 1024 * 1024);

    let init = safe_fetch(&st.safe, target, opts(with(vec![], &jar))).await.ok()?;
    harvest(&mut jar, &init);

    let script = safe_fetch(&st.safe, &format!("{origin}/hcdn-cgi/jschallenge"), opts(with(vec![h("Referer", target)], &jar))).await.ok()?;
    harvest(&mut jar, &script);
    if !script.ok() {
        return None;
    }
    let text = script.text();
    let cjs = Regex::new(r"const cjs = '([^']+)'").unwrap().captures(&text)?[1].to_string();
    let path = Regex::new(r"const jsChallengeUrl = '([^']+)'").unwrap().captures(&text)?[1].to_string();
    let challenge_url = if path.starts_with('/') { format!("{origin}{path}") } else { path };
    let hash = hex::encode(Sha256::digest(cjs.as_bytes()));

    tokio::time::sleep(Duration::from_millis(700)).await;
    let mut o = opts(with(vec![h("Referer", target), h("Content-Type", "application/x-www-form-urlencoded")], &jar));
    o.method = reqwest::Method::POST;
    o.body = Some(format!("challenge={hash}"));
    let validated = safe_fetch(&st.safe, &challenge_url, o).await.ok()?;
    harvest(&mut jar, &validated);
    if !validated.ok() {
        return None;
    }

    let fin = safe_fetch(&st.safe, target, opts(with(vec![], &jar))).await.ok()?;
    let html = fin.text();
    if is_hcdn_page(&html) { None } else { Some(html) }
}

// ─── Proxies ────────────────────────────────────────────────────────────────

pub async fn proxy(State(st): State<S>, Query(q): Query<HashMap<String, String>>) -> Response {
    let Some(url) = q.get("url") else { return (StatusCode::BAD_REQUEST, "Invalid or restricted URL").into_response() };
    if !is_safe_url(url).await {
        return (StatusCode::BAD_REQUEST, "Invalid or restricted URL").into_response();
    }
    // The MangaDex API answers a browser User-Agent with an HTML "browser verification" page;
    // a plain descriptive client string gets the JSON.
    let headers = if host_of(url) == "api.mangadex.org" {
        vec![h("User-Agent", &mu_ua()), h("Accept", "application/json")]
    } else {
        vec![
            h("User-Agent", UA),
            h("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8"),
            h("Accept-Language", "en-US,en;q=0.9"),
        ]
    };
    let resp = match safe_fetch(&st.safe, url, FetchOpts::get(headers.clone(), 12_000, 5 * 1024 * 1024)).await {
        Ok(r) => r,
        Err(e) => return fetch_err_text(url, e),
    };
    let text = resp.text();
    log("info", format_args!("proxy host={} status={} bytes={} cloudflare={} hcdn={}", host_of(url), resp.status, resp.body.len(), is_cloudflare_page(&text), is_hcdn_page(&text)));
    // Always plain text: the client parses it itself, and it must never run in our origin.
    let mut out_headers = vec![("content-type", "text/plain; charset=utf-8".to_string()), ("content-security-policy", SANDBOX_CSP.to_string())];

    if is_hcdn_page(&text) {
        if let Some(solved) = solve_hcdn(&st, url, &headers).await {
            return ([("content-type", "text/plain; charset=utf-8"), ("content-security-policy", SANDBOX_CSP)], solved).into_response();
        }
    }
    if is_cloudflare_page(&text) {
        out_headers.push(("x-cloudflare-detected", "1".into()));
    }
    let mut r = (StatusCode::from_u16(resp.status).unwrap_or(StatusCode::BAD_GATEWAY), text).into_response();
    for (k, v) in out_headers {
        r.headers_mut().insert(k, v.parse().unwrap());
    }
    r
}

fn sniff_image(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(&[0xFF, 0xD8, 0xFF]) { Some("image/jpeg") }
    else if b.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) { Some("image/png") }
    else if b.starts_with(b"GIF8") { Some("image/gif") }
    else if b.len() > 12 && &b[..4] == b"RIFF" && &b[8..12] == b"WEBP" { Some("image/webp") }
    else { None }
}

pub async fn proxy_img(State(st): State<S>, Query(q): Query<HashMap<String, String>>) -> Response {
    let Some(url) = q.get("url") else { return (StatusCode::BAD_REQUEST, "Invalid or restricted URL").into_response() };
    // A cover is only ever stored after a safe fetch, so a hit needs no further checks.
    let cache_dir = st.data_dir.join("covers");
    let cached = {
        let (d, u) = (cache_dir.clone(), url.clone());
        tokio::task::spawn_blocking(move || covers::get(&d, &u)).await.ok().flatten()
    };
    if let Some((body, ct)) = cached {
        log("info", format_args!("proxy-img host={} cache hit bytes={}", host_of(url), body.len()));
        return ([("content-type", ct), ("content-security-policy", SANDBOX_CSP.to_string()), ("cache-control", "public, max-age=86400".to_string())], body).into_response();
    }
    if !is_safe_url(url).await {
        return (StatusCode::BAD_REQUEST, "Invalid or restricted URL").into_response();
    }
    // Some CDNs check Referer against the main site, not the CDN subdomain.
    let referer = if url.contains("uploads.mangadex.org") {
        "https://mangadex.org/".to_string()
    } else if url.contains("gold-usergeneratedcontent.net") {
        "https://hitomi.la/".to_string()
    } else if url.contains("cdn.atsu.moe") {
        "https://atsu.moe/".to_string()
    } else {
        format!("{}/", url::Url::parse(url).map(|u| u.origin().ascii_serialization()).unwrap_or_default())
    };
    // MangaDex redirects browser-style user agents to a verification page; a plain client string gets the image.
    let ua = if host_of(url).ends_with("mangadex.org") { mu_ua() } else { UA.to_string() };
    let headers = vec![h("User-Agent", &ua), h("Accept", "image/avif,image/webp,image/apng,image/*,*/*;q=0.8"), h("Referer", &referer)];
    let resp = match safe_fetch(&st.safe, url, FetchOpts::get(headers, 15_000, 15 * 1024 * 1024)).await {
        Ok(r) => r,
        Err(e) => return fetch_err_text(url, e),
    };
    log("info", format_args!("proxy-img host={} status={} bytes={}", host_of(url), resp.status, resp.body.len()));
    if !resp.ok() {
        return (StatusCode::from_u16(resp.status).unwrap_or(StatusCode::BAD_GATEWAY), "Upstream error").into_response();
    }
    let mut ct = resp.headers.get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    if !ct.to_ascii_lowercase().starts_with("image/") {
        // Some CDNs serve images as application/octet-stream: trust the file signature instead.
        match sniff_image(&resp.body) {
            Some(t) => ct = t.to_string(),
            None => return (StatusCode::UNSUPPORTED_MEDIA_TYPE, "Not an image").into_response(),
        }
    }
    {
        let (d, u, c, b) = (cache_dir, url.clone(), ct.clone(), resp.body.clone());
        tokio::task::spawn_blocking(move || covers::put(&d, &u, &c, &b, covers::max_bytes()));
    }
    ([("content-type", ct), ("content-security-policy", SANDBOX_CSP.to_string()), ("cache-control", "public, max-age=86400".to_string())], resp.body).into_response()
}

// ─── Hitomi (SNI-less TLS to the gallery CDN) ───────────────────────────────

#[derive(Debug)]
struct NoVerify;

impl ServerCertVerifier for NoVerify {
    fn verify_server_cert(&self, _: &CertificateDer<'_>, _: &[CertificateDer<'_>], _: &ServerName<'_>, _: &[u8], _: UnixTime) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(&self, _: &[u8], _: &CertificateDer<'_>, _: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }
    fn verify_tls13_signature(&self, _: &[u8], _: &CertificateDer<'_>, _: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        rustls::crypto::ring::default_provider().signature_verification_algorithms.supported_schemes()
    }
}

const HITOMI_HOST: &str = "ltn.gold-usergeneratedcontent.net";

async fn hitomi_get(id: &str, insecure: bool) -> Result<(u16, Vec<u8>), String> {
    let mut cfg = if insecure {
        ClientConfig::builder().dangerous().with_custom_certificate_verifier(Arc::new(NoVerify)).with_no_client_auth()
    } else {
        let mut roots = RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        ClientConfig::builder().with_root_certificates(roots).with_no_client_auth()
    };
    cfg.enable_sni = false; // SNI blocking bypass; the cert is still checked against HITOMI_HOST
    let work = async {
        let tcp = TcpStream::connect((HITOMI_HOST, 443)).await.map_err(|e| e.to_string())?;
        let name = ServerName::try_from(HITOMI_HOST).map_err(|e| e.to_string())?.to_owned();
        let tls = TlsConnector::from(Arc::new(cfg)).connect(name, tcp).await.map_err(|e| format!("tls: {e}"))?;
        let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(tls)).await.map_err(|e| e.to_string())?;
        tokio::spawn(conn);
        let req = Request::builder()
            .uri(format!("/galleries/{id}.js"))
            .header("Host", HITOMI_HOST)
            .header("Referer", "https://hitomi.la/")
            .header("User-Agent", "Mozilla/5.0 (compatible)")
            .header("Accept-Encoding", "identity")
            .body(Empty::<Bytes>::new())
            .map_err(|e| e.to_string())?;
        let resp = sender.send_request(req).await.map_err(|e| e.to_string())?;
        let status = resp.status().as_u16();
        let body = resp.into_body().collect().await.map_err(|e| e.to_string())?.to_bytes();
        Ok::<_, String>((status, body.to_vec()))
    };
    tokio::time::timeout(Duration::from_secs(15), work).await.map_err(|_| "timeout".to_string())?
}

pub async fn hitomi(Path(id): Path<String>) -> Response {
    if id.is_empty() || !id.bytes().all(|c| c.is_ascii_digit()) {
        return jerr(400, "Invalid ID");
    }
    let got = match hitomi_get(&id, false).await {
        Err(e) if e.starts_with("tls:") => {
            log("warn", format_args!("hitomi TLS verification failed with SNI disabled ({e}); retrying unverified (public metadata only)"));
            hitomi_get(&id, true).await
        }
        other => other,
    };
    let (status, body) = match got {
        Ok(x) => x,
        Err(e) => {
            log("warn", format_args!("hitomi fetch failed id={id} err={e}"));
            return jerr(502, e);
        }
    };
    if status == 404 {
        return jerr(404, "Gallery not found (404)");
    }
    if status != 200 {
        return jerr(502, format!("HTTP {status}"));
    }
    // Response is `var galleryinfo = {...};` (18-char prefix)
    let raw = String::from_utf8_lossy(&body);
    let Some(info) = raw.get(18..).and_then(|j| serde_json::from_str::<Value>(j.trim_end().trim_end_matches(';')).ok()) else {
        return jerr(502, "Unexpected gallery response");
    };
    let sv = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").trim().to_string();
    let title = Some(sv(&info, "title")).filter(|s| !s.is_empty()).unwrap_or_else(|| sv(&info, "japanese_title"));
    let mut alt: Vec<String> = Vec::new();
    for t in [sv(&info, "title"), sv(&info, "japanese_title")] {
        if !t.is_empty() && t != title && !alt.contains(&t) {
            alt.push(t);
        }
    }
    let list = |key: &str, field: &str| -> Vec<String> {
        info.get(key).and_then(Value::as_array).map(|a| a.iter().map(|x| sv(x, field)).filter(|s| !s.is_empty()).collect()).unwrap_or_default()
    };
    let hash = info.pointer("/files/0/hash").and_then(Value::as_str).unwrap_or("");
    let image = if hash.len() >= 3 {
        let b = &hash[hash.len() - 3..];
        let cdn = format!("https://tn.gold-usergeneratedcontent.net/webpsmalltn/{}/{}/{hash}.webp", &b[2..], &b[..2]);
        format!("/api/proxy-img?url={}", urlencoding(&cdn))
    } else {
        String::new()
    };
    Json(json!({ "title": title, "altTitles": alt, "author": list("artists", "artist").join(", "), "tags": list("tags", "tag"), "image": image, "_hitomi": true })).into_response()
}

/// encodeURIComponent
fn urlencoding(s: &str) -> String {
    s.bytes()
        .map(|c| match c {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' => (c as char).to_string(),
            _ => format!("%{c:02X}"),
        })
        .collect()
}

// ─── Atsu ───────────────────────────────────────────────────────────────────

fn meta(html: &str, attr: &str, name: &str) -> Option<String> {
    let re = Regex::new(&format!(r#"(?i)<meta[^>]*{attr}=["']{name}["'][^>]*content=["']([^"']*)["']"#)).unwrap();
    re.captures(html).map(|c| c[1].to_string())
}

pub async fn atsu(State(st): State<S>, Path(id): Path<String>, Query(q): Query<HashMap<String, String>>) -> Response {
    if id.is_empty() || !id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-') {
        return jerr(400, "Invalid ID");
    }
    let target = format!("https://atsu.moe/manga/{id}");
    let resp = match st
        .web
        .get(&target)
        .timeout(Duration::from_secs(12))
        .header("User-Agent", UA)
        .header("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
        .header("Accept-Language", "en-US,en;q=0.9")
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => return upstream_err(&e),
    };
    if resp.status().as_u16() == 404 {
        return jerr(404, "Manga not found (404)");
    }
    if !resp.status().is_success() {
        return jerr(resp.status().as_u16(), format!("Upstream HTTP {}", resp.status().as_u16()));
    }
    let html = match resp.text().await {
        Ok(t) => t,
        Err(e) => return upstream_err(&e),
    };
    let page = Regex::new(r"window\.mangaPage\s*=\s*(\{[\s\S]*?\});\s*(?:window\.|</script>)").unwrap();
    let Some(m) = page.captures(&html) else {
        // Fallback: minimal meta tags when window.mangaPage is absent
        let title = meta(&html, "property", "og:title").unwrap_or_default().trim().to_string();
        if title.is_empty() || title.eq_ignore_ascii_case("atsumaru") {
            return jerr(404, "Manga not found (404)");
        }
        let mut img = meta(&html, "property", "og:image").unwrap_or_default();
        if !img.is_empty() && !img.starts_with("/api/proxy-img") {
            img = format!("/api/proxy-img?url={}", urlencoding(&img));
        }
        return Json(json!({
            "title": title, "author": meta(&html, "name", "author").unwrap_or_default(), "image": img,
            "description": meta(&html, "name", "description").unwrap_or_default(),
            "tags": [], "altTitles": [], "chaptersTotal": null, "isAdult": false, "url": target, "_atsu": true,
        }))
        .into_response();
    };
    let parsed: Value = match serde_json::from_str(&m[1]) {
        Ok(v) => v,
        Err(e) => return jerr(502, e.to_string()),
    };
    let data = parsed.get("mangaPage").cloned().unwrap_or(json!({}));
    let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let lang = q.get("lang").map(String::as_str).unwrap_or("en");
    let raw_title = if lang == "en" && !s(&data, "englishTitle").is_empty() {
        s(&data, "englishTitle")
    } else if !s(&data, "title").is_empty() {
        s(&data, "title")
    } else {
        s(&data, "englishTitle")
    };
    let title = raw_title.split(['|', '｜']).next().unwrap_or("").trim().to_string();

    let names = |key: &str| -> Vec<String> {
        data.get(key).and_then(Value::as_array).map(|a| a.iter().map(|x| s(x, "name").trim().to_string()).filter(|n| !n.is_empty()).collect()).unwrap_or_default()
    };
    let uniq = |v: Vec<String>| -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for x in v { if !out.contains(&x) { out.push(x); } }
        out
    };
    let author = uniq(names("authors")).join(", ");
    let tags = uniq([names("genres"), names("tags")].concat());

    let mut alt: Vec<String> = data.get("otherNames").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).collect()).unwrap_or_default();
    for k in ["englishTitle", "title"] {
        let t = s(&data, k).trim().to_string();
        if !t.is_empty() && t != title { alt.push(t); }
    }
    let alt: Vec<String> = uniq(alt).into_iter().filter(|t| *t != title).take(25).collect();

    let p = data.get("poster").cloned().unwrap_or(json!({}));
    let rel = ["largeImage", "mediumImage", "image"].iter().map(|k| s(&p, k)).find(|v| !v.is_empty()).unwrap_or_default();
    let rel = Regex::new(r"(?i)\.avif$").unwrap().replace(&rel, ".webp").into_owned();
    let image = if rel.is_empty() {
        String::new()
    } else {
        let cdn = if rel.starts_with("http") { rel } else { format!("https://cdn.atsu.moe/static/{}", rel.trim_start_matches('/')) };
        format!("/api/proxy-img?url={}", urlencoding(&cdn))
    };
    let chapters_total = match data.get("totalChapterCount") {
        Some(v) if !v.is_null() => v.clone(),
        _ => data.get("chapters").and_then(Value::as_array).map(|a| json!(a.len())).unwrap_or(Value::Null),
    };
    Json(json!({
        "title": title, "author": author, "image": image, "description": s(&data, "synopsis"), "tags": tags,
        "altTitles": alt, "chaptersTotal": chapters_total, "isAdult": data.get("isAdult").and_then(Value::as_bool).unwrap_or(false),
        "url": target, "_atsu": true,
    }))
    .into_response()
}

// ─── MangaUpdates ───────────────────────────────────────────────────────────

pub(crate) fn mu_ua() -> String {
    format!("VLT-Tracker/{VERSION} (https://github.com/jt-ito/vlt-tracker)")
}

pub async fn mu_search(State(st): State<S>, method: Method, Query(q): Query<HashMap<String, String>>, body: Bytes) -> Response {
    let query = if method == Method::POST {
        serde_json::from_slice::<Value>(&body).ok().and_then(|v| v.get("search").and_then(Value::as_str).map(String::from))
    } else {
        q.get("q").cloned()
    };
    let Some(query) = query.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) else {
        return jerr(400, "Search query required");
    };
    let resp = st
        .web
        .post("https://api.mangaupdates.com/v1/series/search")
        .timeout(Duration::from_secs(10))
        .header("Accept", "application/json")
        .header("User-Agent", mu_ua())
        .json(&json!({ "search": query, "perpage": 1 }))
        .send()
        .await;
    mu_reply(resp, false).await
}

pub async fn mu_series(State(st): State<S>, uri: Uri, Path(id): Path<String>) -> Response {
    if id.is_empty() || !id.bytes().all(|c| c.is_ascii_digit()) {
        return jerr(400, "Invalid Series ID");
    }
    let resp = st
        .web
        .get(format!("https://api.mangaupdates.com/v1/series/{id}"))
        .timeout(Duration::from_secs(8))
        .header("Accept", "application/json")
        .header("User-Agent", mu_ua())
        .send()
        .await;
    mu_reply(resp, uri.path().ends_with("/categories")).await
}

async fn mu_reply(resp: Result<reqwest::Response, reqwest::Error>, categories: bool) -> Response {
    let resp = match resp {
        Ok(r) => r,
        Err(e) => return if e.is_timeout() { jerr(504, "MangaUpdates request timed out") } else { jerr(502, e.to_string()) },
    };
    if !resp.status().is_success() {
        return jerr(resp.status().as_u16(), format!("MangaUpdates HTTP {}", resp.status().as_u16()));
    }
    match resp.json::<Value>().await {
        Ok(j) if categories => Json(json!({ "categories": j.get("categories").cloned().filter(|c| !c.is_null()).unwrap_or(json!([])) })).into_response(),
        Ok(j) => Json(j).into_response(),
        Err(e) => jerr(502, e.to_string()),
    }
}

// ─── NH (official v2 API, per-user key) ─────────────────────────────────────

fn nh_normalise(g: &Value, cover_base: &str) -> Value {
    let t = g.get("title").cloned().unwrap_or(json!({}));
    let ts = |k: &str| t.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let pretty = [ts("pretty"), ts("english"), ts("japanese")].into_iter().find(|s| !s.is_empty()).unwrap_or_default();
    let by_type = |ty: &str| -> Vec<String> {
        g.get("tags").and_then(Value::as_array).map(|a| a.iter().filter(|x| x.get("type").and_then(Value::as_str) == Some(ty)).filter_map(|x| x.get("name").and_then(Value::as_str).map(String::from)).collect()).unwrap_or_default()
    };
    let image = g.pointer("/cover/path").and_then(Value::as_str).filter(|p| !p.is_empty()).map(|p| format!("{cover_base}/{}", p.trim_start_matches('/'))).unwrap_or_default();
    let mut alt: Vec<String> = Vec::new();
    for x in [ts("english"), ts("japanese"), ts("pretty")] {
        if !x.is_empty() && x != pretty && !alt.contains(&x) { alt.push(x); }
    }
    json!({ "title": pretty, "author": by_type("artist").join(", "), "image": image, "tags": by_type("tag"), "altTitles": alt, "_v2": true })
}

fn nh_headers(key: &str) -> [(&'static str, String); 3] {
    [("Authorization", format!("Key {key}")), ("User-Agent", mu_ua()), ("Accept", "application/json".into())]
}

pub async fn nh_gallery(State(st): State<S>, Extension(sess): Extension<Sess>, Path(id): Path<String>) -> Response {
    if id.is_empty() || !id.bytes().all(|c| c.is_ascii_digit()) {
        return jerr(400, "Invalid ID");
    }
    let Some(key) = get_secret_value(&st, sess.user_id().unwrap_or(0), "nh-key") else { return jerr(401, "No NH API key saved") };
    let hdrs = nh_headers(&key);
    let mut req = st.web.get(format!("https://nhentai.net/api/v2/galleries/{id}")).timeout(Duration::from_secs(15));
    for (k, v) in &hdrs { req = req.header(*k, v); }
    let resp = match req.send().await { Ok(r) => r, Err(e) => return upstream_err(&e) };
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let detail = resp.text().await.unwrap_or_default();
        return (StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY), Json(json!({ "error": format!("NH API {status}"), "detail": detail }))).into_response();
    }
    let gallery: Value = match resp.json().await { Ok(v) => v, Err(e) => return jerr(502, e.to_string()) };
    // CDN config with a short independent timeout; fall back to a known-good host
    let mut cover_base = "https://t2.nhentai.net".to_string();
    let mut cdn = st.web.get("https://nhentai.net/api/v2/cdn").timeout(Duration::from_secs(4));
    for (k, v) in &hdrs { cdn = cdn.header(*k, v); }
    if let Ok(r) = cdn.send().await {
        if r.status().is_success() {
            if let Ok(j) = r.json::<Value>().await {
                let base = j.pointer("/thumb_servers/0").or_else(|| j.pointer("/image_servers/0")).and_then(Value::as_str).unwrap_or("");
                if !base.is_empty() { cover_base = base.trim_end_matches('/').to_string(); }
            }
        }
    }
    Json(nh_normalise(&gallery, &cover_base)).into_response()
}

pub async fn nh_search(State(st): State<S>, Extension(sess): Extension<Sess>, Query(q): Query<HashMap<String, String>>) -> Response {
    let Some(query) = q.get("q").filter(|s| !s.is_empty()) else { return jerr(400, "Missing query") };
    let Some(key) = get_secret_value(&st, sess.user_id().unwrap_or(0), "nh-key") else { return jerr(401, "No NH API key saved") };
    let mut req = st
        .web
        .get("https://nhentai.net/api/v2/galleries/search")
        .query(&[("query", query.as_str()), ("page", "1")])
        .timeout(Duration::from_secs(15));
    for (k, v) in &nh_headers(&key) { req = req.header(*k, v); }
    let resp = match req.send().await { Ok(r) => r, Err(e) => return upstream_err(&e) };
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let detail = resp.text().await.unwrap_or_default();
        return (StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY), Json(json!({ "error": format!("NH API {status}"), "detail": detail }))).into_response();
    }
    let j: Value = match resp.json().await { Ok(v) => v, Err(e) => return jerr(502, e.to_string()) };
    let first = j.get("data").or_else(|| j.get("result")).and_then(Value::as_array).and_then(|a| a.first().cloned());
    let Some(g) = first else { return Json(json!({ "results": [] })).into_response() };
    let mut r = nh_normalise(&g, "https://t2.nhentai.net");
    r["id"] = g.get("id").cloned().unwrap_or(Value::Null);
    r["url"] = json!(format!("https://nhentai.net/g/{}/", g.get("id").map(|i| i.to_string().trim_matches('"').to_string()).unwrap_or_default()));
    Json(json!({ "results": [r] })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_signatures_are_recognised() {
        assert_eq!(sniff_image(&[0xFF, 0xD8, 0xFF, 0xE0, 0]), Some("image/jpeg"));
        assert_eq!(sniff_image(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0]), Some("image/png"));
        assert_eq!(sniff_image(b"RIFF\0\0\0\0WEBPVP8 "), Some("image/webp"));
        assert_eq!(sniff_image(b"<html>not an image</html>"), None);
    }

    #[test]
    fn cloudflare_detection() {
        assert!(is_cloudflare_page("<title>Just a moment...</title>"));
        assert!(is_cloudflare_page("x __cf_chl_opt y"));
        assert!(!is_cloudflare_page("<title>Hello</title>"));
    }

    #[test]
    fn uri_encoding_matches_js() {
        assert_eq!(urlencoding("https://a/b c?d=e&f"), "https%3A%2F%2Fa%2Fb%20c%3Fd%3De%26f");
    }
}
