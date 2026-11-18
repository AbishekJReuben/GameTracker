//! Independent bounded namespace for the Rock Paper Scissors hunt game (Unreal), run like `offroader.rs` and
//! `mirrormaze.rs`: alone in a sidecar on loopback, behind its own quick tunnel, its address published in a manifest.
//!
//! Unlike those two it holds no rooms and knows nothing about the game. The game's server is an ordinary Unreal
//! server on this PC, speaking UDP on a loopback port, and Unreal's own netcode does all the work. What it cannot
//! do is be reached from outside: a Cloudflare tunnel carries HTTP and WebSockets, not UDP, and no router is opened.
//! So this namespace is a gateway. Each WebSocket connection gets a UDP socket of its own on loopback; every binary
//! frame from the connection is sent to the game server as one datagram, and every datagram the server answers
//! with goes back as one binary frame. To the game server each player is simply a client at 127.0.0.1 on a port
//! of its own. On the player's PC a small program (the game's `rps-link`) does the same in reverse.
//!
//! Bounds: at most eight connections, datagrams of at most 2048 bytes, at most 600 a second from one connection, and
//! a connection that says nothing for 20 seconds is dropped. The only place a frame can go is the one loopback
//! port named at start (`RPS_GAME_PORT`, 7777 by default): this is not a general relay.
//!
//! It is TCP underneath, so a lost packet delays the ones behind it. That is the price of needing no open port.
use axum::{extract::{ws::{Message, WebSocket, WebSocketUpgrade}, Query, State}, http::StatusCode, response::IntoResponse, routing::get, Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::json;
use std::{net::SocketAddr, sync::{atomic::{AtomicU64, AtomicUsize, Ordering}, Arc}, time::{Duration, Instant}};
use tokio::net::UdpSocket;

const PROTOCOL: u32 = 1;
const MAX_PEERS: usize = 8;
const DATAGRAM_LIMIT: usize = 2048;
const DATAGRAMS_A_SECOND: u32 = 600;
const IDLE: Duration = Duration::from_secs(20);

#[derive(Clone)]
pub struct Shared(Arc<World>);
struct World { game: SocketAddr, peers: AtomicUsize, carried: AtomicU64 }

/// One connection's place in the count; given back when the connection (or a failed upgrade) is dropped.
struct Seat(Shared);
impl Drop for Seat {
    fn drop(&mut self) { self.0 .0.peers.fetch_sub(1, Ordering::SeqCst); }
}

#[derive(Deserialize)]
struct Params { v: Option<u32> }

pub fn router() -> Router {
    let port: u16 = std::env::var("RPS_GAME_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(7777);
    let state = Shared(Arc::new(World { game: SocketAddr::from(([127, 0, 0, 1], port)), peers: AtomicUsize::new(0), carried: AtomicU64::new(0) }));
    Router::new().route("/rps/ws", get(upgrade)).route("/rps/health", get(health)).with_state(state)
}

/// Whether something holds the game's port: the game server is up exactly when this cannot bind it.
async fn game_is_up(game: SocketAddr) -> bool {
    UdpSocket::bind(game).await.is_err()
}

async fn health(State(s): State<Shared>) -> Json<serde_json::Value> {
    Json(json!({"service":"rps","protocol":PROTOCOL,"players":s.0.peers.load(Ordering::SeqCst),"capacity":MAX_PEERS,
        "game_up":game_is_up(s.0.game).await,"datagrams":s.0.carried.load(Ordering::Relaxed)}))
}

async fn upgrade(ws: WebSocketUpgrade, Query(params): Query<Params>, State(s): State<Shared>) -> axum::response::Response {
    // A link built for another protocol is told so before it connects (it also reads the number from the manifest).
    if params.v != Some(PROTOCOL) {
        return (StatusCode::UPGRADE_REQUIRED, "protocol").into_response();
    }
    if s.0.peers.fetch_add(1, Ordering::SeqCst) >= MAX_PEERS {
        s.0.peers.fetch_sub(1, Ordering::SeqCst);
        return (StatusCode::SERVICE_UNAVAILABLE, "full").into_response();
    }
    let seat = Seat(s.clone());
    ws.max_message_size(DATAGRAM_LIMIT).max_frame_size(DATAGRAM_LIMIT).on_upgrade(move |socket| connection(socket, s, seat)).into_response()
}

async fn connection(socket: WebSocket, s: Shared, _seat: Seat) {
    // A socket of its own: the game server tells its players apart by the port they speak from.
    let Ok(udp) = UdpSocket::bind(("127.0.0.1", 0)).await else { return };
    if udp.connect(s.0.game).await.is_err() { return; }
    let (mut out, mut inward) = socket.split();
    let hello = json!({"t":"hello","protocol":PROTOCOL,"game_up":game_is_up(s.0.game).await}).to_string();
    if out.send(Message::Text(hello)).await.is_err() { return; }

    let mut buffer = vec![0u8; DATAGRAM_LIMIT];
    let mut heard = Instant::now();
    let mut window = Instant::now();
    let mut in_window = 0u32;
    let mut check = tokio::time::interval(Duration::from_secs(5));
    loop {
        tokio::select! {
            message = inward.next() => match message {
                Some(Ok(Message::Binary(bytes))) => {
                    heard = Instant::now();
                    if window.elapsed() >= Duration::from_secs(1) { window = Instant::now(); in_window = 0; }
                    in_window += 1;
                    if !bytes.is_empty() && bytes.len() <= DATAGRAM_LIMIT && in_window <= DATAGRAMS_A_SECOND {
                        // (An error here is the game server being down: the player's game times out by itself.)
                        if udp.send(&bytes).await.is_ok() { s.0.carried.fetch_add(1, Ordering::Relaxed); }
                    }
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => heard = Instant::now(),                     // the link's keep-alive (text or ping)
            },
            received = udp.recv(&mut buffer) => match received {
                Ok(length) => {
                    if out.send(Message::Binary(buffer[..length].to_vec())).await.is_err() { break; }
                    s.0.carried.fetch_add(1, Ordering::Relaxed);
                }
                // Windows reports "nobody at that port" on the next read: the game server is not up (yet). Wait for it.
                Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            },
            _ = check.tick() => if heard.elapsed() > IDLE { break; },
        }
    }
    let _ = out.close().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_game_is_up_exactly_when_its_port_is_taken() {
        let game = UdpSocket::bind(("127.0.0.1", 0)).await.unwrap();
        let address = game.local_addr().unwrap();
        assert!(game_is_up(address).await);
        drop(game);
        assert!(!game_is_up(address).await);
    }

    #[tokio::test]
    async fn a_seat_is_given_back() {
        let state = Shared(Arc::new(World { game: SocketAddr::from(([127, 0, 0, 1], 9)), peers: AtomicUsize::new(1), carried: AtomicU64::new(0) }));
        drop(Seat(state.clone()));
        assert_eq!(state.0.peers.load(Ordering::SeqCst), 0);
    }
}
