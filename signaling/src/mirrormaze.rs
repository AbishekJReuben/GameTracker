//! Independent bounded namespace for the mirror-maze game ("Is That You?"), modelled on `offroader.rs`.
//! It does not enter GameTracker's two-peer rooms or touch its encrypted persistent stores.
//!
//! Small private rooms (a short code, at most six players). Clients own their own movement; the server owns
//! membership, the room's phase, the maze seed and the verdict that everyone has found each other:
//!
//! - Lobby: players set a name and a look (an opaque bounded blob) and mark themselves ready. When everyone
//!   present is ready the server picks a seed and an order and counts down three seconds.
//! - Play: each client sends a 26-byte pose about twenty times a second; the server relays the latest pose of
//!   every other player thirty times a second (latest-only, never a queue of stale poses). The maze is generated
//!   by every client from the seed, and the order gives each player a spawn index, so the server needs no map.
//! - Uniting: a client reports the players it is physically with (it knows the glass; the server does not).
//!   Two players are together only when each reports the other. The server publishes the groups, and when one
//!   group holds every player for a moment it declares the room united, then returns it to the lobby.
//!
//! Short events (a bonk, a call, a stroke of a drawing on the glass) are relayed reliably to the rest of the room
//! as bounded number lists. The first player of a room (its host) picks the size of the maze while in the lobby.
//! Voice: a player's microphone arrives as 487-byte pieces and is passed to the rest of the room as it comes.
use axum::{extract::{ws::{Message, WebSocket, WebSocketUpgrade}, State}, routing::get, Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::json;
use std::{collections::{BTreeSet, HashMap}, sync::{Arc, atomic::{AtomicU32, Ordering}}, time::{Duration, Instant, SystemTime, UNIX_EPOCH}};
use tokio::sync::{Mutex, mpsc, watch};

const PROTOCOL: u32 = 2;
const MAX_PEERS: usize = 48;
const MAX_ROOMS: usize = 16;
const ROOM_CAPACITY: usize = 6;
const FRAME: usize = 26;
const STALE: Duration = Duration::from_millis(2000);
const TEXT_LIMIT: usize = 1024;
const LOOK_LIMIT: usize = 160;
const COUNTDOWN: Duration = Duration::from_millis(3000);
const UNITE_HOLD: Duration = Duration::from_millis(1200);
const UNITED_LINGER: Duration = Duration::from_secs(24);   // the mirrors clear (5 s), the recap from above (15 s), a breath
const EVENT_NUMBERS: usize = 40;   // a stroke: a pane, a kind and up to nineteen points
const SIZES: u8 = 3;               // small, medium, large
const VOICE_PACKET: usize = 487;   // [3][seq u16][coder state 4] + 480 bytes: 60 ms of one player's voice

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
    out: watch::Sender<Vec<u8>>,
    control: mpsc::Sender<String>,
    voice: mpsc::Sender<Vec<u8>>,   // pieces of other players' voices, in order; a listener who falls behind loses pieces
    frame: Option<Frame>,
    near: Vec<u32>,
}
#[derive(Clone)]
struct Frame { bytes: Vec<u8>, position: [f64; 2], sequence: u16, received: Instant, stamp: u32 }

#[derive(Clone, Copy, PartialEq)]
enum Phase { Lobby, Countdown, Play, United }
impl Phase {
    fn label(self) -> &'static str {
        match self { Phase::Lobby => "lobby", Phase::Countdown => "countdown", Phase::Play => "play", Phase::United => "united" }
    }
}
struct Room {
    phase: Phase,
    since: Instant,
    seed: u32,
    order: Vec<u32>,              // the players of the current round, in spawn order
    groups: Vec<Vec<u32>>,
    together_since: Option<Instant>,
    round_start: Instant,
    round_size: usize,            // how many players the round began with
    dirty: bool,                  // the roster needs sending
    size: u8,                     // 0..SIZES-1, chosen by the host in the lobby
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
struct Near { t: String, ids: Vec<u32> }
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Setting { t: String, size: u8 }
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Event { t: String, k: String, #[serde(default)] d: Vec<f64> }

fn valid_room(code: &str) -> bool {
    (3..=12).contains(&code.len()) && code.bytes().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'-')
}
fn valid_look(blob: &str) -> bool {
    blob.len() <= LOOK_LIMIT && blob.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_' || c == b'=')
}
fn valid_event(e: &Event) -> bool {
    (1..=12).contains(&e.k.len()) && e.k.bytes().all(|c| c.is_ascii_lowercase()) && e.d.len() <= EVENT_NUMBERS && e.d.iter().all(|v| v.is_finite() && v.abs() < 1.0e6)
}
/// Names are plain labels, never markup or a credential: keep letters of any script, collapse whitespace, drop
/// control and direction-override characters, cap at 16 code points.
fn clean_name(input: &str, id: u32) -> Option<String> {
    if input.len() > 256 { return None; }
    let filtered: String = input.chars().filter_map(|c| {
        if c.is_whitespace() { Some(' ') }
        else if c.is_control() || matches!(c, '\u{00ad}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}') { None }
        else { Some(c) }
    }).collect();
    let bounded: String = filtered.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(16).collect();
    Some(if bounded.trim().is_empty() { format!("Wanderer {id}") } else { bounded.trim().to_string() })
}

pub fn router() -> Router {
    let state = Shared(Arc::new(World { start: Instant::now(), next: AtomicU32::new(1), inner: Mutex::new(Inner::default()) }));
    tokio::spawn(tick(state.clone()));
    Router::new().route("/mirrormaze/ws", get(upgrade)).route("/mirrormaze/health", get(health)).with_state(state)
}
async fn health(State(s): State<Shared>) -> Json<serde_json::Value> {
    let inner = s.0.inner.lock().await;
    Json(json!({"service":"mirrormaze","protocol":PROTOCOL,"players":inner.peers.len(),"rooms":inner.rooms.len(),"capacity":MAX_PEERS,"room_capacity":ROOM_CAPACITY}))
}
async fn upgrade(ws: WebSocketUpgrade, State(s): State<Shared>) -> impl axum::response::IntoResponse {
    ws.max_message_size(2048).max_frame_size(2048).on_upgrade(move |socket| connection(socket, s))
}
fn millis(s: &Shared) -> u32 { s.0.start.elapsed().as_millis() as u32 }
fn u16_at(b: &[u8], i: usize) -> u16 { u16::from_le_bytes([b[i], b[i + 1]]) }
fn i32_at(b: &[u8], i: usize) -> i32 { i32::from_le_bytes(b[i..i + 4].try_into().unwrap()) }

/// Pose frame: [1, flags, seq u16, x i32 mm, z i32 mm, height u16 mm, yaw u16, pitch i8, vx i16 cm/s, vz i16 cm/s,
/// gait u8, crouch u8, lean i8, reach u8, stagger u8]. The server reads only the position and the sequence.
fn decode(bytes: Vec<u8>, now: Instant, stamp: u32) -> Option<Frame> {
    if bytes.len() != FRAME || bytes[0] != 1 { return None; }
    let position = [i32_at(&bytes, 4) as f64 / 1000.0, i32_at(&bytes, 8) as f64 / 1000.0];
    if position[0].abs() > 200.0 || position[1].abs() > 200.0 || u16_at(&bytes, 12) > 4000 { return None; }
    Some(Frame { sequence: u16_at(&bytes, 2), position, received: now, stamp, bytes })
}
fn accepts(previous: &Frame, next: &Frame) -> bool {
    let step = next.sequence.wrapping_sub(previous.sequence);
    if step == 0 || step >= 0x8000 { return false; }
    // A walker tops out near 4 m/s; the slack absorbs bunched delivery without permitting a warp across the maze.
    let dt = next.received.duration_since(previous.received).as_secs_f64().min(2.0);
    let (dx, dz) = (next.position[0] - previous.position[0], next.position[1] - previous.position[1]);
    (dx * dx + dz * dz).sqrt() <= 2.5 + 12.0 * dt
}
fn fresh_seed(s: &Shared) -> u32 {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(0);
    let mut x = nanos ^ ((s.0.next.load(Ordering::Relaxed) as u64) << 32) ^ s.0.start.elapsed().as_nanos() as u64;
    x ^= x >> 30; x = x.wrapping_mul(0xbf58476d1ce4e5b9); x ^= x >> 27; x = x.wrapping_mul(0x94d049bb133111eb); x ^= x >> 31;
    (x as u32).max(1)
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
fn roster_message(inner: &Inner, code: &str, room: &Room) -> String {
    let ids = members(inner, code);
    let players: Vec<_> = ids.iter().map(|id| {
        let p = &inner.peers[id];
        json!({"id":id,"name":p.name,"look":p.look,"ready":p.ready,"in":room.phase == Phase::Lobby || room.order.contains(id)})
    }).collect();
    json!({"t":"roster","state":room.phase.label(),"host":ids.first().copied().unwrap_or(0),"seed":room.seed,"size":room.size,"order":room.order,"players":players}).to_string()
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
    if !valid_room(&h.room) || !valid_look(&h.look) { let _ = socket.send(reject("bad-room")).await; return; }
    let id = s.0.next.fetch_add(1, Ordering::Relaxed);
    let Some(name) = clean_name(&h.name, id) else { return; };
    let (out, mut latest) = watch::channel(Vec::new());
    let (control, mut control_in) = mpsc::channel::<String>(96);
    let (voice, mut voice_in) = mpsc::channel::<Vec<u8>>(24);
    let refused = {
        let mut inner = s.0.inner.lock().await;
        let in_room = inner.peers.values().filter(|p| p.room == h.room).count();
        if inner.peers.len() >= MAX_PEERS || (!inner.rooms.contains_key(&h.room) && inner.rooms.len() >= MAX_ROOMS) { Some("server-full") }
        else if in_room >= ROOM_CAPACITY { Some("room-full") }
        else {
            let now = Instant::now();
            let room = inner.rooms.entry(h.room.clone()).or_insert_with(|| Room {
                phase: Phase::Lobby, since: now, seed: 0, order: Vec::new(), groups: Vec::new(), together_since: None, round_start: now, round_size: 0, dirty: true, size: 1 });
            room.dirty = true;
            inner.peers.insert(id, Peer { room: h.room.clone(), name: name.clone(), look: h.look.clone(), ready: false, out, control, voice, frame: None, near: Vec::new() });
            None
        }
    };
    if let Some(reason) = refused { let _ = socket.send(reject(reason)).await; return; }
    let welcome = json!({"t":"welcome","id":id,"protocol":PROTOCOL,"room":h.room,"name":name,"server_ms":millis(&s),"hz":30,"room_capacity":ROOM_CAPACITY});
    if socket.send(Message::Text(welcome.to_string())).await.is_err() { leave(&s, id).await; return; }

    let (mut sink, mut stream) = socket.split();
    let send = tokio::spawn(async move {
        loop {
            let message = tokio::select! {
                // Reliable control text goes first: a roster or a start must not wait behind pose snapshots.
                biased;
                text = control_in.recv() => { match text { Some(text) => Message::Text(text), None => break } },
                piece = voice_in.recv() => { match piece { Some(bytes) => Message::Binary(bytes), None => break } },
                changed = latest.changed() => {
                    if changed.is_err() { break; }
                    let bytes = latest.borrow_and_update().clone();
                    if bytes.is_empty() { continue; }
                    Message::Binary(bytes)
                },
            };
            // One unsent latest snapshot per connection and an explicit slow-consumer deadline.
            if !matches!(tokio::time::timeout(Duration::from_millis(500), sink.send(message)).await, Ok(Ok(()))) { break; }
        }
    });

    let mut tokens = 12.0f64; let mut refilled = Instant::now(); let mut strikes = 0;
    loop {
        let msg = tokio::select! {
            v = tokio::time::timeout(Duration::from_secs(10), stream.next()) => match v { Ok(Some(Ok(m))) => m, _ => break },
            _ = tokio::time::sleep(Duration::from_millis(100)), if send.is_finished() => break,
        };
        let now = Instant::now();
        tokens = (tokens + now.duration_since(refilled).as_secs_f64() * 60.0).min(12.0); refilled = now;
        if tokens < 1.0 { strikes += 1; if strikes > 12 { break; } continue; } tokens -= 1.0;
        match msg {
            Message::Binary(bytes) => {
                if bytes.len() == VOICE_PACKET && bytes[0] == 3 {
                    // a piece of this player's voice: to everyone else in the room, with the speaker's id in front
                    let inner = s.0.inner.lock().await;
                    let Some(room) = inner.peers.get(&id).map(|p| p.room.clone()) else { break; };
                    let mut out = Vec::with_capacity(bytes.len() + 2);
                    out.push(3); out.extend_from_slice(&(id as u16).to_le_bytes()); out.extend_from_slice(&bytes[1..]);
                    for (&other, peer) in inner.peers.iter() {
                        if other != id && peer.room == room { let _ = peer.voice.try_send(out.clone()); }
                    }
                    continue;
                }
                let Some(frame) = decode(bytes, now, millis(&s)) else { strikes += 1; if strikes > 4 { break; } continue; };
                let mut inner = s.0.inner.lock().await;
                let Some(peer) = inner.peers.get_mut(&id) else { break; };
                if let Some(prior) = &peer.frame {
                    // After a pause (the lobby, a new round) the first pose may be anywhere: a spawn is not a warp.
                    if now.duration_since(prior.received) < STALE && !accepts(prior, &frame) { strikes += 1; if strikes > 6 { break; } continue; }
                }
                peer.frame = Some(frame);
            },
            Message::Text(text) if text.len() <= TEXT_LIMIT => {
                if text == "{\"t\":\"ping\"}" { continue; }
                let mut inner = s.0.inner.lock().await;
                let Some(room_code) = inner.peers.get(&id).map(|p| p.room.clone()) else { break; };
                if let Some(ready) = serde_json::from_str::<Ready>(&text).ok().filter(|r| r.t == "ready") {
                    if let Some(peer) = inner.peers.get_mut(&id) { peer.ready = ready.v; }
                    if let Some(room) = inner.rooms.get_mut(&room_code) { room.dirty = true; }
                } else if let Some(profile) = serde_json::from_str::<Profile>(&text).ok().filter(|p| p.t == "profile") {
                    let name = match &profile.name { Some(n) => clean_name(n, id), None => None };
                    let look_ok = profile.look.as_deref().map(valid_look).unwrap_or(true);
                    if (profile.name.is_some() && name.is_none()) || !look_ok { strikes += 1; }
                    else {
                        if let Some(peer) = inner.peers.get_mut(&id) {
                            if let Some(n) = name { peer.name = n; }
                            if let Some(l) = profile.look { peer.look = l; }
                        }
                        if let Some(room) = inner.rooms.get_mut(&room_code) { room.dirty = true; }
                    }
                } else if let Some(setting) = serde_json::from_str::<Setting>(&text).ok().filter(|v| v.t == "set" && v.size < SIZES) {
                    // only the host, and only before the round is fixed
                    let host = members(&inner, &room_code).first().copied() == Some(id);
                    if let Some(room) = inner.rooms.get_mut(&room_code) {
                        if host && room.phase == Phase::Lobby && room.size != setting.size { room.size = setting.size; room.dirty = true; }
                    }
                } else if let Some(near) = serde_json::from_str::<Near>(&text).ok().filter(|n| n.t == "near" && n.ids.len() <= ROOM_CAPACITY) {
                    if let Some(peer) = inner.peers.get_mut(&id) { peer.near = near.ids; }
                } else if let Some(event) = serde_json::from_str::<Event>(&text).ok().filter(|e| e.t == "ev" && valid_event(e)) {
                    let message = json!({"t":"ev","id":id,"k":event.k,"d":event.d}).to_string();
                    tell_room(&inner, &room_code, &message, Some(id));
                } else { strikes += 1; }
            },
            Message::Ping(_) | Message::Pong(_) => {},
            _ => break,
        }
        if send.is_finished() || strikes > 6 { break; }
    }
    leave(&s, id).await; send.abort();
}

async fn leave(s: &Shared, id: u32) {
    let mut inner = s.0.inner.lock().await;
    let Some(peer) = inner.peers.remove(&id) else { return; };
    let empty = !inner.peers.values().any(|p| p.room == peer.room);
    if empty { inner.rooms.remove(&peer.room); }
    else if let Some(room) = inner.rooms.get_mut(&peer.room) { room.dirty = true; }
}

/// Connected components of "each reports the other", over the players of the round that are still here.
fn groups_of(inner: &Inner, players: &[u32]) -> Vec<Vec<u32>> {
    let mut seen: BTreeSet<u32> = BTreeSet::new();
    let mut groups = Vec::new();
    for &start in players {
        if !seen.insert(start) { continue; }
        let mut group = vec![start]; let mut at = 0;
        while at < group.len() {
            let a = group[at]; at += 1;
            for &b in players {
                if seen.contains(&b) { continue; }
                let mutual = inner.peers.get(&a).map(|p| p.near.contains(&b)).unwrap_or(false) && inner.peers.get(&b).map(|p| p.near.contains(&a)).unwrap_or(false);
                if mutual { seen.insert(b); group.push(b); }
            }
        }
        group.sort_unstable(); groups.push(group);
    }
    groups.sort(); groups
}

async fn tick(s: Shared) {
    let mut timer = tokio::time::interval(Duration::from_micros(33333));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        timer.tick().await;
        let now = Instant::now(); let stamp = millis(&s);
        let mut guard = s.0.inner.lock().await;
        let inner = &mut *guard;
        let codes: Vec<String> = inner.rooms.keys().cloned().collect();
        for code in codes {
            let here = members(inner, &code);
            let mut outbox: Vec<String> = Vec::new();
            let mut reset_ready = false;
            let mut clear_near = false;
            {
                let all_ready = !here.is_empty() && here.iter().all(|id| inner.peers[id].ready);
                let Some(room) = inner.rooms.get_mut(&code) else { continue; };
                match room.phase {
                    Phase::Lobby => {
                        if all_ready {
                            room.phase = Phase::Countdown; room.since = now; room.seed = fresh_seed(&s); room.order = here.clone();
                            room.groups.clear(); room.together_since = None; room.dirty = true;
                            outbox.push(json!({"t":"start","seed":room.seed,"size":room.size,"order":room.order,"in_ms":COUNTDOWN.as_millis() as u64}).to_string());
                        }
                    },
                    Phase::Countdown => {
                        if !all_ready || here != room.order {
                            room.phase = Phase::Lobby; room.since = now; room.order.clear(); room.dirty = true;
                            outbox.push(json!({"t":"cancel"}).to_string());
                        } else if now.duration_since(room.since) >= COUNTDOWN {
                            room.phase = Phase::Play; room.since = now; room.round_start = now; room.round_size = room.order.len(); room.dirty = true; clear_near = true;
                        }
                    },
                    Phase::Play => {
                        room.order.retain(|id| here.contains(id));
                        // nobody left, or one player left of a round that had company: there is no one to find any more
                        if room.order.is_empty() || (room.round_size >= 2 && room.order.len() < 2) { room.order.clear(); room.groups.clear(); room.phase = Phase::Lobby; room.since = now; room.dirty = true; reset_ready = true; outbox.push(json!({"t":"lobby"}).to_string()); }
                    },
                    Phase::United => {
                        if now.duration_since(room.since) >= UNITED_LINGER {
                            room.phase = Phase::Lobby; room.since = now; room.order.clear(); room.groups.clear(); room.dirty = true; reset_ready = true;
                            outbox.push(json!({"t":"lobby"}).to_string());
                        }
                    },
                }
            }
            if reset_ready || clear_near {
                for id in &here { if let Some(p) = inner.peers.get_mut(id) { if reset_ready { p.ready = false; } p.near.clear(); if reset_ready { p.frame = None; } } }
            }
            // Who is with whom, and whether that is everyone.
            let playing = inner.rooms.get(&code).map(|r| r.phase == Phase::Play).unwrap_or(false);
            if playing {
                let order = inner.rooms[&code].order.clone();
                let groups = groups_of(inner, &order);
                let room = inner.rooms.get_mut(&code).unwrap();
                if groups != room.groups {
                    room.groups = groups.clone();
                    // Flat on the wire, groups separated by 0 (ids start at 1): [1,2,0,3] is {1,2} and {3}.
                    let mut flat: Vec<u32> = Vec::new();
                    for (i, group) in groups.iter().enumerate() { if i > 0 { flat.push(0); } flat.extend_from_slice(group); }
                    outbox.push(json!({"t":"groups","g":flat}).to_string());
                }
                if order.len() >= 2 && groups.len() == 1 {
                    let since = *room.together_since.get_or_insert(now);
                    if now.duration_since(since) >= UNITE_HOLD {
                        room.phase = Phase::United; room.since = now; room.dirty = true;
                        outbox.push(json!({"t":"united","ms":now.duration_since(room.round_start).as_millis() as u64}).to_string());
                    }
                } else { room.together_since = None; }
            }
            if inner.rooms.get(&code).map(|r| r.dirty).unwrap_or(false) {
                let message = roster_message(inner, &code, &inner.rooms[&code]);
                outbox.push(message);
                if let Some(room) = inner.rooms.get_mut(&code) { room.dirty = false; }
            }
            for message in &outbox { tell_room(inner, &code, message, None); }

            // Latest pose of everyone else in the room, to each player.
            let rows: Vec<(u32, Frame)> = here.iter().filter_map(|id| {
                inner.peers[id].frame.as_ref().filter(|f| now.duration_since(f.received) < STALE).map(|f| (*id, f.clone()))
            }).collect();
            for id in &here {
                let mut data = Vec::with_capacity(6 + rows.len() * (4 + FRAME));
                data.push(2); data.extend_from_slice(&stamp.to_le_bytes());
                data.push(rows.iter().filter(|(other, _)| other != id).count() as u8);
                for (other, frame) in rows.iter().filter(|(other, _)| other != id) {
                    data.extend_from_slice(&(*other as u16).to_le_bytes());
                    data.extend_from_slice(&(stamp.wrapping_sub(frame.stamp).min(2000) as u16).to_le_bytes());
                    data.extend_from_slice(&frame.bytes);
                }
                inner.peers[id].out.send_replace(data);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn packet(x_mm: i32, seq: u16) -> Vec<u8> {
        let mut b = vec![0u8; FRAME]; b[0] = 1; b[2..4].copy_from_slice(&seq.to_le_bytes()); b[4..8].copy_from_slice(&x_mm.to_le_bytes()); b
    }
    #[test] fn wire_validation() {
        let t = Instant::now();
        assert!(decode(packet(1000, 1), t, 0).is_some());
        assert!(decode(packet(1000, 1)[..FRAME - 1].to_vec(), t, 0).is_none());
        assert!(decode(packet(300_000, 1), t, 0).is_none());
        let mut wrong = packet(0, 1); wrong[0] = 2; assert!(decode(wrong, t, 0).is_none());
    }
    #[test] fn movement_plausibility() {
        let t = Instant::now();
        let a = decode(packet(0, 1), t, 0).unwrap();
        let mut b = decode(packet(400, 2), t, 0).unwrap(); b.received = t + Duration::from_millis(50);
        assert!(accepts(&a, &b));
        let mut warp = decode(packet(60_000, 3), t, 0).unwrap(); warp.received = t + Duration::from_millis(50);
        assert!(!accepts(&a, &warp));
        let mut replay = decode(packet(0, 1), t, 0).unwrap(); replay.received = t + Duration::from_millis(50);
        assert!(!accepts(&a, &replay));
    }
    #[test] fn codes_names_and_looks() {
        assert!(valid_room("MINT-7")); assert!(!valid_room("mint")); assert!(!valid_room("AB")); assert!(!valid_room("WAY-TOO-LONG-CODE"));
        assert!(valid_look("")); assert!(valid_look("AbC-_09=")); assert!(!valid_look("a b")); assert!(!valid_look(&"A".repeat(LOOK_LIMIT + 1)));
        assert_eq!(clean_name("  A\n  B\u{202e}\u{200b}  ", 3).unwrap(), "A B");
        assert_eq!(clean_name("", 3).unwrap(), "Wanderer 3");
        assert_eq!(clean_name(&"x".repeat(40), 3).unwrap().chars().count(), 16);
        assert!(clean_name(&"x".repeat(257), 3).is_none());
        let ok = Event { t: "ev".into(), k: "bonk".into(), d: vec![1.0, 2.0] };
        assert!(valid_event(&ok));
        assert!(!valid_event(&Event { t: "ev".into(), k: "Bonk!".into(), d: vec![] }));
        assert!(!valid_event(&Event { t: "ev".into(), k: "bonk".into(), d: vec![f64::NAN] }));
        assert!(!valid_event(&Event { t: "ev".into(), k: "bonk".into(), d: vec![0.0; EVENT_NUMBERS + 1] }));
        assert!(valid_event(&Event { t: "ev".into(), k: "draw".into(), d: vec![0.5; EVENT_NUMBERS] }));
        assert!(serde_json::from_str::<Setting>(r#"{"t":"set","size":2}"#).is_ok());
        assert!(serde_json::from_str::<Setting>(r#"{"t":"set","size":2,"x":1}"#).is_err());
    }
}
