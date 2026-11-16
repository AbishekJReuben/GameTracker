# Mirror maze rooms ("is that you?")

`src/mirrormaze.rs` is an independent, bounded namespace, built the same way as the
offroader one. Normal server builds add `/mirrormaze/ws` and `/mirrormaze/health`
without changing `/ws`, `/clip`, `/voice`, `/offroader/*` or the static discovery clients.

What it does: rooms by name (at most 6 players, 48 connections in all), with the phases
lobby → countdown → play → united → lobby. The server owns who is in a room, its
phase, the maze seed and the verdict that everyone has found everyone (players report
who they are standing with; a group counts only where both sides agree). Clients own
their movement and send a 26-byte pose 20 times a second, which the server relays.
A connection that says nothing for 10 seconds is dropped; clients send `{"t":"ping"}`.

Protocol 2 (November 2026) adds: the room's host (its lowest id) picks the maze's size in the
lobby with `{"t":"set","size":0..2}`, and the size travels in `roster` and `start`; events may
carry up to 40 numbers, which is a stroke of a drawing on the glass (`k: "draw"`, a pane, a side
and up to eighteen points); and a united room lingers 24 seconds, the length of the recap the
game plays from above. Older clients are refused at the door ("protocol"), and the manifest
names the protocol so a client can say so before connecting.

The live installation leaves the port 8080 server alone. A separate copy runs with
`--mirrormaze-only` on loopback 8082, a dedicated quick tunnel exposes only that
sidecar, and the static discovery server publishes its current address at
`https://discovery.chilloutgamestudio.com/mirrormaze.json`. The game fetches that
file each time it joins a room, so a new tunnel address needs no new build.

From the GameTracker root:

```powershell
cargo build --release --manifest-path signaling/Cargo.toml --target-dir signaling/target-mirrormaze -j4
./signaling/serve-mirrormaze.ps1 -Action Start
./signaling/serve-mirrormaze.ps1 -Action Status
./signaling/serve-mirrormaze.ps1 -Action Stop
```

`serve-mirrormaze.ps1` is `serve-offroader.ps1` with the names changed and one
difference: it waits 12 seconds before the first public health probe and then tries
for about two minutes. A quick tunnel's hostname takes a while to reach DNS, and with
the shorter wait the supervisor kept replacing a healthy tunnel before it resolved.

Stop only this sidecar before rebuilding its target (Windows locks a running
executable). `Stop` affects only the processes this launcher recorded as its own.
The PC and the supervisor must stay running; no logon task is installed, so run
`Start` again after a restart. Runtime state and logs are in
`signaling/mirrormaze-runtime/`, ignored by Git along with the build target and the
generated manifest. The manifest holds a public address, protocol number and
generation only.

Tests: `cargo test --manifest-path signaling/Cargo.toml mirrormaze`. A scripted
player for end-to-end runs is in the game's repository (`Tools/net/bot.py`).
