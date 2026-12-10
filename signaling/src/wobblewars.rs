//! Independent bounded namespace for Wobble Wars (the long-necked roosters), modelled on `mirrormaze.rs`.
//! It does not enter GameTracker's two-peer rooms or touch its encrypted persistent stores.
//!
//! Small private rooms (a short code, at most four players). One player's game is the match: the room's host
//! (its lowest id) simulates everything, and the others send what they press and show what the host sends back.
//! The server owns membership, the lobby (names, looks, ready marks, the host's settings) and whether the room is
//! in the lobby or in a match; it never looks inside the game's own bytes.
//!
//! - Lobby: players set a name and a look (an opaque bounded string) and mark themselves ready. The host sets the
//!   room's settings (another opaque bounded string: the mode, the bots' level) and starts the match.
//! - Match: binary frames, by their first byte.
//!   `1` a player's input: to the host, with the sender's id put in front. Inputs carry held state and press
//!       counters, so one that is dropped behind a slow host costs nothing.
//!   `2` the host's picture of the world: to every other player, latest only (never a queue of stale pictures).
//!   `4` a reliable event from the host (a hit, a banner, a round's result): to every other player, in order.
//!       A player too slow to take them is dropped, because a match with holes in its events cannot be shown.
//!   `5` a reliable note from a player to the host, with the sender's id put in front.
//! - The host ends the match (`end`) and the room is a lobby again. If the host leaves mid-match the room goes
//!   back to the lobby too, and the next lowest id is the host.
use axum::{extract::{ws::{Message, WebSocket, WebSocketUpgrade}, State}, routing::get, Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::json;
use std::{collections::HashMap, sync::{Arc, atomic::{AtomicBool, AtomicU32, Ordering}}, time::{Duration, Instant}};
use tokio::sync::{Mutex, mpsc, watch};

const PROTOCOL: u32 = 1;
const MAX_PEERS: usize = 32;
const MAX_ROOMS: usize = 8;
const ROOM_CAPACITY: usize = 4;
const TEXT_LIMIT: usize = 1024;
const LOOK_LIMIT: usize = 160;
const CONFIG_LIMIT: usize = 200;
const INPUT_LIMIT: usize = 64;
const NOTE_LIMIT: usize = 512;
const WORLD_LIMIT: usize = 6000;
const MESSAGE_LIMIT: usize = 8192;
const EVENT_NUMBERS: usize = 16;

#[derive(Clone)]
pub struct Shared(Arc<World>);
struct World { start: Instant, next: AtomicU32, inner: Mutex<Inner> }
#[derive(Default)]
struct Inner { peers: HashMap<u32, Peer>, rooms: HashMap<String, Room> }

struct Peer {
    room: String,
    name: String,
    look: String,
    ready: bool,
    world: watch::Sender<Vec<u8>>,     // the host's latest picture
    control: mpsc::Sender<String>,     // rosters, starts and the like
    queue: mpsc::Sender<Vec<u8>>,      // reliable events (and, for the host, the others' inputs and notes)
    lost: Arc<AtomicBool>,             // a reliable event did not fit: this connection is closed
}

#[derive(Clone, Copy, PartialEq)]
enum Phase { Lobby, Play }
struct Room {
    phase: Phase,
    host: u32,          // fixed for the length of a match
    order: Vec<u32>,    // the players of the match, in slot order
    config: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Hello { t: String, protocol: u32, room: String, #[serde(default)] name: String, #[serde(default)] look: String }
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Profile { t: String, #[serde(default)] name: Option<String>, #[serde(default)] look: Option<String> }
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Ready { t: String, v: bool }
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Setting { t: String, config: String }
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Plain { t: String }
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Ping { t: String, #[serde(default)] c: u32 }
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Event { t: String, k: String, #[serde(default)] d: Vec<f64> }

fn valid_room(code: &str) -> bool {
    (3..=12).contains(&code.len()) && code.bytes().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'-')
}
/// Looks and settings are the game's own short strings: letters, digits and a few separators, nothing that could be markup.
fn valid_blob(blob: &str, limit: usize) -> bool {
    blob.len() <= limit && blob.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'=' | b'.' | b',' | b':' | b';' | b'|'))
}
fn valid_event(e: &Event) -> bool {
    (1..=12).contains(&e.k.len()) && e.k.bytes().all(|c| c.is_ascii_lowercase()) && e.d.len() <= EVENT_NUMBERS && e.d.iter().all(|v| v.is_finite() && v.abs() < 1.0e6)
}
/// Names are plain labels, never markup or a credential: keep letters of any script, collapse whitespace, drop
/// control and direction-override characters, cap at 12 code points (a name tag over a rooster is small).
fn clean_name(input: &str, id: u32) -> Option<String> {
    if input.len() > 256 { return None; }
    let filtered: String = input.chars().filter_map(|c| {
        if c.is_whitespace() { Some(' ') }
        else if c.is_control() || matches!(c, '<' | '>' | '\u{00ad}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}') { None }
        else { Some(c) }
    }).collect();
    let bounded: String = filtered.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(12).collect();
    Some(if bounded.trim().is_empty() { format!("Rooster {id}") } else { bounded.trim().to_string() })
}

pub fn router() -> Router {
    let state = Shared(Arc::new(World { start: Instant::now(), next: AtomicU32::new(1), inner: Mutex::new(Inner::default()) }));
    Router::new().route("/wobblewars/ws", get(upgrade)).route("/wobblewars/health", get(health)).with_state(state)
}
async fn health(State(s): State<Shared>) -> Json<serde_json::Value> {
    let inner = s.0.inner.lock().await;
    Json(json!({"service":"wobblewars","protocol":PROTOCOL,"players":inner.peers.len(),"rooms":inner.rooms.len(),"capacity":MAX_PEERS,"room_capacity":ROOM_CAPACITY,"uptime_s":s.0.start.elapsed().as_secs()}))
}
async fn upgrade(ws: WebSocketUpgrade, State(s): State<Shared>) -> impl axum::response::IntoResponse {
    ws.max_message_size(MESSAGE_LIMIT).max_frame_size(MESSAGE_LIMIT).on_upgrade(move |socket| connection(socket, s))
}

fn members(inner: &Inner, room: &str) -> Vec<u32> {
    let mut ids: Vec<u32> = inner.peers.iter().filter(|(_, p)| p.room == room).map(|(&id, _)| id).collect();
    ids.sort_unstable(); ids
}
fn tell_room(inner: &Inner, room: &str, message: &str, except: Option<u32>) {
    for (&id, peer) in inner.peers.iter() {
        if peer.room == room && Some(id) != except { let _ = peer.control.try_send(message.to_string()); }
    }
}
/// The room's host: fixed while a match runs, otherwise the lowest id present.
fn host_of(inner: &Inner, code: &str) -> u32 {
    match inner.rooms.get(code) {
        Some(room) if room.phase == Phase::Play => room.host,
        _ => members(inner, code).first().copied().unwrap_or(0),
    }
}
fn send_roster(inner: &Inner, code: &str) {
    let Some(room) = inner.rooms.get(code) else { return; };
    let players: Vec<_> = members(inner, code).iter().map(|id| {
        let p = &inner.peers[id];
        json!({"id":id,"name":p.name,"look":p.look,"ready":p.ready,"in":room.phase == Phase::Lobby || room.order.contains(id)})
    }).collect();
    let message = json!({"t":"roster","state":if room.phase == Phase::Play { "play" } else { "lobby" },"host":host_of(inner, code),"config":room.config,"order":room.order,"players":players}).to_string();
    tell_room(inner, code, &message, None);
}
/// Back to the lobby: nobody is ready any more and the match's order is forgotten.
fn to_lobby(inner: &mut Inner, code: &str) {
    if let Some(room) = inner.rooms.get_mut(code) { room.phase = Phase::Lobby; room.order.clear(); room.host = 0; }
    for peer in inner.peers.values_mut() { if peer.room == code { peer.ready = false; } }
    tell_room(inner, code, &json!({"t":"lobby"}).to_string(), None);
}
/// A reliable frame for one player; a player whose queue is full is marked lost and closes.
fn deliver(peer: &Peer, frame: Vec<u8>) {
    if peer.queue.try_send(frame).is_err() { peer.lost.store(true, Ordering::Relaxed); }
}

async fn connection(mut socket: WebSocket, s: Shared) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let hello = loop {
        match tokio::time::timeout_at(deadline, socket.next()).await {
            Ok(Some(Ok(Message::Text(text)))) if text.len() <= 512 => break serde_json::from_str::<Hello>(&text).ok(),
            Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => continue,
            _ => break None,
        }
    };
    let Some(h) = hello else { let _ = socket.close().await; return; };
    let reject = |reason: &str| Message::Text(json!({"t":"reject","reason":reason}).to_string());
    if h.t != "hello" || h.protocol != PROTOCOL { let _ = socket.send(reject("protocol")).await; return; }
    if !valid_room(&h.room) || !valid_blob(&h.look, LOOK_LIMIT) { let _ = socket.send(reject("bad-room")).await; return; }
    let id = s.0.next.fetch_add(1, Ordering::Relaxed);
    let Some(name) = clean_name(&h.name, id) else { return; };
    let (world, mut latest) = watch::channel(Vec::new());
    let (control, mut control_in) = mpsc::channel::<String>(96);
    let (queue, mut queue_in) = mpsc::channel::<Vec<u8>>(512);
    let lost = Arc::new(AtomicBool::new(false));
    let refused = {
        let mut inner = s.0.inner.lock().await;
        let in_room = inner.peers.values().filter(|p| p.room == h.room).count();
        if inner.peers.len() >= MAX_PEERS || (!inner.rooms.contains_key(&h.room) && inner.rooms.len() >= MAX_ROOMS) { Some("server-full") }
        else if in_room >= ROOM_CAPACITY { Some("room-full") }
        else {
            inner.rooms.entry(h.room.clone()).or_insert_with(|| Room { phase: Phase::Lobby, host: 0, order: Vec::new(), config: String::new() });
            inner.peers.insert(id, Peer { room: h.room.clone(), name: name.clone(), look: h.look.clone(), ready: false, world, control, queue, lost: lost.clone() });
            None
        }
    };
    if let Some(reason) = refused { let _ = socket.send(reject(reason)).await; return; }
    let welcome = json!({"t":"welcome","id":id,"protocol":PROTOCOL,"room":h.room,"name":name,"room_capacity":ROOM_CAPACITY});
    if socket.send(Message::Text(welcome.to_string())).await.is_err() { leave(&s, id).await; return; }
    { let inner = s.0.inner.lock().await; send_roster(&inner, &h.room); }

    let (mut sink, mut stream) = socket.split();
    let send = tokio::spawn(async move {
        loop {
            let message = tokio::select! {
                // Control text first (a roster or a start must not wait), then events in order, then the picture.
                biased;
                text = control_in.recv() => { match text { Some(text) => Message::Text(text), None => break } },
                frame = queue_in.recv() => { match frame { Some(bytes) => Message::Binary(bytes), None => break } },
                changed = latest.changed() => {
                    if changed.is_err() { break; }
                    let bytes = latest.borrow_and_update().clone();
                    if bytes.is_empty() { continue; }
                    Message::Binary(bytes)
                },
            };
            if !matches!(tokio::time::timeout(Duration::from_millis(1500), sink.send(message)).await, Ok(Ok(()))) { break; }
        }
    });

    let mut tokens = 60.0f64; let mut refilled = Instant::now(); let mut strikes = 0;
    loop {
        let msg = tokio::select! {
            v = tokio::time::timeout(Duration::from_secs(10), stream.next()) => match v { Ok(Some(Ok(m))) => m, _ => break },
            _ = tokio::time::sleep(Duration::from_millis(100)), if send.is_finished() || lost.load(Ordering::Relaxed) => break,
        };
        let now = Instant::now();
        tokens = (tokens + now.duration_since(refilled).as_secs_f64() * 200.0).min(60.0); refilled = now;
        if tokens < 1.0 { strikes += 1; if strikes > 40 { break; } continue; } tokens -= 1.0;
        match msg {
            Message::Binary(bytes) => {
                let kind = bytes.first().copied().unwrap_or(0);
                let inner = s.0.inner.lock().await;
                let Some(code) = inner.peers.get(&id).map(|p| p.room.clone()) else { break; };
                let Some(room) = inner.rooms.get(&code) else { break; };
                // Frames of a match only: the tail of one that just ended is dropped without blame.
                if room.phase != Phase::Play || !room.order.contains(&id) { continue; }
                let is_host = room.host == id;
                match kind {
                    1 | 5 if !is_host && bytes.len() <= (if kind == 1 { INPUT_LIMIT } else { NOTE_LIMIT }) => {
                        let Some(host) = inner.peers.get(&room.host) else { continue; };
                        let mut out = Vec::with_capacity(bytes.len() + 2);
                        out.push(kind); out.extend_from_slice(&(id as u16).to_le_bytes()); out.extend_from_slice(&bytes[1..]);
                        if kind == 1 { let _ = host.queue.try_send(out); } else { deliver(host, out); }
                    },
                    2 if is_host && bytes.len() <= WORLD_LIMIT => {
                        for other in room.order.iter().filter(|o| **o != id) {
                            if let Some(peer) = inner.peers.get(other) { peer.world.send_replace(bytes.clone()); }
                        }
                    },
                    4 if is_host && bytes.len() <= WORLD_LIMIT => {
                        for other in room.order.iter().filter(|o| **o != id) {
                            if let Some(peer) = inner.peers.get(other) { deliver(peer, bytes.clone()); }
                        }
                    },
                    _ => { strikes += 1; },
                }
            },
            Message::Text(text) if text.len() <= TEXT_LIMIT => {
                let mut inner = s.0.inner.lock().await;
                let Some(code) = inner.peers.get(&id).map(|p| p.room.clone()) else { break; };
                let host = host_of(&inner, &code) == id;
                let phase = inner.rooms.get(&code).map(|r| r.phase).unwrap_or(Phase::Lobby);
                if let Some(ping) = serde_json::from_str::<Ping>(&text).ok().filter(|p| p.t == "ping") {
                    if let Some(peer) = inner.peers.get(&id) { let _ = peer.control.try_send(json!({"t":"pong","c":ping.c}).to_string()); }
                } else if let Some(ready) = serde_json::from_str::<Ready>(&text).ok().filter(|r| r.t == "ready") {
                    if let Some(peer) = inner.peers.get_mut(&id) { peer.ready = ready.v; }
                    send_roster(&inner, &code);
                } else if let Some(profile) = serde_json::from_str::<Profile>(&text).ok().filter(|p| p.t == "profile") {
                    let name = match &profile.name { Some(n) => clean_name(n, id), None => None };
                    let look_ok = profile.look.as_deref().map(|l| valid_blob(l, LOOK_LIMIT)).unwrap_or(true);
                    if (profile.name.is_some() && name.is_none()) || !look_ok { strikes += 1; }
                    else {
                        if let Some(peer) = inner.peers.get_mut(&id) {
                            if let Some(n) = name { peer.name = n; }
                            if let Some(l) = profile.look { peer.look = l; }
                        }
                        send_roster(&inner, &code);
                    }
                } else if let Some(setting) = serde_json::from_str::<Setting>(&text).ok().filter(|v| v.t == "set" && valid_blob(&v.config, CONFIG_LIMIT)) {
                    // only the host, and only before the match is fixed
                    if host && phase == Phase::Lobby {
                        if let Some(room) = inner.rooms.get_mut(&code) { room.config = setting.config; }
                        send_roster(&inner, &code);
                    }
                } else if let Some(plain) = serde_json::from_str::<Plain>(&text).ok().filter(|p| p.t == "start" || p.t == "end") {
                    if host && plain.t == "start" && phase == Phase::Lobby {
                        let order: Vec<u32> = members(&inner, &code).into_iter().take(ROOM_CAPACITY).collect();
                        let config = inner.rooms.get(&code).map(|r| r.config.clone()).unwrap_or_default();
                        if let Some(room) = inner.rooms.get_mut(&code) { room.phase = Phase::Play; room.host = id; room.order = order.clone(); }
                        // a new match starts with empty hands: nothing of the last one's picture is left to show
                        for other in &order { if let Some(peer) = inner.peers.get(other) { peer.world.send_replace(Vec::new()); } }
                        tell_room(&inner, &code, &json!({"t":"start","host":id,"config":config,"order":order}).to_string(), None);
                        send_roster(&inner, &code);
                    } else if host && plain.t == "end" && phase == Phase::Play {
                        to_lobby(&mut inner, &code);
                        send_roster(&inner, &code);
                    }
                } else if let Some(event) = serde_json::from_str::<Event>(&text).ok().filter(|e| e.t == "ev" && valid_event(e)) {
                    let message = json!({"t":"ev","id":id,"k":event.k,"d":event.d}).to_string();
                    tell_room(&inner, &code, &message, Some(id));
                } else { strikes += 1; }
            },
            Message::Ping(_) | Message::Pong(_) => {},
            _ => break,
        }
        if send.is_finished() || lost.load(Ordering::Relaxed) || strikes > 40 { break; }
    }
    leave(&s, id).await; send.abort();
}

async fn leave(s: &Shared, id: u32) {
    let mut inner = s.0.inner.lock().await;
    let Some(peer) = inner.peers.remove(&id) else { return; };
    let code = peer.room;
    if !inner.peers.values().any(|p| p.room == code) { inner.rooms.remove(&code); return; }
    // the host's game was the match: without it the room is a lobby again; a player who leaves just leaves
    let (playing, was_host) = inner.rooms.get(&code).map(|r| (r.phase == Phase::Play, r.host == id)).unwrap_or((false, false));
    if playing && was_host { to_lobby(&mut inner, &code); }
    else if let Some(room) = inner.rooms.get_mut(&code) { room.order.retain(|o| *o != id); }
    send_roster(&inner, &code);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn codes_names_and_blobs() {
        assert!(valid_room("COOP-7")); assert!(!valid_room("coop")); assert!(!valid_room("AB")); assert!(!valid_room("WAY-TOO-LONG-CODE"));
        assert!(valid_blob("", LOOK_LIMIT)); assert!(valid_blob("sunny_rigged,tophat:1,,scarf:2", LOOK_LIMIT));
        assert!(!valid_blob("a b", LOOK_LIMIT)); assert!(!valid_blob("<b>", LOOK_LIMIT)); assert!(!valid_blob(&"A".repeat(LOOK_LIMIT + 1), LOOK_LIMIT));
        assert!(valid_blob("mode=ring;bots=1", CONFIG_LIMIT));
        assert_eq!(clean_name("  A\n  B\u{202e}\u{200b}  ", 3).unwrap(), "A B");
        assert_eq!(clean_name("<b>Abi</b>", 3).unwrap(), "bAbi/b");
        assert_eq!(clean_name("", 3).unwrap(), "Rooster 3");
        assert_eq!(clean_name(&"x".repeat(40), 3).unwrap().chars().count(), 12);
        assert!(clean_name(&"x".repeat(257), 3).is_none());
        assert!(valid_event(&Event { t: "ev".into(), k: "emote".into(), d: vec![1.0] }));
        assert!(!valid_event(&Event { t: "ev".into(), k: "Emote!".into(), d: vec![] }));
        assert!(!valid_event(&Event { t: "ev".into(), k: "emote".into(), d: vec![f64::NAN] }));
        assert!(serde_json::from_str::<Setting>(r#"{"t":"set","config":"mode=ring"}"#).is_ok());
        assert!(serde_json::from_str::<Setting>(r#"{"t":"set","config":"mode=ring","x":1}"#).is_err());
        assert!(serde_json::from_str::<Ping>(r#"{"t":"ping","c":7}"#).is_ok());
    }

    fn peer(room: &str) -> (Peer, mpsc::Receiver<String>, mpsc::Receiver<Vec<u8>>) {
        let (world, _) = watch::channel(Vec::new());
        let (control, control_in) = mpsc::channel(96);
        let (queue, queue_in) = mpsc::channel(4);
        (Peer { room: room.into(), name: "n".into(), look: String::new(), ready: true, world, control, queue, lost: Arc::new(AtomicBool::new(false)) }, control_in, queue_in)
    }
    #[test] fn host_and_lobby_rules() {
        let mut inner = Inner::default();
        inner.rooms.insert("ROOM".into(), Room { phase: Phase::Lobby, host: 0, order: Vec::new(), config: String::new() });
        let (a, _ca, _qa) = peer("ROOM"); let (b, mut cb, _qb) = peer("ROOM");
        inner.peers.insert(5, a); inner.peers.insert(9, b);
        assert_eq!(host_of(&inner, "ROOM"), 5);
        // a match fixes its host, even when a lower id joins later
        { let room = inner.rooms.get_mut("ROOM").unwrap(); room.phase = Phase::Play; room.host = 9; room.order = vec![5, 9]; }
        assert_eq!(host_of(&inner, "ROOM"), 9);
        to_lobby(&mut inner, "ROOM");
        assert_eq!(host_of(&inner, "ROOM"), 5);
        assert!(inner.peers.values().all(|p| !p.ready));
        assert!(cb.try_recv().unwrap().contains("lobby"));
    }
    #[test] fn a_full_queue_marks_the_player_lost() {
        let (p, _c, _q) = peer("ROOM");
        for _ in 0..4 { deliver(&p, vec![4]); }
        assert!(!p.lost.load(Ordering::Relaxed));
        deliver(&p, vec![4]);
        assert!(p.lost.load(Ordering::Relaxed));
    }
}
