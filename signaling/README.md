# GameTracker signaling server

A tiny WebSocket **rendezvous** server. It's the one piece of always-on infrastructure
that lets the phone reach your PC **from anywhere with nothing to install** — the same
role Tailscale's coordination server plays.

It does **not** carry your screen or control traffic. It only brokers the WebRTC
handshake: the PC and phone each connect with the same short **connection code**, and
the server relays their SDP offer/answer + ICE candidates. Once WebRTC punches a direct
peer-to-peer path, this server goes idle. Traffic through it is a few kilobytes per
session, so it runs comfortably on the smallest free tier.

It **also hosts the discovery web clients** so a phone browser or Meta Quest headset can
open them over HTTPS (WebXR only runs in a secure context). Build with
`npm run discovery:build` (or `quest:build` — same command); emits `signaling/static/` with
both `companion.html` and `quest.html`:

| Path | Client |
|---|---|
| `/` or `/companion` | Phone companion (mobile browser) |
| `/quest` | Meta Quest headset (same shell + Enter VR) |
| `/neonunwindad` | The Neon Unwind playable ad (another project's build, see below) |
| `/gameideas` | The Game Ideas Wall (PlayStoreApps/Gap_Research build, copied in by `scripts/publish-gameideas.mjs`; same pattern as the ad) |
| `/cashewdemo` | The CashewSort web demo, Chillout Studio's AI cashew grader (December/CashewSort `web/dist`, copied in by `scripts/publish-cashewdemo.mjs`; same pattern) |
| `/cashewsort` | The cashew sorting game: crowd labelling of kernel images, played as a grading table (December/CashewSort `sortgame/dist`, copied in by `scripts/publish-cashewsort.mjs`). Votes are combined per question with Dawid–Skene in `src/cashewsort.rs` (routes `/cashewsort/api/*`, data in `signaling/cashewsort-runtime`); results at `/cashewsort/admin/` with the key in `cashewsort-runtime/admin.key` |
| `/solidworkspeedupplugin` | The "CADoc for SOLIDWORKS" step-by-step guide (called "Chillout" before 2026-12-16) (December/PCDoctor `tutorial`). Its pictures show a client's design, so `scripts/publish-solidworkspeedup.mjs` encrypts the page, pictures and videos (AES-256-GCM, PBKDF2 key) and publishes only a password page in plain; the password is in `signaling/solidworkspeedup-runtime/password.txt` (not in git; edit or delete it and run `npm run solidworkspeedup:publish` to change it). The add-in itself is a plain download next to it: every dated `CADoc-add-in-setup-<date>.exe` and `CADoc add-in <date>.zip` (and the older `Chillout-...` builds) from December/PCDoctor `dist` are copied to `/solidworkspeedupplugin/download/` (no client data inside). Copied in at every start and after client builds |
| `/examprep` | The TNPSC exam practice app: past papers as timed tests with results (November/TNPSC `app/`, copied in by `scripts/publish-examprep.mjs`). Its papers go to `examprep/d/<version>/`, named by their content, and the page is pointed at them, so a rebuilt paper is seen at once despite Cloudflare's caching; answers are kept in each visitor's browser. Usage analytics (screens, taps, answers with timings, device, web vitals, errors; an optional name the visitor types; no IP kept) are posted in batches to `/examprep/api/t` and appended per day to `signaling/examprep-runtime/events-*.jsonl` by `src/examprep.rs`; the dashboard is `/examprep/admin/` with the key in `examprep-runtime/admin.key` (made on first start, not in git). Copied in at every start, after client builds and on `npm run examprep:publish` |
| `/theway` | The Way, the Gospel-walk book, for readers without an Android phone (October/OpusPlay `the-way/dist`, built by `python the-way/tools/build.py` there, copied in by `scripts/publish-theway.mjs`). Only changed files are copied; the baked figures and land (`baked/*.bin`, about 150 MB, which Cloudflare does not compress) are also written gzipped beside themselves, and on the web the book and its service worker read those, so a first visit downloads about 20 MB before the book opens and a return visit nothing. The service worker keeps the Bibles and baked tables per build. Copied in at every start, after client builds and on `npm run theway:publish` |
| `/thewaystats/` | How The Way's web copy is used: the dashboard (`signaling/theway-stats.html`, read on every request, key in `signaling/theway-runtime/admin.key`), `POST /thewaystats/ev` where the readers' pages send their beacons, `GET /thewaystats/events` (raw day files, with the key) and `POST /thewaystats/forget?d=` (removes one device). Module `src/thewaystats.rs`; data in `signaling/theway-runtime/events-YYYY-MM-DD.jsonl` |

Immersive VR uses WebXR (`optionalFeatures` includes `layers`). The Quest client must
present via `updateRenderState({ layers: [XRWebGLLayer] })` when layers is granted — see
`src/quest/xr/session.ts` (do not use `baseLayer` in that case).

The server looks for the static files at `$QUEST_STATIC_DIR`, then `<exe dir>/static`,
then the build machine's `signaling/static` — so the repo-run setup just works. The
signaling routes (`/ws`, `/health`) always take precedence over the static fallback.

### `/neonunwindad`: the Neon Unwind playable ad

The ad is not built here. Its own project builds it (Arrow-Puzzle, `Tools/Playable/build.py`, which makes
`Builds/Marketing/playable/web`: `index.html` and `b/<build>/...`) and it is copied to
`signaling/static/neonunwindad` by `scripts/publish-neonunwind-ad.mjs` (`npm run neonunwindad:publish`). The folder
is in `.gitignore`. Nothing in the server knows about it: it is served by the static fallback, so no rebuild and
no restart are needed. The copy is made again:

- at every start of this server (`scripts/Start-DiscoveryPublic.ps1`), so at every logon through the
  "GameTracker Discovery" scheduled task;
- after every client build (`npm run discovery:build` empties `signaling/static`, the ad with it);
- by the ad's own build, each time it is rebuilt.

Each build's files sit in a folder named by their content, and the page points at them by that name: Cloudflare
and phones keep `.js`, picture and sound files for hours (`Cache-Control: max-age=14400`), and would otherwise mix
an old build's files with a new page. The source folder is `NEONUNWIND_AD_SOURCE`, else the path in the script;
with no build there the last copy stays. Log: `.logs/neonunwindad.log`.

## What it costs

- Direct P2P works on most home/office networks → traffic is peer-to-peer, this server
  only sees the handshake. Effectively free.
- For networks where direct P2P fails (symmetric NAT, some cellular/CGNAT), you also need
  a **TURN** relay (that one does carry traffic and costs bandwidth). See "TURN" below.
  You can ship without TURN first — it just means a minority of networks won't connect.

## Deploy

### Cloudflare Tunnel on your own PC (the setup GameTracker ships with)

The signaling URL **baked into the app** is `wss://discovery.chilloutgamestudio.com`, served by
running this server locally and exposing it with a Cloudflare Tunnel. Because it's baked in, the
phone only needs the **connection code** — nothing to paste.

1. **Run the signaling server** on this PC (keep it running):
   ```sh
   npm run signal:serve        # builds + runs on localhost:8080
   # or: npm run signal:run
   ```
   **Start it automatically at every logon** (recommended, so "from anywhere" always works
   after a reboot) — registers a hidden, auto-restarting Scheduled Task:
   ```sh
   npm run signal:install-startup     # remove with: npm run signal:uninstall-startup
   ```
   (Run from an elevated shell if Windows reports access denied. Verify with
   `Get-ScheduledTask -TaskName 'GameTracker Signaling'`.)
2. **Expose it via Cloudflare Tunnel** → `discovery.chilloutgamestudio.com` → `http://localhost:8080`.
   If you already run `cloudflared`, just add the hostname rule to your `config.yml` `ingress:` list
   and restart. Otherwise see `cloudflared-config.example.yml` here for the full first-time steps
   (`cloudflared tunnel login/create/route dns/run`). WebSockets pass through automatically.
3. In GameTracker → **Remote**, turn on **cloud access**. The signaling address is already filled in;
   share the **connection code** with the phone. Screen + control then run **directly peer-to-peer**.

To use a different domain, change `DEFAULT_SIGNAL_URL` in `src/lib/remoteConfig.ts` **and** the
`remote_signal_url` default in `src-tauri/src/db/settings.rs`, then rebuild.

### Alternatives (if you'd rather not self-host)

- **Fly.io** (free allowance): `cd signaling && fly launch --copy-config --now` → your URL is
  `wss://<app-name>.fly.dev`. Enter it in Remote → cloud settings (Advanced).
- **Docker / any VPS**: `docker build -t gt-signal . && docker run -d -p 8080:8080
  --restart unless-stopped gt-signal`, fronted by a TLS reverse proxy (Caddy/nginx) for `wss://`.
- **Railway / Render**: point the platform at this folder (autodetects the Dockerfile), expose `$PORT`.

## Endpoints
- `GET /health` → `ok`
- `GET /ws?room=<CODE>&role=<host|guest>` → the signaling WebSocket (relays to the
  other member of the room; rooms are capped at 2 peers).
- `GET /` · `GET /companion` → companion.html (phone browser remote)
- `GET /quest` → quest.html (Meta Quest remote)

## TURN (optional, for the hard networks)
WebRTC needs a TURN server to relay when a direct connection can't be established. Easiest
options: a managed TURN (Cloudflare Calls TURN, Metered, Twilio) or self-host `coturn`.
Put its URL + credentials in GameTracker → Remote → Cloud settings; they're passed to the
browser/PC as ICE servers. Without TURN, connections still succeed on most networks via
STUN hole-punching (a free public STUN server is used by default).
