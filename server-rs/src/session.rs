//! Cookie sessions stored in the SQLite `sessions` table.
//! Cookie format matches express-session (`s:<sid>.<hmac-sha256 base64>`, URL-encoded) and the
//! stored JSON keeps the same `userId` / `username` / `createdAt` keys, so sessions created by the
//! Node server stay valid after switching backends.

use std::sync::Arc;
use parking_lot::Mutex;

use axum::{http::HeaderMap, response::Response};
use base64::{engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD}, Engine};
use hmac::{Hmac, KeyInit, Mac};
use rand::Rng;
use serde_json::{json, Value};
use sha2::Sha256;

use crate::S;

pub const COOKIE: &str = "vlt.sid";

/// Loopback hosts are served over plain http even when HTTPS is required.
pub fn is_local_host(h: &HeaderMap) -> bool {
    let host = h.get("host").and_then(|v| v.to_str().ok()).unwrap_or("");
    let name = host.rsplit_once(':').filter(|(_, p)| p.bytes().all(|c| c.is_ascii_digit())).map(|(n, _)| n).unwrap_or(host);
    matches!(name, "localhost" | "127.0.0.1" | "[::1]")
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Default)]
struct Inner {
    sid: Option<String>,
    old_sid: Option<String>, // row to delete after regenerate()
    data: Option<Value>,
    destroyed: bool,
    local: bool,
}

#[derive(Clone, Default)]
pub struct Sess(Arc<Mutex<Inner>>);

fn sign(secret: &str, sid: &str) -> String {
    let mut m = <Hmac<Sha256> as KeyInit>::new_from_slice(secret.as_bytes()).unwrap();
    m.update(sid.as_bytes());
    STANDARD_NO_PAD.encode(m.finalize().into_bytes())
}

fn url_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn url_encode(s: &str) -> String {
    s.bytes()
        .map(|c| match c {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (c as char).to_string(),
            _ => format!("%{c:02X}"),
        })
        .collect()
}

impl Sess {
    /// Read the session named by the request cookie, if it is correctly signed and unexpired.
    pub fn load(st: &S, headers: &HeaderMap) -> Sess {
        let sess = Sess::default();
        sess.0.lock().local = is_local_host(headers);
        let raw = headers
            .get_all("cookie")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(';'))
            .filter_map(|p| p.trim().split_once('='))
            .find(|(k, _)| *k == COOKIE)
            .map(|(_, v)| url_decode(v));
        let Some(raw) = raw else { return sess };
        let Some(rest) = raw.strip_prefix("s:") else { return sess };
        let Some((sid, sig)) = rest.rsplit_once('.') else { return sess };
        let Ok(sig_bytes) = STANDARD_NO_PAD.decode(sig.trim_end_matches('=')) else { return sess };
        let mut m = <Hmac<Sha256> as KeyInit>::new_from_slice(st.secret.as_bytes()).unwrap();
        m.update(sid.as_bytes());
        if m.verify_slice(&sig_bytes).is_err() {
            return sess;
        }
        let row: Option<(String, i64)> = st
            .db
            .lock()
            .query_row("SELECT data, expire FROM sessions WHERE sid = ?", [sid], |r| Ok((r.get(0)?, r.get(1)?)))
            .ok();
        if let Some((data, expire)) = row {
            if expire >= now_ms() {
                if let Ok(v) = serde_json::from_str::<Value>(&data) {
                    let mut i = sess.0.lock();
                    i.sid = Some(sid.to_string());
                    i.data = Some(v);
                }
            }
        }
        sess
    }

    pub fn user_id(&self) -> Option<i64> {
        self.0.lock().data.as_ref()?.get("userId")?.as_i64()
    }

    pub fn created_at(&self) -> Option<i64> {
        self.0.lock().data.as_ref()?.get("createdAt")?.as_i64()
    }

    /// Fresh session id for a freshly authenticated user (prevents session fixation).
    pub fn login(&self, user_id: i64, username: &str) {
        let mut b = [0u8; 24];
        rand::rng().fill_bytes(&mut b);
        let mut i = self.0.lock();
        i.old_sid = i.sid.take();
        i.sid = Some(URL_SAFE_NO_PAD.encode(b));
        i.destroyed = false;
        i.data = Some(json!({ "userId": user_id, "username": username, "createdAt": now_ms() }));
    }

    pub fn destroy(&self) {
        let mut i = self.0.lock();
        i.destroyed = true;
        i.data = None;
    }

    /// Write the session row and cookie after the handler ran (rolling expiry on every request).
    pub fn persist(&self, st: &S, resp: &mut Response) {
        let mut i = self.0.lock();
        let db = st.db.lock();
        if let Some(old) = i.old_sid.take() {
            db.execute("DELETE FROM sessions WHERE sid = ?", [old]).ok();
        }
        let secure = if st.https_required && !i.local { "; Secure" } else { "" };
        if i.destroyed {
            if let Some(sid) = &i.sid {
                db.execute("DELETE FROM sessions WHERE sid = ?", [sid]).ok();
            }
            let c = format!("{COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict{secure}");
            resp.headers_mut().append("set-cookie", c.parse().unwrap());
            return;
        }
        let (Some(sid), Some(data)) = (&i.sid, &i.data) else { return };
        let mut stored = data.clone();
        stored["cookie"] = json!({ "originalMaxAge": st.session_ttl_ms });
        db.execute(
            "INSERT OR REPLACE INTO sessions (sid, data, expire) VALUES (?, ?, ?)",
            rusqlite::params![sid, stored.to_string(), now_ms() + st.session_ttl_ms],
        )
        .ok();
        let value = url_encode(&format!("s:{sid}.{}", sign(&st.secret, sid)));
        let c = format!("{COOKIE}={value}; Path=/; Max-Age={}; HttpOnly; SameSite=Strict{secure}", st.session_ttl_ms / 1000);
        resp.headers_mut().append("set-cookie", c.parse().unwrap());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_decode_roundtrip() {
        let s = "s:abc_-123.q+/Zz";
        assert_eq!(url_decode(&url_encode(s)), s);
        assert_eq!(url_encode("s:x.a+b"), "s%3Ax.a%2Bb");
    }
}
