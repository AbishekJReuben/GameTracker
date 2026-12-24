# GameTracker — Agent & Contributor Guide

> Rock Paper Scissors gateway (2026-11-18): read `signaling/RPS.md` before operating its
> sidecar (port 8083, `serve-rps.ps1`). Like the two below it must not restart the live port
> 8080 service; the game's own host is run from the game's repository (`RPS/Tools/online/`).

> Offroader shared-world addition (2026-10-02): read `signaling/OFFROADER.md` before
> operating its separate sidecar. Its dedicated supervisor/manifest must not restart
> the live port 8080 discovery/notes/voice service or touch its sessions/data.

> A working knowledge base for any AI agent (or human) picking up this project. Read this top
> to bottom once before touching code. It explains **what the app is, why it's built this way,
> how every layer fits together, the conventions you must follow, and the traps that already cost
> time so you don't repeat them.**

---

## 1. What this project is

GameTracker is a **premium, local-first game-playtime analytics desktop app for Windows**. It
auto-starts at login, lives in the system tray, silently records gaming sessions, and presents them
as an animated dashboard (live now-playing, heatmaps, streaks, a horizontal timeline) plus a curated
**completed-games collection** with personal/critic scores.

It is a **full rewrite** of an earlier .NET 8 / WinUI 3 app that was "ugly, buggy, non-functional"
with weak (foreground-only) tracking. The old code was deleted; nothing of it remains except the
domain concepts.

### Product requirements that drive the design (do not regress these)
- **Looks premium and compelling even on first run** — the onboarding screen and dashboard are the
  product's first impression. Visual polish is a feature, not a nice-to-have.
- **Accurate tracking** — record **both** total process *runtime* (counts even when alt-tabbed) and
  *active/focused* time (idle/AFK excluded). The old app only counted focused time and undercounted.
- **On-demand detection only** — never auto-add games at startup. The user adds games manually,
  by drag-and-drop, or by explicitly running a scan.
- **Local-first, with online enrichment on by default** — `online_metadata_enabled` now defaults
  **on**, so adding a game auto-fetches its cover + info (Steam → RAWG → SteamGridDB) on a worker
  thread and the app silently self-updates from GitHub Releases. All of it is gated by that one
  setting; turning it off restores fully-offline behavior.
- **Toggles & filters everywhere**; **horizontal** timeline.
- The user's **completed-games CSV** is a first-class, integrated part of the app (not a bolt-on).

---

## 2. Research summary (why this stack)

Comparable apps studied:
- **Playnite** — game library manager; logs hours for launched games. Heavy, launcher-centric.
- **ActivityWatch** — open-source automatic time tracker; local/privacy-first window-title tracking.
- **Playnite GameActivity plugin / ManicTime** — session aggregation, per-game stats.

Takeaways folded in: automatic background tracking, local/privacy-first storage, per-game session
aggregation with day/week/month rollups, and a "your library + your stats" mental model.

Stack decision — **Tauri 2 (Rust) + React/TS web frontend**, chosen over Electron and WinUI:
- **Tauri** builds stay small (the installer started at **2.7 MB** and is now ~27 MB as bundled
  assets and the hardware-monitor sidecar landed; Electron would still be far larger before any of
  that), launch fast, and have first-class **tray + autostart + single-instance** plugins — ideal
  for a background utility. Rust gives us direct Win32 access for process/idle tracking.
- **Web frontend** unlocks the best modern UI/animation ecosystem (the reason we can hit "premium").

Frontend libraries chosen (and why) — versions are what's actually in `package.json` today:
- **React 19 + TypeScript 5 + Vite 7** — fast, familiar, great DX. Vite is held at 7 on purpose: the
  dev machine runs Node 21, and newer Vite requires Node 22+ (see §11 Quick reference).
- **Tailwind CSS 4** — design-token-driven styling; our tokens live in `tailwind.config.js`.
- **Motion 12** (the `motion` package — the successor to `framer-motion`; import from `motion/react`,
  not `framer-motion`) — route transitions, `AnimatePresence`, layout animations, micro-interactions.
- **Recharts** — bar/scatter charts (Collection page); **custom SVG** for the heatmap, sparkline,
  and the horizontal timeline (more control than a chart lib gives).
- **TanStack Query** — all backend reads/mutations; **Zustand** — UI/live state; **lucide-react** — icons.

Backend crates: `rusqlite`+`r2d2_sqlite` (SQLite, bundled), `sysinfo` (process enumeration),
`windows` (Win32: foreground window, idle time, GDI icon extraction), `ureq` (blocking HTTP for the
on-demand cover fetch), `chrono`, `csv`, `serde`, `image`.

---

## 3. Architecture & repo layout

```
GameTracker/
├─ package.json, vite.config.ts, tsconfig*.json, tailwind.config.js, postcss.config.js
├─ index.html
├─ src/                         # React frontend
│  ├─ main.tsx                  # providers: QueryClient + HashRouter
│  ├─ App.tsx                   # layout, routes, AnimatePresence, global overlays
│  ├─ index.css                 # Tailwind layers + design-system component classes
│  ├─ lib/
│  │  ├─ api.ts                 # TS types mirroring Rust DTOs + invoke() wrappers + assetUrl()
│  │  ├─ queries.ts             # TanStack Query hooks (keys, useGames, useDashboard, mutations…)
│  │  ├─ bridge.ts              # subscribes to Tauri events -> Zustand store + query invalidation
│  │  ├─ format.ts              # dur(), clockString(), relativeTime(), accentFor(), initials()…
│  │  └─ cn.ts                  # clsx + tailwind-merge
│  ├─ store/app.ts              # Zustand: live tracking state, toasts, game-modal control
│  ├─ components/               # Sidebar, Topbar, Page, NowPlaying, Heatmap, Sparkline, StatTile,
│  │                            #   GameCard, GameArt, GameModal, DetectModal, DropZone, Onboarding,
│  │                            #   Toasts, Modal, AnimatedNumber, ui.tsx (primitives)
│  └─ routes/                   # Dashboard, Library, GameDetail, Timeline, Sessions, Collection, Settings
└─ src-tauri/                   # Rust backend
   ├─ Cargo.toml, tauri.conf.json, build.rs
   ├─ capabilities/default.json # Tauri 2 permission grants for the main window
   ├─ icons/                    # generated app icons (do not hand-edit)
   └─ src/
      ├─ main.rs                # thin entry -> gametracker_lib::run()
      ├─ lib.rs                 # Builder: plugins, setup, tray, tracker spawn, command registry
      ├─ state.rs               # AppState { pool, shared, data_dir, media_dir, db_path }
      ├─ error.rs               # AppError (serializes to a string for the frontend)
      ├─ util.rs                # path normalization, time parsing, name-from-exe
      ├─ db/
      │  ├─ mod.rs              # pool init + migrations (PRAGMA user_version)
      │  ├─ models.rs           # GameDto, GameInput, SessionDto, SessionFilter (serde camelCase)
      │  ├─ games.rs            # CRUD, stats join, tags, match_candidates() for the tracker
      │  ├─ sessions.rs         # filtered list + tracker lifecycle (start/resume/accrue/end/orphans)
      │  ├─ settings.rs         # key/value with defaults
      │  └─ stats.rs            # dashboard, heatmap, hour-of-day, streaks, catalog analytics
      ├─ tracking/
      │  ├─ foreground.rs       # GetForegroundWindow -> PID
      │  ├─ idle.rs             # GetLastInputInfo -> idle seconds
      │  ├─ matcher.rs          # exe path / install folder -> registered game
      │  └─ tracker.rs          # the loop + TrackingState + TrackingShared
      ├─ detect.rs              # Steam/Epic/GOG + running-process candidates
      ├─ importer.rs            # tolerant CSV import of the completed-games list
      ├─ icons.rs               # exe icon extraction (Win32/GDI) + cover import
      ├─ metadata.rs            # on-demand online cover fetch (Steam store API, keyless)
      ├─ commands.rs            # every #[tauri::command]
      └─ tray.rs               # system tray menu + actions
```

### Data flow
Frontend calls `invoke("command", args)` (wrapped in `src/lib/api.ts`) → Rust `#[tauri::command]`
in `commands.rs` → `db::*`/`detect`/`importer`/`metadata`. The background **tracker thread** writes
sessions directly and emits `tracking://state` / `session://event` events → `src/lib/bridge.ts`
updates the Zustand store and invalidates queries → UI reacts. Images are stored as files under
`media_dir` and shown via `convertFileSrc()` (the Tauri **asset protocol**).

---

## 4. Backend deep-dive

### Database (SQLite, WAL)
- Location: `%LocalAppData%\com.chilloutgames.gametracker\gametracker.db` (+`-wal`/`-shm`). Media
  (covers/icons) in the sibling `media/` folder.
- Tables: `games`, `sessions`, `tags`, `game_tags`, `settings`. See `db/mod.rs::run_migrations`.
- A **game** may have **no exe** — those are *catalog entries* (e.g. imported completed games).
  `is_tracked` is derived (`exe_paths != '[]' OR install_folder IS NOT NULL`), not stored.
- A **session** stores `runtime_seconds` AND `active_seconds` separately + `was_idle_ended`.

#### Migrations
Hand-rolled via `PRAGMA user_version`. To add one: bump the guard in `run_migrations` (e.g.
`if version < 2 { … ; PRAGMA user_version = 2; version = 2; }`). Never edit an already-shipped
migration block; always append a new one.

### Settings
`db/settings.rs` — key/value with a `DEFAULTS` table (idle_minutes=5, min_session_seconds=30,
tracking_paused=false, start_with_windows=true, online_metadata_enabled=false, onboarded=false,
close_to_tray=true, notify_sessions=true …). Reads fall back to defaults; `all()` merges them.

### Tracking engine (`tracking/tracker.rs`) — the heart of the app
A dedicated `std::thread` loop, ticking every **2s** (`TICK_SECS`):
1. Reload the registered-game cache every ~16s (`RELOAD_EVERY`).
2. If `tracking_paused`, end all open sessions and emit an idle state.
3. `sysinfo` refresh → build the **running set** (games with a live matching process). This drives
   **runtime** even when not focused.
4. Foreground PID (`foreground.rs`) → exe via `sysinfo` → match to a game = the focused game.
   Global idle via `idle.rs`.
5. End sessions for games no longer running. Start/resume sessions for new ones
   (`sessions::start_or_resume`, 120s merge window for quick restarts).
6. Accrue per tick: `runtime += 2` for every running game; `active += 2` **only** for the focused
   game when **not idle**.
7. Emit `tracking://state` (live now-playing) and `session://event` (start/stop toasts). Update the
   shared snapshot (`TrackingShared`) so `tracking_state` command and the tray can read it synchronously.

Crash recovery: `sessions::close_orphans` runs on startup (any session with `end_utc IS NULL` is
closed at its `last_seen_utc`).

### Commands (`commands.rs`)
**Commands are synchronous `fn`** (not async). This is intentional and safe: the WebView2 UI runs in
a *separate process*, and our SQLite queries are sub-millisecond, so brief main-thread work doesn't
jank the UI. Keep new DB commands sync unless you're doing genuinely long work (then spawn a thread).
Each returns `AppResult<T>` so errors serialize to a string the frontend can show.

To **add a command**: write `#[tauri::command] pub fn foo(state: State<AppState>, …) -> AppResult<T>`
in `commands.rs`, register it in the `tauri::generate_handler![…]` list in `lib.rs`, and add a wrapper
in `src/lib/api.ts`. If it touches files the webview must read, save under `state.media_dir`.

### Detection (`detect.rs`)
Keyless: parses Steam `libraryfolders.vdf` + `appmanifest_*.acf`, scans Epic/GOG folders, and
suggests running processes under game-like paths. Returns `Candidate`s; **never auto-imports** — the
user confirms in `DetectModal`.

### CSV import (`importer.rs`)
Tolerant: maps columns by fuzzy header match; bad years/scores are flagged as warnings, not dropped;
dedupes by name. Imports as `status='completed'` catalog entries.

### Online covers & enrichment (`metadata.rs`)
`fetch_game_info` resolves a title to a Steam appid (keyless storesearch) → `appdetails` →
`build_steam_metadata` (cover, dev, year, metacritic, tags, screenshots, trailer, theme). Titles not
on Steam fall back to RAWG (`RAWG_API_KEY`). **Covers**: Steam library art (`library_600x900[_2x]`,
then `header.jpg`); when that 404s or the game isn't on Steam, **SteamGridDB** portrait art
(`STEAMGRIDDB_API_KEY`), then the RAWG background image — so RAWG-only games still get a cover (this
fixed ZZZ / Wuthering Waves / 007 First Light). `fetch_game_info_by_appid` skips the name search when
the appid is already known (autosuggest pick / Steam detection). `search_game_suggestions` powers the
add-game autosuggest. Adds run enrichment via `enrich_game_async` (commands.rs) on a worker thread,
emitting `game://enriched` when done.

### Silent updates (`lib.rs`, `tauri.conf.json`)
`tauri-plugin-updater` checks `…/releases/latest/download/latest.json` on launch and silently
installs a newer **signed** build (`spawn_update_check` → `download_and_install` → `restart`). NSIS
`installMode: "quiet"`; since the app already runs elevated, no extra UAC prompt. The public key is in
`tauri.conf.json`; CI signs with `TAURI_SIGNING_PRIVATE_KEY` (see `.github/workflows/release.yml`).

### Icon extraction (`icons.rs`)
`SHGetFileInfoW` → `HICON` → GDI (`GetIconInfo`/`GetObjectW`/`GetDIBits`) → BGRA→RGBA → PNG via the
`image` crate. Best-effort: returns `Ok(None)` on any failure so the UI shows its gradient placeholder.

### Tray & autostart (`tray.rs`, `lib.rs`)
Tray menu: Open / Pause-resume / Quit; left-click shows the window; tooltip reflects live state
(updated from the `tracking://state` listener in `lib.rs`). Autostart via `tauri-plugin-autostart`,
configured **in Rust** (`init(MacosLauncher::LaunchAgent, Some(vec!["--minimized"]))`). Closing the
window hides to tray when `close_to_tray` is on.

---

## 5. Frontend deep-dive

- **Routing**: `HashRouter` (file-protocol friendly). Routes in `App.tsx`, wrapped in
  `AnimatePresence` keyed by the top path segment for page transitions. Each route renders `<Page>`
  (sticky `Topbar` + scroll area + enter/exit motion).
- **Data**: every read is a TanStack Query hook in `queries.ts`; mutations invalidate via
  `useRefreshAll()`. `useDashboard` polls every 30s.
- **Live state**: `bridge.ts` (mounted once via `useTauriBridge()` in `App`) listens to Tauri events
  and writes to the Zustand store (`store/app.ts`). `NowPlaying`, `Sidebar`, `Topbar` read it.
- **Images**: `assetUrl(path)` = `convertFileSrc(path)`; `GameArt` falls back to a deterministic
  gradient + initials when there's no image.
- **Modals**: global add/edit game modal is controlled by the store (`openGameModal`), rendered once
  in `App`. Drag-drop is global (`DropZone`).

### Design system (keep new UI consistent with this)
- Tokens in `tailwind.config.js`: surfaces `bg-base/900/850/800…`, `ink`/`ink-soft/dim/faint`,
  `accent` (violet→blue→cyan→green), shadows `glow/card/float`, `bg-accent-sheen` gradient.
- Reusable classes in `index.css`: `.card`, `.glass`, `.pill`, `.btn-primary/ghost/subtle`, `.input`,
  `.accent-text`, `.focus-ring`.
- Primitives in `components/ui.tsx`: `Card`, `SectionTitle`, `Badge`, `StatusBadge`, `Segmented`,
  `Toggle`, `EmptyState`, `Skeleton`, `Spinner`, `statusColor()`.
- Status colors: playing=green, completed=violet, backlog=blue, dropped=pink.

---

## 6. Conventions you MUST follow

- **Serde casing**: Rust DTOs use `#[serde(rename_all = "camelCase")]`. The TS interfaces in
  `api.ts` must match exactly. When you add a field, update **both** sides.
- **Command args**: `invoke("name", { argName })` keys are **camelCase** and must match the Rust
  parameter names (Tauri converts snake_case params to camelCase on the JS side).
- **Errors**: backend returns `AppResult<T>`; never `panic!` in a command. Frontend wraps risky
  invokes in try/catch and surfaces a toast.
- **Paths**: normalize with `util::normalize_path` (lowercase, backslashes) before storing/matching.
- **Time**: store RFC3339 UTC strings; convert to local for any day/hour bucketing (see `stats.rs`).
- **New files the webview reads** must live under `media_dir` (asset-protocol scope is
  `$APPLOCALDATA/**`).
- **Tailwind weights**: use `font-500/600/700/800` (added to the config). `font-bold` etc. also work.

---

## 7. Build, run, verify

```powershell
npm install                 # once
npm run tauri dev           # hot-reload dev (Vite + Rust). Opens the window.
npx tsc --noEmit            # typecheck frontend (fast)
npx vite build              # verify the bundle
cd src-tauri && cargo check # compile-check backend (fast-ish; first run is slow)
npm run tauri build         # release installer -> src-tauri/target/release/bundle/nsis/*.exe
npm run tauri icon "_iconsrc/icon-square.png"   # regenerate app icons from a square PNG
```

**Verifying without a screen** (the human may decline computer-use): inspect the SQLite DB directly.
```
%LocalAppData%\com.chilloutgames.gametracker\gametracker.db
```
e.g. `select count(*) from games;`, check `sessions`, etc. This is how we confirmed the 90-game CSV
import worked end-to-end. To **reset** to first-run, close the app and delete the DB (+`-wal`/`-shm`).

**Manual tracking test**: add a harmless always-present exe (e.g. `notepad.exe`) as a game, focus it
(active ticks), alt-tab away (runtime continues, active pauses), close it (session is written with
both totals).

---

## 8. Troubleshooting — real issues already hit and their fixes

| Symptom | Cause | Fix |
|---|---|---|
| Startup panic: `PluginInitialization("autostart", … invalid type: map, expected unit)` | Put `"autostart": {}` under `plugins` in `tauri.conf.json` | Autostart is configured **in Rust**, not the config. Leave `"plugins": {}`. |
| Asset images don't load / forbidden | Asset protocol not enabled | `app.security.assetProtocol.enable=true` + scope in `tauri.conf.json`, **and** the `protocol-asset` feature on the `tauri` crate in `Cargo.toml`. |
| `TrackingState: Deserialize is not satisfied` (in `lib.rs`) | We parse the event payload back into the struct | Derive **both** `Serialize, Deserialize` on `TrackingState`. |
| Tailwind classes like `font-700` do nothing | Not default Tailwind keys | Added numeric `fontWeight` keys to `tailwind.config.js`. |
| Placeholder initials don't scale | `cqw` unit needs a container | `GameArt` root has `[container-type:inline-size]`. |
| `Segmented` rejects numeric options (timeline range) | Generic was `T extends string` | Relaxed to `T extends string | number`. |
| `accentFor` returns `string[]` not tuple | Array literal widened | Annotated `ACCENTS: [string,string][]`. |
| `cargo check`/`build` hangs or conflicts | A `tauri dev` instance holds the target lock | Stop `tauri dev` first (closing the app window also ends it), then run cargo. |
| `windows` crate GDI type mismatches | `GetObjectW`/`DeleteObject` want `HGDIOBJ` | Wrap handles: `HGDIOBJ(hbitmap.0)`. For foreground PID, prefer mapping PID→exe via `sysinfo` over more Win32 calls. |
| `tauri.conf.json` edits don't take effect | The config is embedded at compile time by `generate_context!` | Rebuild the Rust crate after editing it. |

### Tips & tricks that saved time
- **Compile the backend early and often** with `cargo check` — the `windows`/`sysinfo`/`tauri` API
  surface is where mistakes hide. We got the whole backend to one error this way.
- **Run long builds in the background** and poll the output file for `Finished`/`error`.
- **Verify via the DB**, not just the UI — it's objective and works headless.
- `sysinfo` 0.32: `refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::everything())`;
  `Pid::from_u32(pid)`; `process.exe()` → `Option<&Path>`.
- The icon source art is landscape; we center-fit it onto a 1024² transparent canvas before
  `tauri icon` (see `_iconsrc/`), otherwise icons come out squished.

---

## 9. Gotchas / invariants not to break
- **Detection never auto-adds.** Keep scans behind explicit user action.
- **Online enrichment is gated by `online_metadata_enabled` (default on).** Adding a game triggers a
  background `enrich_game_async` (covers/info) and the app checks GitHub Releases for updates on
  launch. Any new network feature must respect this single toggle so users can go fully offline.
- **Runtime vs active** are distinct metrics end-to-end (DB, stats, UI). Don't collapse them.
- Commands stay **synchronous** unless doing real long work.
- Heatmap/streaks/hour-of-day bucket by **local** day/hour; "today/this week" math is in `stats.rs`.

---

## 10. Roadmap / ideas (good next tasks)
- **Per-game "fetch cover" button** on `GameDetail` (backend `fetch_cover` already exists).
- **Yearly "Wrapped"** recap view (data is available; add a route + shareable image export).
- **Shareable stat-card image export** (render a card to canvas/SVG → PNG via a save dialog).
- **Better cover matching** in `metadata.rs` (fuzzy-compare the Steam result name to the query;
  optionally add SteamGridDB/IGDB behind the existing opt-in setting + a user-provided key).
- **Store Steam appid** during detection so covers/metadata are exact (no name search needed).
- **Break/wellbeing reminders** and **daily goals** (deferred per product decisions; revisit if asked).
- **Tag management UI** and tag-based library filters (tags exist in the schema already).
- **Real icon polish**: prefer the largest available icon (`SHGFI_SYSICONINDEX` + jumbo icons via
  `IImageList`) for crisper list art.
- **Tests**: add Rust unit tests for `util` path matching, `importer` parsing, and `stats` streaks.

---

## 11. Quick reference

- App identifier: `com.chilloutgames.gametracker` · product: GameTracker · version 1.0.0
- Data dir: `%LocalAppData%\com.chilloutgames.gametracker\`
- Events: `tracking://state` (live snapshot), `session://event` (`{kind:"start"|"end", …}`)
- Tracker constants: tick 2s, merge window 120s, reload cache ~16s
- Installer output: `src-tauri/target/release/bundle/nsis/GameTracker_<ver>_x64-setup.exe`
- Toolchain present on the original dev machine: Rust 1.96, Node 21, dotnet 10 (unused now)

---

## 12. June 2026 UX / performance pass (v3.1.x) — changes & new conventions

### Performance: network commands must run OFF the main thread
The online-fetch commands were synchronous `#[tauri::command] fn`, which run on the **main
thread** and froze the WebView while doing blocking HTTP — this caused the "page hangs for a
second" and "app feels very slow when info is loading" bugs. They are now **`async fn`** whose
blocking body is offloaded via the **`run_blocking`** helper in `commands.rs` (wraps
`tauri::async_runtime::spawn_blocking`). Pattern: clone `state.pool` / `state.media_dir` out of
`State<'_, AppState>` **first**, then move the clones into the closure (`State` isn't `'static`).
Converted: `fetch_cover`, `fetch_game_info`, `fetch_hltb`, `fetch_app_info`,
`fetch_steam_reviews`, `fetch_metacritic_reviews`.
**Rule: any new network/file-heavy command does the same — never a plain sync `fn`.** Pure
sub-millisecond SQLite commands stay sync (as before).

### Live game stats are cached with the game (migration v16)
The old blocking `fetch_game_stats` is **removed**. Migration **v16** adds `games.stats_json` +
`games.stats_fetched_utc` (helpers `games::get_stats_cache` / `set_stats_cache`). Two commands
replace it:
- `get_game_stats(game_id) -> CachedGameStats { stats, fetchedUtc }` — **sync, instant**, reads
  the cache only (no network → no hang on open).
- `refresh_game_stats(game_id)` — spawns a worker thread (like `enrich_game_async`), fetches,
  caches, and emits **`game://stats`** `{ id, stats, fetchedUtc }`; returns immediately.

`GameStatsPanel` renders the cache instantly on open, kicks a background refresh only when the
cache is missing or **>6h stale**, and listens for `game://stats` to update in place.
`metadata::GameStats` now derives `Deserialize` too (so the cache JSON can be read back).
Latest DB `user_version` is **16**.

### Prefs persist all filters/toggles (store/app.ts)
`Prefs` gained `libraryFilters` (status / sort / trackedOnly / tag / tagsOpen), `sessionFilters`
(kind / minMinutes / excludeIdle), and `marquee` (below). The Library and Sessions pages read
these from prefs instead of local `useState`; `timelineRange` is now written by GameDetail **and**
the Timeline page (shared "remembered" range). `mergePrefs` merges the new nested slices. All
prefs still mirror to the DB `ui_prefs` key, so they survive a localStorage wipe / reinstall.

### GameDetail
- **Missing-info nudge**: a one-tap "Get data" banner appears only when core enrichment fields are
  absent **and** the entry was never enrich-attempted (tracked in `localStorage`
  `gt.enrichAttempted`, set inside `enrichAll`).
- **Session history** is grouped into **24-hour day buckets** (Today / Yesterday / dated headers
  with per-day totals); each session shows its start time + duration.

### Dashboard
Stat tiles compacted to free horizontal space; new pieces: `VerticalCoverMarquee` (portrait cover
wall, left of the stats on `xl`), `AppsTodayMarquee` (CSS-mask-vignette app reel + a parallax icon
layer), and an "interesting stats" column beside the When-you-play clock (`PlayInsights`).
`Heatmap` gained a `maxStep` prop so it can grow to fill its panel.

### Marquee background system + 3-state toggle
`prefs.marquee: "off" | "compact" | "full"` (default **full**; Settings → Appearance). Gating hook
**`useMarqueeTier(tier: "base" | "extra")`** in `store/app.ts`:
- **base** marquees (the originals — `CoverMarquee`, `VerticalCoverMarquee`, `ImageMarquee`,
  `PanelArtBackdrop`/`ArtCard`, the `AppsTodayMarquee` reel) self-hide only when level is `off`.
- **extra** decorative backdrops show **only** when level is `full`.

The extra engine is **`components/MarqueeFX.tsx`** — one component with ~18 distinct techniques
(`drift`, `driftReverse`, `vertical`, `verticalReverse`, `parallax`, `diagonal`, `tilt3d`,
`conveyor`, `duotone`, `grayscale`, `bokeh`, `kenburns`, `ticker`, `wave`, `spotlight`, `mosaic`,
`pulse`, `shader`) + a **`MarqueeCard`** wrapper (Card + backdrop + `relative z-10` content). The
`shader` variant uses `components/animations/MarqueeShader.tsx` (self-contained WebGL plasma).
Applied across Dashboard / Library / Timeline / Collection / Sessions / Tags with
category-relevant art (covers, app icons, screenshots→cover fallback). Cover/icon variants render
via `GameArt` (gradient+initials fallback → **never an empty rail**, even pre-cover); the
photo-filter variants (`duotone` / `grayscale` / `bokeh` / `kenburns`) need real images
(screenshots, else cover URLs). New CSS keyframes in `index.css`: `gt-marquee-y`, `gt-kenburns`,
`gt-spotlight`, `gt-wave` (joining `gt-marquee`).

**Backdrop pattern** (reuse this for any new marquee panel): the backdrop is
`pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]` with vignette scrims; the
host panel must be `relative` and its content lifted to `relative z-10` — exactly what
`ArtCard`/`MarqueeCard` do. **Do not** add `overflow-hidden` to the host `Card` when it has hover
tooltips (Timeline / Heatmap): the backdrop already clips itself, and clipping the Card would cut
off the tooltips.

---

## 13. Remote access + phone companion (v3.2.x) — `/remote`, companion app, signaling

A **Remote** feature lets an Android phone view live stats and control this PC's screen. Two
transports share one UI; the whole feature is gated behind the **`remote_enabled`** setting
(default off), same "one toggle" convention as other network features.

**Desktop remote server** — `src-tauri/src/remote/`: `mod.rs` (the axum server), `capture.rs` (the
capture/encode pipeline), `dxdupe.rs` (DXGI Desktop Duplication + cursor), `gpu.rs` (the scale +
cursor-composite shader), `native.rs` (D3D11 plumbing + the Rust→webview frame container),
`nvenc/` (`ffi.rs` bindings, `mod.rs` encoder session, `sps.rs` bitstream fixup), `input.rs`
(injection), `audio.rs`, `gamepad.rs`, `focus.rs`, `adb.rs`, `uac.rs`. An
embedded **axum** HTTP+WS server on **port 47800** (`remote_port`), bound `0.0.0.0`, permissive
CORS. Pairing: a 6-digit **PIN** (shown on `/remote`) → `POST /pair` returns a bearer token; every
`/api/*` needs it. WS channels carry the token as a `?token=` query (browsers can't set WS headers).
Endpoints reuse the exact `db::*` functions via `spawn_blocking`. Input is injected by **enigo**
(on its own OS thread since `Enigo` isn't `Send`); `/media?path=<abs>` serves artwork (path-checked
under `media_dir`). `best_host_ip()` prefers a Tailscale 100.64/10 address, else LAN. (The LAN-era
`/screen` JPEG-tile socket and `/control` input socket were **removed in 3.9.101** — the companion
has been WebRTC-only for a long time, and `/control` was an input-injection endpoint on `0.0.0.0`
that nothing used. The loopback media pipe in §15 is a different, 127.0.0.1-only, token-gated thing.)

**Screen-capture pipeline (`capture.rs` + `dxdupe.rs`) — the fps-critical path.**

> **Read v3.9.27 (native NVENC) at the end of this section first.** On an NVIDIA host the
> stream no longer goes through JPEG at all: it's duplication texture → `gpu.rs` (scale +
> cursor in one shader pass) → `nvenc` → data channel, all on the capture thread, and the
> mailbox/encoder-thread/JPEG machinery described below is the **fallback**. Everything
> here is still live and still correct for that fallback — and much of it (Desktop
> Duplication, MMCSS, TimerBoost, latest-wins) is shared by both paths — but "the host
> produces JPEGs" is no longer the default story.

Historically the companion always used the WebRTC video-track path (below), so the host frame
rate was capped by how fast Rust could produce JPEGs to feed `canvas.captureStream()`.
`start_capture` runs a **two-thread pipeline**: a capture thread hands frames to an encoder
thread through a single-slot latest-wins mailbox, so capture(N+1) overlaps encode(N). (The
zero-copy path finishes a frame entirely on the capture thread and never uses the mailbox —
NVENC at ~1.2ms doesn't need the overlap that a 3.5ms+ JPEG encode did.)
- **Capture = persistent DXGI Desktop Duplication (`dxdupe.rs`, Windows).** The old `xcap` path used
  GDI `BitBlt`+`GetDIBits`, which copies the **whole native framebuffer every frame** (fixed,
  single-threaded, memory-bandwidth-bound → capture was the flat bottleneck at every resolution with
  no core saturated). Desktop Duplication keeps a GPU capture session that only yields **changed**
  frames (cursor-only updates skipped) via a fast staging-texture DMA. Falls back to xcap/GDI if
  duplication init fails (exclusive-fullscreen game, driver quirk). Output is BGRA (`swap_rb`).
- **Downscale = SIMD** (`fast_image_resize`); **encode = SIMD/AVX2 JPEG** (`jpeg-encoder`). Large
  frames are split into **16-aligned horizontal strips encoded in parallel** (`rayon`, `encode_frame`)
  and packed into a "GS" container the host webview composites (see `rtcHost.ts buildVideoTrack`), so
  high-res encode uses all cores instead of one. Hot image crates build at `opt-level=3` (per-package
  profiles in `Cargo.toml`), not the app-wide `opt-level="s"`.
- `remote_capture_stats` exposes per-frame telemetry (capture/scale/encode ms, produced fps, frame
  bytes, native/out res) for the phone's debug HUD. **Do not revert to xcap/GDI full-frame capture or
  a single-threaded resize** — that reintroduces the low frame rate.
- **Zero-copy hot path (v3.2.7):** the capture→encoder mailbox carries `Arc<Vec<u8>>`, not a fresh
  `Vec` per frame — the old `rgb.clone()` (a ~25 MB memcpy per 4K frame) is gone. Change detection
  also moved off the encoder: DXGI only ever yields changed frames, so the capture thread sets a
  `changed` flag (Desktop Duplication → always true; xcap fallback → cheap slice compare) and the
  encoder trusts it instead of running a whole-frame memcmp. The mailbox **carries `changed` forward
  on coalescing** so a real update is never swallowed by a later keep-alive. **Don't re-add the
  per-frame clone or the encoder-side full-frame diff.**
- **GPU downscale + parallel resize (v3.2.7, capture/scale pass):** once encode got fast, capture then
  scale were the tall poles. `dxdupe::grab(timeout, max_w)` now downscales **on the GPU** via
  `GenerateMips`: it copies the frame into a full mip-chain texture (`BIND_RENDER_TARGET |
  BIND_SHADER_RESOURCE | MISC_GENERATE_MIPS`), generates mips, and reads back only the smallest mip
  level still ≥ `max_w` — so the CPU readback and the SIMD resize work on a ~2×-target image instead
  of full 4K, and the scaling load moves to the GPU. Guarded by a one-time `CheckFormatSupport`
  (`MIP_AUTOGEN`); if unsupported it falls back to a full-res readback (never a black frame). The
  staging readback **reuses one buffer** (`self.readback`) with a single bulk memcpy when the row
  pitch is tight (no 33 MB alloc+zero per frame), and `grab` returns the readback via `buffer()`
  (borrowed — `scale_u8x4_to_rgb` takes `&[u8]`, doesn't consume it). The remaining CPU resize is
  **multi-threaded** via `fast_image_resize`'s `rayon` feature (was single-threaded, left cores idle).
  **Don't remove the mip downscale, the buffer reuse, or the rayon feature.**
- **Cursor injection uses `SendInput`, not `SetCursorPos` (`input.rs::move_abs`).** `SetCursorPos` only
  teleports the pointer, so the shell never starts its hover timer → taskbar thumbnail previews (Aero
  Peek) never appear under the remote cursor. `SendInput` with `MOUSEEVENTF_MOVE|ABSOLUTE|VIRTUALDESK`
  injects a real move into the input queue (like AnyDesk), so hover/preview works; multi-monitor is
  preserved by normalizing to the virtual-desktop 0..65535 range. **Don't revert to `SetCursorPos`.**
- **Content-optimization mode** (`CAP_CONTENT`, `remote_set_capture_quality(..., content)`; 0 auto /
  1 text / 2 video): text keeps 4:4:4 chroma + a sharp bilinear downscale for crisp glyphs; video
  uses 4:2:0 + a fast nearest downscale (the 4K-downscale fps lever); auto keys the filter off
  quality. The phone's Quality dock picks it; the host also maps it to the video track's
  `contentHint` (detail/motion) and `degradationPreference` (maintain-resolution/-framerate). The
  guest shrinks its receiver `jitterBufferTarget`/`playoutDelayHint` (~40 ms) to cut decode latency
  — **not 0** (stutters at high res). The desktop Remote page's **Live session** panel shows the host
  capture + link telemetry (send bitrate/fps, RTT, per-stage ms) via `startHost({onStats})`.

**Desktop audio (`audio.rs`).** WASAPI **loopback** capture of the default render endpoint → float32
PCM over a Tauri channel → host webview WebAudio (`buildAudioTrack` in `rtcHost.ts`: jitter buffer →
`ScriptProcessor` → `MediaStreamAudioDestinationNode`) → a WebRTC **audio track** added to the same
stream as the video. `remote_start_audio`/`remote_stop_audio`. The phone starts **muted** (mobile
browsers only start audio from a user gesture) — a speaker toggle in Control unmutes the video track.

**Two ways the phone connects:**
1. **Same network** — phone enters the LAN/Tailscale address + PIN; talks straight to the server
   over http/ws (or over Tailscale from anywhere those are both on the tailnet).
2. **From anywhere (cloud)** — **WebRTC P2P**. A tiny **signaling server** (`signaling/`, standalone
   axum crate, port 8080) brokers only the SDP/ICE handshake; screen + control then flow **directly
   peer-to-peer** (never through signaling). Desktop is the **host** (`src/lib/rtcHost.ts`), phone is
   the **guest** (`src/companion/cloud.ts`), shared helpers in `src/lib/rtc.ts`. Both peers use the
   browser-native `RTCPeerConnection` — **no native webrtc crate**. The screen rides a real **WebRTC
   video track** (hardware H.264/VP9): the host feeds Rust JPEGs (`remote_start_capture`) into a canvas
   → `captureStream()`; the `screen` data channel base64 JPEG is a legacy fallback. `control`
   (guest→host input), `data` (id-correlated stats req/resp **plus** unsolicited host events —
   `focus` for auto-keyboard, `capstats` for the debug HUD). Backend state adds `cloud_enabled`/`code`
   (8-char room id, `remote_regen_code`); the host injects via `remote_inject` (see `commands.rs`).
   **Auto-keyboard:** the host polls `remote_textfield_active` (Win32 caret heuristic, `focus.rs`) and
   pushes `focus` events (with an extra rapid re-check right after each click, `pokeFocus` in
   `rtcHost.ts`); the phone focuses its hidden input. Mobile browsers only raise the soft keyboard
   from a user gesture, so a "Tap to type on PC" prompt is the guaranteed fallback.

**Self-hosting the signaling server (the current setup): Cloudflare Tunnel.** The signaling server
runs on this PC (`npm run signal:serve` → `signaling/serve.ps1`, builds+runs on `localhost:8080`)
and is exposed at **`discovery.chilloutgamestudio.com`** via a Cloudflare Tunnel
(`ingress: discovery.chilloutgamestudio.com → http://localhost:8080`; see
`signaling/cloudflared-config.example.yml`). **The signaling URL is baked in**, so the phone/desktop
"From anywhere" screens need no pasting — only the connection code. Single source of truth:
`src/lib/remoteConfig.ts` (`DEFAULT_SIGNAL_URL`) mirrored by the `remote_signal_url` default in
`src-tauri/src/db/settings.rs` — change both together. STUN finds direct paths; when none can form (CGNAT, symmetric NAT, UDP blocked — BSNL Wi-Fi
was the reported case) the session relays through **Cloudflare TURN**: the signaling server's
`GET /turn` (`signaling/src/turn.rs`) mints 24 h credentials from the key in
`signaling/cloudflare-turn.json` (git-ignored) or `CF_TURN_KEY_ID`/`CF_TURN_API_TOKEN` — Cloudflare
needs a card on file, so the free path is a static list in `signaling/turn-servers.json`
(ExpressTURN free plan, Bengaluru node; read per request, no restart) — and
every peer awaits `prefetchTurn()` (`src/lib/rtc.ts`, cached, ≤ 2.5 s) before building its
`RTCPeerConnection`. No key → `{"iceServers":[]}` and STUN only. The old free relay
(openrelay.metered.ca) is dead — don't add public static-credential relays back.

**Phone companion** — a **second Vite entry** `companion.html` → `src/companion/**` (Stats / Music /
Control tabs; `Pairing.tsx` has the two tabs; `link.ts`/`links.ts` dispatch data + the screen link
across LAN-WS vs WebRTC). Reuses the desktop design system + types but talks straight to the server
/ data channel (never proxies desktop `invoke`). Packaged as a **Tauri Android app** under
`companion/src-tauri/`. Build: `npm run companion:android` (see `companion/README.md`). Gotchas:
`companion/` needs its own `package.json` (Gradle's generated task runs `npm run tauri` with cwd
there); release APKs are **unsigned** — sign with the debug keystore (zipalign + apksigner) for
sideloading. Input into elevated apps/games needs the desktop app run as admin.

**CI APK release + phone auto-update (v3.2.8).** The Release workflow
(`.github/workflows/release.yml`) runs **APK before desktop** on every `v*` tag:
`create-release` → `android` (build/sign `GameTrackerRemote.apk` + `apk-latest.json`)
→ `desktop` (NSIS + updater `latest.json`). That way a phone build is checkable within
minutes instead of after the Windows installer. It signs with a
**dedicated release keystore** from repo secrets (`ANDROID_KEYSTORE_BASE64`,
`ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`) — a stable key so
updates install over each other (switching from debug-signed needs a one-time
uninstall/reinstall). `gen/android` isn't committed, so both CI and `Build-Apk.ps1` run the
idempotent, CRLF-safe **`scripts/patch-android.mjs`** after init to re-apply the manifest
customizations (cleartext, `REQUEST_INSTALL_PACKAGES`, `FileProvider`). Tauri's updater
plugin is desktop-only, so the phone self-updates via a **custom** flow:
`src/companion/update.ts` fetches `apk-latest.json` on launch, compares to `getVersion()`,
and shows an "Update available" banner; tapping it calls the native
`download_and_install_apk` command (`companion/src-tauri/src/update.rs`) which downloads the
APK (ureq) into the app cache dir and hands it to Android's package installer via a
FileProvider content URI (JNI, no Kotlin plugin). **Stock Android can't fully silently
install a sideload** — the OS always shows a one-tap install prompt. The APK URL/repo owner
in `update.ts` (`MANIFEST_URL`) must match the desktop updater's release host
(`AbishekJReuben/GameTracker`).

**Meta Quest 3 VR client (v3.8.x) — `quest.html` → `src/quest/**`.** A third Vite entry
(alongside `index.html` / `companion.html`). **Quest mounts the exact same `CompanionApp`
+ `ControlScreen` shell as Android** (tabs, docks, quality, shortcuts, keyboard, streaming)
via `setCompanionRuntime()` hooks — muscle memory matches the phone. Quest-only extras:
headset device name, Enter VR + pointer/gamepad toggle on the Control top bar, and
`ImmersiveScreen` WebXR overlay. (`FlatScreen` / `QuestPairing` remain on disk unused.)

- **Flat / 2D** — identical to Android Control (laser = PointerEvents). Typing uses the
  shared compose bar; field is reset before every `focus()` (Quest keyboard overwrite quirk).
- **Immersive VR "big screen"** (`ImmersiveScreen.tsx` + `xr/session.ts`): raw-WebGL
  `immersive-vr` session draws the WebRTC `<video>` on a floating quad. Mapping:
  **trigger = left click/drag**, **squeeze = right-click**, **thumbstick = scroll**,
  **A = keyboard**, **B = Enter**, **X / left-stick-press = recenter**,
  **Y or hold-both-grips = exit**. Gamepad mode → virtual Xbox pad (ViGEm).
  **WebXR layers:** session requests `optionalFeatures: ["layers", …]`. When Quest grants
  `layers`, `updateRenderState({ baseLayer })` throws — must use
  `updateRenderState({ layers: [webglLayer] })` and keep a cached `xrLayer` for the frame
  loop (`renderState.baseLayer` is null under the layers API). Do not regress.

Shared Control features (Android + Quest + discovery mobile browser):
- Special keys include Home/End/PgUp/PgDn/Ins/PrtSc/Caps/Num/ScrLk/Pause + F-keys/media.
- **Game keys** dock (WASD/Space/E/F/…, **WASD+** cluster, add-key, pinnable **Hold**/LMB).
- Shortcuts pane: builtins (Ctrl+C/V/X/Z/Y/S, Alt+Tab, …) + **custom shortcuts** persisted
  in `gt.remote.customShortcuts` (pinMode trash deletes customs only).
- **Control chrome** (`src/companion/controlChrome.ts`, `gt.remote.controlChrome`): free-place
  pins, per-pin style editor (`PinEditorSheet`), toolbar scale prefs; dual-writes legacy
  `gt.remote.pinned` / `pinLayout`.
- Fullscreen (`immersive`): keyboard FAB + pinned rail + tap-to-type (same as dock-collapsed).

Quest-specific gotchas — do not regress:
- **Right click is a dock tab, not a floating button** (`RightClickButton`, `Control.tsx`). The
  old `top-right` button sat over the PC picture. It arms the next tap (`useTargetRightClick`),
  draws its own pink highlight (never the shared `dockTabActive` pill), and becomes a round button
  beside the keyboard FAB while the dock is hidden, so it stays reachable. The armed hint is
  `pointer-events-none` on purpose: it must never take the tap it asks for. Quest only; phones
  keep the two-finger tap and the Mouse panel's Right button.
- **System keyboard has NO key events** and **overwrites the whole value** each open.
  Control resets before `focus()`; immersive still uses `textDiff.ts` (`TextDiffSender`).
  Needs Quest Browser **26.1+**. Hidden `<input>` stays in-DOM and on-screen.
- **Controller mapping is index-exact** (`meta-quest-touch-plus`, `xr-standard`):
  buttons `0`=trigger `1`=squeeze `3`=stick-press `4`=A/X `5`=B/Y, axes `2,3`=thumbstick.
  Unit tests in `xr/math.test.ts` — keep them green.
- **Discovery hosting (HTTPS):** `npm run discovery:build` (alias `quest:build`) emits
  both `companion.html` + `quest.html` into `signaling/static/`. Signaling serves
  `/` + `/companion` → phone browser companion, `/quest` → headset. `serve.ps1`
  auto-builds if either is missing. Desktop Remote page shows both URLs.

**Per-device auth + resilience + decode (v3.2.8).** The Remote page now has a **single**
toggle (`remote_set_enabled` flips both `remote_enabled` and `remote_cloud_enabled`). Access
uses **two codes**: the connection code (code 1 = signaling room) and a secret **permanent
key** (code 2, `remote_secret_code`, shown behind an eye toggle). The guest sends
`{type:"auth", deviceId, name, secret?}` on the control channel; the host **defers Rust
capture** (`startCaptureNow` in `rtcHost.ts`) and gates input/data until authorized. Auth is
decided by `remote_check_auth`: correct secret or a prior grant → allowed; otherwise the host
raises an app-wide approval prompt (`RemoteApprovalModal` via `useRemoteHost.pendingApproval`)
offering **Temporary** (custom-timer grant) / **Permanent** (confirm) / **Cancel**. Grants
persist in DB settings (`remote_trusted_devices`, `remote_temp_grants`, pruned on read);
`remote_grant`/`remote_revoke`/`remote_list_grants` manage them and the page shows a live
countdown. The desktop can also **`adb install`** the latest release APK to a USB phone
(`remote/adb.rs`, `remote_adb_devices`/`remote_adb_install`). **Reconnect-loop fix:** the
signaling server now **evicts a stale same-role peer** on join (no more `room-full` dead-end
when Android switches Wi‑Fi), the guest **retries** on `room-full` and has hard-reset +
decode-stall **watchdogs** (`cloud.ts`), and the host restarts capture if it produces 0 fps.
**Decode:** the receiver jitter buffer was raised from 20ms to an adaptive ~120–300ms (was
dropping ~30% of frames on Android); companion default quality is **1920 / Text / sharpness
100**; the phone always shows fps by the "Live" label and `companion.html` uses
`interactive-widget=resizes-content` so the keyboard doesn't push the top bar off-screen.

**v3.9.5–3.9.10 remote fixes — multi-monitor pop-out (loop 3.9.5, frozen feed 3.9.9, independent
capture+control 3.9.10) + gameplay audio crackle + Android update (fallbacks + integrity) (do
not regress):**
- **Pop-out input is decoupled from the captured monitor (`input.rs`).** There is ONE process-wide
  `Controller` (one system cursor). `ControlEvent::Monitor{index}` (the PRIMARY tab's display
  switch) is the ONLY event allowed to move the global `SELECTED_MONITOR` that the primary capture
  follows. The pop-out path (`inject_on_monitor`) now pins absolute-input bounds to its display via
  the new bounds-only `ControlEvent::InputMonitor{index}` — it must NEVER send `Monitor`. Sending
  `Monitor` there was the bug: controlling a pop-out repointed the original tab's capture and
  collapsed both DXGI duplications onto one output. `inject` (primary) also re-pins to
  `selected_monitor()` before each event so an interleaved pop-out event can't leave the shared
  cursor mapped to the wrong screen. Net: two monitors stream + are controllable side-by-side.
- **APK download integrity (`update.rs`).** In-app updates failed with "package appears to be
  invalid" while the same release APK installed fine from a browser. Cause: `ureq` 2's default
  transparent **gzip** could alter the binary, and the old check validated only the 2-byte "PK"
  magic + a 1 KB floor — so a truncated/altered file passed AND was then reused from cache on every
  retry. Fix: request `Accept-Encoding: identity`, download to a `.part` temp, verify received ==
  Content-Length AND a valid ZIP End-Of-Central-Directory (`50 4B 05 06`) via `apk_looks_complete`,
  then atomically rename into place; a corrupt cache is rejected and re-downloaded.
- **Aux pop-out capture uses DXGI Desktop Duplication, not xcap.** Each pop-out pipeline
  (`start_aux_capture`) now owns a `dxdupe::Duplicator` targeting its monitor by desktop origin,
  same as the primary. Desktop Duplication allows one session PER OUTPUT per process (OS limit is
  4 concurrent apps), so primary + pop-outs coexist. The old xcap full-framebuffer grab returned a
  stale/black or wrong-display image on secondary monitors — the pop-out connected but its visuals
  never updated. xcap remains only as the fallback when duplication init fails on that display.
- **Pop-out rooms:** `auxMonitorRoom` gives EVERY pop-out its own signaling room, including
  monitor 0 (`code~m0`). The bare code is reserved for the primary session — mapping any
  pop-out onto it drops a second host+guest pair into the primary room, and the server's
  same-role eviction then makes both sessions kick each other in an endless
  connect→evict→reconnect loop (both tabs flashing the screen for a second, forever).
- **`replaced` = stand down (newest wins):** the signaling server sends `{"type":"replaced"}`
  to a peer it evicts for a newer same-role join. A LIVE recipient must not auto-reconnect
  (that evicts the newcomer back → the same ping-pong): the guest (`cloud.ts`) latches
  `denied` and shows "Taken over by another tab or device"; the host (`rtcHost.ts`) sets
  `hostReplaced` and stops signaling retries. Own-reconnect deliveries are filtered by
  socket-identity guards (`sig !== mySig`), so this only fires for genuine second tabs/apps.
- **Aux hosts skip the capture-stall watchdog + capstats:** `remote_capture_stats` reports
  only the PRIMARY pipeline (aux pipelines don't write `ST_*`), so an aux host reading it
  would misdiagnose a stall and call `remoteStopCapture()` — killing the primary session's
  screen from a pop-out tab every 5s. Both blocks are gated on `opts.fixedMonitor == null`.
- **Remote audio is an AudioWorklet (`src/lib/audioFeeder.worklet.js`), not a
  ScriptProcessorNode.** ScriptProcessor callbacks run on the MAIN thread, so game/webview
  load starved them → crackling during gameplay (YouTube-only was fine because the machine
  was idle). The worklet runs on the real-time audio thread: jitter buffer + drift-adaptive
  linear resampler + slew-limited gain live there (no per-frame allocs); the main thread only
  forwards PCM chunks (`port.postMessage`, transferred). Its TARGET grows +40ms per underrun
  (bursty IPC delivery under load) up to 250ms and eases back after ~10s clean. The module is
  bundled via Vite `?url` import — CSP `default-src 'self'` blocks `blob:`/`data:` modules.
- **WASAPI capture thread registers with MMCSS** (`AvSetMmThreadCharacteristicsW("Pro Audio")`,
  `audio.rs`) so a running game can't starve the loopback loop. Best-effort, don't remove.

**v3.9.12 streaming-latency pass (do not regress):**
- **No RGB conversion pass on the video-track path (`capture.rs`).** Frames stay packed
  4-byte from capture to JPEG: `scale_u8x4` downscales U8x4→U8x4 and `encode_frame`/
  `encode_jpeg_px` feed **BGRA (DXGI) / RGBA (xcap) directly to `jpeg-encoder`**
  (`ColorType::Bgra`/`Rgba` — it drops alpha in its own per-MCU transform). The old
  `u8x4_to_rgb` scalar pass read+wrote every pixel and allocated a fresh full-frame Vec
  per frame; don't reintroduce it on the hot path. `RawFrame` carries `color`; the LAN
  `TileEncoder` still uses `scale_u8x4_to_rgb` (it needs `RgbImage` for tile diffs).
- **Capture + encoder threads register with MMCSS** (`boost_capture_thread()`, task class
  "Capture") — primary capture, primary encoder, and every aux pop-out thread — so a
  running game can't starve the screen pipeline (same fix as audio's "Pro Audio").
- **Pointer moves ride a lossy WebRTC channel.** The host creates a third data channel
  `"move"` (`ordered:false, maxRetransmits:0`, same `onControlMsg` handler + auth gate);
  the guest (`links.ts makeRtcLink`) routes absolute `move` messages there so a dropped
  move is never retransmitted (the next one supersedes it) and a burst can't head-of-line
  block clicks/keys on the ordered control stream. **Anchor invariant:** before any
  `click`/`down`/`up` the guest re-sends the last lossy move on the RELIABLE control
  channel — same-stream ordering guarantees button events never land on a stale cursor.
  Only absolute moves may use the lossy path (`moverel` would double-apply if anchored).
- **Receiver jitter buffer: lean ~40ms target** (`cloud.ts`). Windowed drop-ratio
  adaptation only — **never grow off freezeCount** (Chromium's ~1Hz IDR hitch
  increments freezes even at 258ms dwell). Cap 120ms on real drops; snap back to
  40ms when clean. Phone lag ≈ RTT/2 + buffer + decode — buffer was the 281ms
  culprit when freeze-driven growth bloated it.
- **Quality settings persist** on the phone (`gt.remote.streamQ`, `gt.remote.contentMode`
  in localStorage) — a tuned setup survives app restarts. Default sharpness 72
  (WebRTC re-encodes; q=100 wasted IPC on ~400KB JPEGs). Host clamps intermediate
  JPEG to ≤72 regardless of the slider.

**v3.9.13+ streaming/latency pass 2 (do not regress):**
- **`RemoteLink.send` returns a delivery boolean** (true = handed to an OPEN channel;
  `cloud.ts sendControl/sendMove` and the LAN WS link report it). Input-tied haptics key
  off it: all touch right-click paths in `Control.tsx` go through `sendRightClick()`,
  which vibrates ONLY when the click actually reached the PC — never on a dropped send
  during a reconnect blip.
- **Latency in the phone HUD.** `CloudConn.videoStats` also samples the nominated
  candidate-pair `currentRoundTripTime` plus cumulative `jitterBufferDelay/
  jitterBufferEmittedCount` and `totalDecodeTime`; Control computes windowed per-frame
  averages and shows "Latency (est.) ≈ rtt/2 + buffer + decode" with the breakdown row.
- **Display fps counts `presentedFrames` metadata, not rVFC callback invocations.**
  Under main-thread load the browser skips `requestVideoFrameCallback` callbacks while
  the compositor keeps presenting — counting invocations under-reported display fps
  (the fake "decode 56 / display 32" gap). The cumulative `presentedFrames` delta
  credits skipped callbacks (catch-up capped at 8 so tab-resume jumps can't spike it).
- **View-state commits are rAF-coalesced (`commitView`).** Refs stay the source of
  truth on the gesture hot path; React state (zoom/pan/cursor) now updates at most once
  per animation frame instead of once per 90–120Hz pointer event — a full ControlScreen
  re-render per touch move was starving the phone's compositor exactly while dragging.
- **Adaptive jitter-buffer floor** (cloud.ts): fixed lean target **40ms**. Grows
  only on >15% windowed drops (cap 120ms); eases back in 20ms steps. Freezes are
  HUD-only — do not inflate the buffer off them. Never 0.
- **Capture threads hold a `TimerBoost` RAII guard** (`capture.rs`,
  `timeBeginPeriod(1)`/`timeEndPeriod(1)`, needs the `Win32_Media` windows feature):
  Windows sleeps quantize to the ~15.6ms system tick, so the fps-pacing sleeps overshot
  and 40fps targets really ran ~30fps. Boosted only while a stream is running (primary
  capture + every aux pop-out thread).
- **Pointer moves send IMMEDIATELY, not on the next rAF** (`queueMove`, Control.tsx).
  Browser pointermove events are already vsync-aligned, so queuing each move for the
  NEXT requestAnimationFrame added a whole extra display frame (8–16ms) of input
  latency. Moves now go out the moment they're computed, rate-limited to ≥4ms apart
  with a trailing rAF flush for same-frame bursts — don't re-add the always-rAF queue.
- **Host munges the guest's answer with `x-google-start-bitrate=4000`**
  (`boostStartBitrate` in rtcHost.ts, applied at setRemoteDescription): skips
  Chromium's ~300kbps cold-start BWE ramp so the first seconds aren't blurry. RTX
  (`apt=`) fmtp lines are skipped; any parse failure falls back to the untouched SDP;
  newer Chromium may ignore the hint (harmless — BWE converges on its own).
- **Decode-stall self-heal ("raised resolution → frozen stream" fix).** A mid-stream
  resolution INCREASE can wedge the phone's hardware H.264 decoder: bytes keep
  arriving but `framesDecoded` stops, and no quality change recovers it — only a new
  decoder. The guest watchdog (`cloud.ts`) detects it behind a strict gate —
  `sinkActive` (Control screen mounted, via `RemoteLink.noteVideoSink` →
  `CloudConn.setVideoSink`) + page visible + >30KB/3s inbound + 0 decoded — and heals
  in two stages: at 2 ticks (~6s) it sends `{type:"vreset"}` (host rebuilds its
  encoder/track in place via `rebuildVideoPipeline`, rate-limited 4s, fixes host-side
  wedges); at 4 ticks (~12s) it rebuilds the whole peer session (fresh receiver +
  decoder — what a manual reconnect did). The sink gate exists because the old
  blanket decode-stall reconnect false-fired whenever the video wasn't rendered
  (Stats tab) — do NOT remove it. Quest is excluded (immersive sessions consume the
  video off-DOM; visibility semantics differ).
- **Soft keyboard + dock coexist (Android).** Dock tabs, panel `IcoBtn`s,
  `KeyCapButton`/`PinnedButton`, and the compose-row mode/Send buttons all
  `preventDefault()` on pointerdown so a tap never steals focus from the ghost input
  — the keyboard stays up while panels open/keys fire (previously the blur collapsed
  the keyboard and the reflow swallowed the tap). The ghost-input `onFocus` no longer
  force-closes an open panel. The compose bar mirrors the typed text live
  (`composeText`, tail-truncated via `direction:rtl` + `unicode-bidi:plaintext`);
  the collapsed-top/immersive chip cluster has NO keyboard toggle — the bottom-left
  FAB (immersive/collapsed dock) and the dock's Keyboard tab are the only two.

**v3.9.14+ periodic ~1s video hitch fix (do not regress):**
- **Symptom:** input (data channel) stays butter-smooth while video is smooth → micro-
  hitch → smooth on a ~1 Hz cadence. Classic Chromium HW-H.264 publisher behavior at
  ≥720p ([Flashphoner keyframe notes](https://docs.flashphoner.com/static/WCS53/Streaming_video_functions/Stream_capturing_and_publishing_to_the_server/Key_frames_management_while_capturing_WebRTC_in_browser/) —
  IDR every 1s; browsers don't expose a keyframe-interval knob —
  [discuss-webrtc](https://groups.google.com/g/discuss-webrtc/c/Uv8COw8eJCM)). Compounded
  by irregular `VideoFrame` timestamps (JPEG decode latency) and an aggressive
  jitter-buffer ease that sawtoothed around each IDR.
- **Host (`rtcHost.ts`):** pace `MediaStreamTrackGenerator` timestamps to `1/fps` with
  an explicit `duration` (resync only after a multi-frame stall); apply `maxBitrate` at
  **1.4×** the steady-state estimate so IDR spikes clear the RTP pacer instead of
  queueing a hitch. Browser APIs cannot lengthen Chromium's IDR period — don't try
  PLI loops (that *increases* keyframes).
- **Guest (`cloud.ts`):** jitter target **40ms** (cap 120 on real drops only). Watch
  `freezeCount` for the HUD — do **not** grow the buffer off freezes (that produced
  the 258ms buffer / 281ms lag while freezes kept climbing). Dense Stream stats HUD
  shows phone + host RTC counters (JB target, NACK/PLI/FIR, IDR↑/↓, QP, JPEG q,
  send fps) in a 2-col grid. Intermediate JPEG for the WebRTC canvas path is capped
  at q72 (`jpegForRtc`) so ~400KB frames stop burning host IPC/CPU.
  Forcing `jitterBufferTarget` to 0 (Selkies anti-pattern) reintroduces stutter —
  never do that ([selkies#157](https://github.com/selkies-project/selkies/issues/157),
  [MDN jitterBufferTarget](https://developer.mozilla.org/en-US/docs/Web/API/RTCRtpReceiver/jitterBufferTarget)).

**v3.9.18 direct-video path (WebCodecs over data channel) + auto-PiP + audio memory (do
not regress):**
- **The WebRTC jitter buffer was the unfixable ~170-260ms.** `jitterBufferTarget` is a
  *minimum* only; Chromium's own delay estimator (fed by the bursty JPEG→canvas arrival
  cadence) pinned playout far above the 40ms ask (`UA min 172ms` in the HUD) and no
  receiver hint can push below it. Fix: **bypass the buffer entirely.** The guest opts in
  with `{type:"vmode",mode:"wc"}` after auth-ok when `VideoDecoder` is available; the host
  then stops feeding the `MediaStreamTrackGenerator` track and instead encodes each
  composited canvas frame with **WebCodecs `VideoEncoder`** (H.264 annexb, `latencyMode:
  "realtime"`, long GOP — keyframes only every 10s/on-demand, so no ~1Hz IDR hitch) and
  ships it over a 4th reliable+ordered data channel **"video"** (20-byte header
  `'G''V' flags seq u32 tsMs f64 len u32` + ≤60KB fragments). The guest decodes with
  `VideoDecoder` (`optimizeForLatency`) and paints straight onto the Control canvas —
  no RTP, no playout delay, no compositor sampling. Measured e2e is clock-synced via the
  heartbeat (`pong` now carries host `performance.now()`; lowest-RTT-of-8 midpoint).
- **  Fallback is automatic and layered:** WebRTC track stays negotiated; guest reverts
  (`vmode rtc`) on probe failure, opt-in timeout (6s), repeated decoder errors, or flow
  stall (watchdog vkf at ~6s, revert at ~12s); host reverts on encoder failure and pushes
  `{event:"vmode",mode:"rtc"}`. **Immersive VR stays on the RTC track** (WebGL textures
  the `<video>` element; the wc canvas path would leave VR black). Flat Quest Control,
  discovery web, and the APK all opt into WebCodecs when `VideoDecoder` works —
  `isImmersiveActive()` (not blanket `isQuestBrowser`) is the only Quest gate. Entering
  VR forces `wcFallback`; leaving VR re-opts in. Decode-stall self-heal uses the same
  gate. Host encoder-stall watchdog is gated on `!wcSink` (0 RTP fps is HEALTHY in wc mode).
  Latest-wins everywhere: frames are skipped when `videoCh.bufferedAmount > 256KB` or
  `encodeQueueSize > 2` — a backlog can only become latency.

**v3.9.24 DIRECT is sticky, RTC is a waiting room (do not regress):**
- **No fallback may latch DIRECT off for the session.** Every revert used to set
  `wcSupported = false` / host `wcDead = true`, so ONE transient stall stranded the
  session on RTC's jitter buffer — the whole thing the path exists to avoid — until
  the user refreshed the page or restarted the app. Now `wcSupported` means **device
  capability only** (no usable `VideoDecoder`; never set it for a runtime fault), and
  soft failures arm `wcRetryAt` with a 15s→120s backoff that the watchdog re-attempts
  via `wcEligible()`. A clean stretch on DIRECT resets the backoff.
- **`{event:"vmode",mode:"rtc"}` now carries `permanent`.** True only when the host has
  no `VideoEncoder` / no codec on the ladder → guest sets `wcHostRefused` (cleared on
  the next peer session). Transient host faults (encoder error, configure rejected at
  a given size) send `permanent:false`, count toward `wcErrors`, and only go `wcDead`
  after >3 — so lowering Res can revive DIRECT. Pre-3.9.24 hosts send no flag; the
  guest treats that as retryable (backoff caps the cost of asking a hopeless host).
- **Guest probes the SAME codec ladder as the host** (`WC_CODECS`, High→Main→Baseline).
  It used to probe only `avc1.640034`, so any device topping out at Main/Baseline fell
  back to RTC permanently.
- **Leaving VR re-opts in.** `wcFallback(reason, hard=true)` blocks retries while
  immersive; the exit path must clear `wcRetryAt` or flat Quest stays on RTC.
- **"Feel" slider (Quality dock, `tune.pace` 0–100, default 0 = responsiveness).**
  VIDEO ONLY — input latency must never key off it. 0 is byte-for-byte the shipped
  behavior (paint on decode, JB base 40). Above 0 it buys even cadence with delay:
  guest holds each decoded frame to `capturedAtGuest + EWMA(e2e) + pace*0.6ms` (a
  CONSTANT offset off the clock-synced host capture time — pacing off *arrival* time
  just re-prints the jitter), capped at 150ms wait / 6 queued frames; `pace*0.6` also
  lifts the RTC jitter-buffer floor, and the host widens its latest-wins thresholds
  (`bufferedAmount` ×(1+pace), `encodeQueueSize` 2→4). `wcE2eMs` is measured BEFORE
  pacing — folding our own delay back in would ratchet the target upward.
- **Tune panel is self-documenting.** Every row carries a `hint` (what it does + which
  way to drag) and a `ScopeTag` (`host`/`direct`/`rtc`/`both`) — several knobs are
  no-ops on the live path (JB rows do nothing on DIRECT; Send/Enc-max do nothing when
  DIRECT is up), which was invisible before. `TuneSection` groups them. The "Info"
  toggle folds hints away; new rows MUST ship a hint + scope.
- **Formerly-hardcoded knobs now in Tune:** `wcKeyMs` (host DIRECT keyframe cadence,
  was `WC_KEY_INTERVAL_MS`), `wcBufKB` + `wcQueueMax` (host latest-wins bases, which
  `pace` then scales), `jbGrowAt` (guest RTC drop ratio that grows the JB, was a bare
  `0.15`), `directRetrySec` (DIRECT retry backoff floor). Host knobs ride the existing
  `quality` message; guest knobs go through `applyStreamTune`.
- **Dock clears curved screen edges.** The bottom bar carries
  `paddingLeft/Right: max(0.75rem, env(safe-area-inset-left/right))` — Android reports
  a **0 inset for a curved edge** (only cutouts are reported), so a bare `env()` fixes
  nothing and the `max()` floor does the real work. Tab strip trimmed to match
  (`h-9`→`h-8`, icons `h-5`→`h-4`, `py-1.5`→`py-1`, own `px-1.5` dropped since the
  container now owns edge spacing) so Mouse and Disconnect stay off the bend.
- **Auto-PiP: `onUserLeaveHint` is NO LONGER gated to pre-S** (`patch-android.mjs`).
  Relying on `setAutoEnterEnabled` alone on Android 12+ left devices where auto-enter
  silently no-ops (b/245392106) with **no PiP at all and no fallback** — the reported
  "auto pip is not working". The leave-hint path now runs on every API ≥ O, guarded by
  `isInPictureInPictureMode` so it's a no-op when auto-enter did fire. Google's wording
  is you "don't need to" call it under auto-enter, not that you must not. Also added:
  `setSourceRectHint` (without it the shrink is a cross-fade, not the seamless
  YouTube move), a `FEATURE_PICTURE_IN_PICTURE` check, and an `onResume` re-arm (the
  OS reads the LAST params snapshot when the user leaves — a stale one set at
  `onCreate`, before the session went live, is a documented way to get a silent no-op).
- **minSdk is 24, so every PiP call site needs an INLINE `SDK_INT` guard.** PiP APIs
  are 26. Do NOT fold the version check into a helper like `hasPipFeature()` — lint's
  `NewApi` can't see through a function boundary and `lintVitalRelease` fails the APK
  build. `pipParams()` carries `@RequiresApi(O)`; each caller checks `SDK_INT` itself.
- **Web PiP: what is and isn't possible on Chrome Android** (researched — don't
  re-litigate from memory, the folklore here is wrong in both directions):
  - **MediaStream-backed video CAN be PiP'd** — `getUserMedia`/`getDisplayMedia`/
    **`canvas.captureStream()`** have been supported since **Chrome 71**, and the
    `<video>` need not be in the DOM. Verified locally: `captureStream(0)` → `<video>`
    → `requestPictureInPicture()` resolves and `pictureInPictureElement` is set. Any
    claim that "PiP only works for plain `<video src>`, not WebRTC" is FALSE.
  - **Site-initiated auto-PiP does NOT exist on Android.** The Media Session
    `enterpictureinpicture` action is **desktop-Chrome only** (Chrome 134+), and even
    there needs audible-within-2s + audio focus + an MEI threshold — and Chrome 142's
    *browser*-initiated Auto PiP explicitly excludes players "using `MediaStream`",
    which is exactly us. Chrome-for-Android's automatic PiP (flag, late 2025) is an
    **in-browser mini-player on tab switch**, not system PiP on app-switch.
  - **What Android Chrome does do:** caniuse note #8 — "Automatically plays fullscreen
    videos in Picture-in-Picture mode after user hits Home Screen button." That's the
    behaviour people see on other sites; it needs the `<video>` **fullscreen**.
  - **So:** web gets a **tap-to-PiP** button (`pipSupported` = `pictureInPictureEnabled`
    && !isTauri). Once the mini window is open it survives leaving the browser, which
    gets the same end result as auto-PiP for one tap. DIRECT paints a canvas so it has
    no `<video>`; `pipSourceVideo()` mints one from `canvas.captureStream(0)` on first
    use (RTC just reuses `videoRef`). Fully automatic PiP on app-switch stays
    **APK-only** via the Android shell.
- **Stats HUD has a verbose mode** (Info button in its header, off by default).
  `STAT_INFO` maps every short label → `{ long, info }`, delivered via
  `StatVerboseCtx` so the ~44 `StatCell` call sites stay untouched; verbose cells
  `col-span-2` and the panel widens + scrolls. **A key missing from `STAT_INFO`
  silently falls back to the terse cell** — keep it 1:1 with the rendered labels.
- **Client parity (APK ≈ web ≈ Quest flat):** all three mount the same `CompanionApp` /
  `Control` / `cloud.ts`. `serve.ps1` rebuilds `signaling/static` when companion/quest/
  lib sources are newer than the published HTML (not only when files are missing).
  ImmersiveScreen plays PC sound via `onAudioStream` + a Volume toggle (Control mutes
  while VR is up). Web/Quest Settings show About + Open release page (install stays APK).
  Streaming opts (WebCodecs, JB 40, A/V split, lossy move, stall-heal, host bitrate/JPEG)
  are **not** Tauri-gated — discovery web gets the same path. Control also takes a
  **Screen Wake Lock** while live so Chrome Android doesn't dim/throttle mid-stream.
  Stream stats HUD has a collapsible **Tune** panel (res/JPEG/fps/bitrate/headroom/min/
  start bitrate/JB base·min·max/content/direct) persisted in `gt.remote.streamTune`,
  with **Reset to defaults**; stalled connect UI + `forceRebuild` also wipe tune back
  to the soft spot so a bad experiment can't wedge pairing.
- **Control chrome + Game keys (v3.9.22):** pinnable **Hold** (momentary LMB for drag-select),
  Game dock (WASD+/extras), free-place animated pins with per-pin editor
  (`controlChrome.ts` / `PinEditorSheet`). Shared APK/web/Quest flat. Pin editor draft is
  frozen at open (no prop re-sync) so sliders/chips don't reset on Control re-renders.
  Toolbar scale chips on every dock tab cycle **25%–1000%**; screen zoom **0.25×–10×**.
  Zoom popover is `position:fixed` (toolbar `overflow-x-auto` was clipping the vertical
  slider) with a rotated range input for Android/WebView reliability (v3.9.23).
- **Quest WebXR layers fix (v3.9.22):** when `layers` is granted, set
  `renderState.layers = [XRWebGLLayer]` (not `baseLayer`) or Enter VR throws
  `Can't use baseLayer with layers feature requested`.
- **HUD:** header shows the transport (`DIRECT`/`RTC`/`LAN`); wc mode swaps the top grid
  for measured stats (E2E, net+enc, decode ms, dec queue, frame KB, clock ±) and the host
  section gains H264 enc ms / skipped / channel buf. The lag pill uses the measured E2E.
- **Android auto-PiP:** `MainActivity.setPipWanted(bool)` (JNI static method; field-set
  fallback for old builds) arms `setAutoEnterEnabled` on Android 12+ — the OS runs the
  seamless YouTube-style shrink on home gesture/app-switch; 8–11 keep `onUserLeaveHint`
  (gated `< S` so S+ can't double-trigger). Control detects the tiny PiP window
  (`innerWidth ≤ 550 && innerHeight ≤ 350`) and hides ALL chrome — pure video.
  Backgrounded-without-PiP guests skip decoding (delta frames dropped, resync by
  keyframe on return) to save battery.
- **PC sound remembers its state** (`gt.remote.soundOn`): restored on connect by
  attempting an unmuted `play()`; if the platform still demands a gesture the toggle
  falls back to off so one tap restores it.
- **Auth handshake is IDEMPOTENT + deadlined (cold-start wedge fix).** The guest's
  single `{type:"auth"}` (or the host's `auth ok`) could be lost around channel-open,
  and the watchdog counts a connected transport as healthy — so the phone sat in
  "Device authorization" forever until an app restart. Now: the guest RE-SENDS auth
  every watchdog tick while `transportUp && !authed && authState !== "pending"` and
  force-rebuilds after 15s unanswered (`AUTH_STALL_MS`); the host re-acks `ok` for an
  already-authorized session and guards duplicate asks with `authBusy` (re-states
  `pending`, never stacks a second approval prompt — the superseded-prompt rules stay
  intact). A genuine PC-side approval prompt (`authState === "pending"`) is exempt
  from all deadlines. Also: `negotiating` stuck >20s (ICE limbo after glare with a
  zombie session) force-rebuilds, and the 60s hard reset drops to **25s before the
  first-ever connect** (`HARD_RESET_FIRST_MS`). `forceRebuild()` bypasses the
  `connecting` guard + backoff.
- **Connection diagnostics:** `ConnectSnapshot.detail` (`ConnectDetail`) carries the
  real per-layer states — signaling socket, pc/ICE/gathering/SDP, per-channel
  readyStates, offers/candidates counts, auth state (`none/sent/pending/ok/denied` +
  ask count + age), permanent-key presence, sid, last event. `ConnectionProgress`
  shows a live sub-line under the ACTIVE step, plus a collapsible Diagnostics panel
  that auto-expands when a stage stalls >6s (compact overlay gets a one-liner). A 1s
  progress ticker in `CloudConn` keeps it live while connecting.

**v3.9.16+ A/V-sync buffer lag (do not regress):**
- **Symptom:** JB target shows 40ms but measured buffer stays ~200ms; decode fps
  far below host produce; bitrate can collapse (~200kbps). Chromium implements
  jitterBufferTarget as a *minimum* only ([webrtc-extensions#199](https://github.com/w3c/webrtc-extensions/issues/199)).
- **Root cause:** guest merged host audio+video into one MediaStream for
  <video>, re-enabling lip-sync — video is delayed to the audio NetEq buffer
  ([discuss-webrtc A/V sync latency](https://groups.google.com/g/discuss-webrtc/c/ZvAHvkHsb0E)).
  Host already sends separate streams; guest must keep them separate.
- **Fix:** onStream = video only; onAudioStream + hidden <audio> for PC
  sound; video element stays muted forever. Re-assert JB hint every 250ms.
  Host SDP x-google-min-bitrate + encoding minBitrate floor so GCC cannot
  crush the share to ~200kbps.

**v3.9.27 native NVENC encode — the host stops shipping JPEG (do not regress):**
- **What the numbers actually said.** The DIRECT path measured ~35ms "H264 enc" and
  ~30ms phone decode. But at **2×2 pixels / 1kbit/s they were still 27.5ms and
  30.2ms** — four pixels cannot cost 27ms to encode, so neither number was ever
  *work*. ~55ms of the 93ms E2E was **fixed pipeline overhead**, which is why no
  quality/bitrate/fps knob ever moved it. Don't tune this; the dials aren't connected
  to it.
- **Host encode: the round trip was the cost.** The old path was DXGI texture → GPU
  downscale → **CPU readback** → JPEG (334KB) → **IPC** → `createImageBitmap` →
  canvas → `VideoFrame(canvas)` → **back into the GPU process** → MediaFoundation
  H.264. Pixels crossed the GPU/CPU boundary four times and were compressed twice.
  Now: duplication texture → NVENC on the same D3D11 device → ~30KB Annex-B → IPC →
  data channel. Measured **1.2ms median at 1080p** on an RTX 4070 Ti (`nvenc_smoke`).
- **Phone decode: we never controlled the SPS.** Chromium's WebCodecs encoder emitted
  a stock SPS; Android decoders read `pic_order_cnt_type=0` as "reordering is
  *possible*" and buffer a frame ahead ([ExoPlayer#8514]), and NVENC's default
  `max_num_ref_frames=16` makes some allocate 16+ buffers (Moonlight
  decoder-errata #1/#2). Our NVENC config (`frameIntervalP=1`, no B-frames,
  `zeroReorderDelay`) makes it emit **`poc_type=2`** — reordering *impossible*, so
  that slow path is never armed — plus refs=1/reorder=0/dpb=1. `nvenc/sps.rs` rewrites
  the SPS to force those three regardless; it's a **guarantee, not the mechanism**, and
  a parse failure ships the encoder's SPS untouched.
- **`nvenc/ffi.rs` is hand-written and ABI-asserted.** The crates (`nvidia-video-codec-sdk`,
  `nvenc`) need the SDK installed + cudarc; we load `nvEncodeAPI64.dll` (ships with the
  driver) so the build stays turnkey. **Targets API 12.0 on purpose:** NVENC is
  *backward* compatible, so an older API reaches more drivers — and this dev box caps
  at 13.0, so binding 13.1 disabled NVENC on the machine it was written for. Layouts
  differ between versions (`NV_ENC_INITIALIZE_PARAMS` 1808 @12.0 vs 1800 @13.1), so
  **version and layouts move together, never one alone.** Every size/offset is asserted
  against machine-generated ground truth from `scripts/nvenc-abi-probe.c` — re-run it
  if you touch a struct. This is not ceremony: it already caught `Option<*mut c_void>`
  having no null-pointer optimisation (every function-table slot 16 bytes → silently
  misaligned → corruption *inside the display driver*), and `FORCEIDR` being 2, not 1.
- **Zero-copy (`gpu.rs`) removes the readback too.** One full-screen pass samples the
  duplication texture (sampler does the downscale, trilinear off `grab_gpu`'s mip
  chain) **and composites the cursor in the same fetch**. Cursor compositing has to be
  in-shader because Desktop Duplication delivers the pointer as metadata, and because
  masked/monochrome cursors **XOR the screen** — blend state cannot express that, the
  shader must read the screen value. **Monochrome maps exactly onto masked-colour**
  (`and=1,xor=0` → XOR black = no-op; `and=1,xor=1` → XOR white = invert), so the 1bpp
  AND/XOR unpack stays on the CPU, runs once per *shape change*, and the shader has two
  branches instead of three. Shaders compile at runtime via `D3DCompile`
  (`d3dcompiler_47.dll` ships with Windows — no build dep). `dxdupe::draw_cursor` and
  `dxdupe::cursor_image` must stay in step.
- **Layered fallback, all deliberate — do not collapse it.** zero-copy → readback+upload
  (`native.rs::encode_pixels`) → JPEG+WebCodecs. Any failure at any layer drops one
  level and **stays retryable**; nothing latches off for the session (same rule as
  v3.9.24's "DIRECT is sticky").
- **`CAP_NATIVE_OK` defaults OFF and resets in `start_capture`.** Only a DIRECT guest
  can take pre-encoded H.264 — **the RTC track composites a canvas and would go black**.
  The host enables it on wc opt-in and disables it on every fallback to RTC. The webview
  still builds its WebCodecs encoder underneath as a live net for a mid-session NVENC
  fault. Missing WebCodecs is no longer fatal to DIRECT when NVENC is up.
- **Only the BGRA (Desktop Duplication) source qualifies.** The xcap fallback is RGBA;
  swizzling per-pixel would reintroduce exactly the cost this removes.
- **Infinite GOP ⇒ a fresh decoder needs an IDR.** `vkf`/`vreset`/DIRECT opt-in all call
  `remote_request_keyframe`. Without it the guest stares at nothing until the interval.
- **HUD:** NVENC badge beside the DIRECT pill; "H264 enc" reports real NVENC time and
  flags >5ms native (vs >15ms on the JPEG path); capture stats carry `native` +
  `zeroCopy`. Hardware tests are `#[ignore]`d (`-- --ignored`) so CI and non-NVIDIA
  machines don't fail: `remote::nvenc::tests::nvenc_smoke`,
  `remote::gpu::tests::composites_scale_and_every_cursor_op`.
- **One NVENC session only (`ST_ZC_LIVE`).** A `grab_gpu` Timeout must NOT fall through
  to the CPU mailbox — that started a second NVENC session on the encoder thread whose
  reference chain is unrelated to the zero-copy one. Interleaving them made the picture
  glitch with static patches that never refreshed. While zero-copy owns the stream,
  keep-alives re-encode the last composited texture from the *same* session; the
  upload-path encoder stands down behind `ST_ZC_LIVE`.
- **Announce a codec string before the first native frame.** The guest builds its
  `VideoDecoder` from a JSON `{codec}` on the video channel. The canvas/WebCodecs path
  announced during configure; the NVENC path never paints the canvas, so without an
  explicit announce the phone dropped every Annex-B frame and sat on "Waking your
  screen…" until the 6s opt-in watchdog fell back to RTC. `wcActivate` + the first
  GN frame both announce; `wcTeardown` must NOT null `nativeSink` (a DIRECT retry
  only flips `CAP_NATIVE_OK`).
- **Decode latency: Constrained Baseline + CAVLC + multi-slice.** High+CABAC left
  some Android HW decoders out of low-latency mode (Moonlight errata #8 — "B-frames
  might be present"). NVENC now ships Constrained Baseline / CAVLC, forces
  `constraint_set1` in the SPS rewriter, and uses `sliceMode=3` (~1 slice / 540 px)
  so the phone can parallelise decode. Guest `VideoDecoder.configure` sets
  `optimizeForLatency`, `avc: { format: "annexb" }`, and `codedWidth/Height` from
  the host announce. NVENC announces `avc1.42C028` (not High `640034`).
  **3.9.103:** Baseline stays the default and the fallback, but a guest whose decoder
  lists High now gets **Constrained High** + CABAC (set4/set5 in the SPS, still poc 2 /
  reorder 0 / DPB 1 — errata #8 was about unconstrained High). See §16.
- **APK native MediaCodec decode (guest).** On the Tauri Android companion, DIRECT
  Annex-B frames skip WebCodecs and feed `WcDecoderBridge` (MediaCodec → SurfaceView
  under the WebView) — Moonlight `MediaCodecHelper` low-latency ladder + Chiaki/ALVR
  `push_nal` shape. Hot path is `window.__GT_DECODER__.feed` (JavascriptInterface);
  lifecycle/bounds/stats are Tauri commands in `companion/src-tauri/src/decoder.rs`.
  Template: `scripts/android-templates/WcDecoderBridge.java`, applied by
  `patch-android.mjs`. Web / Quest stay on WebCodecs (browsers cannot expose
  MediaCodec). HUD shows a **MediaCodec** badge when the native path is live.
  Fallback to WebCodecs if probe/init fails. Do not route native frames through
  canvas `drawImage` — that reintroduces the decode tax this removes.
- **MediaCodec "unavailable" was a progressive-configure failure, not a missing
  decoder (v3.9.34 fix — do not regress).** The original `pickDecoderName()`
  returned null on devices whose only H.264 HW decoder didn't advertise
  `FEATURE_LowLatency`, and even when a name came back, `configure()` would
  throw on drivers that reject unknown vendor keys — leaving the user on the
  WebCodecs path with no diagnostic. The rewrite (borrowed from
  moonlight-android `setDecoderLowLatencyOptions` + `findKnownSafeDecoder`):
  (1) **probe never returns null** — falls through `.low_latency` variant →
  `FEATURE_LowLatency` → any HW decoder → framework `findDecoderForFormat` →
  software decoder (last resort) so a software path always exists;
  (2) **progressive configure ladder** — try full vendor-key set, then
  KEY_LOW_LATENCY + Qualcomm POC + operating-rate, then KEY_LOW_LATENCY only,
  then (MTK) `vdec-lowlatency`, then a bare format with no LL hints;
  (3) **CSD-0/SPS+PPS extraction** from the first IDR queued as
  `BUFFER_FLAG_CODEC_CONFIG` before the slice — many Android HW decoders
  silently render nothing without an explicit CSD;
  (4) **`probeDetail` JNI method** + `DecoderProbe.detail` field surfaces the
  bridge's reason for its answer (which decoder was picked / which configure
  attempt failed) into the toast so "MediaCodec unavailable" is diagnosable
  without logcat. Confirmed working on Moto G57 Power 5G (Snapdragon 6s Gen 4,
  `c2.qti.avc.decoder`).

[ExoPlayer#8514]: https://github.com/google/ExoPlayer/issues/8514

**v3.9.26 Remote-only vs Full install mode (do not regress):**
- **UI-only gating.** Installer always lays down every file; the setup-type choice
  only seeds `remote_only` in the DB. Tracking, media logging, and the system
  monitor keep running so flipping back to Full leaves no gap in history.
- **Single source of truth = PC Settings.** Toggle lives under Settings → Setup
  type (`remote_only`). Phone / discovery web / Quest only *mirror* it via
  `/api/settings` (15s poll in `CompanionApp`) — they cannot change it.
- **Installer → marker → seed.** NSIS page radios write `$INSTDIR\install-mode.txt`
  (`full` / `remote`) in `NSIS_HOOK_POSTINSTALL`. Silent/passive updates leave the
  state empty and write nothing (so a Settings flip isn't clobbered by auto-update).
  `seed_install_mode` / `apply_install_mode` in `lib.rs` adopt the marker only when
  it differs from `install_mode_seen`. **Do not** re-apply every launch.
- **Shared policy:** `src/lib/setupMode.ts` (`routeAllowed` / `tabAllowed` /
  `readRemoteOnly`). Desktop: Sidebar filter + App route guard bounce to `/remote`.
  Companion: tab strip + Control "Go to…" menu. Settings hides tracker-only sections
  while remote-only is on (dashboard / tracking / screenshots / launchers).
- **ToolbarScaleChip portals to `document.body`.** The dock is a Framer
  `motion.div` (transform containing block); in-tree `position:fixed` made the
  vertical scale slider invisible on web. Keep the portal.
- **Curved-edge dock padding** uses `max(1.25rem, env(safe-area-inset-*))` on the
  Control bottom bar and the companion tab strip — Android reports 0 for curves.

---

## 14. Shared clipboard + Android floating dock (v3.9.x) — `/clipboard`, relay, native overlay

A **shared, end-to-end-encrypted clipboard** mirrors copy/paste across the desktop
and every paired phone/VR headset. The desktop side is a normal Tauri feature
(`src/features/clipboard/**`, `src/store/clipboard.ts`, Rust in
`src-tauri/src/db/clipboard.rs` + `src-tauri/src/commands.rs::clipboard_*`). The
**relay** is a tiny dumb store in the signaling crate (`signaling/src/clip.rs`):
every device of one user shares a `clipId` (a SHA-256 of their
`remote_secret_code` — the server never sees the secret), the relay keeps their
ciphertext items forever, and image blobs live as on-disk files served over HTTP.
Transport: one WebSocket per device at `/clip/ws?clip=<clipId>&device=<id>`;
image ciphertext moves over HTTP (`/clip/blob/<clipId>/<itemId>`) so a big paste
never blocks the metadata channel.

### The Android floating dock (`scripts/android-templates/ClipboardService.java`)

> **3.9.102: the dock's UI is Jetpack Compose now (`NotesDock.kt`, §16).** The
> service below still owns sync, crypto, classification, previews, voice and
> actions; the View-building / row-recycling notes further down describe the
> retired View UI and apply only to the data rules they mention.

A **`specialUse` foreground service** draws a draggable overlay bubble on every
app (`SYSTEM_ALERT_WINDOW`) and stays connected via a native OkHttp WebSocket even
when the Activity/webview is destroyed — so history keeps syncing without the app
open. Tapping the bubble opens a side **dock panel** (compose, search, filter,
history). Templates live in `scripts/android-templates/` and are written into
`gen/android` by `scripts/patch-android.mjs` (idempotent — `__PACKAGE__` is
substituted for the app identifier).

**Invariants — do NOT regress these:**

- **Always sort after insert (`sortItemsLocked`).** `items.add(0, …)` was the old
  pattern and it was wrong: async image thumbnails and catch-up replays land out
  of order, so the latest clip sometimes appeared mid-list. Every insert path
  (WS `handleNotice`, `fetchImageThumb`, `sendImageItem`, the composer's Add
  button) MUST call `sortItemsLocked()` after the add. Sort is **pinned-first,
  then newest→oldest by `createdAtMs`**. `trimItemsLocked` never evicts pinned.
- **`parseIsoMs` handles fractional seconds.** The JS/desktop sides emit
  `2026-07-20T10:51:50.565Z`; the parser tries `…SSS` first, then the bare
  seconds form. `setLenient(false)` so a malformed timestamp falls back to
  `now` rather than silently mis-bucketing.
- **Full history with lazy rendering.** `hello since=0` requests the entire
  backlog (capped at `MAX_ITEMS = 300` in memory; text is cheap, image thumbnails
  are downscaled to `THUMB_MAX_PX`). The dock only renders the first `renderLimit`
  rows (start = `RENDER_PAGE = 30`); a scroll listener grows `renderLimit` by one
  page as the user approaches the bottom. Reset `renderLimit = RENDER_PAGE`
  whenever the search or All/Text/Images filter changes. **Don't reintroduce a
  server-side paging endpoint** — the relay streams the full history on
  `since=0`, and the native cap + lazy window already keep memory bounded.
- **Pin / Share on every row.** Each dock row carries a 📌/📍 pin toggle and a ↗
  share button (parity with the desktop `ClipboardList` Pin/Share). `togglePin`
  flips the flag, re-sorts, and sends `{t:"pin", itemId, pinned}` over the WS
  (the relay just flips + re-broadcasts — see `clip.rs::set_pinned`). `shareEntry`
  shares text via `ACTION_SEND`; for images it re-fetches the full ciphertext
  blob, decrypts, writes to cache, and shares via `FileProvider` (the dock only
  holds a downscaled thumbnail).
- **Three image-input paths, all wired.** (1) **Paste** — read the OS clipboard
  image (`pasteImageFromClipboard`). (2) **Upload** — a transparent proxy
  Activity `ClipboardPickActivity` launches the system Photo Picker (services
  can't receive an Activity result), hands the URI back via
  `ACTION_UPLOAD_IMAGE`, and the service reads+syncs the bytes. (3) **Keyboard
  paste** — `EditText.setOnReceiveContentListener` (API 31+) so Gboard's image
  paste works in the floating composer (returns `null` to consume images so
  EditText doesn't try to insert them as text).
- **`ClipboardPickActivity` must stay registered.** It's declared in
  `patch-android.mjs` with `@android:style/Theme.Translucent.NoTitleBar`, kept by
  proguard, and written from `scripts/android-templates/ClipboardPickActivity.java`.
  Without it, the Upload button crashes with `ActivityNotFoundException`.
- **Foreground service restart.** `START_STICKY` + `ClipboardBootReceiver` +
  `onTaskRemoved` AlarmManager restart bring the service back after a kill /
  reboot / swiping the app out of Recents. Don't remove any of these.

### Notes rebrand (July 2026) — folders, edits, ordering, battery (do not regress)

The clipboard is now presented as **Notes** everywhere (desktop `/clipboard` page,
desktop overlay, companion tab, Android dock). All four screens share the same
feature set: compose (+draft), search, All/Text/Images chips, folder chips,
per-row copy/edit/folder/pin/share/delete.

- **Wire timestamp shape is `yyyy-MM-ddTHH:mm:ss.SSSZ` (UTC millis + literal Z)
  from EVERY producer.** JS `toISOString()` already emits it; Rust uses
  `format("%Y-%m-%dT%H:%M:%S%.3fZ")` (a bare `to_rfc3339()` ends in `+00:00`,
  which the dock's parser rejected → items fell back to "now" and ordering
  scrambled); the dock's `isoNow()` formats in the **UTC** timezone (it used to
  format LOCAL time and append 'Z' — the original cross-device ordering bug).
  `parseIsoMs` still accepts every legacy shape (Z, ±HH:MM, any fraction length).
- **Edit = re-`add` under the SAME itemId.** The relay upserts (rev bumps),
  **preserves the row's original `created_utc`** (both in the DB and the
  broadcast), and every client replaces its copy by id. Desktop:
  `clipboard_update_text` (marks unsynced → the sync engine re-uploads);
  companion: `editText`; dock: ✎ puts the note in the composer, Add becomes Save.
  Desktop DB `upsert` mirrors the created-preserving conflict clause.
- **`folder` field** ('' = unfiled) on relay/desktop-DB/clients; a bare
  `{t:"folder", itemId, folder}` WS message moves an item (like `pin`). New items
  adopt the folder currently being viewed. Desktop migration **v24**; relay does
  an idempotent `ALTER TABLE`.
- **The dock APPLIES its own catch-up echoes.** After a service restart the
  in-memory list is empty; skipping own-device items made everything sent from
  the dock vanish. Dedupe by id; just don't fire the new-item attention for own
  items. The dock Add/paste paths use ONE id + timestamp for the local entry and
  the wire item (they used to differ → phantom duplicates after restarts).
- **Image thumbs are lazy.** The notice inserts the row immediately (right
  position, placeholder art); the blob is downloaded only when the dock renders
  the row. Background reconnects must NOT re-download blobs (battery/data).
- **Battery:** OkHttp `pingInterval` 90s (Cloudflare idle-drops WS at ~100s — do
  not exceed), reconnect backoff ≤8s for 6 attempts then up to 5 min, reset by
  the connectivity callback + a SCREEN_ON/USER_PRESENT receiver.
- **Fullscreen hiding:** Android uses a 1px overlay **insets probe** — status bar
  hidden ⇒ foreground app is immersive ⇒ hide the edge pin (restore on bars
  back). Desktop spawns `spawn_fullscreen_guard` (2s poll): foreground window
  covering its monitor (not our pid, not Progman/WorkerW) hides the overlay
  window and shows it again after.
- **Desktop overlay is user-resizable while expanded** (`setResizable(true)` on
  expand, size persisted in `gt.clip.overlaySize`, resizable off for the bubble).
- **Drafts persist**: dock composer → prefs `draftText`; webview composers →
  localStorage `gt.clip.draft.{app,overlay,companion}` via Composer's `draftKey`.
- **Voice input is dual-engine.** Sarvam when a key is configured (now with 30s
  timeout + one retry on 5xx/transport, real error surfaced); otherwise the
  dock uses Android's built-in `SpeechRecognizer` (manifest needs the
  `android.speech.RecognitionService` `<queries>` entry — patch-android.mjs) and
  the web Composer uses the Web Speech API. The mic button is always present on
  the dock.
- **Remote PiP/audio:** entering Android PiP resets zoom/pan to fit (restored on
  exit), hides all remaining overlays (cursor/toasts/reconnect), and requests a
  DIRECT keyframe (`gt:pip` listener in cloud.ts). DIRECT audio resumes via a
  gesture-armed `resumeAudioCtx()` — `AudioContext.resume()` silently failing
  before the first tap was the "no sound until I toggle audio" bug.

### Notes follow-up pass (v3.9.x, later July 2026 — do not regress)

- **Two-finger right-click fires only on a SHORT, stationary tap** (`Control.tsx`).
  `TWO_FINGER_TAP_MS` 450→260, `TWO_FINGER_TAP_SLOP` 24→20, and the second-finger
  landing now RE-BASELINES both fingers' travel origins + zeroes `maxMove`; the tap
  test requires `twoMaxMove < slop && maxMove < slop && dt < TAP_MS`. A slow
  two-finger scroll (longer, fingers travel) can no longer register as a
  right-click. Don't loosen these back — that reintroduces the scroll-fires-
  right-click bug.
- **Notes quick-jump in the remote screen** — the top-left "Go to…" menu
  (`onNavigate`) has a pinned, accented **Notes** entry (`clipboard` tab);
  `NavTab` includes `clipboard` and `tabAllowed` already permits it in remote-only
  mode.
- **Android dock open/close flicker fix** (`ClipboardService.showPanel`):
  `renderList` + `setTranslationX`/`setAlpha(0)` run BEFORE `wm.addView` (View
  transform props persist while detached), so the first composited frame is
  already off-screen. The old order drew one frame at the final position then
  jumped to the offset — that was the flicker. `hidePanel` cancels the in-flight
  enter animation and falls back to `panelLp.width` when `getWidth()==0`.
- **Edge-pin touch area:** the pin View is `PIN_TOUCH_W`(32dp)×`PIN_HEIGHT`(112dp)
  but paints only a `PIN_VISIBLE_W`(13dp) outer sliver via an `InsetDrawable`
  (pad on the inner side) — a big, easy hit/swipe target that still looks slim.
  All pin geometry now goes through those constants (drag clamp, flip, position).

### Notes dock: tappable links when preview is off + view recycling (do not regress)

> Superseded in 3.9.102 by the Compose dock (§16): LazyColumn does the recycling,
> links are `LinkAnnotation`s built from `ClipboardService.UrlSpan`. The link
> rule survives: a link in a note must be tappable with previews on or off.

- **Links are clickable even when "Preview off"** (`ClipboardService.configureBody`).
  The preview toggle used to gate the ONLY clickable target (`buildLinkCard`, added
  under the body when previews are on). When off there was nothing — and the body's
  `setTextIsSelectable(true)` also swallowed taps, so links in the text never opened.
  Now: a note whose body contains an `http(s)://` link is rendered with
  `Linkify.addLinks(body, WEB_URLS)` + `LinkMovementMethod` + `setLinkTextColor` when
  previews are OFF — a single tap on the URL opens the browser. Selection mode
  (`setTextIsSelectable`) is mutually exclusive with link-clicking, so it's disabled
  on those link rows (the explicit **Copy** button still copies); non-link notes keep
  selection exactly as before. Preview ON is unchanged (selectable body + clickable card).
  Don't re-enable `setTextIsSelectable` on a link body — it re-breaks link taps.
- **History rows are recycled, not re-inflated** (`renderList`/`buildRow`/`bindRow`).
  Every refresh used to `removeAllViews()` + rebuild ~10 Views × 30 rows (~300
  allocations, immediately GC'd) — the lag during relay catch-up / thumb decode /
  pin-delete. Now a `RowHolder` (stored as the row's tag) caches the child views; a
  `HashMap<String,View> liveRows` (id → row) keeps built rows across refreshes and
  two per-kind pools (`poolText`/`poolImage`, capped `ROW_POOL_MAX`) absorb detached
  ones. **Listeners are wired ONCE in `buildRow` and read `holder.entry` at click
  time** — never rebind lambdas, never capture a stale entry. `bindRow` only touches
  what moved (body text gated by `lastBody`, link card reconciled by `linkUrl` +
  `linkPreviewOn`, meta label gated by `lastMeta`). `rowKindOf` reads the holder's
  fixed `kind` field (NOT `entry`, which is nulled during recycling — that mis-pooled
  image rows into the text pool). `recycleAllRows` runs on `hidePanel` so the next
  open reuses rows. Density is cached once (`dp()`) instead of per call. Don't revert
  to `removeAllViews`+rebuild or to entry-capturing per-bind listeners.


### v3.9.x streaming pass 3 â€” receiver-driven bitrate, STUDIO audio, dock polish (do not regress)

Four independent problems, one session. The evidence for the first two came from a
live phone diagnostic dump (Copy diag + host stream log); read that before changing
any of this â€” the numbers are the argument.

**1. The bitrate ratchet (`rtcHost.ts`).** DIRECT bitrate walked down from a 34Mbps
target to 2.6Mbps over ~35s, one 3â€“6% shed at a time, and never came back. Meanwhile
the phone reported **36ms end-to-end, 32ms RTT, decode queue 0** â€” the link was fine.
Two compounding causes, both now fixed:

- **`bufferedAmount` is not a congestion signal.** It counts bytes in flight, so a
  healthy link permanently holds ~one bandwidth-delay product (~25KB at 2.6Mbps Ã—
  32ms). The old controller compared that against a budget *derived from the
  bitrate*, so every cut shrank the budget, which raised `fill`, which triggered the
  next cut â€” a latch whose only exit was `resetAdaptiveTarget`, i.e. the user nudging
  a slider. That is exactly what "I have to change a setting to get my quality back"
  was.
- **fps restore was gated on `adaptKbps >= target*0.7`**, so a stuck bitrate also
  permanently stuck the frame rate (60 â†’ 27fps in the capture).

**ABR v2** (`tune.abrV2`, default ON, toggle "Smart bitrate") replaces the signal
rather than retuning the constants. The guest sends `{type:"vstat"}` 4Ã—/s with the
bytes it actually received plus its one-way delay AND the rolling 10s **minimum** of
that delay; `owd âˆ’ min(owd)` is the standing queue this stream is adding, and the
clock offset cancels in the subtraction. Then: overuse (>110ms queue) sets the rate
from the **measured receive rate** (`0.85 Ã— R_hat`, GCC's decrease) instead of a
fraction of our own guess; a clean signal (<45ms) climbs Ã—1.12 and, after 6 clean
seconds, **retires the remembered ceiling entirely** so the full target is re-reached;
in between it holds. fps restores off the delay signal alone. Soft `fill` no longer
moves the rate at all in v2 â€” only a true 4Ã—-budget hard drop does. `wcBufBudget` in
v2 is sized off `max(send, receive)` rate with a 4-frame floor so a normal BDP can
never look like a backlog. **v1 is untouched and still selected by the toggle; v2 only
engages while fresh `vstat` reports are arriving (`abrV2Live()`), so an older guest
silently gets v1.** HUD: `ABR` / `Queue` / `Recv` / `Ceil` cells.

**2. Zombie peer sessions were forcing ~3 IDR/s.** The same dump showed **519
keyframes in 5885 frames (~9%)** with `[idr] requested (await-key watchdog)` every
350ms for the whole session â€” while `wc.frames` matched Rust's `producedFrames`
exactly, i.e. the LIVE session was not gating anything. Cause: `startPeer` is async
and re-entrant, and its teardown hooks (`wcStop`, `nativeSink`) are single-slot module
state. Two concurrent starts and the loser's timers survive forever â€” including its
await-key watchdog, whose `remote_request_keyframe()` hits Rust's ONE process-wide
force-IDR flag. Nine percent keyframes is where the bitrate went, and the blockiness
with it.

- Every session now registers its cleanups in **`sessionCleanups`**, which
  `teardownPeer` drains in full â€” no session can outlive its teardown regardless of
  how the race resolves. Each session also carries `sessionAlive`, checked by
  `requestNativeKeyframe` and the watchdog **before touching any process-wide Rust
  state**. Add new session timers to that set; do not rely on the single-slot hooks.
- The watchdog **backs off** (hard for ~1s, then ~1/s) instead of asking at a flat
  350ms, and `setNativeAwaitKey(on, reason)` journals both edges â€” a stuck gate is now
  diagnosable from the stream log instead of inferable.
- `ST_PAUSE_SKIPS` resets in `start_capture` (it was lifetime-cumulative and read as
  13577 skips against 5888 frames on a healthy stream).

**3. STUDIO audio (`tune.audioStudio`, default ON, toggle "Studio sound").** A third
sound path beside RTC and DIRECT; both of those stay exactly as they are. DIRECT's
20ms Opus rides an ORDERED, `maxPacketLifeTime:60` channel, so a packet that misses
its window is gone â€” and while video saturates the shared SCTP association those
losses arrive in **clusters**, which is what "robotic" is. STUDIO removes the trade
instead of picking a side:

- **10ms frames in Opus `application:"lowdelay"`** (RESTRICTED_LOWDELAY): 6.5ms of
  algorithmic delay instead of 26.5ms. Configure is a ladder â€” 10ms low-delay, then
  plain 20ms â€” because both fields are optional in the WebCodecs Opus registry.
- **Explicit redundancy** (`audioWire.ts` `audioRedPacket`/`parseOpusRed`, fmt byte
  3): every packet also carries the previous one's payload, so an isolated loss costs
  nothing. Opus' own in-band FEC is unusable here â€” recovering it needs libopus
  `decode_fec=1`, which WebCodecs' `AudioDecoder` does not expose. Cost is ~260kbps, a
  rounding error against the picture.
- Because loss is covered, it ships on a **new `audio2` channel: unordered, zero
  retransmits, high priority** â€” never head-of-line blocked behind a video burst,
  never waiting for a retransmit it would be too late to use. The guest reorders by
  sequence and declares a real gap only once `redDepth + 1` later packets have
  arrived. There is deliberately **no host-side backpressure drop** on this channel:
  dropping fresh packets is the clustered loss STUDIO exists to remove.
- **The worklet gained real PLC** (`conceal:"plc"`): normalised-autocorrelation pitch
  search, then a crossfaded loop of that period with a per-repetition decay, capped at
  80ms. `"hold"` remains the default and is byte-for-byte the shipped behaviour for
  RTC and classic DIRECT. Tested in `audioFeeder.worklet.test.ts` (the test evaluates
  the worklet source via `?raw`, so it exercises the shipping file).
- Negotiation is `{type:"amode",mode:"pcm",codecs,red:true}` â†’ host acks
  `{event:"amode",mode:"pcm",codec,red}`. **Route on what was GRANTED, never on what
  was asked** â€” a host with no low-delay encoder legitimately answers `red:false`, and
  the cfg announce repeats `studio`+`frameMs` for the same reason. Badge:
  `AUDÂ·STUDIO`; `A-fixed` counts losses redundancy repaired.

**4. Android Notes dock (`ClipboardService.java`).**

- **The pin is available over our OWN app.** The fullscreen probe hides the pin when
  the foreground app hides the status bar â€” which the companion's own Control screen
  does, so the pin vanished exactly when it was most wanted. `trackOwnForeground()`
  registers `ActivityLifecycleCallbacks` (event-driven, no polling, no
  `getRunningTasks`) and `applyPinVisibility()` hides only when fullscreen AND none of
  our activities are resumed.
- **A tap that isn't quick no longer does nothing.** The old release path opened the
  panel only inside 420ms; past that the hold-drag had armed and the release called
  `settlePin()` instead â€” a press that felt normal simply did nothing. Now any press
  that never MOVED the pin (`draggedAny`) opens it, however long it was held, and
  `ACTION_CANCEL` is handled separately from `ACTION_UP`.
- **The dock's chrome is built once and reused** (`buildPanelTree` / `panelRoot*` /
  `discardPanelTree`), and `prewarmPanel()` builds it on ACTION_DOWN â€” while the
  finger is still on the pin â€” so the release only attaches a window. Two things this
  REQUIRES: `showPanel` must detach the root synchronously if a reopen races the 160ms
  exit animation ("already added to the window manager"), and `hidePanel`'s end action
  must no-op when `panel == p` (the view can be back on screen by then). The cache is
  discarded on `flipSide` (corner radii/gravity are baked in) and on a width change.
- **Prose wraps.** `MATCH_PARENT` is not enough inside a `HorizontalScrollView`:
  `measureChild` always uses an UNSPECIFIED width spec, so the TextView reported the
  whole paragraph on one line and `setFillViewport` (which only stretches a child that
  measured NARROWER) never fired. An explicit `setMaxWidth(proseMaxWidthPx())` is the
  one constraint that measure pass respects. Mono kinds (code/log/command/path) keep
  `setMaxWidth(Integer.MAX_VALUE)` and pan horizontally as before.


### v3.9.x â€” one-handed scroll strip, scroll speed, Quest B/Y (do not regress)

**Scroll strip (`controlChrome.ts` `scrollPad`, `Control.tsx` `ScrollStrip`).** A
free-placed trackpad zone that turns ONE finger's travel into wheel notches, for
users who can't hold a two-finger gesture. Two invariants:

- **It never sends `move`.** Notches land wherever the PC cursor already is, so
  the user aims once and then scrolls for as long as they like. Sending a move
  from the strip would make it useless for its actual purpose.
- **It is off by default and `on` is `=== true`.** Every chrome doc already on
  disk lacks the key; anything looser would drop a floating panel over everyone's
  stream on upgrade. Geometry is percent-of-layer (centre-anchored, like
  `PinPlacement`) so rotation and a different phone both survive.

Pin mode is the editor: drag body = place, corner = resize (the Ã—2 on the resize
delta is because the strip is centre-anchored â€” the edge only travels half as far
as the finger), X = hide. Toggles live in the mouse toolbar (`Strip`, and
`Vert`/`Horz` for the axis).

**Scroll speed (`chrome.scrollSpeed`, mouse toolbar `Scroll` slider, 0.3â€“4Ã—).**
One multiplier for every scroll gesture: the strip, the two-finger trackpad
gesture, the wheel listener, and the Quest thumbstick. Gesture handlers read it
through `scrollSpeedRef`, not the state value â€” `onWheel` and the pointer
handlers are installed once, and a captured closure would pin the speed to
whatever it was at mount.

`onWheel` no longer emits one notch per EVENT. It banks raw delta (normalizing
`deltaMode` 1/2) and spends it in whole notches against `WHEEL_UNIT`, with
`QUEST_WHEEL_UNIT` (150 vs 40) on Quest, where holding the thumbstick over the
flat page streams wheel events continuously.

**Quest immersive controller (`quest/xr/session.ts`).**

- `SCROLL_GAIN` 0.6 â†’ **0.16**. This is per-FRAME at 90Hz+, so 0.6 was ~54
  notches/second at full deflection. `ImmersiveScreen` scales it again by
  `scrollSpeed`, so 0.16 is the 1Ã— baseline.
- **B and Y are both right-click.** B is the headset's system "back" button and
  the thumb reaches it naturally; squeeze stays as the alternative. Y previously
  ENDED the session â€” one misfire cost the whole stream â€” so exiting VR is now
  the both-grips hold only. B's old "Enter" binding is gone; the `"enter"`
  `PointerAction` stays in the union for the flat path.


### v3.9.x â€” background/idle battery (do not regress)

Reported as 34% battery over 30min screen time + **8h08m background**. Three
things were running at full tilt for a session nobody was looking at:

**1. The Wi-Fi low-latency lock was held for the screen's whole MOUNT**
(`Control.tsx` â†’ `setStreamPowerActive`). That lock exists to keep the radio out
of power save (`WcDecoderBridge.setStreamActive`) â€” exactly the wrong thing for
eight background hours. It now tracks *visibility*, not mount: released on
hidden, re-acquired on visible. PiP (`__GT_PIP_ACTIVE__`) and immersive VR both
still count as on-screen; WebXR runs with `document.hidden` true, so testing
`document.hidden` alone would have killed the lock inside VR.

**2. The host kept encoding and sending at full rate to a hidden guest.** The
decode paths have always dropped every frame that arrives hidden â€” so this was
30Mbps of radio, SCTP and decoder work producing nothing. New control message
`{type:"power", idle:boolean}`, sent by `CloudConn.syncPowerIdle()` from
visibilitychange / `gt:pip` / immersive change, and re-sent on `auth ok`
(a reconnect while backgrounded otherwise gets a fresh host session that assumes
a foreground guest).

Host side: `guestIdle` pauses the encoder through Rust's `remoteSetEncodePaused`,
which skips captures pre-encode â€” so the PC stops working too. **Two owners now
share that one process-wide flag** (backpressure and guest-idle), so every write
goes through `applyEncodePause()` â€” the backpressure drain poller clearing it out
from under an idle guest would restart a full-rate encode into a hidden page.
Resume re-arms the hard IDR gate and asks for a keyframe from both ends: the
guest threw away everything that arrived while hidden, so its decoder has no
reference left. `vstat` reports and the 4Hz native-decoder JNI poll are skipped
while idle (a "0 kbps received" report describes nothing and would only confuse
ABR v2).

**Audio deliberately keeps flowing while backgrounded** â€” it's ~260kbps against
the picture's tens of megabits, and PC sound continuing when you switch apps is
a feature, not a leak.

**3. The reconnect loop retried every 30s forever.** `BACKOFF_MAX_HIDDEN`
(5 min) applies while hidden; `onVisibility` cancels a pending long retry,
collapses the backoff to the foreground cap and reconnects immediately, so the
user never watches a "retry in 240s" countdown.

Idle-with-screen-on needs no equivalent: DXGI desktop duplication only delivers
frames when the screen actually changes, so a static desktop already encodes
almost nothing. The stats intervals in `Control.tsx` (the `netStats()` getStats
sweep and the fps sampler) skip their work while hidden.

### Phone decoder efficiency and recovery (September 2026)

See `docs/PHONE_DECODER_PERFORMANCE.md` for the receive/decoder ownership rules,
current queue limits, sources, benchmark scope and non-visual checks. Native
MediaCodec operations belong to one HandlerThread; UI code only owns view geometry
and surface notifications. Binary WebView feeds use bounded credits with legacy
Base64 fallback. `DecoderInbox.java` is a shipping template applied by the Android
patcher and tested by `node scripts/test-decoder.mjs`. Compressed H.264 frames must
stay FIFO: after any loss, gate until IDR. Only decoded pictures can be coalesced.
WebCodecs pending-work limits include submitted inputs awaiting output, not just
`decodeQueueSize`. Close superseded frames and ignore retired-decoder callbacks.


---

## 15. Streaming efficiency pass (v3.9.101) — do not regress

Measured, not guessed: every item below has a test or a benchmark. Full numbers and
reproduction commands live in `docs/STREAMING_EFFICIENCY.md`.

**Host (PC)**
- **Loopback media pipe (`remote/pipe.rs`, `src/lib/mediaPipe.ts`).** Frames, desktop audio
  and phone input no longer cross Tauri IPC. A Tauri 2 `Channel` message ≥ 1 KB is an
  `eval` + `ipc://` fetch serviced on the app's **main UI thread**, and every
  `remote_inject` invoke landed there too (unordered). Now: capture thread → tokio →
  `127.0.0.1` WebSocket (random per-process token, `tcp_nodelay`) → page, and page →
  pipe → injector in order. Rules: a capture/audio generation started with a `pipeId`
  sends ONLY to that socket (never mix transports — frames would reorder); a pipe that
  closes mid-stream latches `pipeBroken` and restarts on the Channel (new generation +
  IDR); a client that stops reading is dropped at 48 MB queued. CSP `connect-src` needs
  `ws://127.0.0.1:*`. Fast-delivery acks ride the pipe too.
- **Stream colour is labelled** (corrected in 3.9.102). NVENC's ARGB input path takes its
  RGB→YUV matrix FROM the VUI label, and when there is none it picks by resolution: BT.601
  at small sizes (256×256: red → Y81 U90 V240), **BT.709 at 1080p** (red → Y63 U102). So the
  unlabelled 1080p stream was not actually miscoloured; small and odd downscaled sizes were
  the risk. VUI now says primaries/transfer BT.709, matrix SMPTE 170M (6), and conversion and
  label agree at every size: `colour_matrix_probe` now runs at **1080p** (red → Y 81 → decodes
  (253,0,0)). `sps::fixup` preserves it (unit test). Do not drop the colour description, and if the encoder input
  ever becomes NV12 from our own shader, the matrix label must follow what that shader does.
- **NVENC preset P2 is the default** (supersedes the P1 mentions in §13). `preset_latency_1080p`:
  P1 1.22–1.45 ms vs P2 1.21–1.29 ms median; `encoder_tuning_matrix` (720p, starved 2.5 Mbps,
  desktop-like content): P1 25.45 dB → P2 28.12 dB PSNR at the same bitrate. P3/P4 cost
  +0.6–0.8 ms. Two-pass under-spends the budget (lower PSNR here) → opt-in. Both are Tune
  knobs (`encPreset`, `encMultipass`) riding the `quality` message → `set_encoder_tuning`;
  a change rebuilds the session (one IDR). One NVENC session at a time: the old session is
  dropped BEFORE the new one opens.
- **Zero-copy capture does less GPU work.** `grab_gpu` skips the full-frame copy on
  cursor-only updates (`LastPresentTime == 0` and level 0 still valid) and builds the mip
  chain only at ≥ 2× downscale. The cursor image is decoded once per shape (`cursor_image_cached`).
- **Area downscale filter (`gpu.rs downscale_params`).** Four bilinear taps from mip level
  floor(log2 r), half-spread (rr−1)/2 below 2× and min((rr−0.5)/2, 1.5(rr−1)) above.
  `area_filter_beats_trilinear` (Lanczos3 reference, text-like card): +5.5/+5.1/+3.8 dB at
  1.33×/1.5×/1.79×, identical at 2.0× (4K→1080p unchanged), +0.03…+2.3 dB above. The test is
  a gate: never worse than trilinear at any listed ratio.
- **GPU scheduling priority** while streaming (`gpusched.rs`): `SetGPUThreadPriority(7)` on
  the duplication device + process class HIGH (ref-counted over capture threads; restored
  to NORMAL when the last one stops). HIGH, not REALTIME. Best-effort.
- **Surround audio folds down** (ITU/Web-Audio gains from the WASAPI channel mask) with a
  soft limiter; the old code kept only channels 0–1 and dropped the centre (dialogue).
- **Tracker scan is two-stage** (exe for all PIDs, CPU/memory only for matched PIDs):
  measured 18.3 → 8.9 ms per 2 s tick with ~480 processes (`refresh_cost`).
- **Sensor sidecar cadence follows demand**: 2 s while `system::live/specs/history` is being
  called (desktop System page or the phone's System screen), 10 s otherwise, via
  `interval <ms>` on the sidecar's stdin (wakes immediately). Sensor freshness scales with
  the interval so persisted history keeps temperatures. Rebuild + copy the sidecar after
  editing `Program.cs` (see the systems-tab memory).
- **One `remote_poll_state` call** replaces three sequential invokes per 250 ms tick (and
  per click burst); on DIRECT the RTP `getStats` sweep runs every ~2 s, not every 500 ms.
- `wcActivate` no longer announces the webview encoder's codec over a native stream
  (it could differ from NVENC's Baseline and made the guest rebuild its decoder at start).
- ICE `iceCandidatePoolSize` 4 → 1 on both peers (fewer public-TURN allocations per session).

**Phone / web / Quest**
- **Cursor movement no longer re-renders `ControlScreen`.** Position is imperative
  (`placeCursorEl`), `commitView` only commits React state when zoom/pan change, and a
  layout effect re-places the cursor after each commit. Do not put the cursor position
  back into React state. HUD shows **UI renders/s** and **Long tasks** (10 s window).
- **Native-surface geometry is sent only on change** (`setNativeDecoderBounds` dedupe,
  reset on decoder init/teardown) and re-synced every 500 ms on the native path so a
  re-init heals; Java `setBounds` skips `setLayoutParams` for an unchanged rect.
- While a stream is visible the APK asks for the display's **highest refresh mode** at the
  current resolution (TextureView presents on the app's vsync); released when hidden.
- Clock sync / OWD maths use a **monotonic** clock (`monoNow`) — a wall-clock step looked
  like congestion to ABR v2. Five pings in the first second seed the offset.
- On DIRECT: no RTC jitter-buffer re-asserts, no watchdog `getStats`; the HUD polls RTT/path
  every 3 s (500 ms with the panel open). HUD shows the ICE **Path** (host/srflx/relay).
- Quest immersive uploads the video texture only when the decoded-frame counter advances
  (NOT rVFC — it pauses under immersive WebXR), with a 500 ms safety refresh.
- **Code splitting** (`lib/lazyRoute.ts`): startup JS 2.0 MB → 1.1 MB (desktop) and
  1.33 MB → 0.64 MB (phone). Entry screens stay eager; the rest preload when idle. The
  dev-only mock backend (`lib/mock.ts`, ~360 KB) is a dynamic import in `api.ts` — keep it off
  the static import graph.

---

## 16. Notes dock v2 (Compose) + Quick Settings tile + resume fix (v3.9.102) — do not regress

### Floating Notes dock is Jetpack Compose (`scripts/android-templates/NotesDock.kt`)

- **Split:** `ClipboardService.java` keeps everything that isn't pixels (relay socket,
  crypto, classifier, span builders, link-preview fetch, voice, note actions) and
  implements **`NotesDockHost`**. `NotesDock.kt` is the window + UI. Every host call is
  main-thread and cheap; slow work is a `dockRequest…` that answers later through
  `refreshPanelIfOpen()` → `NotesDock.invalidate()` (coalesced to one recompose per
  ~32 ms, so a 300-notice relay replay doesn't recompose 300 times).
- **Window model:** ONE full-screen `TYPE_APPLICATION_OVERLAY` window, **added on open
  and removed on close**. Never leave it attached-but-hidden — an invisible full-screen
  overlay that still takes touches freezes the phone. `ui.visible` is set BEFORE
  `addView` so the first frame starts the enter transition from hidden.
- **The view tree is SINGLE-USE (3.9.104, the "phone hangs" bug).**
  - Each open builds a fresh `DockRoot` + `ComposeView` + `OverlayOwner`
    (`ensureView`). The only reuse allowed is the tree the edge handle prewarmed on
    touch-down, before it was ever attached. Every close disposes the tree:
    `detach()` → `teardownView()`, and the strategy is `DisposeOnDetachedFromWindow`.
  - 3.9.102 instead kept one composition and re-added the same views on each open.
    Measured on the phone (Compose ui 1.9), that failed twice over:
    1. The default window recomposer cancels itself on its root's first detach
       (`onViewDetachedFromWindow` → `Recomposer.cancel()`, confirmed in the bytecode).
       A reopen therefore had no frames, no animation and no input.
    2. With a recomposer owned by the dock instead, the composition ran and the open
       animation reached 1.0, yet the re-added window still rendered **nothing**.
       Its render nodes held only 9 KB, and its accessibility tree was empty.
  - Either way, a transparent full-screen window sat on top of everything and the
    phone looked frozen (Back was the only way out). Two further lessons:
    - Short taps near the left edge start and cancel the system back gesture
      (`triggerBack=false`), so users couldn't escape.
    - The watchdog's frame proof passes in failure 2. Only single-use trees prevent it.
  - What survives across opens lives outside the composition: `DockUiState`, the
    composer `EditText` (draft and selection), the formatted-body LRU, and the
    service's reused `NoteUi` list. Rebuilding is cheap: warm open → first frame is
    about 62–147 ms on the Moto g57.
  - Never reuse a tree that has been attached. Never re-arm the watchdog for a
    `show()` on an already-open dock.
  - **Watchdog:** every real open must prove a frame (`LaunchedEffect(ui.visible)` →
    `withFrameNanos` → `onFrameDrawn`) within 1.5 s. Otherwise the window is torn down
    and rebuilt once; if that also fails, it stays closed.
  - Logcat `NotesDock: open → first frame N ms` is the open-latency probe.
  - `onExitFinished` posts its `detach()` because it runs inside one of the
    composition's own effects.
- **Render cost (3.9.104):**
  - The sheet has no elevation shadow. The render thread was redrawing a 28 dp shadow
    of a full-height sheet every frame.
  - Cards use plain colours instead of two `animate*AsState` each.
  - Text selection (`SelectableIf`) only on expanded notes, not a `SelectionContainer`
    per card.
  - The glow and border brushes are cached.
  - The list composes one frame after the chrome, so an open's first frame, which gates
    the slide-in, is cheaper.
  - Measured flinging through about 170 real notes at 120 Hz: jank 3.9–5.1 % →
    2.6–3.6 %, UI-thread p99 8–18 → 5–7 ms.
- **Main-thread budget (3.9.104):**
  - `dockNotes()` reuses each note's `NoteUi` while it is unchanged, and returns the
    *same list instance* when nothing changed. That lets `remember(notes)` and card
    skipping work on every coalesced refresh.
  - `searchKey`, `link` and `title` are computed once per note, over at most 32 KB.
  - Collapsed cards format only their visible slice (`collapsedSlice`).
  - Formatted bodies live in an LRU (`NotesDock.bodies`); the first screenful is
    formatted off-main on prewarm/open. So `dockBody` must stay thread-safe.
  - Nothing recomposes while the dock is closed.
  - Link previews and card art run on a bounded 3-thread, low-priority pool.
  - Thumbnails are dropped, never `recycle()`d: the dock may still be drawing one.
- **Insets:** API 30+ uses `fitInsetsTypes = 0` + `SOFT_INPUT_ADJUST_NOTHING`; Compose
  pads the sheet with `WindowInsets.safeDrawing` (bars + cutout + **IME**) so the keyboard
  shrinks the sheet smoothly. API < 30 falls back to `ADJUST_RESIZE`.
- **Back:** targetSdk 36 routes Back through `OnBackInvokedDispatcher` (predictive back),
  not `KEYCODE_BACK` — `registerBack` does both. Don't drop either.
- **No Popups inside the overlay.** The overflow menu and the tag picker are in-sheet
  (`AnimatedVisibility`), not `DropdownMenu`/`ModalBottomSheet` (those open their own
  windows off the overlay's token).
- **Activities open UNDER overlay windows**: share sheet, links, photo picker and "Open
  app" all `hidePanel()` first (`dockShare`, `dockOpenUrl`, `dockPickImage`,
  `dockOpenApp`). Feedback goes to the dock's snackbar while it's open (`toast()` routes).
- **Rows:** pure Compose `LazyColumn` (keys = note ids, `animateItem`). Bodies come from
  the SAME span builders as before (`dockBody` → `buildProse/buildCode/buildLog/
  buildCommand`) converted to `AnnotatedString`; links are `ClipboardService.UrlSpan` →
  `LinkAnnotation.Clickable` routed to `dockOpenUrl` (a Service context can't
  `startActivity` without NEW_TASK, which Compose's default UriHandler omits). The
  composer is an `EditText` inside `AndroidView` on purpose: it keeps Gboard image
  paste (`OnReceiveContentListener`), the floating Select/Copy/Paste toolbar in an
  overlay, and the mic's append path.
- **Toolchain:** Compose needs Kotlin 2. `patch-android.mjs` raises the root Kotlin
  plugin to `KOTLIN_VERSION` (2.1.0), adds the `compose-compiler-gradle-plugin`
  classpath + `org.jetbrains.kotlin.plugin.compose`, and pins `COMPOSE_BOM` 2025.08.00
  (Compose 1.9.0). The BOM must match the Compose runtime that **lifecycle 2.10 already
  forces** (1.9.x): pairing Kotlin 1.9 + an older BOM compiled into "couldn't find inline
  method `remember`". Change the two constants together.

### Quick Settings tile — the screenshot-free way in

- `NotesTileService` ("Notes" tile) → `NotesDockActivity` (invisible trampoline) →
  `ClipboardService` `ACTION_SHOW_DOCK`. The trampoline exists because launching an
  **Activity** is what collapses the shade (a Service PendingIntent opens the dock
  *under* it). It has `taskAffinity=""` + `excludeFromRecents` + `noHistory`, so
  finishing it returns you to the app you were in, not to GameTracker.
- The edge handle is a permanent overlay window, so it lands in every screenshot and
  screen recording. `PREF_EDGE_HANDLE` (default on) turns it off; **adding the tile
  flips it off** when the user hasn't chosen yet (`onTileAdded`), and the dock menu's
  "Edge handle" switch brings it back. The foreground notification now opens the dock
  too (content intent → trampoline), with an "Open app" action.
- Locked device: `unlockAndRun` — overlays can't draw over the keyguard.

### Resume from background / PiP no longer pauses the stream (`cloud.ts`, `Control.tsx`)

- Android reports the page **hidden a beat before** the PiP flag lands (enter) and drops
  the flag **a beat before** the page turns visible (exit). `syncPowerIdle` treated that
  window as "backgrounded": host encoder paused, decoder gated to the next IDR, Wi-Fi
  low-latency lock and the 120 Hz display mode released and re-taken — on every PiP
  transition (measured on the moto g57: `wifi lock released` / `display mode preference
  released` logged at the instant of *exiting* PiP).
- Now **going idle is debounced by `POWER_IDLE_GRACE_MS` (1.5 s); waking is immediate.**
  The decode gate uses the debounced `powerIdle`, not raw `document.hidden`, so frames
  that arrive during the handoff keep the reference chain alive. `Control.tsx`'s radio /
  display-mode lock uses the same grace for its release. A real background still stops
  the encoder ~1.5 s after leaving.

### Streaming changes from the September research (docs/STREAMING_RESEARCH_2026-09.md)

- **DIRECT video goes out in 4 KB data-channel messages** (`VIDEO_FRAGMENT_BYTES`, was 60 KB
  classic / 16 KB fast). Chromium lab, zero loss: p50 19.7 → 8.5 ms at 6 ms RTT, p90 40 → 15 ms.
  It does nothing under packet loss — see R5 in the research doc before touching transport.
- **Still screens refine instead of re-blurring.**
  1. The periodic safety net (Tune `wcKeyMs`, now **30 s**) asks Rust for an **intra-refresh
     wave** (`remote_request_refresh` → `NATIVE_FORCE_IR` → `encode_ex(.., force_ir, ..)`),
     not an IDR.
  2. The zero-copy loop runs a **refinement burst** at frame cadence after an IDR, an IR wave,
     or the screen settling, instead of the 700 ms keep-alive. It stops at any of:
     - average QP ≤ 18;
     - three tiny frames in a row once QP ≤ 26 (tiny frames right after an IDR are the VBV
       draining — measured, QP stays at 50 for ~15 frames);
     - 120 frames.
  3. **P-frame min QP 12** (`MIN_QP_P`): a converged still costs ~64 B per keep-alive instead
     of kilobytes.

  Measured on a worst-case 1080p still at 6 Mb/s (`still_screen_refinement`): IDR 17.5 dB →
  refined 36.8 dB by frame 71; an IR wave dips to ~32 dB and recovers. Before this, every 10 s
  produced a fresh ~17–25 dB IDR that never sharpened.

  Do not reintroduce periodic IDRs on the native path, and do not stop the burst on small
  frames alone.
- **Intra refresh is enabled at session init**: `intraRefreshPeriod` 100 000 (≈ never
  automatic), `intraRefreshCnt` 30. A wave is P-slices with intra MBs. It strict-decodes
  cleanly (ffmpeg `-err_detect explode`) and needs no decoder support.
- Every September research item is now implemented: 3.9.103 shipped R3, R6, the decoder cap
  and R7's overshoot half (below); 3.9.105 shipped R5, R4, R7's delay gradient, R8 and the R9
  A/B (§17).

### 3.9.103 — Constrained High, decoder cap, loss ceiling, overshoot correction

All four are negotiated or measured per session; nothing changes for an older guest or host.

- **Constrained High + CABAC (R3).** The guest's DIRECT opt-in now carries
  `{type:"vmode", mode:"wc", high, maxKbps}`:
  - `high` = the decoder lists High: `WcDecoderBridge.probeSupportsHigh()` (MediaCodec
    `profileLevels`) on the APK, `VideoDecoder.isConfigSupported("avc1.640C2A")` on web/Quest;
    gated by Tune "H.264 High profile" (default on).
  - Host → `remote_set_h264_high` → `CAP_H264_HIGH` → `EncoderTuning.high` → a new NVENC
    session (one IDR) with the High GUID, CABAC and adaptive 8×8.
  - `sps.rs` marks profile 100 as **Constrained High**: `constraint_set5` always,
    `constraint_set4` only when `frame_mbs_only`. That keeps the "no reordering" promise the
    Baseline choice existed for; poc_type 2, reorder 0 and DPB 1 are unchanged.
  - **The host announces the codec it reads from each keyframe's SPS**
    (`h264CodecFromAnnexB`; Baseline keeps the historical `avc1.42C028`). A profile switch
    arrives at the same size, so the announce compares the codec too, and the guest
    rebuilds its decoder before the IDR.
  - Fallback: a High stream that never decodes (2 WebCodecs errors with 0 frames out,
    MediaCodec producing nothing, or a decoder-shaped `wcFallback`) sets `wcHighFailed` for
    the app run and sends `{type:"vprofile", high:false}`. The Tune toggle sends
    `vprofile` live.
  - Measured with `high_vs_baseline` (720p, P2, ffmpeg PSNR, both strict-decode): +1.22 dB
    with 3.5 % fewer bytes at 6 Mb/s, +0.19 dB at a starved 2.5 Mb/s. Encode time unchanged.
- **Decoder bitrate cap.** `WcDecoderBridge.probeMaxBitrateKbps()` (the picked decoder's
  `getBitrateRange().getUpper()`; the Moto g57's `.low_latency` AVC decoder says 30 Mb/s)
  rides the opt-in as `maxKbps`. `targetKbps()` stays 10 % under it. APK only.
- **Loss-aware SCTP ceiling (R6, `src/lib/lossCeiling.ts`).**
  - The guest measures raw path loss from STUDIO `audio2` primary sequences before RED
    repair (`SeqLossWindow`, 5 s window, unordered-safe, u32-wrap-safe). It sends
    `loss`, `lossN` and `rttMs` (best clock-ping RTT) in every `vstat`, or `loss: -1` when
    there's no STUDIO audio.
  - The host smooths the loss and, with ≥ 2 lost packets in the window, caps the target at
    `0.6 · 0.85·MSS·8/(RTT·√p)`. The cap is never below the Tune floor and goes stale with the
    reports.
  - HUD: `Path loss`, `SCTP cap`, `Dec cap`.
- **NVENC overshoot correction (R7, `src/lib/overshoot.ts`).**
  - `rate_overshoot_busy` measured on busy content: 2 → 3.57 Mb/s and 3 → 3.92 Mb/s, but
    6 → 5.32 and 12 → 11.49.
  - `OvershootEstimator` samples output ÷ command in 1 s windows where the encoder is binding
    (≥ 90 % of the command, no keyframe, not paused). Every NVENC command is divided by the
    factor, clamped to 1…1.8; the factor relaxes toward 1 on light content.
  - It never goes below 1, so it only acts in the starved range, where overshoot builds a
    queue. HUD: `Overshoot`.

---

## 17. 3.9.105 — RTP carrier, RFI, delay gradient, HEVC, SurfaceView A/B, Tune sheet (do not regress)

Every item is negotiated per session and falls back to 3.9.104 behaviour for an older peer.

### RTP "append carrier" (R5) — `src/lib/carrier.ts`, `carrier.worker.ts`
- **Why:** SCTP turns any packet loss into hundreds of ms of stall (per-association,
  loss-based congestion control; research R5 table). The browser's RTP stack recovers loss
  with NACK/RTX and paces with GCC.
- **How:** the host adds a send-only VP8 transceiver fed by a 64×64 grey
  `MediaStreamTrackGenerator`. An `RTCRtpScriptTransform` worker appends queued DIRECT
  access units to each tiny VP8 frame as records `[len u32][flags u8][seq u32][tsMs f64]`
  plus a 16-byte trailer ending in `"GTAU"`. The guest's receive transform cuts the records off
  **before the jitter buffer** and restores the VP8 frame, so libwebrtc never sees garbage.
- Negotiated by renegotiation after DIRECT opt-in (`vmode … carrier: true` → host sends
  `{event:"carrier", mid}` then an offer), so an old guest never mistakes the carrier for the
  screen. The guest classifies tracks by mid.
- **Both transports share `wcSeq`**; the guest merges them with `SeqOrderer` (holds a gap up
  to 250 ms, then declares a loss → await key + `vkf`).
- **Policy (Tune "Video transport", default Auto):** SCTP while clean (≈5–10 ms faster), RTP as
  soon as the R6 loss ceiling engages or RTCP reports > 5 % loss; back to SCTP after 20 s clean.
  On RTP the target follows GCC: `availableOutgoingBitrate × 0.9 − 300 kb/s`, and the SCTP loss
  ceiling doesn't apply. `boostCarrierSdp` sets `x-google-start/min/max-bitrate` on the
  carrier — without them GCC starts at 300 kb/s and the spike measured 1.3 s latency.
- **Spike on the Moto g57 (WebView 151):** receive transforms work; 340/341 frames intact at
  57 fps, p50 16 ms / p90 24 ms. Config JSON rides the carrier too (`REC_CONFIG`) while on RTP.
- Immersive VR is excluded (`carrierCapable()`); the carrier needs a Worker.

### Reference-frame invalidation (R4)
- Guest opt-in `rfi` on `vmode` / `vprofile`: Tune "Drop recovery" (Auto/On/Off). **Auto =
  Codec2 Qualcomm decoders only** (`c2.qti.`, like Moonlight; the old low-end Snapdragons
  that Moonlight excludes are on OMX). Host → `remote_set_rfi` → `CAP_RFI` →
  `EncoderTuning.rfi` → new session.
- **The DPB is 4 only for opted-in guests** (`sps::DPB_RFI`; `DPB_LOW_LATENCY` = 1 otherwise).
  NVENC `maxNumRefFrames` and the SPS rewrite (refs, `max_dec_frame_buffering`) always agree,
  and the rewrite sets `gaps_in_frame_num_value_allowed_flag` so the frame_num jump over the
  dropped frames is a legal gap, not an error. Reorder stays 0.
- **GN flags byte:** bit0 key, bit1 "clean" (first frame after an invalidation), bits 2..7 a
  6-bit frame id (`native.rs frame_flags`). `RfiState` keeps 32 frames of (id, unique ts,
  valid). `plan()` refuses — and the caller sends an IDR — when the id is unknown, nothing
  valid precedes it, or the frame to predict from is ≥ 4 frames back (the guest's gap frames
  take sliding-window slots just like NVENC's real ones).
- **Host flow:** a P-frame dropped at the 4× ceiling → `remote_request_rfi(id)` →
  `NATIVE_RFI` → `take_rfi` before the next encode (all three encode sites; a pending RFI also
  wakes a still screen's Timeout branch). The page drops in-flight frames until the clean
  one (`rfiGateAt`), then sends it; an IDR answers it too; after 1.5 s it falls back to the
  hard gate + IDR. HUD: `RFI healed/asked · N IDR`.
- **Measured** (`rfi_recovers_dropped_frames_without_an_idr`, ffmpeg decode + PSNR vs source):
  after 1-, 2- and 3-frame drops the stream stays at 27–35 dB; the same drops without
  invalidation collapse to 8–11 dB and never recover; the 4-frame drop falls back to an IDR
  (18.7 dB — the blur RFI avoids).
- HEVC sessions keep the 1-frame DPB (`Params::refs`); RFI is H.264 only.

### Delay-gradient ABR (R7, second half) — `src/lib/trendline.ts`
- A port of libwebrtc's TrendlineEstimator + adaptive-threshold overuse detector, fed per
  data-channel frame with (host timestamp, guest arrival of the 20-byte GV header). The header
  is its own SCTP message, so its arrival measures the queue *in front of* the frame; the
  clock offset cancels in the deltas. Reported in `vstat` as `bw`/`trend`/`thr`.
- **The host acts on overuse only with a real standing queue (> 30 ms, `ABR_GRAD_QUEUE_MS`).**
  Without SCTP pacing, one big frame's burst reads as overuse; the floor removes that (0 false
  cuts in 120 s of simulated clean link with 6× frames) while a capacity drop to 0.8× is caught
  in 500 ms vs 1000 ms, 0.6× in 250 vs 500 ms. `underuse` holds the rate while the queue drains.
- Tune "Early congestion detection" (default on, needs Smart bitrate). HUD `Gradient`.

### HEVC low-bandwidth mode (R8)
- NVENC HEVC Main bindings are probe-verified: `scripts/nvenc-abi-probe.c` now prints the HEVC
  config/pic-param layouts, bitfield positions and GUIDs (header: FFmpeg nv-codec-headers
  n12.0.16.1 = API 12.0; all 63 `ffi.rs` asserts match). Same config shape as H.264 (no B,
  infinite GOP, IR waves, slices, repeated VPS/SPS/PPS, colour labelled); no SPS rewrite —
  HEVC says "no reordering" in the SPS proper.
- Measured (`hevc_vs_h264`, 720p60 dense content, ffmpeg strict decode): +1.2 dB at 2.5 Mb/s,
  +2.5 dB at 6 Mb/s; encode 1.75 vs 1.37 ms.
- Guest capability: `probeHevc()` (hardware decoder listing HEVC Main) on the APK,
  `isConfigSupported("hev1.1.6.L123.90", prefer-hardware)` on web/Quest → `hevc` on
  `vmode`/`vprofile`. The host announces the codec parsed from the SPS
  (`hevcCodecFromAnnexB`, e.g. `hev1.1.6.L120.90`); the guest rebuilds its decoder;
  MediaCodec gets `video/hevc` + VPS/SPS/PPS as CSD (`setCodec` before `init`).
- **Policy (Tune "Codec", default Auto):** HEVC once the rate the encoder is held to stays
  < 8 Mb/s for 5 s; back to H.264 > 12 Mb/s for 10 s; ≥ 20 s between switches (each is a new
  session + IDR). A stream that won't decode withdraws the capability (`wcDropHevc`).

### Lighter picture-in-picture stream
`tune.pipLite` (default on): while `pipView`, the quality message caps width 960, 30 fps and a
manual bitrate at 4 Mb/s (`PIP_MAX_*`, `streamTune.ts`). Full stream on exit.

### SurfaceView A/B (R9) — experimental, default TextureView
- Tune "Video layer" (APK, needs MediaCodec). `setViewKind` before `init`; a change stops the
  codec, drops the old view, and init builds the other kind. `videoView()` is the one
  accessor every lifecycle rule uses (visibility, bounds, watchdog, reseat, compositing).
- SurfaceView specifics: the holder owns the Surface (never release it), `setFixedSize` to the
  codec size, the view is laid out as the contain-fit box (`layoutHole`; no `setTransform`),
  and `surfaceDestroyed` waits ≤ 500 ms for the codec to stop — the one UI-thread wait.
- It brings back the translucent window that caused the Android 16 WebView burn-in; that's
  why it's opt-in. Compare on each device.

### Tune sheet — `src/companion/screens/TuneSheet.tsx`
- Replaces the inline HUD panel: a full-height sheet (portal), six tabs by function (Picture,
  Bitrate, PC encoder, Connection, Phone, Sound), one scroll area, 44 px targets, sliders with
  28 px thumbs + −/+ steppers (`.tune-range`, `touch-action: pan-y`), per-tab and full reset.
- **Knobs are data** (`TUNE_GROUPS`): kind, keys, hint, scope and a **gate**. Hard gates lock the
  control and offer the one change that fixes it ("Turn on Smart bitrate"); soft gates mark
  fallback-path knobs "not in use right now" but keep them adjustable.
- **A new Tune field must be added to `TUNE_GROUPS` and to the coverage list in
  `TuneSheet.test.tsx`** — the test fails otherwise, and so does "nothing locked by default".

### Process notes
- Scripted file edits write to `<file>.tmp` and rename. An interrupted in-place write left
  `WcDecoderBridge.java` at 0 bytes once (restored from git + replayed patches).
- The companion embeds `dist/` at compile time and has **no** `beforeBuildCommand`: run
  `npm run build` before any local APK build, or it ships stale JS.

---

## 18. Whole-app efficiency audit (September 2026) — do not regress

### Nothing renders behind the tray
- **Why the browser doesn't do it for us:** wry's window `Hide` hides the native window but
  never calls `SetIsVisible(false)` on the WebView2 controller, so the page stays
  `document.visibilityState === "visible"` and Chromium throttles nothing. Measured behind the
  tray before this pass: renderer ~20% and GPU process ~26% of a core. Don't "fix" this by
  hiding the controller: remote hosting, Notes sync and music run in this webview and would get
  hidden-page timer throttling.
- `src/lib/useVisible.ts` (`notifyVisibility`) owns three brakes, all keyed off `isUiVisible()`:
  1. CSS animations: the `html[data-ui-visible="false"]` rule in `index.css`.
  2. Web Animations (Motion's accelerated loops): paused, re-swept every 5 s for ones mounted
     since, and on show exactly the ones we paused are resumed (never ones Motion cancelled
     or the app paused itself).
  3. `requestAnimationFrame`: **`public/frame-gate.js`**, a classic script loaded by
     `index.html` *before* the module entry. Motion's frameloop captures
     `requestAnimationFrame` when its module is evaluated, and ES imports all run before
     `main.tsx`'s body, so wrapping rAF from a module would silently miss Motion. The gate
     holds callbacks (negative ids) while hidden and replays them in one frame on show.
     `frameGate.motion.test.tsx` loads the shipping script and real Motion and checks both
     directions; a negative control without the gate fails it.
- **Don't make `useMotionEnabled` visibility-aware.** Every loop is written
  `animate={on ? keyframes : undefined}`; when it flips back on with the same keyframes Motion
  sees no change and the loop stays frozen. Hold frames instead (above). Where a loop
  must toggle with the motion pref, remount it (``key={`${i}-${on}`}``) or render it conditionally.
- UI polls follow `useDocumentVisible()`: the Apps page's 1 s clock and the Remote page's poll
  (which spawns `adb devices`; remote-only installs sit on that page permanently). The Remote
  poll probes adb/gamepad on every third 2 s tick.
- Measured with headless Edge over CDP against the production bundle: 124 native rAF/s on the
  visible dashboard → 0 while hidden → 123 after show, orbs frozen then moving again.

### Images
- Steam screenshots are stored as the `.1920x1080.jpg` original (~0.8 MB, ~8 MB decoded).
  Tiles use `screenshotThumb()` (`src/lib/imageSizes.ts`) → Steam's own `.600x338.jpg`
  (~100 KB) with `thumbFallback` as `onError` (back to the original, once). Applied to
  `ImageMarquee`, `VerticalCoverMarquee`, `MarqueeFX` photo tracks and the `ScreenshotGallery`
  grid. The lightbox, hero slides and the full-panel Ken Burns backdrop keep the original.

### Database
- **Migration 28** rebuilds `app_samples` as `WITHOUT ROWID`. The rowid layout stored every
  sample twice (table + the TEXT `(ts, game_id)` key's autoindex: 107 MB of a 244 MB file, plus a
  redundant `idx_app_samples_ts`). After: 59 MB, one b-tree write per sample, history reads
  ~20% faster, same key serves the range read and the prune. One-time cost measured on the real
  DB: ~1.2 s rebuild + ~1.1 s VACUUM (file 244 → 141 MB). The VACUUM is best-effort. Latest DB
  `user_version` is **28**. `ensure_app_table` creates the new layout for fresh installs; never
  add a separate `ts` index back.

### Rust hygiene
- Clippy's perf lints (`redundant_clone`, `manual_contains`, `useless_vec`, plus
  `unused_mut`/`unused_unsafe`) are clean on the lib. They were cold paths, so this is tidiness,
  not speed.

---

## 19. Voice: Claude Code narrated to the phone (3.9.108–109) — do not regress

Every Claude Code session on the PC (CLI and the desktop Code tab), read aloud on the Android
app in the background. No AI API is called anywhere; the voice is local.

**Pipeline (PC, `src-tauri/src/voice/`).**
- `transcript.rs` tails `~/.claude/projects/**/*.jsonl` (subagents at depth 3). Files that exist
  when watching starts are read from their END (history is never replayed); a file created after
  that is read from its start. Poll 120 ms; rescan for new files every 2 s. Thinking blocks are
  mostly stored empty (signed placeholder): only non-empty ones are spoken.
- `speak.rs` turns Markdown/paths/URLs/versions into speech (`3.9.107` → "3 point 9 point 107",
  `src/a/b.ts:42` → "b.ts line 42", code blocks → "Code block, N lines"), actions into one sentence
  (Bash's own `description`, "Reading lib.rs", …). **Command (Bash/PowerShell) output is never read**
  (user's call, 3.9.110) — a failed command is one line, "The command failed."; other tools' results
  are capped by `voice_output_max_chars`.
- `plan.rs` is the log: order = arrival (×4 so a summary slots in front of a run); **just-in-time
  synthesis** only 40 s ahead of the phone's playhead, nothing until a phone reports; **condensing**
  over a 90 s backlog merges runs of old actions/outputs into "Skipping ahead: ran 4 commands…";
  replies, thinking and questions are never condensed; the first unplayed item and the newest 4
  are untouched. First part ≤ 80 chars so a line starts fast; later parts ≤ 320.
- `engine.rs`: Kokoro via the **sherpa-onnx C API**, in a **worker process** = this exe with
  `--tts-worker` (dispatched first thing in `run()`, before Tauri/single-instance). Struct layouts
  mirror sherpa-onnx **v1.13.8**'s `c-api.h` and are size-asserted; `install.rs` pins that version
  and the model by SHA-256 — bump them together or not at all. Worker priority is below normal; it
  is pre-warmed when Voice starts and when a phone connects, and exits after 30 idle minutes.
  Load `onnxruntime.dll` by full path with `LOAD_WITH_ALTERED_SEARCH_PATH` (System32 has an older
  one). MP3 32 kb/s mono (`mp3lame-encoder`, builds with `cc`, no cmake).
- `relay.rs`: AES-256-GCM, key = HKDF-SHA256(permanent key, salt **"gt-voice-v1"**), space id =
  Notes' `clipId`. The test vector in `testdata/hkdf_abc.txt` came from Python's hmac; the phone's
  `VoiceService.deriveKey` must match it. **Audio rides the WebSocket** and the relay forwards it
  to live phones in the same message (no upload/download round trip); it's also stored for
  catch-up over `GET /voice/blob/<space>/<item>_<part>`.
- Measured (24 threads, a game benchmark running in another session): warm synthesis ~0.9 s for
  ~4 s of speech, MP3 encode 34 ms; first line incl. model load 2.2 s end to end.
- `examples/voice_probe.rs` + a Node phone stand-in ran the whole thing end to end against a local
  relay with a throwaway key: all lines decrypted, all audio valid MP3, condensing fired.

**Relay (`signaling/src/voice.rs`).** `/voice/ws?clip=&role=pc|phone`, `WITHOUT ROWID` items with
rev cursor; phones get the newest 1500 on `hello since=0`; `head` (the phone's playhead) is stored
and forwarded to the PC; `want` asks the PC to voice an old line; 30-day retention, hourly prune.
Server edits need the running `gametracker-signal.exe` rebuilt and restarted (it runs elevated).

**Phone (`scripts/android-templates/VoiceService.java`, `VoiceBridge.java`,
`companion/src-tauri/src/voice.rs`, `src/companion/screens/Voice.tsx`).** A `specialUse` FGS (a
mediaPlayback FGS can't be restarted from BOOT_COMPLETED on Android 15) with one OkHttp socket,
framework `MediaPlayer` + `MediaSession`, no new libraries. Plays in order; audio focus
`GAIN_TRANSIENT_MAY_DUCK` only while speaking, released 1.2 s after the queue drains (your music
ducks and comes back); the session is inactive when idle so headset buttons return to the music
app. A line whose audio never comes is skipped once a later one is ready (15 s). First start
listens from "now". The Voice screen polls `voice_snapshot(ver)` every 700 ms while visible; an
unchanged state is answered with `{"ver":n}` alone.

**Three-path home (APK only).** `CompanionApp` → `HomeShell`: Voice / Remote desktop / Notes,
remembers the last. Leaving Remote closes its session. Browser + Quest keep the old shell.

**Notes dock text selection (same release).** The overlay's root answers
`startActionModeForChild` with `OverlayTextActionMode` (a toolbar drawn inside the same window)
because a bare WindowManager view otherwise returns null → no Select/Copy/Paste and no selection.
Don't replace it with a popup window over the overlay.

---

## 20. Crash resilience: remote desktop in its own process (3.9.111) — do not regress

**What was crashing.** Event log: `gametracker.exe` faulting in itself with `0xc0000409`,
exception data 7 (`FAST_FAIL_FATAL_APP_EXIT`) — the release profile had `panic = "abort"`, so
a panic on ANY background thread killed the app and every remote session with it.

- **`panic = "unwind"`** in the release profile. Do not switch it back.
- **`crash.log`** (data folder): every panic from either process, with role, version, thread
  and `file:line` (`hostproc::install_panic_log`) — release builds are stripped, so this is the
  only trace. Check it first when the app "just died".
- **Commands are guarded** (`guarded(app_commands!())` in `lib.rs`): sync commands run on the
  main thread inside WebView2 callbacks, where an unwinding panic would still abort; a panicking
  command is dropped instead.
- **Tracker and system monitor restart after a panic** (`hostproc::spawn_supervised`, backoff
  2 s → 60 s, reset after 2 healthy minutes).
- **A WebView whose renderer crashed or hung is reloaded** (`reload_on_renderer_crash`,
  WebView2 `ProcessFailed`, `webview2-com` 0.38 = wry's version) — the black-window symptom.

**Remote desktop runs in a second process** (`hostproc.rs`): the same exe with `--remote-host`,
dispatched at the top of `run()` into `run_remote_host` (no tray, tracker, updater or
single-instance). It owns the WebRTC host (`/remote-host` route → `RemoteHostApp` →
`RemoteHostManager` + `RemoteApprovalModal`), capture, input and the LAN server. Rules:
- **Its WebView has its own user-data folder** (`EBWebView-remote`) → its own browser process,
  so a GPU/renderer crash in the main window can't reach it.
- **The window is created visible, parked at (-32000,-32000) and then hidden.** Building it
  with `visible(false)` makes wry call `SetIsVisible(false)` on the controller → document hidden
  → Chromium throttles the host's timers. It's only shown (centred, on top) for the approval prompt.
- **Mutual supervision via named mutexes** (`Local\GameTrackerMain-v1`,
  `Local\GameTrackerRemoteHost-v1`): the main app respawns a missing host (5 s, doubling per
  quick death up to 120 s); the host relaunches a missing main app after 8 s unless
  `quit.flag` (tray Quit — the host exits too) or a fresh `updating.flag` (< 5 min) exists. The
  main app deletes both flags at startup. Breakaway from Task Scheduler's job is denied; the
  fallback plain spawn works.
- **Config flows through the DB.** The Remote page (main app) writes settings; the host re-reads
  `remote_enabled`, `remote_cloud_enabled`, `remote_code`, `remote_secret_code`, `remote_pin`
  every 2 s (`sync_remote_from_db`) and starts/stops the LAN server itself. The main app never
  starts the LAN server.
- **Status flows through `remote-host.json`**: the host window publishes connected phones,
  stream stats and (every 5 s) the stream log via `remote_host_publish`; the main app reads it
  with `remote_host_info` (fresh < 10 s and host mutex held) for the Remote page.
- `hostproc.log` traces every spawn/restart and host startup stage.
- **A live mutex is not a live host (3.9.123).** A host whose WebView2 never created its
  renderer sat in `build()` for 90 min holding the mutex: the Remote page showed "Starting…",
  phones stuck on "PC online", and nothing restarted it. The page's 1 s `remote_host_publish`
  is now the heartbeat: the host exits (code 76) after 60 s with no first heartbeat or 45 s
  of silence (`watch_host_page`), and the main app's supervisor ends a host whose
  `remote-host.json` has been stale for 120 s (`end_stuck_host`: pid from `remote-host.pid`,
  else the "Tracker Remote" window; only a process running this same exe). Silence is
  counted in loop ticks, not wall time, so sleep/resume never reads as a hang.
- Verified on this PC by killing processes (elevated script): main killed → host stayed up and
  kept publishing, relaunched main in ~18 s; host killed → respawned in ~3 s.

---

## 21. Desktop presence overlay + viewing-area lens — do not regress

**The overlay** (`src-tauri/src/remote/overlay/`, remote-host process only) draws the
"Controlled remotely by …" aurora on the PC: one click-through, `WDA_EXCLUDEFROMCAPTURE`
window per display, one pixel shader (`aurora.hlsl`) plus a Direct2D label (`windows.rs`).
The shader only rasterises scissored bands (screen edges, cursor, ripples, lens edges); the
rest of the window is a plain clear. Appearance is one JSON schema shared by phone and PC
(`src/shared/desktopAppearance.json`), edited on the phone (Desktop appearance).

**Viewing-area lens (`viewport-v1`).** While the phone is zoomed in, the PC traces what it shows:
- Phone: `reportRemoteViewport` (Control.tsx) sends `viewRect` = viewport ∩ frame, above the
  keyboard, in physical desktop pixels (`visibleDesktopRect`). `ClientPresence` rate-limits
  rect-only changes to ~15 Hz (`VIEW_RECT_INTERVAL_MS`); display changes still go at once.
  PiP and immersive send `null`.
- Host: `presence.rs` clips it to the capture source, keeps it only while Control is on screen,
  and puts a `LensTarget` on each display where it covers < 88 % (`LENS_MAX_COVERAGE`; near
  fit it would just retrace the border). All-screens views spanning a seam draw on both.
- Renderer: `effects::Lens` glides 90 ms between reports, glows on movement (decays ~0.8 s)
  and settles to `lens.resting`; `step` returns false once settled, so a still lens costs no
  frames. 60 fps only while a lens moves and the 30 fps budget is comfortable. Reduced motion
  snaps with no glow. The halo/ribbon fall **outward only** (`outside` factor): anything that
  lights the inside gets cut off at the scissor band and shows as a visible box.
- Label: with exactly one lens the compact label glides onto its top edge (`label_rest`),
  tucking inside when there's no room above; several viewers keep it at the top.
- `examples/remote_lens_probe.rs` renders the real shader + label to PNGs and a glide video:
  `cargo run --example remote_lens_probe -- <out> [backdrop.png] [--video]`.

---

## 22. Floating Notes: the orb and panel in their own process (3.9.125) — do not regress

The old overlay ran in the main app and froze with it: `EmptyClipboard` on the UI thread waits
for whichever app owns the clipboard, up to 5 s, and every synchronous command shared that thread.
Full story and measurements: `docs/NOTES_OVERLAY_PLAN.md`. The classic overlay
(`ClipboardOverlay.tsx`) stays for one release as the fallback.

**Processes.** `gametracker.exe --notes-shell` (`notes/shell.rs`), started and restarted by the main
app (`hostproc::supervise_shell`). Mutex `Local\GameTrackerNotes-v1`, stop event
`Local\GameTrackerNotesQuit-v1`; it also leaves on `quit.flag` or a fresh `updating.flag`. Three
quick deaths and the classic overlay takes over for that run (`hostproc::shell_failed`). The main app
still owns the clipboard watcher and relay sync. The shell reads and writes the database directly,
so neither needs the other: `notes/bus.rs` (two named events) only makes changes show up sooner.
Sync status reaches the shell through `notes-status.json`, written every 2 s by `ClipSyncEngine`.

**Threads in the shell.**
- `notes-orb` (`notes/orb/`) must never wait for anything: no database, no WebView, no blocking
  call into the Tauri thread. Touching the panel's window from here uses `SWP_ASYNCWINDOWPOS`.
- The Tauri UI thread hosts only the panel, and every panel command is async.
- `notes-control` turns what the orb reports (`FromOrb`) into panel and database work.
- `notes-feed` wakes on a change or every 2 s, and tells the orb about new notes, sync and settings.

**Three windows, on purpose.** `hit` is exactly the orb's shape, draws nothing and takes the mouse.
`glass` draws the orb and its glow and is click-through, so the glow never eats a click, and it never
resizes, so the orb can't jump. `stage` is click-through, hidden at rest, and sits under `glass`: it
holds the ripple, the peek card and the morph shape, so the shape comes out from behind the orb.

**Composition (`orb/scene.rs`).** Windows.UI.Composition, so animations run in the compositor and
survive a frozen thread. Keep these true:
- Nothing animates at rest: the rim turns only while hovered, and pulses have an iteration count.
  Measured 0.0 ms of CPU over 6 s at rest. Don't add an idle animation.
- Springs are sampled into keyframes as `Lerp(this.StartingValue, target, k)`, so an animation that
  interrupts another picks up mid-flight. `FinalValue` on natural-motion animations needs
  `IReference<Vector>`, which is awkward from Rust.
- A surface painted once with Direct2D lives on one GPU device. `watch()` rebuilds the scene if
  that device is lost.
- Tuck slides the visual out of its own window, and `clip_to_work` stops it reaching the next monitor.

**The morph.** Click, the shape grows on the stage, and at 80 % of the spring (`REVEAL_AT`) the real
panel comes out from under it and the shape fades over it. Waiting for the last pixel of the spring
is what made an open feel slow. Focus comes after the fade, because activating a topmost window lifts
it over the stage. Rows only settle on open, they never fade in. Windows' own open animation is off
(`DWMWA_TRANSITIONS_FORCEDISABLED`), or it fights the shape.

**The cloak: why the panel never flashes white.** The panel window is cloaked (`DWMWA_CLOAK`) whenever
it isn't open. Windows still composes a cloaked window, so the page can draw behind it. An open runs
in this order, and the order is the fix:

1. The orb shows the window under the stage, still cloaked (`wake_panel`, on `PanelReady`).
2. `FromOrb::Wake(id)`: the control thread wakes the WebView and sends `notes://wake`.
3. The page syncs and answers `notes_panel_painted(id)` two frames later. The id stops a frame from
   a cancelled open uncloaking this one.
4. When the shape has reached `REVEAL_AT` and the page has drawn, `FromOrb::Reveal` takes the cloak
   off, `PanelShown` comes back, and the shape fades.

Waking the WebView while its window was hidden put a blank white sheet on screen for 120 to 290 ms,
even though `IsWindowVisible` said false and nothing had shown the window. Filmed on the old build,
25 of 32 opens showed it, and 0 of 32 after this. Why Windows draws it isn't known; skipping the wake
stops it, and so does the cloak. Chromium hides its own first-frame flash with a cloak too. Keep these
true:
- Never call `webview.show()` before the window is up behind its cloak.
- The cloak belongs to the control thread: `window.hwnd()` waits for the UI thread and DWM calls can
  block, and the orb must not wait for either.
- Don't reveal on a timer to keep opens fast. `PAINT_WAIT_MS` is a safety net for a page in real
  trouble, and it logs when it fires. A healthy first frame takes 20 to 45 ms.
- `scripts/notes-white-probe.py` films opens and closes and fails on a white frame. Run it after any
  change to how the panel opens: logs, window state and the DOM all looked fine during this bug.

**The panel (`notes/panel.rs`, `src/notes/`).** Entry `notes.html`, about 52 KB of its own code.
- Real acrylic: `chrome()` strips the caption styles first, or Windows paints buttons into the frame.
  Nothing on the page may use `backdrop-filter`: inside a transparent WebView it blurs only the page.
  Windows swaps acrylic for flat grey while unfocused; the tint on `.np` is what keeps that looking
  chosen.
- Normal WebView2 hosting, on purpose. `COREWEBVIEW2_FORCED_HOSTING_MODE=...WINDOW_TO_VISUAL` looks
  attractive (no cross-process child windows) but draws through a top-level window in the browser
  process that stays visible while the panel is hidden.
- The window is bigger than what you see: Windows keeps invisible resize borders round the client
  area. The orb works in client rects (`visible_rect`, `frame_of`), or the panel lands 18 px off the
  shape it's meant to replace.
- Own WebView2 folder `EBWebView-notes`. Built on first hover, released after 15 idle minutes.
  A dead renderer reloads; a dead browser process rebuilds (`hostproc::on_browser_exit`). A page that
  never reports in within 12 s ends the process, and the supervisor starts a fresh one, because only
  that clears a wedged WebView2.
- Virtual list, CSS motion only. No `motion` import in `src/notes` or `Composer`: it would be most of
  the start-up weight. `reflow()` turns on the row transition for a moment; leaving it on makes rows
  swim while scrolling, as they get measured.
- The window API list in `src-tauri/capabilities/notes.json` is checked by `capabilities.test.ts`.
- Drafts and sizes live in the database: the panel's WebView has its own localStorage. The first
  run copies the old ones across (`moveOverlayState`).

**Testing beside the installed app.**

```bash
GT_NOTES_TEST_DATA=<scratch folder> cargo run --example notes_shell -- --notes-shell
```

- The example refuses to start without that variable. Never run a new build against the real data
  folder: it migrates the database, and the installed app is on an older schema.
- In debug builds that variable gives the shell its own mutex, so it runs beside the installed one.
  It also makes Copy a no-op, because the installed app's watcher would capture anything a test wrote
  to the real clipboard. The real path is tested in a private window station:
  `cargo test --lib window_station -- --ignored`.
- `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333` gives you the page over the
  DevTools protocol. It replaces wry's own browser arguments, so don't trust window-level findings
  made with it set.
- A white sheet on screen is a real bug until proven otherwise. It was seen in testing before 3.9.125
  shipped, blamed on the test script, and reached the user.
- A window behind the panel in a test has to stack under it. Above it, a white sheet in the panel's
  layer can't be seen, and a broken build passes.
- `--notes-supervise-test` runs the supervisor alone, so killing the shell shows a real restart.
- Debug builds load the page from Vite. Add `--features tauri/custom-protocol` to test the real
  bundle and its Content Security Policy.

---

## 23. Always-on cost and responsiveness pass (3.9.127) — do not regress

Measured on the real 215 MB database (677k `app_samples`, 154k `system_samples`, 63k
`foreground_spans`). `src-tauri/src/perf_real_db.rs` times every read path the pages wait on, on
a cold SQLite page cache like the live tracker leaves it:
`set GT_PERF_DB=<copy of gametracker.db>` then
`cargo test --release --lib perf_real_db -- --ignored --nocapture` (it copies the file first).

### What the 2 s read burst was
`sessions` rows carry their focus/activity JSON inline (~8 KB each), so any query that walked the
table read about one page per row. Every tracker tick ran `today_totals_kind` twice (1,088 pages,
4.3 MB) and the jukebox `accrue_open_for_source` scanned `media_plays` (596 pages): ~1,690 page
reads per 2 s, which is the 1,350 ops / 5.5 MB per 2 s Windows showed for gametracker.exe.
- **Migration 30** adds covering/partial indexes (`idx_sessions_totals`, `idx_sessions_seen`,
  `idx_sessions_open`, `idx_games_kind_id`, `idx_media_open`, `idx_media_seen`, `idx_fg_open`,
  `idx_fg_seen`): ~95 page reads per tick. `db::tests::migration_30_indexes_the_hot_paths` checks
  the plans; if you add a per-tick or startup query, add it there.
- `record_focus_tick` read the whole focus JSON of every open session every tick; the tracker
  now remembers the last state per session and calls it only on a change.
- `games_meta.rev` (bumped by triggers, like `clipboard_meta.rev`) lets the tracker skip
  `match_candidates` (332 pages of wide `games` rows) unless a game changed, in any process.
- Never write a per-tick query that touches `sessions` without an index that covers it.

### Startup write-lock stalls
`close_orphans` and the 420-day prunes were full scans of `sessions`/`media_plays`/
`foreground_spans` (35 MB, cold at boot) **while holding the write lock**, so the first
`set_setting` after every launch waited 3–5 s in both the app and the remote-host process. The
partial `*_open` and `*_seen` indexes make them index probes.

### History charts
A Systems page range of 1 week sent 38k system rows + 161k per-app rows every 4–8 s and drew
them as SVG. `system::history`/`app_history` now average windows longer than 6 h into buckets
(`history_bucket_secs`, ≤ 720 timestamps) and add just the newest live sample; the page polls
long windows once a minute. Old samples are compacted on disk too (`compact_samples`: raw for
`RAW_DAYS` = 2, then 5-minute averages, one UTC day per transaction, run at start and hourly).

### Waiting, not working
In isolation `list_games` takes ~10 ms and `set_setting` < 1 ms, while ui-stalls.log showed 2 s
and 3–5 s in the live app. Heavy read commands are now `async` + `run_blocking`, and pool
checkouts over 250 ms and SQLite lock waits over 1 s are written to ui-stalls.log with the
waiting thread's name (`db::SlowCheckout`, `db::busy_wait`). Read those lines before guessing.

### sensorbridge
LibreHardwareMonitorLib 0.9.6: no WinRing0 (CVE-2020-14979); CPU/SuperIO/SMBus sensors need the
separately installed PawnIO driver, else they are null. The sidecar deletes the old
`R0sensorbridge` service and `sensorbridge.sys` on start, never updates spinning disks (SMART
spun up the SMR data drives every 2–10 s) and reads DIMM temperatures once a minute. Rebuild:
`dotnet publish -c Release -o publish_out` in `src-tauri/sensorbridge`, then copy
`publish_out/sensorbridge.exe` to `src-tauri/binaries/sensorbridge-x86_64-pc-windows-msvc.exe`.

### Secrets
`clipboard_sarvam_key` is stored DPAPI-encrypted (`secret.rs`, `settings::SECRETS`); the app
reads it in clear through `settings::get/all`. A clear-text value from an older version is
encrypted at startup with `secure_delete` on. Add any future credential setting to `SECRETS`,
and never log or print one.

---

## 24. Notes sync that can't stall or lose copies (3.9.128) — do not regress

What the user saw: the phone stopped getting new copies. Measured on the real data: 373 notes
unsynced (every copy since 30 Oct), the relay's newest item 30 Oct 13:41 UTC, and the PC's cursor
(`gt.clip.rev.*`) at rev 7496 while the live relay store topped out at 2719.

- **Every relay build opened a new, empty store.** `Start-DiscoveryPublic.ps1` runs each build from
  `signaling/offroader-runtime/discovery-bin/<sha256>/`, and the relay keeps `clip-data` beside its
  exe, so revisions restarted at 1 per build and a device with a higher cursor got nothing on
  catch-up. The launcher now sets `CLIP_DATA_DIR=signaling/offroader-runtime/clip-data` (seeded once
  from the newest per-build store). Never let the relay's data follow the binary again.
- **Renumbered stores are detected on both clients**: `synced` carries the relay's `head`
  (relay ≥ 3.9.128), and a live item with a revision below the cursor means the same thing. Either
  way the client replays from 0; the PC asks `clipboard_known` first so it doesn't re-download images
  it has.
- **The PC uploads newest first, by cursor** (`list_unsynced(before_utc)`, partial index
  `idx_clip_unsynced`, migration 31). It used to re-fetch the same 100 oldest items for as long as
  they failed, so 100 stuck items stopped every newer copy. Items that fail are skipped until the
  next start (`skippedUploads` in the diagnostics).
- **The relay's real image limit was 2 MB, not `MAX_BLOB`** (3.9.130): the blob route took a `Bytes`
  body without raising axum's default `DefaultBodyLimit` (2 MB), so every larger image was refused
  from both devices — the largest blob ever stored was 2,086,434 bytes. The route now allows
  `MAX_BLOB`. Clients re-encode as WebP (`src/lib/fitImage.ts`) to fit `MAX_BLOB`, and on a 413 again
  under `LEGACY_BLOB` (2 MB) so they work with an un-rebuilt relay. Any new axum route that takes
  `Bytes`/`String`/`Json` bodies over 2 MB needs its own `DefaultBodyLimit`.
- The phone's queue drops an image the relay can never take (it stays on the phone); a stuck head
  must never block later changes.
- **The phone queues every change made while the socket is down** (`send()` → `outgoing`, text
  messages persisted as ciphertext under `gt.clip.outgoing.<clipId>`, image blobs retried before
  their note). Before, each was sent only `if (ready())` and silently dropped otherwise.
- Nothing syncs while GameTracker isn't running: the sync engine lives in the main window.

Scale: `perf_real_db` multiplies sessions, foreground spans, media plays and notes by
`GT_PERF_SCALE` (10) and re-times the hot paths. Every Notes path stays ≤ 3 ms at 47k notes (folder
list 25 ms). Time-window lists (`sessions::list`, `foreground::list`, today's totals) now range over
the `last_seen_utc` indexes; their `datetime(COALESCE(...))` filter is kept as an exact residual.

---

## 25. Physical keyboard from a desktop browser (after 3.9.131) — do not regress

Someone at a PC on discovery.chilloutgamestudio.com can use their real keyboard on the remote
PC. Research and the user's decisions: the shared notes file `physical-keyboard-research.md`.

- **Keys go by position.** `src/companion/physicalKeyboard.ts` sends `KeyboardEvent.code` as
  `{type:"pkeydown"|"pkeyup", code}`. The host (`remote/physkeys.rs`) presses that position
  with a SendInput scan code, so the PC's layout decides the character. PrintScreen, Pause,
  NumLock, media and browser keys go by virtual key (no plain scan code). A `pkeydown` for a
  key already held is injected again: that's how auto-repeat works (injected holds don't repeat).
  Typing exact text stays the compose bar's job.
- **On by default** (`gt.remote.pcKeyboard`) whenever the Control screen is live and the page,
  not a text field, has focus. Phones only differ in that their hidden typing field keeps the
  IME path; on a fine-pointer device that field forwards real keys too (`takeGhost`).
  Soft-keyboard events (`keyCode 229`, `Process`, `Unidentified`, empty `code`) are never
  forwarded.
- **Ctrl+Alt+Shift+Z** toggles it. It's handled locally and never sent. The toggle sits in the
  top bar beside **Full control**, which shows only on a fine pointer (or once a hardware key
  was seen) and never on Quest.
- **Full control** = `requestFullscreen` + `navigator.keyboard.lock()` (Chrome/Edge only; the
  first use shows Chrome's permission prompt). Then Win, Alt+Tab, Ctrl+W/T/N and Esc reach the
  PC too. Holding Esc for 2 s is the browser's way out; repeated Esc presses aren't forwarded in
  that mode. The fullscreen request is raced against 4 s, because some embedded browsers (the
  Claude browser pane) never settle it. A late fullscreen still locks.
- **Nothing gets stuck.** Held keys are released on toggle off, window blur, page hidden,
  input lock, disconnect (host `release_owned`) and recovery. A key released before it was ever
  pressed sends nothing, except PrintScreen: Windows reports only its key-up, so that becomes a
  press-and-release.
- **Older PCs:** the host advertises `physical-keys-v1`. Without it, `links.ts` rewrites
  physical keys as named `keydown`/`keyup` (`toLegacy`), and drops keys that have no name.
- **What no browser can do:** capture Ctrl+Alt+Del or Win+L, or keep PrtSc from also opening the
  local Snipping Tool outside full control (and probably inside it: untested). Sending
  Ctrl+Alt+Del *to* the host needs `SendSAS` from a service, which the host isn't.
- **Planned:** a "Connect to a PC" page in the desktop app (Remote-only install) with a
  WH_KEYBOARD_LL hook, so system keys work in a window too.
- **Test:** `cargo test --lib physkeys -- --include-ignored` injects every key class and checks
  what Windows sees from a low-level hook that swallows each injected key, so nothing reaches
  other apps. The browser side is `physicalKeyboard.test.tsx` + `links.inputLock.test.ts`.

---

## 26. Game mode: thumb controls that reach games (3.9.134) — do not regress

`src/companion/screens/GameMode.tsx` is a full-screen layer over the Control screen (toolbar
"Game", or the Game dock). `src/companion/gameMode.ts` holds the layouts and the engine that turns
thumbs into messages, with no UI in it.

- **Games read raw input, and three things broke it on the PC side (`remote/input.rs`):**
  - The phone only sent absolute positions (`move`). A game's camera ignores those; it needs
    `moverel`.
  - enigo's "relative" move on Windows is sent as an absolute one. `relative_move()` calls
    `SendInput` with `MOUSEEVENTF_MOVE` alone. Don't go back to `Coordinate::Rel`.
  - A click was pressed and released in the same instant, which a game that polls once per frame
    can miss. `Click` now holds the button for `CLICK_HOLD` (50 ms) and `finish_click` ends it
    before anything that would turn it into a drag or drop its modifier.
- **Two outputs.** "Xbox pad" (default) sends whole `gamepad` states to the ViGEm pad; "Keyboard +
  mouse" sends physical keys, `down`/`up` and `moverel`. The Xbox tab is always the pad. Never send
  a pad message in keyboard + mouse mode: a pad appearing flips a game's prompts.
- **Looking on a pad** pays finger travel out as stick time (`LookStick`): the same distance is the
  same turn at any speed. A held pad is re-sent about twice a second, because the PC centres a silent one.
- Taps last at least `MIN_HOLD_MS`; refused releases are retried; blur, hiding the page, changing
  layout or losing the link lets go of everything.
- While it's open the physical-controller bridge and the auto-keyboard are off, and all other
  chrome is hidden through `chromeHidden`.
- Check what Windows really receives with
  `cargo test --lib game_input_reaches -- --ignored --nocapture`.
