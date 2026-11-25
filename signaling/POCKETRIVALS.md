# Pocket Rivals demo server

Pocket Rivals (repository `H:\Works\ChilloutGames\2026\November\PocketRivals`) is a free skill-duel platform: Nakama
behind an nginx edge, in Docker on this PC, on loopback port 7370. For client demos it is reached over the internet
the same way as the other games here: an isolated Cloudflare quick tunnel to that port, with its current address
published by the discovery server.

- `serve-pocketrivals.ps1` supervises the tunnel only (the stack is Docker's). It waits for the stack's `/healthz`,
  opens `cloudflared tunnel --url http://127.0.0.1:7370`, waits for the hostname to resolve, checks `/healthz` through
  the tunnel, then writes `static/pocketrivals.json`:
  `{owner, protocol: 1, apiBaseUrl, nakamaScheme: "https", nakamaHost, nakamaPort: 443, generation, updated_utc}`.
  It restarts a tunnel that dies and refuses to overwrite a manifest it does not own.
- The Pocket Rivals demo build reads `https://discovery.chilloutgamestudio.com/pocketrivals.json` at every start, so a
  new tunnel address needs no new build (the address at build time is baked in as the fallback).
- Nothing else here changes: no new route in the Rust server, no restart of the discovery tunnel.

```powershell
./signaling/serve-pocketrivals.ps1 -Action Start
./signaling/serve-pocketrivals.ps1 -Action Status
./signaling/serve-pocketrivals.ps1 -Action Stop
```

Before a demo, in the Pocket Rivals repository (`server/nakama`): `node scripts/stack.mjs up`, `node
scripts/device/mode.mjs on` (every tunnel user reaches the edge from one address, so the pairing rules for shared
networks are relaxed) and `node scripts/device/bots.mjs` (bots named "Bot …" waiting in every live game's queue;
they never play each other). After: `mode.mjs off`.

What the tunnel exposes is only the edge: public RPCs, signed-in APIs and the realtime socket, with the edge's own
rules. Nakama's own ports, the console and the local diagnostics RPCs are not reachable (checked: `dev_*` answers 401
through the tunnel). Quick tunnels have no uptime guarantee; for a long-lived demo use a named tunnel.

Runtime state and logs: `signaling/pocketrivals-runtime/` (ignored by Git, like `static/pocketrivals.json`). The PC,
Docker and the supervisor must stay running; run `Start` again after a restart or a power cut.
