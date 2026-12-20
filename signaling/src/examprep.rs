//! TNPSC exam practice app (`/examprep`): usage analytics, so the owner can see how the app is used and
//! make it better. Independent namespace, like `cashewsort.rs`: it touches nothing else in the server.
//!
//! The app (November/TNPSC `app/index.html`) queues small events in the browser and posts them in batches
//! (`navigator.sendBeacon`, at most every 20 s and when the page is hidden). Each batch is appended as one line
//! to `events-YYYY-MM-DD.jsonl` (IST day) with the time it arrived, the browser's user agent and Cloudflare's
//! country code. No IP address is kept. The app tells its users that it records usage and lets them turn it off.
//!
//! Files (`EXAMPREP_DATA_DIR`, else `signaling/examprep-runtime`): `events-*.jsonl` (append-only; a torn last line
//! is skipped by the reader), `admin.key` (made on first start).
//!
//! Routes: POST `/examprep/api/t` (a batch, at most 64 KB); GET `/examprep/admin/` (the dashboard page) and
//! `/examprep/api/admin/events?days=N` (the raw lines of the last N days; key in `X-Admin-Key` or `?key=`).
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

const MAX_BODY: usize = 64 * 1024;
const MAX_EVENTS: usize = 400;
const MAX_BATCHES_PER_MIN: u32 = 30;
const IST_OFFSET_MS: i64 = 5 * 3_600_000 + 1_800_000;
const DAY_MS: i64 = 86_400_000;
const ADMIN_PAGE: &str = include_str!("examprep_admin.html");

struct Inner {
    dir: PathBuf,
    key: String,
    file: Option<(i64, fs::File)>,
    rate: HashMap<String, (i64, u32)>,
}

#[derive(Clone)]
struct Shared(Arc<Mutex<Inner>>);

fn now_ms() -> i64 { SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0) }
fn ist_day(t: i64) -> i64 { (t + IST_OFFSET_MS).div_euclid(DAY_MS) }

/// "2026-12-20" for an IST day number (days since 1970-01-01).
fn day_name(day: i64) -> String {
    // civil-from-days (Howard Hinnant)
    let z = day + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    format!("{:04}-{:02}-{:02}", if m <= 2 { y + 1 } else { y }, m, d)
}

fn data_dir() -> PathBuf {
    if let Ok(d) = std::env::var("EXAMPREP_DATA_DIR") { return PathBuf::from(d); }
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("examprep-runtime")
}

fn random_hex(n: usize) -> String {
    let mut out = String::new();
    let mut k = 0u64;
    while out.len() < n {
        let mut h = RandomState::new().build_hasher();
        h.write_u64(0xE8A3_u64 ^ k.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        h.write_i64(now_ms());
        out.push_str(&format!("{:016x}", h.finish()));
        k += 1;
    }
    out.truncate(n);
    out
}

pub fn router() -> Router {
    let dir = data_dir();
    let _ = fs::create_dir_all(&dir);
    let key_path = dir.join("admin.key");
    let key = match fs::read_to_string(&key_path) {
        Ok(k) if k.trim().len() >= 16 => k.trim().to_string(),
        _ => {
            let k = random_hex(32);
            let tmp = key_path.with_extension("tmp");
            if fs::write(&tmp, k.as_bytes()).is_ok() { let _ = fs::rename(&tmp, &key_path); }
            k
        }
    };
    println!("examprep: analytics in {} (admin key in admin.key)", dir.display());
    let state = Shared(Arc::new(Mutex::new(Inner { dir, key, file: None, rate: HashMap::new() })));
    Router::new()
        .route("/examprep/api/t", post(track))
        .route("/examprep/admin/", get(admin_page))
        .route("/examprep/admin", get(admin_page))
        .route("/examprep/api/admin/events", get(admin_events))
        .with_state(state)
}

fn no_store(code: StatusCode) -> Response { (code, [(header::CACHE_CONTROL, "no-store")]).into_response() }

fn valid_id(s: &str) -> bool { (8..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') }

async fn track(State(s): State<Shared>, headers: HeaderMap, body: Bytes) -> Response {
    if body.len() > MAX_BODY { return no_store(StatusCode::PAYLOAD_TOO_LARGE); }
    let Ok(v) = serde_json::from_slice::<Value>(&body) else { return no_store(StatusCode::BAD_REQUEST) };
    let Some(dev) = v.get("d").and_then(|d| d.as_str()) else { return no_store(StatusCode::BAD_REQUEST) };
    if !valid_id(dev) { return no_store(StatusCode::BAD_REQUEST); }
    match v.get("ev").and_then(|e| e.as_array()) {
        Some(ev) if !ev.is_empty() && ev.len() <= MAX_EVENTS => {}
        _ => return no_store(StatusCode::BAD_REQUEST),
    }
    let t = now_ms();
    let hdr = |name: &str, max: usize| headers.get(name).and_then(|h| h.to_str().ok()).map(|h| h.chars().take(max).collect::<String>()).unwrap_or_default();
    let line = json!({"t": t, "c": hdr("cf-ipcountry", 4), "ua": hdr("user-agent", 400), "b": v});
    let mut inner = s.0.lock().await;
    // a runaway page (or someone else) cannot flood the disk
    let minute = t / 60_000;
    let r = inner.rate.entry(dev.to_string()).or_insert((minute, 0));
    if r.0 != minute { *r = (minute, 0); }
    r.1 += 1;
    if r.1 > MAX_BATCHES_PER_MIN { return no_store(StatusCode::TOO_MANY_REQUESTS); }
    if inner.rate.len() > 50_000 { inner.rate.retain(|_, (m, _)| *m == minute); }
    let day = ist_day(t);
    if inner.file.as_ref().map(|(d, _)| *d != day).unwrap_or(true) {
        let path = inner.dir.join(format!("events-{}.jsonl", day_name(day)));
        inner.file = fs::OpenOptions::new().create(true).append(true).open(path).ok().map(|f| (day, f));
    }
    let mut ok = false;
    if let Some((_, f)) = inner.file.as_mut() {
        let mut buf = line.to_string().into_bytes();
        buf.push(b'\n');
        ok = f.write_all(&buf).is_ok();
    }
    no_store(if ok { StatusCode::NO_CONTENT } else { StatusCode::SERVICE_UNAVAILABLE })
}

fn key_ok(inner: &Inner, headers: &HeaderMap, q: &HashMap<String, String>) -> bool {
    let given = headers.get("x-admin-key").and_then(|h| h.to_str().ok()).map(str::to_string).or_else(|| q.get("key").cloned()).unwrap_or_default();
    // compare every byte, so the time taken says nothing about how much of the key was right
    given.len() == inner.key.len() && given.bytes().zip(inner.key.bytes()).fold(0u8, |a, (x, y)| a | (x ^ y)) == 0
}

async fn admin_page() -> Response {
    ([(header::CONTENT_TYPE, "text/html; charset=utf-8"), (header::CACHE_CONTROL, "no-store")], ADMIN_PAGE).into_response()
}

async fn admin_events(State(s): State<Shared>, headers: HeaderMap, Query(q): Query<HashMap<String, String>>) -> Response {
    let (dir, ok) = { let inner = s.0.lock().await; (inner.dir.clone(), key_ok(&inner, &headers, &q)) };
    if !ok { return no_store(StatusCode::UNAUTHORIZED); }
    let days: i64 = q.get("days").and_then(|d| d.parse().ok()).unwrap_or(14).clamp(1, 120);
    let today = ist_day(now_ms());
    let mut out = String::new();
    for day in (today - days + 1)..=today {
        if let Ok(text) = tokio::fs::read_to_string(dir.join(format!("events-{}.jsonl", day_name(day)))).await {
            for l in text.lines() {
                if l.ends_with('}') { out.push_str(l); out.push('\n'); }   // a line torn by a power cut is skipped
            }
        }
    }
    ([(header::CONTENT_TYPE, "application/x-ndjson; charset=utf-8"), (header::CACHE_CONTROL, "no-store")], out).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn day_names() {
        assert_eq!(day_name(0), "1970-01-01");
        assert_eq!(day_name(ist_day(1_797_724_800_000)), "2026-12-20");
        assert!(valid_id("a1b2c3d4e5f6a7b8"));
        assert!(!valid_id("short"));
        assert!(!valid_id("has space here!!"));
    }
}
