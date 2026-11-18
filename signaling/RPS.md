# Rock Paper Scissors: a gateway to the game's server on this PC

`src/rps.rs` is an independent, bounded namespace, deployed the same way as the offroader and
mirror-maze ones. Normal server builds add `/rps/ws` and `/rps/health` without changing `/ws`,
`/clip`, `/voice`, `/offroader/*`, `/mirrormaze/*` or the static discovery clients.

What is different: it holds no rooms and knows nothing about the game. The game (Unreal) runs its
own server on this PC, speaking UDP on loopback port 7777, and Unreal's netcode does all the work.
A Cloudflare tunnel carries WebSockets, not UDP, so this namespace is a **gateway**: each WebSocket
connection gets a UDP socket of its own on loopback, every binary frame from the connection goes
to the game server as one datagram, and every datagram the server answers with goes back as one
binary frame. On a player's PC the game's `rps-link.exe` does the same in reverse and starts the
game joined to `127.0.0.1` at the link's port. No router port is opened anywhere.

Bounds: eight connections, datagrams of at most 2048 bytes, 600 a second from one connection, 20
seconds of silence drops a connection. The only place a frame can go is the one loopback port
named at start (`RPS_GAME_PORT`, default 7777). A link says which protocol it speaks (`?v=1`) and
is refused at the door if it is another; the manifest names the protocol too.

`/rps/health` answers `{"service":"rps","protocol":1,"players":n,"capacity":8,"game_up":bool,...}`.
`game_up` is whether something holds the game's UDP port (the gateway tries to bind it).

The live installation leaves the port 8080 server alone. A separate copy runs with `--rps-only`
on loopback 8083 (TCP_NODELAY on: small frames, many a second), a dedicated quick tunnel exposes
only that sidecar, and the static discovery server publishes its current address at
`https://discovery.chilloutgamestudio.com/rps.json`. The link fetches that file every time it
connects, so a new tunnel address needs no new build of the game.

From the GameTracker root:

```powershell
cargo build --release --manifest-path signaling/Cargo.toml --target-dir signaling/target-rps -j4
./signaling/serve-rps.ps1 -Action Start
./signaling/serve-rps.ps1 -Action Status
./signaling/serve-rps.ps1 -Action Stop
```

`serve-rps.ps1` is `serve-mirrormaze.ps1` with the names changed. Stop only this sidecar before
rebuilding its target (Windows locks a running executable). `Stop` affects only the processes
this launcher recorded as its own. No logon task is installed: run `Start` again after a restart.
Runtime state and logs are in `signaling/rps-runtime/`, ignored by Git along with the build
target and the generated manifest.

The game's side (its server with no picture, the link's source, an end-to-end test) is in the
game's repository: `RPS/Tools/online/`. `host.ps1 -Action Start` there starts the game's host and
this sidecar together; `-Action Status` shows both.

It is TCP underneath: a lost packet delays the ones behind it, and a quick tunnel has no
continuity guarantee. This is the "no open port, no paid relay" baseline, not the final transport.

Tests: `cargo test --manifest-path signaling/Cargo.toml rps`.
