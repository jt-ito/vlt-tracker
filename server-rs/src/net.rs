//! SSRF-safe outbound HTTP: DNS-pinned connections, validated redirects, size caps.

use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};

use reqwest::{
    dns::{Addrs, Name, Resolve, Resolving},
    header::{HeaderMap, HeaderName, HeaderValue},
    redirect::Policy,
    Method,
};
use url::{Host, Url};

pub const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

pub fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_private_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_private_v4(v4);
            }
            let s = v6.segments();
            v6.is_loopback()
                || v6.is_unspecified()
                || (s[0] & 0xfe00) == 0xfc00      // fc00::/7 unique local
                || (s[0] & 0xffc0) == 0xfe80      // fe80::/10 link-local
                || (s[0] & 0xffc0) == 0xfec0      // fec0::/10 site-local
                || (s[0] & 0xff00) == 0xff00      // multicast
                || (s[0] == 0x64 && s[1] == 0xff9b) // NAT64
                || (s[0] == 0x2001 && s[1] == 0x0db8) // documentation
        }
    }
}

fn is_private_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    a == 0
        || a == 10
        || a == 127
        || (a == 100 && (64..=127).contains(&b)) // CGNAT
        || (a == 169 && b == 254)                // link-local / cloud metadata
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 0 && c == 0)
        || (a == 192 && b == 168)
        || (a == 198 && (b == 18 || b == 19))
        || a >= 224 // multicast / reserved / broadcast
}

/// Rejects non-http(s) schemes, local-looking names and private IP literals.
pub fn check_url(raw: &str) -> Result<Url, String> {
    let u = Url::parse(raw).map_err(|e| e.to_string())?;
    if u.scheme() != "http" && u.scheme() != "https" {
        return Err("Blocked scheme".into());
    }
    match u.host() {
        None => return Err("Missing host".into()),
        Some(Host::Domain(d)) => {
            let d = d.to_ascii_lowercase();
            if d == "localhost" || d.ends_with(".localhost") || d.ends_with(".local") || d.ends_with(".internal") {
                return Err("Blocked host".into());
            }
        }
        Some(Host::Ipv4(ip)) => {
            if is_private_ip(IpAddr::V4(ip)) {
                return Err("Blocked address".into());
            }
        }
        Some(Host::Ipv6(ip)) => {
            if is_private_ip(IpAddr::V6(ip)) {
                return Err("Blocked address".into());
            }
        }
    }
    Ok(u)
}

/// Pre-flight check for flows that hand the URL to something else (e.g. a browser).
pub async fn is_safe_url(raw: &str) -> bool {
    let Ok(u) = check_url(raw) else { return false };
    match u.host() {
        Some(Host::Domain(d)) => match tokio::net::lookup_host((d, 0)).await {
            Ok(addrs) => !addrs.into_iter().any(|a| is_private_ip(a.ip())),
            Err(_) => false,
        },
        _ => true,
    }
}

/// The address that is validated is the address that is connected to.
struct SafeResolver;

impl Resolve for SafeResolver {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((name.as_str(), 0)).await?.collect();
            if addrs.is_empty() || addrs.iter().any(|a| is_private_ip(a.ip())) {
                return Err("Blocked address".into());
            }
            Ok(Box::new(addrs.into_iter()) as Addrs)
        })
    }
}

pub fn safe_client() -> reqwest::Client {
    reqwest::Client::builder()
        .dns_resolver(Arc::new(SafeResolver))
        .redirect(Policy::none())
        .no_proxy()
        .pool_idle_timeout(Duration::from_secs(20)) // drop idle sockets before NAT/containers silently kill them
        .tcp_keepalive(Duration::from_secs(30))
        .connect_timeout(Duration::from_secs(9)) // split across resolved addresses, so one dead IP is skipped
        .build()
        .expect("safe client")
}

pub struct Fetched {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
}

impl Fetched {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
    pub fn set_cookies(&self) -> Vec<String> {
        self.headers
            .get_all("set-cookie")
            .iter()
            .filter_map(|v| v.to_str().ok().map(String::from))
            .collect()
    }
}

#[derive(Debug)]
pub enum FetchError {
    Timeout,
    Other(#[allow(dead_code)] String),
}

pub struct FetchOpts {
    pub method: Method,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
    pub timeout: Duration,
    pub max_bytes: usize,
}

impl FetchOpts {
    pub fn get(headers: Vec<(String, String)>, timeout_ms: u64, max_bytes: usize) -> Self {
        Self { method: Method::GET, headers, body: None, timeout: Duration::from_millis(timeout_ms), max_bytes }
    }
}

/// Fetch a user-supplied URL: pinned DNS, validated redirects, size cap, timeout.
pub async fn safe_fetch(client: &reqwest::Client, raw: &str, mut o: FetchOpts) -> Result<Fetched, FetchError> {
    let mut url = raw.to_string();
    let deadline = tokio::time::Instant::now() + o.timeout;
    for _ in 0..=5 {
        let u = check_url(&url).map_err(FetchError::Other)?;
        let mut hm = HeaderMap::new();
        for (k, v) in &o.headers {
            if let (Ok(k), Ok(v)) = (HeaderName::try_from(k.as_str()), HeaderValue::from_str(v)) {
                hm.append(k, v);
            }
        }
        let mut req = client.request(o.method.clone(), u.clone()).headers(hm);
        if let Some(b) = &o.body {
            req = req.body(b.clone());
        }
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let work = async {
            let mut resp = req.send().await.map_err(|e| FetchError::Other(e.to_string()))?;
            if resp.status().is_redirection() {
                if let Some(loc) = resp.headers().get("location").and_then(|v| v.to_str().ok()) {
                    let next = u.join(loc).map_err(|e| FetchError::Other(e.to_string()))?;
                    return Ok::<_, FetchError>(Err((resp.status().as_u16(), next)));
                }
            }
            let status = resp.status().as_u16();
            let headers = resp.headers().clone();
            let mut body = Vec::new();
            while let Some(chunk) = resp.chunk().await.map_err(|e| FetchError::Other(e.to_string()))? {
                if body.len() + chunk.len() > o.max_bytes {
                    return Err(FetchError::Other("Response too large".into()));
                }
                body.extend_from_slice(&chunk);
            }
            Ok(Ok(Fetched { status, headers, body }))
        };
        match tokio::time::timeout(remaining, work).await {
            Err(_) => return Err(FetchError::Timeout),
            Ok(Err(e)) => return Err(e),
            Ok(Ok(Ok(f))) => return Ok(f),
            Ok(Ok(Err((status, next)))) => {
                if next.origin() != u.origin() {
                    // never forward credentials to another origin
                    o.headers.retain(|(k, _)| !k.eq_ignore_ascii_case("cookie") && !k.eq_ignore_ascii_case("authorization"));
                }
                if status == 303 {
                    o.method = Method::GET;
                    o.body = None;
                }
                url = next.to_string();
            }
        }
    }
    Err(FetchError::Other("Too many redirects".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_private_ranges() {
        for ip in ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "198.18.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::1"] {
            assert!(is_private_ip(ip.parse().unwrap()), "{ip}");
        }
        for ip in ["8.8.8.8", "93.184.216.34", "2606:4700::1111"] {
            assert!(!is_private_ip(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn check_url_rules() {
        assert!(check_url("ftp://example.com").is_err());
        assert!(check_url("http://localhost/").is_err());
        assert!(check_url("http://a.internal/").is_err());
        assert!(check_url("http://[::ffff:7f00:1]/").is_err());
        assert!(check_url("https://example.com/x").is_ok());
        assert!(check_url("https://fcbarcelona.com/").is_ok());
    }
}
