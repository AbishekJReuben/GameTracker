# Wobble Wars rooms (the long-necked roosters)

`src/wobblewars.rs` is an independent, bounded namespace, built the same way as the mirror-maze one.
Normal server builds add `/wobblewars/ws` and `/wobblewars/health` without changing `/ws`, `/clip`,
`/voice`, `/offroader/*`, `/mirrormaze/*`, `/rps/*` or the static discovery clients.

What it does: rooms by name (at most 4 players, 8 rooms, 32 connections in all). A room is a lobby or
a match.

- **Lobby.** Players set a name and a look (an opaque bounded string), and mark themselves ready. The
  room's host (its lowest id) sets the room's settings (another opaque bounded string, e.g.
  `mode=ring`) and starts the match.
- **Match.** The host's game is the match: it simulates everything. The server relays binary frames
  by their first byte and never looks inside them:
  - `1` a guest's input, to the host, with the sender's id put in front. Not queued behind a slow host.
  - `2` the host's picture of the world, to every guest, latest only.
  - `4` a reliable event from the host, to every guest, in order. A guest too slow to take them is
    dropped.
  - `5` a reliable note from a guest to the host, with the sender's id put in front.
- The host ends the match (`end`) and the room is a lobby again. If the host leaves mid-match the room
  goes back to the lobby too. A guest who leaves just leaves (the host's game gives their rooster to
  a bot).

A connection that says nothing for 10 seconds is dropped; clients send `{"t":"ping","c":n}` and get
`{"t":"pong","c":n}` back, which also measures the round trip. Frames are at most 8 KB (a picture at
most 6000 bytes), and a connection may send about 200 messages a second.

The live installation leaves the port 8080 server alone. A separate copy runs with
`--wobblewars-only` on loopback 8084 (TCP_NODELAY on), a dedicated quick tunnel exposes only that
sidecar, and the static discovery server publishes its current address at
`https://discovery.chilloutgamestudio.com/wobblewars.json`. The game fetches that file each time it
joins a room, so a new tunnel address needs no new build.

From the GameTracker root:

```powershell
cargo build --release --manifest-path signaling/Cargo.toml --target-dir signaling/target-wobblewars -j4
./signaling/serve-wobblewars.ps1 -Action Start
./signaling/serve-wobblewars.ps1 -Action Status
./signaling/serve-wobblewars.ps1 -Action Stop
```

`serve-wobblewars.ps1` is `serve-rps.ps1` with the names changed. Stop only this sidecar before
rebuilding its target (Windows locks a running executable). `Stop` affects only the processes this
launcher recorded as its own. The PC and the supervisor must stay running; no logon task is
installed, so run `Start` again after a restart (or a power cut). Runtime state and logs are in
`signaling/wobblewars-runtime/`, ignored by Git along with the build target and the generated
manifest.

It is TCP underneath, through a quick tunnel: a lost packet delays the ones behind it, and every
guest's input makes the trip to the host's game and back before they see it. This is the "no open
port, no paid relay" baseline.

Tests: `cargo test --manifest-path signaling/Cargo.toml wobblewars`. A scripted guest for end-to-end
runs is in the game's repository (`Tools/net/bot.py`), next to `play-online-local.ps1` (several
windows on one PC against a local copy of this sidecar).
