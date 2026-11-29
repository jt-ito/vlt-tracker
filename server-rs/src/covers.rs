//! Disk cache for cover images fetched through `/api/proxy-img`.
//!
//! A cover is downloaded once and then served from `data/covers/`, even if the source later
//! removes it or goes offline. The cache is shared by all accounts (a cover is public data and
//! two users tracking the same series would otherwise store it twice) and is capped by
//! `VLT_COVER_CACHE_MB` (default 500, `0` turns it off); the least recently used files go first.

use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::SystemTime,
};

use sha2::{Digest, Sha256};

pub fn max_bytes() -> u64 {
    std::env::var("VLT_COVER_CACHE_MB").ok().and_then(|v| v.parse::<u64>().ok()).unwrap_or(500) * 1024 * 1024
}

/// File name = hash of the URL, so a URL can never name a path.
fn path_for(dir: &Path, url: &str) -> PathBuf {
    dir.join(hex::encode(Sha256::digest(url.as_bytes())))
}

/// Cached bytes and their content type. A hit counts as use for the LRU order.
pub fn get(dir: &Path, url: &str) -> Option<(Vec<u8>, String)> {
    let p = path_for(dir, url);
    let raw = fs::read(&p).ok()?;
    let nl = raw.iter().position(|b| *b == b'\n')?;
    let ct = String::from_utf8(raw[..nl].to_vec()).ok()?;
    if !ct.to_ascii_lowercase().starts_with("image/") {
        return None;
    }
    if let Ok(f) = fs::OpenOptions::new().write(true).open(&p) {
        let _ = f.set_modified(SystemTime::now());
    }
    Some((raw[nl + 1..].to_vec(), ct))
}

pub fn put(dir: &Path, url: &str, content_type: &str, body: &[u8], max: u64) {
    if max == 0 || body.is_empty() || body.len() as u64 > max || content_type.contains('\n') {
        return;
    }
    if fs::create_dir_all(dir).is_err() {
        return;
    }
    let p = path_for(dir, url);
    let tmp = p.with_extension("part");
    let wrote = fs::File::create(&tmp).and_then(|mut f| {
        f.write_all(content_type.as_bytes())?;
        f.write_all(b"\n")?;
        f.write_all(body)
    });
    if wrote.is_err() || fs::rename(&tmp, &p).is_err() {
        let _ = fs::remove_file(&tmp);
        return;
    }
    evict(dir, max);
}

/// Delete least-recently-used files until the folder is under 90% of the cap.
fn evict(dir: &Path, max: u64) {
    let mut files: Vec<(SystemTime, u64, PathBuf)> = fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| {
                    let m = e.metadata().ok()?;
                    m.is_file().then(|| (m.modified().unwrap_or(SystemTime::UNIX_EPOCH), m.len(), e.path()))
                })
                .collect()
        })
        .unwrap_or_default();
    let mut total: u64 = files.iter().map(|f| f.1).sum();
    if total <= max {
        return;
    }
    files.sort_by_key(|f| f.0);
    for (_, len, path) in files {
        if total <= max / 10 * 9 {
            break;
        }
        if fs::remove_file(&path).is_ok() {
            total -= len;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn stores_and_returns_a_cover() {
        let d = tempfile::tempdir().unwrap();
        assert!(get(d.path(), "https://x/a.jpg").is_none());
        put(d.path(), "https://x/a.jpg", "image/jpeg", b"\xff\xd8bytes\nwith\nnewlines", 1 << 20);
        let (body, ct) = get(d.path(), "https://x/a.jpg").unwrap();
        assert_eq!((body, ct.as_str()), (b"\xff\xd8bytes\nwith\nnewlines".to_vec(), "image/jpeg"));
        assert!(get(d.path(), "https://x/b.jpg").is_none());
    }

    #[test]
    fn urls_cannot_escape_the_folder() {
        let d = tempfile::tempdir().unwrap();
        put(d.path(), "../../etc/passwd", "image/png", b"x", 1 << 20);
        let names: Vec<_> = fs::read_dir(d.path()).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(names.len(), 1);
        assert!(names[0].len() == 64 && names[0].bytes().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn disabled_or_oversize_is_not_stored() {
        let d = tempfile::tempdir().unwrap();
        put(d.path(), "u1", "image/png", b"abc", 0);
        put(d.path(), "u2", "image/png", &[0u8; 100], 50);
        put(d.path(), "u3", "image/png\nx", b"abc", 1000);
        assert!(get(d.path(), "u1").is_none() && get(d.path(), "u2").is_none() && get(d.path(), "u3").is_none());
    }

    #[test]
    fn least_recently_used_goes_first() {
        let d = tempfile::tempdir().unwrap();
        let cap = 1000;
        for (i, u) in ["a", "b", "c"].iter().enumerate() {
            put(d.path(), u, "image/png", &[1u8; 300], cap);
            // spread the modification times so the order is unambiguous
            let f = fs::OpenOptions::new().write(true).open(path_for(d.path(), u)).unwrap();
            f.set_modified(SystemTime::now() - Duration::from_secs(100 - i as u64 * 10)).unwrap();
        }
        assert!(get(d.path(), "a").is_some()); // touching "a" makes "b" the oldest
        put(d.path(), "d", "image/png", &[1u8; 300], cap); // pushes the folder over the cap
        assert!(get(d.path(), "b").is_none(), "oldest untouched file evicted");
        assert!(get(d.path(), "a").is_some() && get(d.path(), "d").is_some());
    }
}
