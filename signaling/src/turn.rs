//! `GET /turn` — short-lived Cloudflare TURN credentials for WebRTC clients.
//!
//! When neither side of a remote session can be reached directly (a phone on a
//! carrier-grade NAT, a network that blocks UDP), WebRTC has to relay the stream
//! through a TURN server. The free public relay the clients used to carry
//! (openrelay.metered.ca) was shut down, so those networks simply failed.
//!
//! This asks Cloudflare's TURN service for an ICE server list and hands it out.
//! The key stays on this server; clients only see credentials that expire.
//!
//! Configuration (first match wins):
//!   - env `CF_TURN_KEY_ID` + `CF_TURN_API_TOKEN`
//!   - `signaling/cloudflare-turn.json` → `{"keyId": "...", "apiToken": "..."}`
//!     (git-ignored; this server is built and run on the same PC, like `static`)
//!
//! Or a fixed list from a free provider with static credentials (ExpressTURN's
//! free plan, for one): `signaling/turn-servers.json` →
//! `{"iceServers": [{"urls": ["turn:…:3478", "turn:…:3478?transport=tcp"],
//!   "username": "…", "credential": "…"}]}` (git-ignored). Read on every request,
//! so saving the file takes effect without a restart. Cloudflare wins if both exist.
//!
//! Without any of these, `/turn` answers `{"iceServers":[]}` and clients carry on
//! with STUN alone, exactly as before.

use axum::{http::header, response::IntoResponse, routing::get, Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How long each credential set is valid. Clients cache it, so the margin below
/// has to cover a client that fetched just before we refresh.
const CRED_TTL_SECS: u64 = 24 * 3600;
/// Hand out the same set until it has this much life left, then mint a new one.
const REFRESH_WHEN_LEFT: Duration = Duration::from_secs(12 * 3600);
/// After a failed mint, don't hammer the API on every request.
const RETRY_AFTER_FAILURE: Duration = Duration::from_secs(60);

struct Cached {
    servers: Value,
    expires: Instant,
}

static CACHE: Mutex<Option<Cached>> = Mutex::new(None);
static LAST_FAILURE: Mutex<Option<Instant>> = Mutex::new(None);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeyFile {
    key_id: String,
    api_token: String,
}

fn config() -> Option<(String, String)> {
    if let (Ok(id), Ok(tok)) = (std::env::var("CF_TURN_KEY_ID"), std::env::var("CF_TURN_API_TOKEN")) {
        if !id.trim().is_empty() && !tok.trim().is_empty() {
            return Some((id.trim().to_string(), tok.trim().to_string()));
        }
    }
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/cloudflare-turn.json");
    let text = std::fs::read_to_string(path).ok()?;
    let k: KeyFile = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    if k.key_id.trim().is_empty() || k.api_token.trim().is_empty() {
        return None;
    }
    Some((k.key_id.trim().to_string(), k.api_token.trim().to_string()))
}

/// Cloudflare lists `:53` URLs for networks that only let DNS out, but browsers
/// refuse port 53, and every dead URL costs the ICE agent a timeout. Its docs
/// say to drop them in browser clients.
fn drop_port_53(mut servers: Value) -> Value {
    if let Some(list) = servers.as_array_mut() {
        for s in list.iter_mut() {
            if let Some(urls) = s.get_mut("urls") {
                match urls {
                    Value::Array(a) => a.retain(|u| !u.as_str().is_some_and(|u| has_port_53(u))),
                    Value::String(u) if has_port_53(u) => *urls = Value::Array(vec![]),
                    _ => {}
                }
            }
        }
        list.retain(|s| match s.get("urls") {
            Some(Value::Array(a)) => !a.is_empty(),
            Some(Value::String(_)) => true,
            _ => false,
        });
    }
    servers
}

fn has_port_53(url: &str) -> bool {
    // turn:host:53?transport=udp, turns:host:53?..., stun:host:53
    let rest = url.split_once(':').map(|(_, r)| r).unwrap_or(url);
    let hostport = rest.split('?').next().unwrap_or(rest);
    hostport.rsplit_once(':').is_some_and(|(_, p)| p == "53")
}

fn mint(key_id: &str, token: &str) -> Result<Value, String> {
    let url = format!(
        "https://rtc.live.cloudflare.com/v1/turn/keys/{key_id}/credentials/generate-ice-servers"
    );
    let resp = ureq::post(&url)
        .timeout(Duration::from_secs(8))
        .set("Authorization", &format!("Bearer {token}"))
        .send_json(json!({ "ttl": CRED_TTL_SECS }))
        .map_err(|e| match e {
            ureq::Error::Status(code, r) => {
                format!("HTTP {code}: {}", r.into_string().unwrap_or_default())
            }
            other => other.to_string(),
        })?;
    let body: Value = resp.into_json().map_err(|e| e.to_string())?;
    let servers = body
        .get("iceServers")
        .cloned()
        .ok_or_else(|| "response had no iceServers".to_string())?;
    // The older endpoint returned one object; accept either shape.
    let servers = match servers {
        Value::Array(_) => servers,
        obj @ Value::Object(_) => Value::Array(vec![obj]),
        _ => return Err("iceServers was not a list".into()),
    };
    Ok(drop_port_53(servers))
}

/// Current servers plus seconds of validity left, minting if needed.
fn current() -> (Value, u64) {
    let now = Instant::now();
    if let Some(c) = CACHE.lock().unwrap().as_ref() {
        if c.expires > now + REFRESH_WHEN_LEFT {
            return (c.servers.clone(), (c.expires - now).as_secs());
        }
    }
    let Some((id, tok)) = config() else {
        return static_servers();
    };
    if let Some(t) = *LAST_FAILURE.lock().unwrap() {
        if now.duration_since(t) < RETRY_AFTER_FAILURE {
            return stale_or_empty(now);
        }
    }
    match mint(&id, &tok) {
        Ok(servers) => {
            let expires = now + Duration::from_secs(CRED_TTL_SECS);
            *CACHE.lock().unwrap() = Some(Cached { servers: servers.clone(), expires });
            *LAST_FAILURE.lock().unwrap() = None;
            (servers, CRED_TTL_SECS)
        }
        Err(e) => {
            // Never log the token; the error text is Cloudflare's, not ours.
            eprintln!("turn: minting credentials failed: {e}");
            *LAST_FAILURE.lock().unwrap() = Some(now);
            stale_or_empty(now)
        }
    }
}

/// How long clients may cache a static list before asking again. Static
/// credentials don't expire, but a changed file should reach them within a day.
const STATIC_TTL_SECS: u64 = 24 * 3600;

/// The fixed list from `turn-servers.json`, or nothing.
fn static_servers() -> (Value, u64) {
    let path = std::env::var("TURN_SERVERS_FILE")
        .unwrap_or_else(|_| concat!(env!("CARGO_MANIFEST_DIR"), "/turn-servers.json").to_string());
    let Ok(text) = std::fs::read_to_string(&path) else {
        return (json!([]), 0);
    };
    match parse_static(&text) {
        Some(v) => (v, STATIC_TTL_SECS),
        None => {
            eprintln!("turn: {path} is not a valid {{\"iceServers\": [...]}} list");
            (json!([]), 0)
        }
    }
}

fn parse_static(text: &str) -> Option<Value> {
    let v: Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    let list = v.get("iceServers").cloned().unwrap_or(v);
    let list = match list {
        Value::Array(_) => list,
        obj @ Value::Object(_) => Value::Array(vec![obj]),
        _ => return None,
    };
    let list = drop_port_53(list);
    let ok = list.as_array().is_some_and(|a| {
        !a.is_empty()
            && a.iter().all(|s| s.get("username").is_some_and(Value::is_string)
                && s.get("credential").is_some_and(Value::is_string))
    });
    ok.then_some(list)
}

/// A set that is due for refresh but not yet expired still works.
fn stale_or_empty(now: Instant) -> (Value, u64) {
    match CACHE.lock().unwrap().as_ref() {
        Some(c) if c.expires > now + Duration::from_secs(300) => {
            (c.servers.clone(), (c.expires - now).as_secs())
        }
        _ => (json!([]), 0),
    }
}

async fn turn_handler() -> impl IntoResponse {
    let (servers, ttl) = tokio::task::spawn_blocking(current)
        .await
        .unwrap_or_else(|_| (json!([]), 0));
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({ "iceServers": servers, "ttl": ttl })),
    )
}

pub fn router() -> Router {
    Router::new().route("/turn", get(turn_handler))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drops_only_port_53_urls() {
        let input = json!([
            { "urls": ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"] },
            { "urls": [
                "turn:turn.cloudflare.com:3478?transport=udp",
                "turn:turn.cloudflare.com:53?transport=udp",
                "turn:turn.cloudflare.com:80?transport=tcp",
                "turns:turn.cloudflare.com:443?transport=tcp"
              ],
              "username": "u", "credential": "c" },
            { "urls": "turn:x.example:53" }
        ]);
        let out = drop_port_53(input);
        assert_eq!(
            out,
            json!([
                { "urls": ["stun:stun.cloudflare.com:3478"] },
                { "urls": [
                    "turn:turn.cloudflare.com:3478?transport=udp",
                    "turn:turn.cloudflare.com:80?transport=tcp",
                    "turns:turn.cloudflare.com:443?transport=tcp"
                  ],
                  "username": "u", "credential": "c" }
            ])
        );
    }

    #[test]
    fn static_list_needs_credentials() {
        let good = r#"{"iceServers":[{"urls":["turn:relay1.expressturn.com:3478","turn:relay1.expressturn.com:3478?transport=tcp"],"username":"u","credential":"c"}]}"#;
        assert_eq!(parse_static(good).unwrap().as_array().unwrap().len(), 1);
        let bare_object = r#"{"urls":"turn:x:3478","username":"u","credential":"c"}"#;
        assert!(parse_static(bare_object).is_some());
        assert!(parse_static(r#"{"iceServers":[{"urls":"turn:x:3478"}]}"#).is_none());
        assert!(parse_static(r#"{"iceServers":[]}"#).is_none());
        assert!(parse_static("not json").is_none());
    }

    #[test]
    fn port_53_detection_ignores_other_numbers() {
        assert!(has_port_53("turn:a.b:53?transport=udp"));
        assert!(has_port_53("stun:a.b:53"));
        assert!(!has_port_53("turn:a.b:5349"));
        assert!(!has_port_53("turn:53.example:3478"));
        assert!(!has_port_53("turns:a.b:443?transport=tcp"));
    }
}
