//! How The Way's test copy on the web (`/theway`) is used: its readers' pages send small batches of events here, and
//! its maker reads them in a dashboard. Independent namespace, like `cashewsort.rs`: it touches nothing else.
//!
//! Files (`THEWAY_STATS_DIR`, else `signaling/theway-runtime`): `events-YYYY-MM-DD.jsonl` (India date, append-only,
//! one batch a line: `{"at": server ms, "cc": country, "ip": address, "p": the batch as sent}`; a torn last line is
//! skipped by the reader), `admin.key` (made on first start). The dashboard page is `signaling/theway-stats.html`,
//! read on every request so it can be changed without a rebuild.
//!
//! Routes: POST `/thewaystats/ev` (open, `text/plain` so a beacon needs no preflight); GET `/thewaystats/` (the
//! dashboard, which asks for the key); with the key (`X-Admin-Key` or `?key=`): GET `/thewaystats/events?from=&to=`
//! (the raw lines), POST `/thewaystats/forget?d=` (removes one device's lines from every file).
use axum::{
    body::Bytes,
    extract::{Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Router,
};
use serde_json::{json, Value};
use std::{
    collections::{hash_map::RandomState, HashMap},
    fs,
    hash::{BuildHasher, Hasher},
    io::Write,
    path::PathBuf,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;

const IST_OFFSET_MS: i64 = 5 * 3_600_000 + 1_800_000;
const MAX_BATCH: usize = 256 * 1024;
const MAX_DAY_FILE: u64 = 200 * 1024 * 1024;

struct Inner { dir: PathBuf, key: String }
#[derive(Clone)]
struct Shared(Arc<Mutex<Inner>>);

fn now_ms() -> i64 { SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0) }

/// Civil date (India time) of a moment, as YYYY-MM-DD.
fn ist_date(t: i64) -> String {
    let days = (t + IST_OFFSET_MS).div_euclid(86_400_000);
    // Howard Hinnant's days-to-civil.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}")
}

fn random_hex(n: usize) -> String {
    let mut out = String::new();
    let mut k = 0u64;
    while out.len() < n {
        let mut h = RandomState::new().build_hasher();
        h.write_u64(0x7E3A_u64 ^ k.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        h.write_i64(now_ms());
        out.push_str(&format!("{:016x}", h.finish()));
        k += 1;
    }
    out.truncate(n);
    out
}

fn data_dir() -> PathBuf {
    if let Ok(d) = std::env::var("THEWAY_STATS_DIR") { return PathBuf::from(d); }
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("theway-runtime")
}

fn authed(inner: &Inner, headers: &HeaderMap, q: &HashMap<String, String>) -> bool {
    let given = headers.get("x-admin-key").and_then(|v| v.to_str().ok()).map(|s| s.to_string()).or_else(|| q.get("key").cloned()).unwrap_or_default();
    let a = given.as_bytes();
    let b = inner.key.as_bytes();
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn open_cors(status: StatusCode) -> Response {
    (status, [(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"), (header::CACHE_CONTROL, "no-store")]).into_response()
}

async fn ev(State(s): State<Shared>, headers: HeaderMap, body: Bytes) -> Response {
    if body.is_empty() || body.len() > MAX_BATCH { return open_cors(StatusCode::PAYLOAD_TOO_LARGE); }
    let Ok(p) = serde_json::from_slice::<Value>(&body) else { return open_cors(StatusCode::BAD_REQUEST) };
    let ok = p.get("d").and_then(|d| d.as_str()).map(|d| !d.is_empty() && d.len() <= 40).unwrap_or(false) && p.get("e").map(|e| e.is_array()).unwrap_or(false);
    if !ok { return open_cors(StatusCode::BAD_REQUEST); }
    let h = |n: &str| headers.get(n).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let ip = { let c = h("cf-connecting-ip"); if c.is_empty() { h("x-forwarded-for").split(',').next().unwrap_or("").trim().to_string() } else { c } };
    let at = now_ms();
    let line = json!({"at": at, "cc": h("cf-ipcountry"), "ip": ip, "p": p}).to_string();
    let inner = s.0.lock().await;
    let path = inner.dir.join(format!("events-{}.jsonl", ist_date(at)));
    if fs::metadata(&path).map(|m| m.len() > MAX_DAY_FILE).unwrap_or(false) { return open_cors(StatusCode::INSUFFICIENT_STORAGE); }
    match fs::OpenOptions::new().create(true).append(true).open(&path) {
        Ok(mut f) => { let _ = f.write_all(format!("{line}\n").as_bytes()); open_cors(StatusCode::NO_CONTENT) }
        Err(_) => open_cors(StatusCode::INTERNAL_SERVER_ERROR),
    }
}

fn day_files(dir: &PathBuf, from: &str, to: &str) -> Vec<PathBuf> {
    let mut list: Vec<PathBuf> = fs::read_dir(dir).map(|r| r.filter_map(|e| e.ok()).map(|e| e.path()).collect()).unwrap_or_default();
    list.retain(|p| {
        let n = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
        n.starts_with("events-") && n.ends_with(".jsonl") && { let d = &n[7..n.len() - 6]; (from.is_empty() || d >= from) && (to.is_empty() || d <= to) }
    });
    list.sort();
    list
}

async fn events(State(s): State<Shared>, headers: HeaderMap, Query(q): Query<HashMap<String, String>>) -> Response {
    let inner = s.0.lock().await;
    if !authed(&inner, &headers, &q) { return (StatusCode::UNAUTHORIZED, "key").into_response(); }
    let (from, to) = (q.get("from").cloned().unwrap_or_default(), q.get("to").cloned().unwrap_or_default());
    let mut out = Vec::new();
    for p in day_files(&inner.dir, &from, &to) { if let Ok(b) = fs::read(&p) { out.extend_from_slice(&b); if !out.ends_with(b"\n") { out.push(b'\n'); } } }
    ([(header::CONTENT_TYPE, "application/x-ndjson; charset=utf-8"), (header::CACHE_CONTROL, "no-store")], out).into_response()
}

async fn forget(State(s): State<Shared>, headers: HeaderMap, Query(q): Query<HashMap<String, String>>) -> Response {
    let inner = s.0.lock().await;
    if !authed(&inner, &headers, &q) { return (StatusCode::UNAUTHORIZED, "key").into_response(); }
    let Some(d) = q.get("d").filter(|d| !d.is_empty()) else { return (StatusCode::BAD_REQUEST, "d").into_response() };
    let mut removed = 0usize;
    for p in day_files(&inner.dir, "", "") {
        let Ok(text) = fs::read_to_string(&p) else { continue };
        let kept: Vec<&str> = text.lines().filter(|l| {
            let mine = serde_json::from_str::<Value>(l).ok().and_then(|v| v.get("p").and_then(|p| p.get("d")).and_then(|x| x.as_str()).map(|x| x == d)).unwrap_or(false);
            if mine { removed += 1; }
            !mine
        }).collect();
        let tmp = p.with_extension("jsonl.tmp");
        if fs::write(&tmp, if kept.is_empty() { String::new() } else { format!("{}\n", kept.join("\n")) }).is_ok() { let _ = fs::rename(&tmp, &p); }
    }
    ([(header::CACHE_CONTROL, "no-store")], axum::Json(json!({"removed": removed}))).into_response()
}

async fn dashboard() -> Response {
    match tokio::fs::read(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("theway-stats.html")).await {
        Ok(b) => ([(header::CONTENT_TYPE, "text/html; charset=utf-8"), (header::CACHE_CONTROL, "no-store")], b).into_response(),
        Err(_) => (StatusCode::NOT_FOUND, "no dashboard").into_response(),
    }
}

pub fn router() -> Router {
    let dir = data_dir();
    let _ = fs::create_dir_all(&dir);
    let key_path = dir.join("admin.key");
    let key = match fs::read_to_string(&key_path) {
        Ok(k) if k.trim().len() >= 16 => k.trim().to_string(),
        _ => { let k = random_hex(32); let _ = fs::write(&key_path, &k); k }
    };
    println!("thewaystats: data in {} (admin key in admin.key)", dir.display());
    let state = Shared(Arc::new(Mutex::new(Inner { dir, key })));
    Router::new()
        .route("/thewaystats", get(dashboard))
        .route("/thewaystats/", get(dashboard))
        .route("/thewaystats/ev", post(ev).options(|| async { open_cors(StatusCode::NO_CONTENT) }))
        .route("/thewaystats/events", get(events))
        .route("/thewaystats/forget", post(forget))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dates() {
        assert_eq!(ist_date(0), "1970-01-01");
        // 2026-12-20 00:00 IST is 2026-12-19 18:30 UTC.
        assert_eq!(ist_date(1_797_705_000_000), "2026-12-20");
        assert_eq!(ist_date(1_797_704_999_000), "2026-12-19");
    }
}
