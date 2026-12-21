/**
 * Desktop-side WebRTC **host**. Runs inside the desktop app's webview (which stays
 * alive even when minimized to tray). When cloud mode is on it waits in a signaling
 * room for the phone (guest) to join, establishes a peer connection, and then serves
 * three data channels directly over the P2P link:
 *   - "control" / "move" : receive input events → the injector (loopback media
 *     pipe when available, else `remote_inject`)
 *   - "video" / "audio" / "audio2" : DIRECT H.264 + Opus (see below)
 *   - "data"    : answers stats requests (id-correlated JSON)
 *
 * The screen/input pixels come from Rust; the WebRTC transport is entirely browser
 * native, so there's no native WebRTC dependency.
 */

import { Channel } from "@tauri-apps/api/core";
import { api, type RemoteCaptureStats } from "./api";
import { Signaling, defaultIceServers, gatheredLocalSdp, pipeIce, prefetchTurn, type IceServer } from "./rtc";
import { auxMonitorRoom } from "./remoteConfig";
import { AUDIO_HDR_BYTES, StreamingAudioResampler, audioPacket, audioRedPacket } from "./audioWire";
// Bundled as a same-origin asset (CSP default-src 'self' blocks blob:/data: modules).
import audioFeederWorkletUrl from "./audioFeeder.worklet.js?url";
import {
  H264_BASELINE_CODEC,
  H264_HIGH_CODEC,
  HEVC_MAIN_CODEC,
  h264CodecFromAnnexB,
  hevcCodecFromAnnexB,
  parseNativeFrame,
  videoFragmentSize,
} from "./nativeDelivery";
import { lossCeilingKbps, sctpCapacityKbps } from "./lossCeiling";
import { OvershootEstimator } from "./overshoot";
import { REC_CONFIG, REC_KEY, REC_VIEW, boostCarrierSdp } from "./carrier";
import { MediaPipe, type PipeEndpoint } from "./mediaPipe";
import { HostPresenceSession } from './hostPresenceSession';
import { HostViewSession } from './hostViewSession';
import { CaptureVideoFeed } from './captureVideoFeed';
import { EpochVideoHost } from './epochVideo';
import { parseCapturePacket, sameCapture, type CaptureIdentity } from './captureView';
import { supportsRemote } from './remoteProtocol';
import { onlyLiveSession, runAuthorizedStartup } from './hostAuthorization';
import { maySharePermanentSecret, remoteAccessLevel, remotePublicSettings, type RemoteAccessLevel } from './remoteAccessPolicy';
import { RemoteGrantLease, type GrantFailure } from './remoteGrantLease';
import { CaptureStallWatchdog, HostCaptureRecovery } from './hostCaptureRecovery';

/** Live host telemetry for the desktop Remote page (published each ~1s). */
/**
 * Device-test hook for reference-frame invalidation (R4): `window.__gtTestDrop = n` in the PC
 * page's devtools sends the next n P-frames down the 4× "channel dead" drop path, exactly as
 * a backed-up link would. The app never sets it.
 */
function takeTestDrop(): boolean {
  const w = window as { __gtTestDrop?: number };
  if (!w.__gtTestDrop || w.__gtTestDrop <= 0) return false;
  w.__gtTestDrop--;
  return true;
}

export interface HostLiveStats {
  /** Rust capture-pipeline stats (produced fps, capture/scale/encode ms, bytes…). */
  capture: RemoteCaptureStats | null;
  /** Outbound WebRTC send bitrate (kbps) and encoder fps, from getStats. */
  sendKbps: number;
  sendFps: number;
  /** Round-trip time (ms) over the peer link, if the browser reports it. */
  rttMs: number;
  /** Live PeerConnection state ("connected", "connecting", …). */
  connState: string;
  /** Content mode in force (0 auto / 1 text / 2 video). */
  content: number;
  /** Encoder bitrate ceiling currently applied to the video sender (kbps). */
  encoderMaxKbps: number;
  /** DIRECT (NVENC/WebCodecs) path telemetry — mirrors the phone HUD. */
  direct?: {
    on: boolean;
    native: boolean;
    adaptKbps: number;
    targetKbps: number;
    dropped: number;
    paused: number;
    pausedNow: boolean;
    artifacts: number;
    recovered: number;
    recovering: boolean;
    bufKB: number;
    pauseSkips?: number;
  };
}

/** Copy-pastable host stream journal (pauses, drops, IDR reasons, bitrate moves). */
export function getHostStreamLog(): string {
  return streamLogFormat();
}

/** What the desktop approval prompt resolves to for an untrusted device. */
export type ApprovalDecision =
  | { kind: "temporary"; durationSecs: number }
  | { kind: "permanent" }
  | { kind: "deny" }
  // A pending prompt that was auto-dismissed because a *newer* request replaced it
  // (e.g. the phone's link flapped and reconnected). This is NOT a user refusal —
  // the host must stay silent (no "denied" to the phone), otherwise the phone,
  // which treats "denied" as terminal, drops to pairing showing "access declined"
  // even though nobody on the PC ever chose. The live session drives its own prompt.
  | { kind: "superseded" };

/** A device asking to connect that isn't trusted yet (needs the prompt). */
export interface ApprovalRequest {
  deviceId: string;
  name: string;
}

interface HostOptions {
  signalUrl: string;
  code: string;
  iceServers?: IceServer[];
  fps?: number;
  onClients?: (n: number) => void;
  /** Push live capture + link telemetry to the desktop UI while a phone is attached. */
  onStats?: (s: HostLiveStats | null) => void;
  /** Ask the desktop UI to approve an untrusted device; resolves the user's choice. */
  onApprovalRequest?: (req: ApprovalRequest) => Promise<ApprovalDecision>;
  /**
   * When set, this host instance serves only that monitor via the lightweight aux
   * capture path (multi-monitor pop-out tabs). Primary hosts leave this unset.
   */
  fixedMonitor?: number;
  /**
   * The PC's `remote_secret_code`. Sent to an AUTHORIZED guest that asked for it
   * (their auth message carried `wantSecret:true`) so the companion's shared
   * clipboard can derive its encryption key without the user typing the permanent
   * key by hand. Only ever attached to the auth-ok event — never broadcast, never
   * sent to an unauthorized peer. Aux (pop-out) hosts leave this unset.
   */
  clipboardSecret?: string;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

// ---- host stream-event journal ----------------------------------------------
// Flight recorder for the encode/send pipeline: every event that can explain an
// artifact or a quality drop (backpressure pauses, hard drops, IDR requests with
// their reason, bitrate shed/probe moves, recovery arms/closes, channel faults).
// The phone pulls it over `/api/remote/streamlog` and folds it into its
// copy-to-clipboard diagnostics, so "why did it glitch at 12:03?" is answerable
// from one paste instead of a live repro.
type StreamLogEntry = { t: number; kind: string; detail: string };
const streamLog: StreamLogEntry[] = [];
const STREAM_LOG_MAX = 200;
let streamLogOrigin = 0;

function slog(kind: string, detail: string) {
  if (streamLogOrigin === 0) streamLogOrigin = performance.now();
  streamLog.push({ t: Math.round(performance.now() - streamLogOrigin), kind, detail });
  while (streamLog.length > STREAM_LOG_MAX) streamLog.shift();
}

/** Reset at session start so `t` reads as time-since-connect. */
function slogReset(note: string) {
  streamLog.length = 0;
  streamLogOrigin = performance.now();
  slog("session", note);
}

function streamLogFormat(): string {
  if (streamLog.length === 0) return "(no stream events recorded)";
  return [
    `=== host stream log (last ${streamLog.length}, t=ms since session start) ===`,
    ...streamLog.map((e) => `+${(e.t / 1000).toFixed(3)}s [${e.kind}] ${e.detail}`),
  ].join("\n");
}

// ---- WebCodecs direct-video path ("wc") ------------------------------------
// H.264 candidates for the data-channel video path. Baseline first: NVENC now
// ships Constrained Baseline so Android HW can enter low-latency mode (Moonlight
// errata #8). High stays on the ladder for the JPEG→WebCodecs fallback encoder.
const WC_CODECS = ["avc1.42C028", "avc1.42E028", "avc1.4d0028", "avc1.640028", "avc1.640034"];
/** Skip encoding new frames while this many bytes sit unsent in the channel —
 *  a backlog can only become latency, and the next frame supersedes this one. */
const WC_MAX_BUFFERED = 262144;
/** Recovery keyframe cadence (ms). Transport is reliable, so keyframes are only
 *  for decoder recovery/joins — long GOPs also avoid Chromium's ~1Hz IDR hitch. */
// Periodic safety net cadence. On the native path it is an intra-refresh wave
// (not an IDR); every real reference break already requests its own IDR, so this
// only guards against silent corruption and can be long (research R2).
const WC_KEY_INTERVAL_MS = 30000;

// ---- DIRECT audio ("amode: pcm") -------------------------------------------
// Raw float32 PCM costs sampleRate × channels × 4 = 384 KB/s ≈ 3.1 Mbps at 48k
// stereo. Measured on a phone link: that was 4.1 Mbps of the budget with 1.9 MB
// (five SECONDS) of backlog sitting in the audio data channel, arriving in
// bursts the worklet could only trim-then-starve on — the "robotic" sound. Opus
// carries the same audio for ~4% of that, and it is what WebRTC itself uses.
/** Opus target bitrate — transparent for game/desktop audio at stereo 48k. */
const AUDIO_OPUS_BPS = 128_000;
/** Opus frame size (µs). 20ms (libopus default) halves the SCTP message rate vs
 *  10ms — video saturating the shared association was starving 10ms packets into
 *  clusters of losses the guest had to conceal (robotic DIRECT). The extra 10ms
 *  of algorithmic delay is well under a video frame and buys far cleaner audio. */
const AUDIO_OPUS_FRAME_US = 20_000;
/** Sample rates libopus encodes natively. Chromium won't resample into the
 *  encoder and a decoder config must name one of these too, so a capture at any
 *  other rate (common: WASAPI 44.1k) used to fall back to raw f32 (~3.1 Mbps)
 *  and recreate the backlog→burst robotic path. We now resample TO 48k before
 *  Opus so DIRECT stays compressed regardless of the endpoint mix rate. */
const AUDIO_OPUS_RATES = [8000, 12000, 16000, 24000, 48000];
/** Wire rate for DIRECT Opus when capture isn't Opus-native (e.g. 44.1k → 48k). */
const AUDIO_OPUS_WIRE_RATE = 48000;
/** Never leave more than this much wall-clock audio queued in the channel.
 *  SCTP has no "drop the stale stuff" knob, so refusing to enqueue is the only
 *  backpressure available — and stale audio is worthless by definition. */
const AUDIO_MAX_BUF_MS = 250;

// ---- STUDIO audio ("amode: pcm" + red) --------------------------------------
// Both existing sound paths trade the same two things against each other and
// neither wins outright:
//   RTC   — a real Opus track through NetEQ. Robust, but NetEQ targets ~150ms+
//           and no receiver hint moves it, so it is always audibly behind.
//   DIRECT— 20ms Opus on an ORDERED, `maxPacketLifeTime:60` channel. Low
//           latency, but every packet that misses its window is simply gone,
//           and while video saturates the shared SCTP association those losses
//           arrive in clusters. Clustered concealment is what "robotic" is.
//
// STUDIO removes the trade instead of picking a side. Three changes:
//   1. 10ms frames in Opus' RESTRICTED_LOWDELAY mode — 6.5ms of algorithmic
//      delay instead of 26.5ms, because there is no forward-adaptive LPC
//      lookahead to fill.
//   2. Every packet carries the PREVIOUS packet's payload as well (explicit
//      redundancy — RFC 2198's idea, which is also how WebRTC's own `red/48000/2`
//      protects Opus). Losing any single packet then costs nothing: the next
//      arrival still contains it. Opus' own in-band FEC cannot be used here —
//      recovering it needs libopus `decode_fec=1`, which WebCodecs does not
//      expose.
//   3. Because loss is covered, the channel can be UNORDERED with zero
//      retransmits: audio is never held behind a video burst and never waits
//      for a retransmit it would be too late to use.
// Cost is ~2× a 10ms Opus stream (~260kbps) — a rounding error against a
// multi-megabit screen share, and the phone stops having to invent audio.
/** STUDIO frame size (µs). Redundancy covers the losses that 20ms bought off. */
const AUDIO_STUDIO_FRAME_US = 10_000;
/** How many previous payloads ride along with each STUDIO packet. */
const AUDIO_STUDIO_REDUNDANCY = 1;

const CONTENT_NUM: Record<string, number> = { auto: 0, text: 1, video: 2 };
/** Video-track content hint + bitrate-degradation preference per content mode. */
function trackTuning(mode: string): { hint: string; degrade: RTCDegradationPreference } {
  if (mode === "text") return { hint: "detail", degrade: "maintain-resolution" };
  // Default / video: keep frame rate under pressure — smoothness beats crispness
  // for remote control (a soft frame is better than a hitch).
  if (mode === "video") return { hint: "motion", degrade: "maintain-framerate" };
  return { hint: "motion", degrade: "maintain-framerate" };
}

/** Intermediate JPEG quality for the Rust→canvas feed. The phone re-encodes via
 *  WebRTC H.264 anyway, so q=100 just burns CPU/IPC (395KB frames) without a
 *  visible win. Cap defaults to 72; the Tune panel can raise/lower it. */
function jpegForRtc(q: number, cap = 72): number {
  return Math.min(Math.max(20, q), Math.max(40, cap));
}

/**
 * Best-effort SDP hint: raise the encoder's INITIAL bandwidth estimate so the
 * first seconds of a session aren't a blurry 300kbps ramp-up. Chromium reads
 * `x-google-start-bitrate` (kbps) from the video fmtp lines of the description
 * applied via setRemoteDescription on the sending side — i.e. the guest's answer
 * here. Some Chromium versions ignore it, which is harmless; BWE still converges
 * on its own within seconds either way, this only skips the cold start. Guarded:
 * any parse failure returns the SDP untouched. RTX (`apt=`) fmtp lines are
 * skipped — the hint belongs on real codec payloads only.
 */
function boostStartBitrate(sdp: string, startKbps: number, minKbps = 2500): string {
  try {
    const lines = sdp.split("\r\n");
    const mline = lines.find((l) => l.startsWith("m=video"));
    if (!mline) return sdp;
    const pts = new Set(mline.trim().split(" ").slice(3));
    let inVideo = false;
    return lines
      .map((l) => {
        if (l.startsWith("m=")) inVideo = l.startsWith("m=video");
        if (!inVideo) return l;
        const fm = /^a=fmtp:(\S+) (.+)$/.exec(l);
        if (fm && pts.has(fm[1]) && !fm[2].includes("apt=")) {
          let params = fm[2];
          if (!params.includes("x-google-start-bitrate")) {
            params += `;x-google-start-bitrate=${startKbps}`;
          }
          // Floor so GCC can't collapse the screen share to ~200kbps (seen as
          // decode 19fps / bitrate 208k while host still produces 60).
          if (!params.includes("x-google-min-bitrate")) {
            params += `;x-google-min-bitrate=${minKbps}`;
          }
          return `a=fmtp:${fm[1]} ${params}`;
        }
        return l;
      })
      .join("\r\n");
  } catch {
    return sdp;
  }
}

/** Map the phone's quality knobs to a WebRTC encoder bitrate ceiling (bps). */
function bitrateFor(q: { maxW: number; jpeg: number; fps: number }): number {
  const h = Math.round((q.maxW * 9) / 16);
  const px = q.maxW * h;
  // 0.10 bpp @ quality 70 — matched to native.rs. Baseline+CAVLC + desktop/webcam
  // need more than the old 0.06 (talking-head) figure or the picture macroblocks.
  const bpp = 0.1 * (q.jpeg / 70);
  return Math.round(clamp(px * q.fps * bpp, 2_000_000, 40_000_000));
}

/** Route a stats or action request path to the matching backend call. */
async function handleData(path: string, body?: any): Promise<unknown> {
  const [urlPath, query] = path.split("?");
  const params = new URLSearchParams(query ?? "");
  const num = (k: string) => {
    const v = params.get(k);
    return v == null ? undefined : Number(v);
  };
  const bool = (k: string) => {
    const v = params.get(k);
    return v === "true";
  };

  const parts = urlPath.split("/");

  // GET endpoints
  if (urlPath === "/api/dashboard") return api.dashboard();
  if (urlPath === "/api/tracking") return api.trackingState();
  if (urlPath === "/api/apps") return api.appsOverview();
  if (urlPath === "/api/games") return api.listGames();
  if (urlPath === "/api/games/achievements/steam/overview") return api.steamAchievementsOverview();
  if (urlPath === "/api/catalog") return api.catalogAnalytics();
  if (urlPath === "/api/insights") {
    const year = num("year") ?? new Date().getFullYear();
    const kind = (params.get("kind") as any) || "game";
    return api.insights(year, kind);
  }
  if (urlPath === "/api/hourofday") return api.hourOfDay((params.get("kind") as any) || "game");
  if (urlPath === "/api/tags") return api.tagAnalytics();
  if (urlPath === "/api/tags/list") return api.listTags();
  if (urlPath === "/api/sessions") {
    return api.listSessions({
      kind: (params.get("kind") as any) || null,
      gameId: params.get("gameId") || undefined,
      fromUtc: params.get("fromUtc") || undefined,
      limit: num("limit") ?? 500,
    });
  }
  if (urlPath === "/api/heatmap") return api.heatmap(num("days") ?? 140, (params.get("kind") as any) || "game");
  if (urlPath === "/api/music/overview") return api.mediaOverview();
  if (urlPath === "/api/music/top") return api.mediaTop(num("limit") ?? 10);
  if (urlPath === "/api/music/recent") return api.mediaRecent(num("limit") ?? 16);
  if (urlPath === "/api/music/timeline") return api.mediaTimeline(params.get("fromUtc"), params.get("toUtc"));
  if (urlPath === "/api/music/insights") return api.mediaInsights();
  if (urlPath === "/api/music/heatmap") return api.mediaHeatmap(num("days") ?? 140);
  if (urlPath === "/api/music/hourofday") return api.mediaHourOfDay();
  if (urlPath === "/api/playlists") return api.playlistsList();
  if (urlPath === "/api/monitors") return api.remoteListMonitors();
  // Host stream-pipeline flight recorder — the phone folds this into its
  // copy-to-clipboard diagnostics (artifact debugging).
  if (urlPath === "/api/remote/streamlog") return { log: streamLogFormat() };
  if (urlPath === "/media") {
    const p = params.get("path");
    return p ? api.remoteReadMedia(p) : null;
  }
  if (urlPath === "/api/system/specs") return api.systemSpecs();
  if (urlPath === "/api/system/live") return api.systemLive();
  if (urlPath === "/api/system/history") return api.systemHistory(num("minutes") ?? 60);
  if (urlPath === "/api/settings") return remotePublicSettings(await api.getSettings());
  // Online game panels (mirrors the desktop GameDetail): live stats, reviews, Twitch.
  if (urlPath === "/api/steam/reviews") {
    const appId = num("appId");
    return appId ? api.fetchSteamReviews(appId) : [];
  }
  if (urlPath === "/api/twitch") {
    const name = params.get("name");
    return name ? api.fetchTwitchLive(name) : null;
  }

  // GET endpoints with IDs
  if (parts.length === 4 && parts[1] === "api" && parts[2] === "games") {
    const id = parts[3];
    return api.getGame(id);
  }
  if (parts.length === 5 && parts[1] === "api" && parts[2] === "games" && parts[4] === "stats") {
    const id = parts[3];
    return api.getGameStats(id);
  }
  if (parts.length === 5 && parts[1] === "api" && parts[2] === "games" && parts[4] === "screenshots") {
    const id = parts[3];
    return api.listScreenshots(id);
  }
  if (parts.length === 6 && parts[1] === "api" && parts[2] === "games" && parts[4] === "achievements" && parts[5] === "steam") {
    const id = parts[3];
    return api.steamGameAchievements(id, bool("refresh"));
  }
  if (parts.length === 6 && parts[1] === "api" && parts[2] === "games" && parts[4] === "achievements" && parts[5] === "gog") {
    const id = parts[3];
    return api.gogGameAchievements(id, bool("refresh"));
  }
  if (parts.length === 4 && parts[1] === "api" && parts[2] === "playlists") {
    const id = parts[3];
    return api.playlistGet(id);
  }
  if (parts.length === 5 && parts[1] === "api" && parts[2] === "games" && parts[4] === "metacritic") {
    const id = parts[3];
    return api.fetchMetacriticReviews(id, params.get("slug"));
  }

  // POST / write actions
  if (urlPath === "/api/tracking/pause") {
    return api.setPaused(body.paused);
  }
  if (parts.length === 5 && parts[1] === "api" && parts[2] === "games" && parts[4] === "launch") {
    const id = parts[3];
    return api.launchGame(id);
  }
  if (parts.length === 5 && parts[1] === "api" && parts[2] === "games" && parts[4] === "status") {
    const id = parts[3];
    return api.setGameStatus(id, body.status);
  }
  if (parts.length === 5 && parts[1] === "api" && parts[2] === "games" && parts[4] === "save") {
    return api.saveGame(body.game);
  }
  if (parts.length === 5 && parts[1] === "api" && parts[2] === "games" && parts[4] === "delete") {
    const id = parts[3];
    return api.deleteGame(id);
  }
  if (parts.length === 5 && parts[1] === "api" && parts[2] === "screenshots" && parts[4] === "delete") {
    const id = parts[3];
    return api.deleteScreenshot(id);
  }
  if (urlPath === "/api/music/stop") {
    return api.stopMediaPlay();
  }
  if (urlPath === "/api/playlists/create") {
    return api.playlistCreate(body.name);
  }
  if (parts.length === 5 && parts[1] === "api" && parts[2] === "playlists" && parts[4] === "rename") {
    const id = parts[3];
    return api.playlistRename(id, body.name);
  }
  if (parts.length === 5 && parts[1] === "api" && parts[2] === "playlists" && parts[4] === "delete") {
    const id = parts[3];
    return api.playlistDelete(id);
  }
  if (parts.length === 5 && parts[1] === "api" && parts[2] === "playlists" && parts[4] === "add_tracks") {
    const id = parts[3];
    return api.playlistAddTracks(id, body.tracks);
  }
  if (parts.length === 5 && parts[1] === "api" && parts[2] === "playlists" && parts[4] === "remove_track") {
    const id = parts[3];
    return api.playlistRemoveTrack(id, body.vid);
  }
  if (parts.length === 5 && parts[1] === "api" && parts[2] === "playlists" && parts[4] === "reorder") {
    const id = parts[3];
    return api.playlistReorder(id, body.vids);
  }
  // Kick off a background live-stats refresh; the phone re-polls /stats for the
  // result (the desktop's game://stats event doesn't cross the data channel).
  if (parts.length === 6 && parts[1] === "api" && parts[2] === "games" && parts[4] === "stats" && parts[5] === "refresh") {
    return api.refreshGameStats(parts[3]);
  }
  // "Get data" enrichment — cover + Steam/Wikipedia info (+ HowLongToBeat for
  // games). These are slow network calls, so fire-and-forget on the host and let
  // the phone's periodic /api/games/:id poll pick up the enriched fields; awaiting
  // here would blow the data-channel request timeout.
  if (parts.length === 5 && parts[1] === "api" && parts[2] === "games" && parts[4] === "enrich") {
    const id = parts[3];
    const name = String(body?.name ?? "Unknown");
    const isApp = !!body?.isApp;
    void (async () => {
      try {
        if (isApp) {
          await api.fetchAppInfo(id, name, true);
        } else {
          await api.fetchCover(id, name);
          await api.fetchGameInfo(id, name, false);
          await api.fetchHltb(id, name, true);
        }
      } catch {
        /* best-effort */
      }
    })();
    return { started: true };
  }
  // Resolve this game's full OST now (fire-and-forget; re-poll the game for the
  // filled-in themeTrackIds/Titles).
  if (parts.length === 5 && parts[1] === "api" && parts[2] === "games" && parts[4] === "ost") {
    void api.fetchFullOst(parts[3]).catch(() => {});
    return { started: true };
  }

  throw new Error(`unknown path ${path}`);
}

/** Start hosting. Returns a stop() that tears everything down. */
export function startHost(opts: HostOptions): () => void {
  let stopped = false;
  let sig: Signaling | null = null;
  let pc: RTCPeerConnection | null = null;
  let dataCh: RTCDataChannel | null = null;
  /** The RTP carrier's m-section mid once negotiated (carrier.ts): the answer
   *  handler puts the VP8 bitrate hints on it (boostCarrierSdp). */
  let carrierMid: string | null = null;
  /** Session hook: a (re)negotiation answer was applied. */
  let onAnswerApplied: (() => void) | null = null;
  let videoTrack: MediaStreamTrack | null = null;
  let videoWriter: WritableStreamDefaultWriter<VideoFrame> | null = null;
  let videoSender: RTCRtpSender | null = null;
  let audioTrack: MediaStreamTrack | null = null;
  let audioCtx: AudioContext | null = null;
  let audioNode: AudioWorkletNode | null = null;
  let focusTimer: number | null = null;
  let visibilityRecoveryCleanup: (() => void) | null = null;
  let lastTextField = false;
  let lastCursorKind = "";
  let lastCursorPos: [number, number] | null = null;
  // Phone-injected motion is visible to the same cursor poller as a physical
  // mouse. Remember its short echo window so the guest does not follow itself.
  let lastRemotePointerAt = 0;
  let sigBackoff = 1000;
  let sigRetry: number | null = null;
  // Set when the signaling server evicted us because ANOTHER host joined our
  // room ("replaced"). Newest wins: reconnecting would evict the newcomer right
  // back and the two hosts would trade the room forever, flapping every guest.
  let hostReplaced = false;
  // Timestamp of the last message from the phone (input, quality, or heartbeat
  // ping — the guest pings every 5s while alive). Used to tell a *live* session
  // apart from a zombie one when signaling-level join/leave notices arrive.
  let lastGuestMsg = 0;
  /**
   * Set on guest bye / signaling peer-left. Cleared when we send a fresh offer.
   * Without this, an immediate reconnect hits `liveSession` (old PC still
   * "connected" + recent heartbeat) and the host skips `startPeer` — guest hangs
   * on "Waiting for your PC…" until a refresh. Host-only signaling echoes must
   * NOT set this (no peer-left), so healthy sessions survive our own socket blips.
   */
  let guestNeedsOffer = true;
  let activeSessionId: string | undefined;
  let peerStartPending = false;
  let lastOfferSentAt = 0;
  let lastGuestJoinNonce = "";
  /** Guest trickle candidates may beat its answer; queue until SDP is installed. */
  let pendingGuestCandidates: { candidate: RTCIceCandidateInit; sid?: string }[] = [];
  /**
   * Cleanups owned by peer sessions (timers, pollers, watchdogs). `startPeer` is
   * async and re-entrant — two concurrent starts (signaling glare, a guest
   * reconnect landing mid-build) both write the single-slot session hooks, so
   * the loser's timers used to survive forever with no way to reach them.
   *
   * That is not cosmetic: an orphaned session left `nativeAwaitKey` latched, and
   * its 350ms watchdog kept calling the process-wide `remote_request_keyframe()`.
   * Rust has ONE force-IDR flag, so the LIVE stream was forced to emit an IDR
   * ~3×/s forever — ~9% of all frames were keyframes, which is where the
   * bitrate went and why the picture looked blocky and noisy. Every session
   * registers its cleanups here and `teardownPeer` drains the whole set, so no
   * session can outlive its teardown regardless of how the race resolves.
   */
  const sessionCleanups = new Set<() => void>();
  const runSessionCleanups = () => {
    for (const fn of [...sessionCleanups]) {
      sessionCleanups.delete(fn);
      try {
        fn();
      } catch {
        /* a failing cleanup must not strand the rest */
      }
    }
  };
  /** Pop-out monitor hosts spawned from the primary (monitor index → stop). */
  const auxStops = new Map<number, () => void>();

  const ensureAuxHost = (monitor: number) => {
    if (opts.fixedMonitor != null || stopped) return;
    if (auxStops.has(monitor)) return;
    const stop = startHost({
      signalUrl: opts.signalUrl,
      code: auxMonitorRoom(opts.code, monitor),
      iceServers: opts.iceServers,
      fps: opts.fps,
      fixedMonitor: monitor,
      onApprovalRequest: opts.onApprovalRequest,
    });
    auxStops.set(monitor, stop);
  };

  // Live stream-quality state; the guest re-tunes it over the control channel.
  // `bitrate` is kbps (0 = auto: derive from resolution/fps via bitrateFor).
  // Host-pipeline extras (jpegCap / headroom / min / start) come from the phone's
  // Tune panel via the `quality` message — defaults match the shipped soft spot.
  const quality = {
    maxW: 1600,
    jpeg: 70,
    fps: opts.fps ?? 60,
    adaptiveFps: true,
    mode: "auto" as string,
    bitrate: 0,
    jpegCap: 72,
    bitrateHeadroom: 1.4,
    minBitrateKbps: 1500,
    startBitrateKbps: 8000,
    // "Feel" slider (0 = responsiveness, 100 = smoothness). Host-side it only
    // widens the latest-wins skip thresholds — the guest does the actual pacing.
    pace: 0,
    // DIRECT-path knobs from the Tune panel; `pace` scales the last two on top.
    wcKeyMs: WC_KEY_INTERVAL_MS,
    wcBufKB: WC_MAX_BUFFERED / 1024,
    wcQueueMax: 2,
    // Let Rust encode natively (NVENC). The phone can turn this off to fall back to
    // the long-standing JPEG→canvas→WebCodecs path.
    hostNvenc: true,
    nvencFast: false,
    // NVENC preset (1..4 = P1..P4) and rate-control passes (0 single, 1 two-pass
    // quarter-res, 2 two-pass full-res). P2 is the measured sweet spot: same ~1.2ms
    // 1080p encode as P1, +2.7dB at the same bitrate (see nvenc::DEFAULT_PRESET).
    encPreset: 2,
    encMultipass: 0,
    // Drive the DIRECT bitrate from the guest's own link reports (see ABR v2
    // below) instead of from our send-queue depth alone.
    abrV2: true,
    // R7: also act on the guest's delay-gradient overuse (with a 30 ms queue floor).
    abrGradient: true,
    // R8: native codec — "auto" = HEVC only while link-limited (pickCodec).
    codec: "auto" as "auto" | "h264" | "hevc",
    // DIRECT transport (carrier.ts): "auto" = the SCTP video channel while the link
    // is clean, the RTP carrier as soon as it loses packets; or force either.
    videoTransport: "auto" as "auto" | "sctp" | "rtp",
    // RTC audio: this worklet's playout target (ms) before the Opus encoder.
    // DIRECT audio diverts upstream of the worklet, so this only shapes the
    // classic track. Prime/max are derived (see audioEnvelope).
    // 90ms absorbs Tauri IPC + game-load jitter that 55ms underran on (choppy RTC).
    audioHostMs: 90,
  };

  /**
   * Host worklet envelope derived from the Tune target. 8/11 and 30/11 keep the
   * same prime:target:max shape (now ~65:90:245 at the 90ms default). The
   * worklet clamps maxMs to 400.
   */
  const audioEnvelope = (targetMs: number) => ({
    primeMs: Math.max(10, Math.round((targetMs * 8) / 11)),
    targetMs,
    maxMs: Math.round((targetMs * 30) / 11),
  });

  // Adaptive bitrate for the DIRECT path. Phone Wi-Fi can jump; when the video
  // channel backs up we shed bitrate so frames keep flowing (FPS stays up, blocks
  // stay mild) instead of skipping half the frames into a 14-fps slideshow. Eases
  // back toward the Tune target when the channel drains. VIDEO ONLY — never touches
  // input. `adaptKbps` is what Rust actually encodes at; `quality.bitrate` is the cap.
  let adaptKbps = 0;
  let adaptFps = quality.fps;
  let adaptCleanSince = 0;
  let lastAdaptPush = 0;
  // A healthy DIRECT channel can hover around the soft-fill threshold because
  // SCTP releases bytes in bursts.  That is not proof that the link needs a
  // lower target.  Remember that state separately from a real hard drop so we
  // can re-arm the target without asking the phone user to nudge a slider.
  let softBackpressureSince = 0;
  let lastSoftRearmAt = 0;
  const SOFT_ADAPT_REARM_MS = 12_000;
  const SOFT_ADAPT_REARM_COOLDOWN_MS = 15_000;

  // ---- ABR v2: receiver-driven congestion control ---------------------------
  //
  // The controller above infers the link from ONE local signal: how many bytes
  // are sitting in our own data-channel send queue. That signal is wrong in a
  // specific, self-reinforcing way. `bufferedAmount` includes bytes in flight,
  // so a perfectly healthy link always carries ~one bandwidth-delay product of
  // occupancy; and the budget it is measured against is derived from the
  // bitrate, so every cut shrinks the budget, which raises `fill`, which
  // triggers the next cut. Captured in the field: a 32Mbps target walked down
  // to 2.6Mbps in 35 seconds, one 3–6% shed at a time, while the phone reported
  // 36ms end-to-end, 32ms RTT and an empty decode queue. Nothing was congested.
  // The only escape was a settings change (which calls resetAdaptiveTarget) —
  // exactly the "I have to nudge a slider to get my quality back" symptom.
  //
  // v2 asks the receiver instead. The guest reports, 4×/s, what it actually
  // receives (kbps) and its one-way delay together with the rolling MINIMUM of
  // that delay. The excess over the minimum is the standing queue we put on the
  // link — the same delay-gradient signal GCC and Copa use, and the only one
  // that distinguishes "the pipe is full" from "the pipe is fast". On overuse
  // the new rate is set from the MEASURED receive rate (GCC's `0.85 × R_hat`)
  // rather than from a blind fraction of our own guess, so recovery is
  // deterministic; when the delay signal is clean the rate climbs
  // multiplicatively and any remembered ceiling is dropped after a few clean
  // seconds, so a good network gets used to the full Tune target.
  /** Guest-reported link telemetry (ABR v2 input). */
  type VideoLinkReport = {
    /** Bytes/s the phone actually received, as kbps. */
    recvKbps: number;
    /** Smoothed one-way delay: host capture → guest arrival (clock-synced). */
    owdMs: number;
    /** Rolling minimum of the same measure — the queue-free floor. */
    owdMinMs: number;
    /** Frames the phone assembled in the window (0 ⇒ nothing is arriving). */
    fps: number;
    /** Frames waiting in the decoder (a persistent backlog is decoder-bound). */
    queue: number;
    /** Raw loss (0…1) on the STUDIO audio channel over 5 s; −1 = no signal (R6). */
    loss?: number;
    /** Packets missing from that window. */
    lossN?: number;
    /** Base RTT (ms): the lowest of the guest's recent clock pings. */
    rttMs?: number;
    /** R7: the guest's delay-gradient state (GCC trendline) and its trend/threshold. */
    bw?: "normal" | "overuse" | "underuse";
    trend?: number;
    thr?: number;
  };
  /** True while fresh guest reports are arriving (an old guest sends none). */
  let vsAt = 0;
  let vsRecvKbps = 0;
  let vsQueueMs = 0;
  let vsBw = "";
  let vsTrend = 0;
  let vsThr = 0;
  /** The queue EWMA holds a real value (0 is a legitimate reading). */
  let vsSeeded = false;
  let vsFps = 0;
  let vsDecoderQueue = 0;
  /** Rate last proven to overuse the link; cleared by a clean stretch. */
  let abrCeilKbps = 0;
  let abrCleanSince = 0;
  let abrLastMoveAt = 0;
  let abrLastFpsMoveAt = 0;
  /** Standing queue (ms) above which we treat the link as overused. */
  const ABR_QUEUE_HIGH_MS = 110;
  /** ...and below which it is provably clean and we may probe upward. */
  const ABR_QUEUE_LOW_MS = 45;
  /**
   * R7: a delay-gradient overuse (the queue is GROWING) is acted on once there is
   * also this much standing queue. The gradient alone flags the transient queue a
   * big frame makes on a clean link; with this floor, simulated capacity drops are
   * caught in 0.25–0.5 s instead of 0.5–1 s, with no false cuts on a clean link
   * with 6× frames (src/lib/trendline.test.ts).
   */
  const ABR_GRAD_QUEUE_MS = 30;
  /** A clean stretch this long retires the remembered ceiling entirely. */
  const ABR_CEIL_FORGET_MS = 6000;
  /** v2 owns the rate only while the guest is actually reporting. */
  const abrV2Live = () => quality.abrV2 && vsAt > 0 && Date.now() - vsAt < 3000;
  /**
   * Upper end of the guest decoder's declared bitrate range (kbps, from its DIRECT
   * opt-in; 0 = unknown). The Moto g57's low-latency AVC decoder declares 1–30 Mb/s
   * while the auto curve can ask 40 (research §2).
   */
  let guestDecoderMaxKbps = 0;
  /** Guest asked for Constrained High and its decoder says it can take it (R3). */
  let guestH264High = false;
  /** Research R4: the guest's decoder takes a 4-frame DPB, so frames the host drops
   *  are invalidated instead of answered with an IDR. Per guest, from its opt-in. */
  let guestRfi = false;
  /** Research R8: the guest's decoder takes HEVC Main (from its opt-in / vprofile). */
  let guestHevcCap = false;
  /** The native encoder is on HEVC right now (the low-bandwidth mode). */
  let guestHevc = false;
  let codecLowSince = 0;
  let codecHighSince = 0;
  let codecSwitchAt = 0;
  /**
   * Loss-aware SCTP ceiling (research R6, lossCeiling.ts): reliable SCTP can't carry
   * more than ~C_sctp under random loss, and anything above it only queues. 0 = none.
   */
  let lossCeilKbps = 0;
  /** Smoothed raw loss the guest measured on the STUDIO audio channel (−1 = unknown). */
  let vsLoss = -1;
  let vsRttMs = 0;
  /** DIRECT frames currently ride the RTP carrier (carrier.ts), not the SCTP channel.
   *  RTP has its own loss recovery and GCC, so the SCTP loss ceiling doesn't apply
   *  and the target follows GCC's estimate instead (`rtpCapKbps`, 0 = unknown). */
  let onRtpTransport = false;
  let rtpCapKbps = 0;

  /** Ask Rust for Constrained High (or back to Baseline). A change = new NVENC session + IDR. */
  const setGuestH264High = (on: boolean, why: string) => {
    // Native NVENC runs on the primary pipeline only — a pop-out host must never flip it.
    if (opts.fixedMonitor != null || on === guestH264High) return;
    guestH264High = on;
    slog("config", `H.264 ${on ? "Constrained High" : "Constrained Baseline"} (${why})`);
    try {
      void api.remoteSetH264High(on);
    } catch {
      /* not on desktop */
    }
  };

  /** Ask Rust for the 4-frame DPB (R4) or back to 1. A change = new NVENC session + IDR. */
  const setGuestRfi = (on: boolean, why: string) => {
    if (opts.fixedMonitor != null || on === guestRfi) return;
    guestRfi = on;
    slog("config", `reference-frame invalidation ${on ? "on (4-frame DPB)" : "off"} (${why})`);
    try {
      void api.remoteSetRfi(on);
    } catch {
      /* not on desktop */
    }
  };

  const setGuestHevc = (on: boolean, why: string) => {
    if (opts.fixedMonitor != null || on === guestHevc) return;
    guestHevc = on;
    codecSwitchAt = Date.now();
    slog("config", `codec ${on ? "HEVC (low-bandwidth mode)" : "H.264"} (${why})`);
    try {
      void api.remoteSetHevc(on);
    } catch {
      /* not on desktop */
    }
  };

  /**
   * R8 low-bandwidth mode. HEVC costs ~0.4 ms more encode and ~4 ms more decode on
   * the reference phone but needs 27–54 % fewer bits for the same picture, so it
   * wins only when bits are what's short: "auto" switches to it once the rate the
   * encoder is held to stays under HEVC_BELOW_KBPS, and back to H.264 once it stays
   * over H264_ABOVE_KBPS. Each switch is a new NVENC session + IDR + a decoder
   * rebuild on the guest, so it is hysteretic and at most one per CODEC_MIN_GAP_MS.
   * "h264" / "hevc" force it (HEVC only if the guest's decoder has it).
   */
  const HEVC_BELOW_KBPS = 8000;
  const H264_ABOVE_KBPS = 12000;
  const HEVC_ENTER_MS = 5000;
  const HEVC_LEAVE_MS = 10000;
  const CODEC_MIN_GAP_MS = 20000;
  /** Auto HEVC switching (off since 3.9.106 — see pickCodec). */
  const HEVC_AUTO = false;
  const pickCodec = (why: string) => {
    if (opts.fixedMonitor != null) return;
    if (!guestHevcCap || quality.codec === "h264") return setGuestHevc(false, why);
    if (quality.codec === "hevc") return setGuestHevc(true, why);
    // Auto stays on H.264 for now: on the moto g57 the automatic switch to HEVC
    // (triggered by a weak link, exactly when a stall hurts most) wedged MediaCodec
    // and forced a reconnect. HEVC is opt-in via Tune → Codec until it's proven per
    // device. The hysteresis below is kept for when auto is re-enabled.
    if (quality.codec === "auto" && !HEVC_AUTO) return setGuestHevc(false, why);
    const now = Date.now();
    const tgt = targetKbps();
    const rate = adaptKbps > 0 ? Math.min(adaptKbps, tgt) : tgt;
    if (rate < HEVC_BELOW_KBPS) {
      codecHighSince = 0;
      if (!codecLowSince) codecLowSince = now;
    } else if (rate > H264_ABOVE_KBPS) {
      codecLowSince = 0;
      if (!codecHighSince) codecHighSince = now;
    } else {
      codecLowSince = 0;
      codecHighSince = 0;
    }
    if (now - codecSwitchAt < CODEC_MIN_GAP_MS) return;
    if (!guestHevc && codecLowSince && now - codecLowSince >= HEVC_ENTER_MS) {
      setGuestHevc(true, `auto: ${Math.round(rate)}k < ${HEVC_BELOW_KBPS}k for ${HEVC_ENTER_MS / 1000}s`);
    } else if (guestHevc && codecHighSince && now - codecHighSince >= HEVC_LEAVE_MS) {
      setGuestHevc(false, `auto: ${Math.round(rate)}k > ${H264_ABOVE_KBPS}k for ${HEVC_LEAVE_MS / 1000}s`);
    }
  };

  /** Target ceiling from the Tune panel (or auto curve), capped by the guest's decoder and the link's loss. */
  const targetKbps = () => {
    let t = quality.bitrate > 0 ? quality.bitrate : Math.round(bitrateFor(quality) / 1000);
    // 10 % under the declared maximum: NVENC's 1-frame VBV overshoots low-ish targets.
    if (guestDecoderMaxKbps > 0) t = Math.min(t, Math.round(guestDecoderMaxKbps * 0.9));
    if (onRtpTransport) {
      // RTP carrier: GCC owns congestion control; stay a little under its estimate
      // so the pacer never queues (its queue is latency). No SCTP loss ceiling here.
      if (rtpCapKbps > 0) t = Math.min(t, Math.max(rtpCapKbps, Math.max(500, quality.minBitrateKbps)));
      return t;
    }
    // The loss ceiling never undercuts the user's Tune floor, and goes stale with the reports.
    if (lossCeilKbps > 0 && Date.now() - vsAt < 3000) {
      t = Math.min(t, Math.max(lossCeilKbps, Math.max(500, quality.minBitrateKbps)));
    }
    return t;
  };

  // ---- R7: NVENC overshoot correction (overshoot.ts) ------------------------
  // ULL rate control over-delivers low targets on busy content (3 Mb/s asked came
  // out as 4.5). The ABR decides what should ACTUALLY reach the wire, so every
  // command to NVENC is divided by the overshoot it measurably has.
  const overshoot = new OvershootEstimator();
  const nvencCommandKbps = (kbps: number) => overshoot.command(kbps);
  const noteEncodedBytes = (n: number, key: boolean, paused: boolean) => {
    const moved = overshoot.note(n, key, paused, performance.now());
    if (moved === null) return;
    slog("abr", `NVENC overshoot ×${moved.toFixed(2)} (cmd ${overshoot.cmdKbps}k for ${adaptKbps}k)`);
    pushAdaptBitrate(true);
  };

  /** Push the live encode bitrate to Rust (+ WebCodecs) when adapt moved enough. */
  const pushAdaptBitrate = (force = false) => {
    const tgt = targetKbps();
    if (adaptKbps <= 0) adaptKbps = tgt;
    const now = Date.now();
    if (!force && now - lastAdaptPush < 400) return;
    lastAdaptPush = now;
    // Floor must never exceed the Tune target — clamp(x, 1500, 1000) collapses
    // to 1000 and the shed path then "raises" to 1500 and fights itself
    // (seen as `shed 1000k → 1500k` spam with targetKbps=1000).
    const floor = Math.max(500, quality.minBitrateKbps);
    const lo = Math.min(floor, tgt);
    const hi = Math.max(lo, tgt);
    const kbps = Math.round(clamp(adaptKbps, lo, hi));
    adaptKbps = kbps;
    try {
      api.remoteSetCaptureQuality(
        quality.maxW,
        Math.round(adaptFps),
        jpegForRtc(quality.jpeg, quality.jpegCap),
        CONTENT_NUM[quality.mode] ?? 0,
        nvencCommandKbps(kbps),
        quality.encPreset,
        quality.encMultipass,
      );
    } catch {
      /* not on desktop */
    }
    // Keep the canvas/WebCodecs encoder (fallback path) on the same budget.
    applyBitrate();
  };

  /**
   * Restore the Tune target after a real setting edit or a proven false
   * soft-congestion cycle.  This deliberately uses the same live reconfigure
   * path as the FPS/resolution/bitrate controls, which is why a tiny slider
   * nudge used to recover the stream immediately.
   */
  const resetAdaptiveTarget = (reason: string, reapply = true) => {
    adaptKbps = targetKbps();
    adaptFps = quality.fps;
    probeCeilKbps = 0;
    adaptCleanSince = 0;
    lastSkipAt = 0;
    softBackpressureSince = 0;
    abrCeilKbps = 0;
    abrCleanSince = 0;
    abrLastMoveAt = 0;
    vsSeeded = false;
    vsQueueMs = 0;
    slog("adapt", `reset to target ${adaptKbps}k (${reason})`);
    if (reapply) pushAdaptBitrate(true);
  };

  /**
   * Shed or restore bitrate from the video-channel backlog. Called from the
   * send path (on skip) and the capstats tick (periodic).
   */
  // When the send path last had to skip a frame (backpressure). Ease-back holds
  // off for a few seconds after this so the bitrate doesn't climb straight back
  // into the overshoot that caused the skip — that climb-skip-climb sawtooth is
  // what reads as "the stream hitches every couple of seconds" in motion scenes.
  let lastSkipAt = 0;
  // The bitrate that last provably exceeded the link (it caused a skip-cut).
  // Without this memory the ease-back climbed 5%/1.2s straight back to the same
  // overshoot, and the ONLY thing that stopped the climb was another skipped
  // frame — i.e. a visible blocky artifact plus a recovery IDR, every ~5-6s, in
  // a perfectly periodic sharp→mushy→reset cycle on any link slower than the
  // Tune target. Near/above this ceiling the probe slows to a crawl, so the
  // "does the link have more?" question stops being answered with user-visible
  // damage. Decays upward slowly so genuinely improved links are re-discovered.
  let probeCeilKbps = 0;
  let lastCeilDecayAt = Date.now();
  let lastFillTrimAt = 0;
  /** Coalesce stacked adapt cuts — in-flight frames after a pause used to
   *  each take 15% in the same millisecond (16M→9M in one tick). */
  let lastShedAt = 0;
  /** EWMA of on-wire frame sizes — budget floor tracks real frame scale. */
  let ewmaFrameBytes = 8 * 1024;

  const noteFrameBytes = (n: number) => {
    if (n < 64) return;
    ewmaFrameBytes = ewmaFrameBytes <= 0 ? n : ewmaFrameBytes * 0.85 + n * 0.15;
  };

  /**
   * Video-channel send budget in BYTES. Bound by TIME so standing latency stays
   * frame-scale on slow links, but NEVER below ~2.5 recent frames / 32KB — a
   * floor of 8KB at 1.5 Mbps made every normal P-frame look like congestion,
   * pause-flapping the encoder and pinning adapt at the mush floor forever.
   * Keyframes jump 4×. `pace` (Feel) widens the budget.
   */
  const WC_BUF_MS = 80;
  const wcBufBudget = () => {
    const pace = clamp(quality.pace, 0, 100) / 100;
    const capBytes = quality.wcBufKB * 1024 * (1 + pace);
    const kbps = adaptKbps > 0 ? adaptKbps : targetKbps();
    if (abrV2Live()) {
      // v2 protects standing latency with the delay signal, so this budget is a
      // pure safety valve: it must sit ABOVE the link's bandwidth-delay product
      // or a healthy link's normal in-flight bytes look like a backlog. Size it
      // off whichever of "what we send" and "what actually arrives" is larger,
      // and never below four real frames — the old 2.5-frame/32KB floor is what
      // the BDP kept exceeding.
      const linkKbps = Math.max(kbps, vsRecvKbps);
      const timeBytes = (linkKbps * WC_BUF_MS * 2 * (1 + pace)) / 8;
      const floorBytes = Math.max(64 * 1024, Math.round(ewmaFrameBytes * 4));
      return Math.min(capBytes * 2, Math.max(floorBytes, timeBytes));
    }
    const timeBytes = (kbps * WC_BUF_MS * (1 + pace)) / 8; // kbit/s × ms / 8 = bytes
    const floorBytes = Math.max(32 * 1024, Math.round(ewmaFrameBytes * 2.5));
    return Math.min(capBytes, Math.max(floorBytes, timeBytes));
  };

  /** Absolute backlog that counts as "real" congestion (not one fat frame). */
  const congestionBytes = () => Math.max(24 * 1024, Math.round(ewmaFrameBytes * 2));

  /**
   * One guest link report → one control decision. Delay-gradient AIMD:
   * shrink toward what the receiver measured when we are queueing, climb while
   * the link is provably clean, and forget the ceiling after a clean stretch so
   * the full Tune target is always re-reached on a network that can carry it.
   */
  const adaptFromReport = (r: VideoLinkReport) => {
    const now = Date.now();
    vsAt = now;
    vsFps = r.fps;
    vsDecoderQueue = r.queue;
    vsRecvKbps = vsRecvKbps <= 0 ? r.recvKbps : vsRecvKbps * 0.7 + r.recvKbps * 0.3;
    const queueMs = Math.max(0, r.owdMs - r.owdMinMs);
    // Plain EWMA once seeded. Re-seeding whenever the smoothed value happened to
    // reach exactly 0 would let a single spike jump straight to a cut — the
    // smoothing exists precisely so one sample cannot decide anything.
    vsQueueMs = vsSeeded ? vsQueueMs * 0.6 + queueMs * 0.4 : queueMs;
    vsSeeded = true;
    vsBw = r.bw ?? "";
    vsTrend = r.trend ?? 0;
    vsThr = r.thr ?? 0;
    // R6: loss-aware ceiling. Applies to v1 and v2 alike (it caps the target, not
    // the controller). Needs ≥2 lost packets in the guest's 5 s window, so one
    // stray Wi-Fi drop can't cap the stream.
    if (r.loss != null && r.loss >= 0 && r.rttMs != null && r.rttMs > 0) {
      vsLoss = vsLoss < 0 ? r.loss : vsLoss * 0.7 + r.loss * 0.3;
      vsRttMs = r.rttMs;
      const ceil = (r.lossN ?? 0) >= 2 ? lossCeilingKbps(vsLoss, vsRttMs) : 0;
      if ((ceil > 0) !== (lossCeilKbps > 0) || (ceil > 0 && Math.abs(ceil - lossCeilKbps) > lossCeilKbps * 0.2)) {
        slog(
          "abr",
          ceil > 0
            ? `loss ${(vsLoss * 100).toFixed(2)}% rtt ${Math.round(vsRttMs)}ms → SCTP ceiling ${ceil}k (C ${Math.round(sctpCapacityKbps(vsLoss, vsRttMs))}k)`
            : "loss cleared — SCTP ceiling lifted",
        );
      }
      lossCeilKbps = ceil;
      // Tightened under the live rate: bring the encoder down now (self-rate-limited).
      if (ceil > 0 && adaptKbps > targetKbps()) pushAdaptBitrate();
    } else if (r.loss != null && r.loss < 0) {
      // Guest has no loss signal (STUDIO audio off / sound muted) — no ceiling.
      vsLoss = -1;
      lossCeilKbps = 0;
    }
    if (!quality.abrV2) return;
    const tgt = targetKbps();
    if (adaptKbps <= 0) adaptKbps = tgt;
    const floor = Math.min(Math.max(500, quality.minBitrateKbps), tgt);
    // Frames stopped arriving entirely — that is a stall, not a rate problem,
    // and the stall watchdogs own it. Cutting here would only make recovery
    // slower once the link returns.
    if (r.fps <= 0) return;
    // One move per ~400ms: reports arrive at 4Hz and each change costs the
    // encoder a reconfigure.
    if (now - abrLastMoveAt < 400) return;

    const gradOveruse = quality.abrGradient && r.bw === "overuse" && vsQueueMs > ABR_GRAD_QUEUE_MS;
    if (vsQueueMs > ABR_QUEUE_HIGH_MS || gradOveruse) {
      abrLastMoveAt = now;
      abrCleanSince = 0;
      // GCC's decrease: the new rate comes from what the receiver MEASURED, not
      // from a fraction of our own (possibly fantasy) target. Reaching this
      // branch means a queue is building, which means we ARE filling the link,
      // which is what makes the receive rate a capacity estimate rather than
      // just "how busy the screen is".
      //
      // Bounded to half per step anyway: one bad sample (a radio blip on an
      // otherwise idle screen can show a low receive rate AND a delay spike)
      // must not be able to collapse the rate in a single move. Recovery from
      // an over-cut is ~1s per halving on the clean ramp; recovery from a
      // collapse used to be a reconnect.
      const measured = vsRecvKbps > 0 ? vsRecvKbps * 0.85 : adaptKbps * 0.85;
      const next = Math.max(floor, Math.round(Math.max(measured, adaptKbps * 0.5)));
      if (next < adaptKbps) {
        abrCeilKbps = adaptKbps;
        slog(
          "abr",
          `overuse (${vsQueueMs > ABR_QUEUE_HIGH_MS ? "queue" : `gradient ${r.trend}>${r.thr}`}): queue ${Math.round(vsQueueMs)}ms → ${adaptKbps}k to ${next}k (recv ${Math.round(vsRecvKbps)}k, ceil ${adaptKbps}k)`,
        );
        adaptKbps = next;
        pushAdaptBitrate(true);
      }
      return;
    }

    // R7: the queue is draining. GCC's rate controller holds here — climbing now
    // would refill the queue it is emptying.
    if (quality.abrGradient && r.bw === "underuse") {
      abrCleanSince = 0;
      return;
    }
    if (vsQueueMs > ABR_QUEUE_LOW_MS) {
      // In between: neither proof of congestion nor proof of headroom. Hold —
      // the single most valuable thing a delay controller does is NOT move here.
      abrCleanSince = 0;
      return;
    }

    // Provably clean. Give frame rate back first (it is the most visible loss),
    // then climb the bitrate.
    if (abrCleanSince === 0) abrCleanSince = now;
    if (
      quality.adaptiveFps &&
      adaptFps < quality.fps &&
      now - abrCleanSince >= 700 &&
      now - abrLastFpsMoveAt >= 700
    ) {
      abrLastFpsMoveAt = now;
      abrLastMoveAt = now;
      adaptFps = Math.min(quality.fps, adaptFps + 3);
      slog("abr", `clean: fps restore → ${adaptFps}`);
      pushAdaptBitrate(true);
      return;
    }
    // A sustained clean stretch retires the ceiling outright. Without this the
    // rate converges just under whatever a single radio blip once proved, and
    // stays there for the rest of the session.
    if (abrCeilKbps > 0 && now - abrCleanSince >= ABR_CEIL_FORGET_MS) {
      slog("abr", `clean ${Math.round((now - abrCleanSince) / 1000)}s — ceiling ${abrCeilKbps}k retired`);
      abrCeilKbps = 0;
    }
    if (adaptKbps >= tgt) return;
    abrLastMoveAt = now;
    // Multiplicative while there is real room, additive on final approach to a
    // known ceiling — the classic "ramp fast, converge gently" shape.
    const nearCeil = abrCeilKbps > 0 && adaptKbps >= abrCeilKbps * 0.85;
    const next = Math.min(
      tgt,
      nearCeil ? adaptKbps + Math.max(150, Math.round(adaptKbps * 0.03)) : Math.round(adaptKbps * 1.12 + 150),
    );
    if (next !== adaptKbps) {
      slog(
        "abr",
        `clean: queue ${Math.round(vsQueueMs)}ms → raise ${adaptKbps}k to ${next}k (target ${tgt}k${abrCeilKbps ? `, ceil ${abrCeilKbps}k` : ""})`,
      );
      adaptKbps = next;
      pushAdaptBitrate(true);
    }
  };

  const adaptFromBuffer = (buffered: number, maxBuffered: number, hardDrop: boolean) => {
    const tgt = targetKbps();
    if (adaptKbps <= 0) adaptKbps = tgt;
    if (abrV2Live()) {
      // The receiver report owns the rate. Queue depth stays useful as a FAST
      // signal — it reacts in milliseconds where a delay measurement needs a
      // couple of reports — but only a genuine hard drop (4× budget: the wire
      // truly is not taking frames) is allowed to move the bitrate here, and it
      // moves it once, not on every frame of the burst. Soft fill is ignored
      // outright: reading normal in-flight bytes as congestion is the bug v2
      // exists to remove.
      if (!hardDrop) return;
      const now = Date.now();
      lastSkipAt = now;
      if (now - lastShedAt < 700) return;
      lastShedAt = now;
      const floor = Math.min(Math.max(500, quality.minBitrateKbps), tgt);
      const next = Math.max(floor, Math.round(adaptKbps * 0.8));
      if (next < adaptKbps) {
        abrCeilKbps = adaptKbps;
        abrCleanSince = 0;
        slog("abr", `hard drop at ${Math.round(buffered / 1024)}KB → ${adaptKbps}k to ${next}k`);
        adaptKbps = next;
        pushAdaptBitrate(true);
      }
      return;
    }
    const fill = maxBuffered > 0 ? buffered / maxBuffered : 0;
    const now = Date.now();
    const realBacklog = buffered >= congestionBytes();
    // Soft fills are allowed to protect latency, but a long-lived, sub-pause
    // soft-only state with no hard drop is usually SCTP batching, not exhausted
    // bandwidth. Previously it kept trimming/restoring forever
    // until a user changed any target slider, which reset this controller.
    if (hardDrop) {
      softBackpressureSince = 0;
    } else if (fill > 0.35 && realBacklog) {
      if (softBackpressureSince === 0) softBackpressureSince = now;
    } else if (fill < 0.12 && buffered < congestionBytes()) {
      softBackpressureSince = 0;
    }

    const needsRearm = adaptKbps < tgt * 0.9 || adaptFps < quality.fps;
    if (
      !hardDrop &&
      fill < 0.75 &&
      softBackpressureSince > 0 &&
      needsRearm &&
      now - softBackpressureSince >= SOFT_ADAPT_REARM_MS &&
      now - lastSkipAt >= SOFT_ADAPT_REARM_MS &&
      now - lastSoftRearmAt >= SOFT_ADAPT_REARM_COOLDOWN_MS
    ) {
      lastSoftRearmAt = now;
      resetAdaptiveTarget("soft-only rearm");
      return;
    }
    // Forget the ceiling gradually. A drained channel after a few seconds with
    // no HARD drop means the ceiling was a radio blip, not capacity — clear it
    // so we don't crawl 1%/tick out of a false 1.5 Mbps prison.
    if (probeCeilKbps > 0) {
      const cleanIdle = fill < 0.05 && buffered < 4096 && now - lastSkipAt > 4000;
      if (cleanIdle) {
        probeCeilKbps = 0;
        lastCeilDecayAt = now;
        slog("adapt", `probe ceiling cleared (clean idle, target ${tgt}k)`);
      } else {
        const interval = now - lastSkipAt > 3000 && fill < 0.12 ? 3_000 : 10_000;
        const factor = now - lastSkipAt > 3000 && fill < 0.12 ? 1.12 : 1.04;
        if (now - lastCeilDecayAt > interval) {
          lastCeilDecayAt = now;
          probeCeilKbps = Math.round(probeCeilKbps * factor);
          if (probeCeilKbps >= tgt) {
            probeCeilKbps = 0;
            slog("adapt", `probe ceiling cleared (target ${tgt}k)`);
          }
        }
      }
    }
    if (hardDrop || (fill > 0.55 && realBacklog)) {
      // Hard drops (4× budget / shed encoded frame) cut deeper and pin the
      // probe ceiling. Fill-based sheds are softer and do NOT pin the ceiling —
      // phone Wi-Fi bursts are not proof the link can't carry the Tune target.
      if (hardDrop) {
        lastSkipAt = now;
        probeCeilKbps = probeCeilKbps > 0 ? Math.min(probeCeilKbps, adaptKbps) : adaptKbps;
        lastCeilDecayAt = now;
      }
      // One cut per half-second — stacked in-flight frames must not compound.
      if (now - lastShedAt < 500) {
        adaptCleanSince = 0;
        return;
      }
      lastShedAt = now;
      const minAdaptiveFps = Math.max(20, Math.round(quality.fps * 0.45));
      const canEaseFps = quality.adaptiveFps && adaptFps > minAdaptiveFps;
      if (canEaseFps) {
        const nextFps = Math.max(minAdaptiveFps, adaptFps - (hardDrop ? 5 : 2));
        if (nextFps !== adaptFps) slog("adapt", `fps ${adaptFps} → ${nextFps} (${hardDrop ? "hard-drop" : "fill"})`);
        adaptFps = nextFps;
      }
      const cut = canEaseFps ? 0.97 : hardDrop ? 0.85 : 0.94;
      const floor = Math.max(500, quality.minBitrateKbps);
      const lo = Math.min(floor, tgt);
      const next = Math.max(lo, Math.round(adaptKbps * cut));
      if (next !== adaptKbps) {
        slog(
          "adapt",
          `shed ${adaptKbps}k → ${next}k (${hardDrop ? "hard-drop" : "fill"} fill=${fill.toFixed(2)} buf=${Math.round(buffered / 1024)}KB ceil=${probeCeilKbps}k)`,
        );
      }
      adaptKbps = next;
      adaptCleanSince = 0;
      pushAdaptBitrate();
    } else if (fill < 0.12 && buffered < congestionBytes() && now - lastSkipAt > 2000) {
      if (adaptCleanSince === 0) adaptCleanSince = now;
      // Buffer callbacks run once per frame. The old "two clean ticks" ramp was
      // therefore 33ms at 60fps and jumped 11→16 Mbps in under a second, straight
      // back into pause. Make recovery wall-clock based so every target fps
      // converges at the same deliberate rate.
      const farBelow = adaptKbps < tgt * 0.5;
      const raiseEvery = farBelow ? 700 : 1200;
      if (quality.adaptiveFps && adaptFps < quality.fps && adaptKbps >= tgt * 0.7 && now - adaptCleanSince >= 1400) {
        adaptFps = Math.min(quality.fps, adaptFps + 2);
        adaptCleanSince = now;
        slog("adapt", `fps restore → ${adaptFps}`);
        pushAdaptBitrate(true);
        return;
      }
      if (now - adaptCleanSince >= raiseEvery && adaptKbps < tgt) {
        const nearCeil = probeCeilKbps > 0 && adaptKbps >= probeCeilKbps * 0.9;
        const next = Math.min(
          tgt,
          farBelow
            ? Math.round(adaptKbps * 1.1 + 100)
            : nearCeil
              ? Math.round(adaptKbps * 1.02 + 25)
              : Math.round(adaptKbps * 1.05 + 50),
        );
        if (Math.floor(next / 2000) !== Math.floor(adaptKbps / 2000) || next === tgt) {
          slog("adapt", `raise ${adaptKbps}k → ${next}k (target ${tgt}k ceil=${probeCeilKbps}k)`);
        }
        adaptKbps = next;
        adaptCleanSince = now;
        pushAdaptBitrate();
      }
    } else {
      adaptCleanSince = 0;
      // Mid-band: accumulating but not critical. Trim gently; do NOT pin ceil.
      if (fill > 0.35 && realBacklog && now - lastFillTrimAt > 1000) {
        lastFillTrimAt = now;
        const floor = Math.max(500, quality.minBitrateKbps);
        const lo = Math.min(floor, tgt);
        const next = Math.max(lo, Math.round(adaptKbps * 0.97));
        if (next !== adaptKbps) slog("adapt", `trim ${adaptKbps}k → ${next}k (fill=${fill.toFixed(2)})`);
        adaptKbps = next;
        pushAdaptBitrate();
      }
    }
  };

  // When set, composited frames are diverted from the WebRTC generator track into
  // the WebCodecs encoder → "video" data channel (the guest opted in with
  // {type:"vmode",mode:"wc"}). Owned by the current peer session (startPeer).
  let wcSink: ((canvas: HTMLCanvasElement, identity?:CaptureIdentity|null) => void) | null = null;
  let currentViewHost:HostViewSession|null=null;
  let epochVideoHost:EpochVideoHost|null=null;
  let captureFeeds:CaptureVideoFeed|null=null;
  let activeVideoPc:RTCPeerConnection|null=null;
  let currentPresenceHandshake:()=>import('./remoteProtocol').RemoteHandshake|null=()=>null;
  /** Tear down the current session's WebCodecs encoder (set by startPeer). */
  let wcStop: (() => void) | null = null;
  /**
   * Set by startPeer while the guest is on DIRECT. When Rust is encoding natively
   * (NVENC), frames arrive already H.264 and go straight out this sink — the canvas,
   * the JPEG decode and the WebCodecs encoder are all bypassed. Null ⇒ Rust must send
   * JPEG (the RTC track needs real pixels to composite).
   */
  let nativeSink:
    | ((payload: Uint8Array<ArrayBuffer>, key: boolean, w?: number, h?: number, tsMs?: number, fast?: boolean, frameId?: number, rfiClean?: boolean, identity?:CaptureIdentity|null) => void)
    | null = null;
  /** True once Rust has told us (via the frame container) that it's encoding natively. */
  let nativeActive = false;
  let nativeDeliveryMs = 0;
  let captureEpoch = 0;
  let captureGeneration:number|undefined;
  let restoreCaptureMode: (() => Promise<void>) | null = null;

  const stopCapture = (): Promise<void> => {
    captureEpoch++;
    const generation=captureGeneration;captureGeneration=undefined;
    try {
      if(opts.fixedMonitor==null&&generation===undefined)return Promise.resolve();
      return (opts.fixedMonitor != null ? api.remoteStopAuxCapture(opts.fixedMonitor) : api.remoteStopCapture(generation)).catch(() => {});
    } catch {
      /* not on desktop / already stopped */
      return Promise.resolve();
    }
  };

  // The cap actually applied to the sender (bps), surfaced in HostLiveStats so
  // the Remote page shows the phone's bitrate knob taking effect.
  let appliedCapBps = 0;
  const applyBitrate = () => {
    if (!videoSender) return;
    const sender = videoSender;
    // A manual bitrate (kbps) from the phone overrides the auto estimate.
    const steadyBps = quality.bitrate > 0 ? quality.bitrate * 1000 : bitrateFor(quality);
    // Chromium's HW H.264 encoder inserts a large IDR ~every 1s at ≥720p (see
    // Flashphoner / discuss-webrtc). Without headroom the RTP pacer queues behind
    // that spike → a visible hitch every second while data-channel input stays
    // smooth. Leave ~40% above the steady-state estimate so IDRs clear promptly
    // (Tune panel can change bitrateHeadroom).
    const capBps = Math.round(steadyBps * quality.bitrateHeadroom);
    const p = sender.getParameters();
    if (!p.encodings || p.encodings.length === 0) p.encodings = [{}];
    p.encodings[0].maxBitrate = capBps;
    p.encodings[0].maxFramerate = Math.round(adaptFps);
    // Chromium accepts minBitrate on encodings even though it isn't in the W3C
    // IDL — floor BWE so screen share can't collapse to ~200kbps. Best-effort.
    const minBps = Math.min(Math.round(capBps * 0.25), 3_000_000);
    (p.encodings[0] as RTCRtpEncodingParameters & { minBitrate?: number }).minBitrate = Math.max(
      quality.minBitrateKbps * 1000,
      minBps,
    );
    // Bias the transport toward the screen video: bandwidth allocation over the
    // other channels and DSCP marking on networks that honor it.
    p.encodings[0].priority = "high";
    p.encodings[0].networkPriority = "high";
    // Under bandwidth pressure: text mode keeps resolution (readability), video
    // mode keeps frame rate (smoothness). See mst-content-hint / degradationPreference.
    p.degradationPreference = trackTuning(quality.mode).degrade;
    sender
      .setParameters(p)
      .then(() => {
        appliedCapBps = capBps;
      })
      .catch((err) => {
        // Retry with only the bitrate cap: maxFramerate/degradationPreference can
        // be the unsupported part, and one bad field rejects the whole call.
        console.warn("[remote] setParameters failed, retrying bitrate-only:", err);
        try {
          const p2 = sender.getParameters();
          if (p2.encodings && p2.encodings.length > 0) {
            p2.encodings[0].maxBitrate = capBps;
            sender
              .setParameters(p2)
              .then(() => {
                appliedCapBps = capBps;
              })
              .catch((e2) => console.warn("[remote] bitrate-only setParameters failed:", e2));
          }
        } catch (e2) {
          console.warn("[remote] setParameters retry threw:", e2);
        }
      });
  };

  /** Apply the content-mode hint to the live video track (sharp text vs motion). */
  const applyContentHint = () => {
    if (!videoTrack) return;
    try {
      (videoTrack as MediaStreamTrack & { contentHint: string }).contentHint = trackTuning(quality.mode).hint;
    } catch {
      /* not supported */
    }
  };

  // ---- loopback media pipe (see mediaPipe.ts / src-tauri/src/remote/pipe.rs) ----
  // Frames, audio and input ride a 127.0.0.1 WebSocket instead of Tauri's
  // UI-thread IPC. Strictly an optimisation: any failure keeps the Channel/invoke
  // paths, and a pipe that dies mid-stream latches `pipeBroken` so this host
  // stays on the Channel instead of flapping between transports.
  let pipeEndpoint: PipeEndpoint | null | undefined; // undefined = not asked yet
  let pipeBroken = false;
  let videoPipe: MediaPipe | null = null;
  let audioPipe: MediaPipe | null = null;
  const pipeEndpointOnce = async (): Promise<PipeEndpoint | null> => {
    if (pipeBroken) return null;
    if (pipeEndpoint === undefined) {
      try {
        pipeEndpoint = await api.remotePipeInfo();
      } catch {
        pipeEndpoint = null; // not on desktop / older backend
      }
    }
    return pipeBroken ? null : pipeEndpoint ?? null;
  };
  const closePipes = () => {
    videoPipe?.close();
    videoPipe = null;
    audioPipe?.close();
    audioPipe = null;
  };
  /** Forward one authorized guest input message (raw JSON text) to the injector. */
  const injectInput = (raw: string, msg: Record<string, unknown>,sessionId?:string) => {
    const p = videoPipe;
    const sent =
      !!p &&
      (opts.fixedMonitor != null ? p.injectOnRaw(opts.fixedMonitor, raw,sessionId) : p.injectRaw(raw,sessionId));
    if (sent) return;
    if (opts.fixedMonitor != null) api.remoteInjectOn(opts.fixedMonitor, msg,sessionId);
    else api.remoteInject(msg,sessionId);
  };

  /** Push focus + cursor changes to the guest (one backend call per poll). */
  const pollFocusAndCursor = async (reassertFocus: boolean) => {
    if (!dataCh || dataCh.readyState !== "open") return;
    const channel=dataCh,owner=currentViewHost;
    const st = await api.remotePollState(owner?.sessionId);
    if (dataCh!==channel||currentViewHost!==owner||!dataCh || dataCh.readyState !== "open") return;
    if (st.textField !== lastTextField) {
      lastTextField = st.textField;
      dataCh.send(JSON.stringify({ event: "focus", textField: st.textField }));
    } else if (reassertFocus && st.textField) {
      // Re-assert true so a guest that missed the edge still locks on.
      dataCh.send(JSON.stringify({ event: "focus", textField: true }));
    }
    const kind = st.cursorKind;
    const pos = st.cursorPos;
    if (kind !== lastCursorKind || (pos && (!lastCursorPos || Math.abs(pos[0] - lastCursorPos[0]) > 0.0005 || Math.abs(pos[1] - lastCursorPos[1]) > 0.0005))) {
      lastCursorKind = kind;
      lastCursorPos = pos;
      const source = Date.now() - lastRemotePointerAt < 700 ? "remote" : "desktop";
      dataCh.send(JSON.stringify({ event: "cursor", kind, x: pos?.[0], y: pos?.[1], source,selectedDisplayId:st.cursorDisplayId }));
    }
  };

  // Rapid focus re-checks right after a click, so the guest can latch its
  // Surface Keyboard / IME during the same user-gesture window. Quest caret
  // detection can lag, so we probe longer/faster than a single poll. Coalesced:
  // a burst of clicks restarts one probe instead of stacking one per click.
  let pokeTimer: number | null = null;
  let pokeLeft = 0;
  const pokeFocus = () => {
    pokeLeft = 10;
    if (pokeTimer !== null) return;
    const tick = async () => {
      pokeTimer = null;
      try {
        await pollFocusAndCursor(true);
      } catch {
        /* ignore */
      }
      if (--pokeLeft > 0) pokeTimer = window.setTimeout(tick, 80);
    };
    pokeTimer = window.setTimeout(tick, 16);
  };

  const stopAudio = () => {
    try {
      api.remoteStopAudio();
    } catch {
      /* not on desktop / already stopped */
    }
    try {
      audioNode?.disconnect();
    } catch {
      /* ignore */
    }
    audioNode = null;
    audioCtx?.close().catch(() => {});
    audioCtx = null;
    audioTrack?.stop();
    audioTrack = null;
  };

  const teardownPeer = () => {
    visibilityRecoveryCleanup?.();
    visibilityRecoveryCleanup = null;
    if (focusTimer) {
      clearInterval(focusTimer);
      focusTimer = null;
    }
    wcStop?.();
    wcStop = null;
    // Kill every session-owned timer, including ones belonging to a start that
    // lost a race and is no longer reachable through the single-slot hooks.
    runSessionCleanups();
    currentViewHost?.close();currentViewHost=null;epochVideoHost?.close();epochVideoHost=null;captureFeeds?.close();captureFeeds=null;activeVideoPc=null;currentPresenceHandshake=()=>null;
    stopCapture();
    stopAudio();
    closePipes();
    if (pokeTimer !== null) {
      window.clearTimeout(pokeTimer);
      pokeTimer = null;
    }
    videoWriter?.close().catch(() => {});
    videoWriter = null;
    videoTrack?.stop();
    videoTrack = null;
    videoSender = null;
    appliedCapBps = 0;
    dataCh = null;
    pc?.close();
    pc = null;
    activeSessionId = undefined;
    lastOfferSentAt = 0;
    pendingGuestCandidates = [];
    lastTextField = false;
    lastCursorKind = "";
    lastCursorPos = null;
    opts.onClients?.(0);
    opts.onStats?.(null);
  };

  /**
   * Build a WebRTC video track fed by Rust-captured JPEG frames: the capture
   * thread streams frames over a binary channel → we decode + draw to a canvas →
   * each finished frame is pushed straight into the encoder, which
   * hardware-encodes with inter-frame compression and adaptive bitrate.
   */
  const buildVideoTrack = async (): Promise<{ track: MediaStreamTrack; start: () => Promise<void> } | null> => {
    let feedEpoch = -1;
    let feedGeneration: number | null = null;
    const owner=currentViewHost;
    const ownsCapture=()=>!stopped&&currentViewHost===owner;
    const feeds=new CaptureVideoFeed(()=>quality.fps,()=>!stopped&&feedEpoch===captureEpoch&&currentViewHost===owner,(canvas,identity)=>{
      if(!wcSink)return false;if(!nativeActive)wcSink(canvas,identity);return true;
    },(identity,track)=>{if(currentViewHost===owner&&feedEpoch===captureEpoch)void epochVideoHost?.stage(identity,track);});
    captureFeeds?.close();captureFeeds=feeds;
    // A pipe callback belongs to the feed that opened it. A track rebuild must
    // not reuse a socket still dispatching into the retired feed's epoch gate.
    videoPipe?.close();videoPipe=null;
    const ch=new Channel<ArrayBuffer>();
    const onFrameBytes=(bytes:ArrayBuffer)=>{
      const packet=parseCapturePacket(bytes);if(!packet)return;
      const frame=parseNativeFrame(packet.payload);
      try{
        if(feedEpoch!==captureEpoch||currentViewHost!==owner)return;
        const identity=packet.identity;
        if(identity&&!owner?.observe(identity))return;
        if(!identity&&supportsRemote(currentPresenceHandshake(),'view-epoch-input-v1'))return;
        feeds.select(identity);
        if(frame){
          if(frame.fast&&frame.generation!==feedGeneration)return;
          nativeActive=true;nativeDeliveryMs=frame.hostAgeMs;
          nativeSink?.(frame.payload,frame.key,frame.w,frame.h,frame.timestamp,frame.fast,frame.frameId,frame.rfiClean,identity);return;
        }
        nativeActive=false;feeds.paint(packet.payload,identity);
      }finally{
        // Even rejected/retired GE identities return the inner GN credit. The
        // source identity gate cannot disable the two-packet native window.
        if(frame?.fast&&!videoPipe?.ack(frame.generation,frame.sequence))void api.remoteAckNativeFrame(frame.generation,frame.sequence).catch(()=>{});
      }
    };
    ch.onmessage=buf=>onFrameBytes(buf as unknown as ArrayBuffer);
    const track=feeds.track;
    feeds.setContentHint(trackTuning(quality.mode).hint);
    // Capture is DEFERRED: the track is added to the offer immediately (so no
    // renegotiation), but the Rust screen capture only starts once the guest is
    // authorized. Until then the track carries no frames, so the phone sees nothing.
    //
    // NOTE: a native `getDisplayMedia` fast path was tried here (GPU capture +
    // encode, zero JPEG/IPC overhead) but reverted — WebView2's
    // `--auto-select-desktop-capture-source` flag did not reliably match the screen
    // source, so the OS "Choose what to share" picker popped up on the host every
    // connection. The Rust DXGI pipeline (persistent duplication + GPU downscale +
    // parallel encode) needs no picker and is already heavily optimized.
    const start = async (): Promise<void> => {
      if(!ownsCapture())return;
      const startedEpoch = ++captureEpoch;
      feedEpoch = startedEpoch;
      // Reuse a live pipe across capture restarts; open one if we have none.
      if (videoPipe && !videoPipe.open) videoPipe = null;
      if (!videoPipe) {
        const ep = await pipeEndpointOnce();
        if (!ownsCapture() || startedEpoch !== captureEpoch) return;
        if (ep) {
          const pipe = await MediaPipe.open(ep, (buf) => {
            if (videoPipe === pipe) onFrameBytes(buf);
          });
          if (!ownsCapture() || startedEpoch !== captureEpoch) {
            pipe?.close();
            return;
          }
          if (pipe) {
            videoPipe = pipe;
            pipe.onClose(() => {
              if (videoPipe !== pipe) return;
              videoPipe = null;
              pipeBroken = true;
              slog("pipe", "media pipe closed mid-stream — restarting capture on the Tauri channel");
              // Only if this capture is still the live one (not torn down/replaced).
              if (ownsCapture() && feedEpoch === captureEpoch) void start().catch(() => {});
            });
          }
        }
      }
      if (!ownsCapture() || startedEpoch !== captureEpoch) return;
      const pipeId = videoPipe?.id;
      if (opts.fixedMonitor != null) {
        await api.remoteStartAuxCapture(opts.fixedMonitor, ch, quality.maxW, quality.fps, jpegForRtc(quality.jpeg, quality.jpegCap), pipeId);
      } else {
        const generation = await api.remoteStartCapture(ch, quality.maxW, quality.fps, jpegForRtc(quality.jpeg, quality.jpegCap), pipeId);
        if (!ownsCapture() || startedEpoch !== captureEpoch) {await api.remoteStopCapture(generation).catch(()=>{});return;}
        captureGeneration=generation;
        feedGeneration = generation;
        // Restart resets Rust to JPEG. Restore the negotiated DIRECT/fast mode
        // and both pause owners after focus recovery, resize rebuild, or watchdog.
        await restoreCaptureMode?.();
      }
    };
    return { track, start };
  };

  /**
   * Build a WebRTC **audio** track fed by Rust WASAPI-loopback PCM: float32 chunks
   * are transferred (zero-copy) into an **AudioWorklet** that jitter-buffers,
   * drift-resamples, and writes them into a `MediaStreamAudioDestinationNode`
   * whose track we add to the peer connection.
   *
   * The worklet replaced a ScriptProcessorNode on purpose (crackle fix):
   * ScriptProcessor runs its callback on the MAIN thread, so whenever a game
   * loaded the machine — or the webview was busy decoding/compositing video
   * frames — the callback missed its deadline and the phone heard crackling.
   * `AudioWorkletProcessor.process()` runs on the dedicated real-time audio
   * rendering thread, which page/game load can't jank. The buffering/resampling
   * logic lives in `audioFeeder.worklet.js`; the main thread's only remaining
   * job is forwarding chunks. **Do not move this back to ScriptProcessor.**
   *
   * DIRECT audio (phone `{type:"amode",mode:"pcm"}`) bypasses the worklet + WebRTC
   * track: PCM rides the "audio" data channel to a lean worklet on the phone —
   * closes the lag gap after NVENC made video near-instant while Opus+NetEQ stayed
   * ~150–250ms behind.
   */
  const buildAudioTrack = async (): Promise<{
    track: MediaStreamTrack;
    start: () => Promise<void>;
    setDirectSink: (ch: RTCDataChannel | null) => void;
    /** The peer's unordered zero-retransmit channel — where STUDIO packets go.
     *  Registered once when the channels exist, before any opt-in. */
    setRedundantSink: (ch: RTCDataChannel | null) => void;
    /** Negotiate the wire codec against the guest's advertised decode support.
     *  `studio` asks for the redundant 10ms low-delay wire; the returned `wire`
     *  says what the host could actually build (never assume it was granted). */
    setDirectCodec: (codecs: string[], studio?: boolean) => Promise<{ codec: "opus" | "f32"; studio: boolean }>;
    stats: () => { codec: "opus" | "f32"; dropped: number; studio: boolean };
    format: () => { sampleRate: number; channels: number } | null;
  } | null> => {
    try {
      audioCtx = new AudioContext({ sampleRate: 48000 });
    } catch {
      audioCtx = new AudioContext();
    }
    audioCtx.resume().catch(() => {}); // webview autoplay policy may suspend it
    try {
      await audioCtx.audioWorklet.addModule(audioFeederWorkletUrl);
    } catch (e) {
      console.warn("[remote] audio worklet failed to load — desktop audio disabled:", e);
      audioCtx.close().catch(() => {});
      audioCtx = null;
      return null;
    }
    const ctx = audioCtx;
    const dest = ctx.createMediaStreamDestination();
    const node = new AudioWorkletNode(ctx, "gt-pcm-feeder", {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    node.connect(dest);
    audioNode = node;
    // RTC path: wider than the phone DIRECT defaults — absorbs IPC jitter from
    // the Tauri channel under game load. Default target 90ms (was 55): game load
    // was starving the feeder into audible underrun chop on the Opus track.
    // NetEQ sits behind this anyway, so the extra cushion is free latency-wise.
    // The Tune panel can move it ("RTC aud buf") for A/B hunting.
    try {
      node.port.postMessage({
        cfg: { channels: 2, captureRate: ctx.sampleRate, ...audioEnvelope(quality.audioHostMs) },
      });
    } catch {
      /* ignore */
    }

    let directSink: RTCDataChannel | null = null;
    let liveFmt: { sampleRate: number; channels: number } | null = null;

    // ---- DIRECT audio codec (negotiated per guest) --------------------------
    /** Wire format in use: Opus packets (headered) or raw interleaved float32. */
    let audioCodec: "opus" | "f32" = "f32";
    let audioEnc: AudioEncoder | null = null;
    /** Format the live encoder was configured for. A capture-device change can
     *  hand us a new mix rate mid-session; encoding AudioData at a rate the
     *  encoder wasn't built for is garbage, so this forces a rebuild. */
    let audioEncRate = 0;
    let audioEncCh = 0;
    /** Capture rate feeding the encoder — may differ from audioEncRate when we
     *  resample 44.1k (etc.) up to 48k for Opus. 0 = no resample. */
    let audioSrcRate = 0;
    let audioResampler: StreamingAudioResampler | null = null;
    let audioSeq = 0;
    let audioTsUs = 0;
    /** Chunks refused because the channel was already full (HUD "A-drop"). */
    let audioDropped = 0;
    /** What the guest told us it can decode; replayed when the format changes. */
    let guestAudioCodecs: string[] = [];
    // ---- STUDIO wire (10ms low-delay Opus + explicit redundancy) ------------
    /** Guest asked for it (Tune). Independent of whether we could build it. */
    let studioWanted = false;
    /** ...and we actually did: 10ms frames encoding, redundant channel open. */
    let studioLive = false;
    /** Redundancy ring: the previous packets' payloads, newest first. */
    let studioPrev: Uint8Array[] = [];
    /** Unordered, zero-retransmit sink for STUDIO packets (set by startPeer). */
    let studioSink: RTCDataChannel | null = null;

    /** Bytes/sec the live DIRECT format costs on the wire. */
    const audioBytesPerSec = () => {
      if (audioCodec === "opus") return AUDIO_OPUS_BPS / 8;
      const f = liveFmt ?? { sampleRate: 48000, channels: 2 };
      return f.sampleRate * f.channels * 4;
    };

    /** True when the channel already holds "too much" queued audio. */
    const audioChBacked = () => {
      const sink = directSink;
      if (!sink) return true;
      // The wall-clock cap was built to stop RAW PCM (384 KB/s) from banking
      // seconds of stale audio. Applied to Opus it works out to ~4 KB — small
      // enough that any video-congestion ripple on the shared SCTP association
      // trips it, and the host then drops FRESH 10ms packets in clusters. Every
      // cluster is a seq-gap the guest must conceal: sustained slow-network
      // sessions turned into machine-gun concealment (the robotic chop).
      // Compressed audio gets a deep cushion (1s ≈ 16 KB — negligible); the
      // guest worklet's runaway-latency trim handles late arrivals in ONE
      // splice instead of many drops.
      const capMs = audioCodec === "opus" ? 1000 : AUDIO_MAX_BUF_MS;
      const cap = Math.max(8192, Math.round((audioBytesPerSec() * capMs) / 1000));
      return sink.bufferedAmount > cap;
    };

    const sendDirectRaw = (ab: ArrayBuffer) => {
      const sink = directSink;
      if (!sink || sink.readyState !== "open") return;
      if (audioChBacked()) {
        audioDropped++;
        return;
      }
      try {
        sink.send(ab);
      } catch {
        /* channel torn down */
      }
    };

    /** Ship one Opus packet: shared 8-byte header + payload. The header makes
     *  the stream self-describing, so a guest can never feed Opus bytes to its
     *  PCM worklet (or vice versa) across a format switch. */
    const sendOpusChunk = (chunk: EncodedAudioChunk) => {
      if (studioLive) {
        sendStudioChunk(chunk);
        return;
      }
      const sink = directSink;
      if (!sink || sink.readyState !== "open") return;
      if (audioChBacked()) {
        audioDropped++;
        return;
      }
      const buf = audioPacket(audioSeq++, chunk.byteLength);
      chunk.copyTo(new Uint8Array(buf, AUDIO_HDR_BYTES));
      try {
        sink.send(buf);
      } catch {
        /* channel torn down */
      }
    };

    /**
     * Ship one STUDIO packet: this payload plus the previous one(s), over the
     * unordered zero-retransmit channel.
     *
     * There is deliberately NO `audioChBacked()` gate here. On an unreliable
     * channel a backlog cannot build the way it does on a reliable one — SCTP
     * abandons what it cannot deliver — and dropping fresh packets host-side is
     * precisely the clustered-loss behaviour STUDIO exists to eliminate. The
     * only guard is a hard sanity ceiling for a channel that has stopped
     * draining entirely (a dead link), where sending is pointless anyway.
     */
    const sendStudioChunk = (chunk: EncodedAudioChunk) => {
      const sink = studioSink;
      if (!sink || sink.readyState !== "open") return;
      const payload = new Uint8Array(chunk.byteLength);
      chunk.copyTo(payload);
      const seq = audioSeq++;
      if (sink.bufferedAmount > 128 * 1024) {
        audioDropped++;
        // Still remember it: when the channel drains, the next packet's
        // redundant copy is what repairs this hole.
        studioPrev.unshift(payload);
        studioPrev.length = Math.min(studioPrev.length, AUDIO_STUDIO_REDUNDANCY);
        return;
      }
      const units = [payload, ...studioPrev.slice(0, AUDIO_STUDIO_REDUNDANCY)];
      try {
        sink.send(audioRedPacket(seq, units));
      } catch {
        /* channel torn down */
      }
      studioPrev.unshift(payload);
      studioPrev.length = Math.min(studioPrev.length, AUDIO_STUDIO_REDUNDANCY);
    };

    const closeAudioEncoder = () => {
      const enc = audioEnc;
      audioEnc = null;
      audioEncRate = 0;
      audioEncCh = 0;
      audioSrcRate = 0;
      audioResampler = null;
      if (!enc) return;
      try {
        if (enc.state !== "closed") enc.close();
      } catch {
        /* already gone */
      }
    };

    /** Fall back to raw PCM mid-session (encoder fault) without dropping sound. */
    const revertAudioToRaw = (why: string, e?: unknown) => {
      if (audioCodec === "f32") return;
      console.warn(`[remote] DIRECT audio → raw PCM: ${why}`, e ?? "");
      closeAudioEncoder();
      audioCodec = "f32";
      startCfgBurst();
    };

    /** Build the Opus encoder. Always at an Opus-native rate — non-native capture
     *  (44.1k) is resampled in encodeDirectAudio so we never fall back to the
     *  ~3.1 Mbps raw path that caused robotic DIRECT. */
    const buildOpusEncoder = async (
      wireRate: number,
      channels: number,
      studio: boolean,
    ): Promise<{ enc: AudioEncoder; studio: boolean } | null> => {
      if (typeof AudioEncoder === "undefined" || typeof AudioData === "undefined") return null;
      if (!AUDIO_OPUS_RATES.includes(wireRate)) return null;
      const makeCfg = (lowDelay: boolean) =>
        ({
          codec: "opus",
          sampleRate: wireRate,
          numberOfChannels: channels,
          bitrate: AUDIO_OPUS_BPS,
          opus: {
            // STUDIO halves the frame and drops Opus into RESTRICTED_LOWDELAY:
            // no forward-adaptive lookahead, so algorithmic delay falls from
            // 26.5ms to 6.5ms. It can afford the smaller packets because the
            // redundant copy makes an isolated loss free.
            frameDuration: lowDelay ? AUDIO_STUDIO_FRAME_US : AUDIO_OPUS_FRAME_US,
            ...(lowDelay ? { application: "lowdelay" } : {}),
            // NO in-band FEC: reconstructing a lost packet from the next one's
            // embedded copy requires decoding that packet with the loss flagged
            // (libopus decode_fec=1) — WebCodecs' AudioDecoder has no such hook,
            // so the guest can never use the redundancy. The ~10% bitrate it
            // cost was pure dead weight; STUDIO carries an EXPLICIT copy instead
            // (audioWire's RED packets), which any decoder can use.
            useinbandfec: false,
            packetlossperc: 0,
            complexity: 5,
          },
        }) as unknown as AudioEncoderConfig;
      // Try the asked-for shape, then plain 20ms. `application` and a 10ms
      // frameDuration are both optional in the WebCodecs Opus registry, so a
      // browser that rejects either must still get sound.
      const attempts = studio ? [true, false] : [false];
      for (const lowDelay of attempts) {
        const cfg = makeCfg(lowDelay);
        try {
          const sup = await AudioEncoder.isConfigSupported(cfg);
          if (!sup?.supported) continue;
        } catch {
          continue;
        }
        try {
          const enc = new AudioEncoder({
            output: (chunk) => sendOpusChunk(chunk),
            error: (e) => revertAudioToRaw("Opus encoder error", e),
          });
          enc.configure(cfg);
          return { enc, studio: lowDelay };
        } catch (e) {
          console.warn(
            `[remote] DIRECT audio: Opus configure failed (${lowDelay ? "10ms low-delay" : "20ms"}):`,
            e,
          );
        }
      }
      return null;
    };

    /** Encode one PCM chunk. False ⇒ caller degrades this session to raw PCM. */
    const encodeDirectAudio = (ab: ArrayBuffer): boolean => {
      const enc = audioEnc;
      const fmt = liveFmt;
      if (!enc || !fmt || enc.state !== "configured") return false;
      // Capture format moved — degrade; next start() re-negotiates.
      if (fmt.sampleRate !== audioSrcRate || fmt.channels !== audioEncCh) return false;
      let src = new Float32Array(ab);
      const ch = fmt.channels;
      if (audioSrcRate !== audioEncRate) {
        if (!audioResampler) {
          audioResampler = new StreamingAudioResampler(ch, audioSrcRate, audioEncRate);
        }
        src = audioResampler.process(src);
      }
      const frames = Math.floor(src.length / ch);
      if (frames <= 0) return true;
      try {
        const ad = new AudioData({
          format: "f32",
          sampleRate: audioEncRate,
          numberOfFrames: frames,
          numberOfChannels: ch,
          timestamp: audioTsUs,
          data: src.subarray(0, frames * ch),
        });
        audioTsUs += Math.round((frames * 1_000_000) / audioEncRate);
        enc.encode(ad);
        ad.close();
        return true;
      } catch (e) {
        console.warn("[remote] DIRECT audio encode failed:", e);
        return false;
      }
    };

    /**
     * Negotiate the DIRECT audio codec against what the guest can decode, and
     * (re)build the encoder. Old guests advertise nothing → raw f32, which is
     * byte-for-byte what they already expect. Returns the wire now in use —
     * the caller must relay THAT, never what it asked for.
     */
    const setDirectCodec = async (
      codecs: string[],
      studio = false,
    ): Promise<{ codec: "opus" | "f32"; studio: boolean }> => {
      guestAudioCodecs = codecs;
      // STUDIO needs BOTH ends: a guest that asked for it and a redundant
      // channel to put it on. An older host has no such channel and an older
      // guest never asks — either way we quietly stay on the classic wire.
      studioWanted = studio && !!studioSink;
      const fmt = liveFmt;
      if (!codecs.includes("opus") || !fmt) {
        closeAudioEncoder();
        audioCodec = "f32";
        studioLive = false;
        return { codec: audioCodec, studio: false };
      }
      // Wire at capture rate when Opus-native; otherwise resample to 48k.
      const wireRate = AUDIO_OPUS_RATES.includes(fmt.sampleRate)
        ? fmt.sampleRate
        : AUDIO_OPUS_WIRE_RATE;
      // Already encoding this exact capture→wire mapping in the asked-for mode.
      if (
        audioEnc &&
        audioCodec === "opus" &&
        studioLive === studioWanted &&
        audioSrcRate === fmt.sampleRate &&
        audioEncRate === wireRate &&
        audioEncCh === fmt.channels
      ) {
        return { codec: audioCodec, studio: studioLive };
      }
      const built = await buildOpusEncoder(wireRate, fmt.channels, studioWanted);
      closeAudioEncoder();
      if (!built) {
        audioCodec = "f32";
        studioLive = false;
        return { codec: audioCodec, studio: false };
      }
      audioEnc = built.enc;
      studioLive = built.studio;
      studioPrev = [];
      audioSrcRate = fmt.sampleRate;
      audioEncRate = wireRate;
      audioEncCh = fmt.channels;
      audioResampler =
        fmt.sampleRate === wireRate
          ? null
          : new StreamingAudioResampler(fmt.channels, fmt.sampleRate, wireRate);
      audioSeq = 0;
      audioTsUs = 0;
      audioCodec = "opus";
      const resampleNote =
        wireRate !== fmt.sampleRate ? ` (resample ${fmt.sampleRate}→${wireRate}Hz)` : "";
      console.info(
        `[remote] DIRECT audio via Opus @ ${Math.round(AUDIO_OPUS_BPS / 1000)}kbps ` +
          `(${wireRate}Hz ×${fmt.channels}${studioLive ? `, STUDIO 10ms +${AUDIO_STUDIO_REDUNDANCY} redundant` : ""})${resampleNote} ` +
          `— was ${Math.round((fmt.sampleRate * fmt.channels * 4 * 8) / 1000)}kbps raw`,
      );
      return { codec: audioCodec, studio: studioLive };
    };

    // The audio channel has a bounded packet lifetime, so an old one-shot format
    // can still expire. Repeat it for a short burst after a sink
    // attaches (and after every capture-format change) so at least one copy lands.
    // NOT forever: companion builds without cfg dedupe forward every repeat to
    // their worklet, which resets the adaptive latency target each time — a
    // bounded burst right when the format is announced avoids that.
    let cfgTimer: number | null = null;
    let cfgBurstUntil = 0;
    const stopCfgBurst = () => {
      if (cfgTimer !== null) {
        window.clearInterval(cfgTimer);
        cfgTimer = null;
      }
    };
    const sendDirectCfg = () => {
      if (!directSink || directSink.readyState !== "open" || !liveFmt || Date.now() > cfgBurstUntil) {
        stopCfgBurst();
        return;
      }
      try {
        // Announce the WIRE rate the guest must decode/play — after Opus resample
        // that may be 48k even when WASAPI captured at 44.1k.
        const rate = audioCodec === "opus" && audioEncRate > 0 ? audioEncRate : liveFmt.sampleRate;
        // `studio` says which CHANNEL the samples are on and therefore which
        // framing to expect; it must ride the same announce as the rate so the
        // guest can never mis-route a wire switch.
        directSink.send(
          JSON.stringify({
            cfg: {
              sampleRate: rate,
              channels: liveFmt.channels,
              codec: audioCodec,
              studio: studioLive,
              frameMs: studioLive ? AUDIO_STUDIO_FRAME_US / 1000 : AUDIO_OPUS_FRAME_US / 1000,
            },
          }),
        );
      } catch {
        /* ignore */
      }
    };
    const startCfgBurst = () => {
      stopCfgBurst();
      cfgBurstUntil = Date.now() + 10_000;
      sendDirectCfg();
      if (directSink && directSink.readyState === "open") cfgTimer = window.setInterval(sendDirectCfg, 2000);
    };

    // DIRECT → data channel (Opus, or a raw copy); RTC → worklet (transfer).
    const ch = new Channel<ArrayBuffer>();
    const onPcm = (ab: ArrayBuffer) => {
      if (directSink && directSink.readyState === "open") {
        if (audioCodec === "opus") {
          // sendOpusChunk() ships the packets from the encoder's output callback.
          if (encodeDirectAudio(ab)) return;
          revertAudioToRaw("encode failed mid-session");
        }
        sendDirectRaw(ab.slice(0));
        return;
      }
      try {
        node.port.postMessage(ab, [ab]);
      } catch {
        /* node torn down */
      }
    };
    ch.onmessage = (buf) => onPcm(buf as unknown as ArrayBuffer);
    /** Bumped per start(); a stale pipe-close restart checks it. */
    let audioStartSeq = 0;

    const track = dest.stream.getAudioTracks()[0] ?? null;
    if (!track) return null;
    // Capture is DEFERRED until the guest is authorized (same as video). The
    // graph is built eagerly at 48k stereo for the offer; once capture starts we
    // tell the worklet the REAL mix format (WASAPI loopback runs at the render
    // endpoint's rate — often 44.1k or 96/192k) and it re-primes if it differs.
    const start = async (): Promise<void> => {
      const mySeq = ++audioStartSeq;
      if (audioPipe && !audioPipe.open) audioPipe = null;
      if (!audioPipe) {
        const ep = await pipeEndpointOnce();
        if (stopped || mySeq !== audioStartSeq || audioNode !== node) return;
        if (ep) {
          const pipe = await MediaPipe.open(ep, (buf) => {
            if (audioPipe === pipe) onPcm(buf);
          });
          if (mySeq !== audioStartSeq || audioNode !== node) {
            pipe?.close();
            return;
          }
          if (pipe) {
            audioPipe = pipe;
            pipe.onClose(() => {
              if (audioPipe !== pipe) return;
              audioPipe = null;
              pipeBroken = true;
              slog("pipe", "audio pipe closed — restarting desktop audio on the Tauri channel");
              if (!stopped && audioNode === node && mySeq === audioStartSeq) void start().catch(() => {});
            });
          }
        }
      }
      if (stopped || mySeq !== audioStartSeq || audioNode !== node) return;
      const fmt = await api.remoteStartAudio(ch, audioPipe?.id);
      if (stopped || mySeq !== audioStartSeq || audioNode !== node) return;
      const channels = fmt ? Math.max(1, Math.min(2, fmt.channels)) : 2;
      const captureRate =
        fmt && fmt.sampleRate > 8000 && fmt.sampleRate <= 384000 ? fmt.sampleRate : ctx.sampleRate;
      liveFmt = { sampleRate: captureRate, channels };
      try {
        node.port.postMessage({
          cfg: { channels, captureRate, ...audioEnvelope(quality.audioHostMs) },
        });
      } catch {
        /* node torn down */
      }
      // The real capture format is only known now, and Opus needs it to build —
      // a guest that opted into DIRECT before capture started got raw PCM, so
      // re-negotiate against its advertised codecs and announce the result.
      if (directSink) {
        await setDirectCodec(guestAudioCodecs, studioWanted);
        startCfgBurst();
      }
    };
    return {
      track,
      start,
      setRedundantSink: (sink) => {
        studioSink = sink;
      },
      setDirectSink: (sink) => {
        directSink = sink;
        if (sink) {
          startCfgBurst();
        } else {
          stopCfgBurst();
          // Back to the RTC track: drop the encoder so a later re-opt-in starts
          // from a clean timestamp/sequence base.
          closeAudioEncoder();
          audioCodec = "f32";
          studioWanted = false;
          studioLive = false;
          studioPrev = [];
          audioSeq = 0;
          audioTsUs = 0;
          audioSrcRate = 0;
        }
      },
      setDirectCodec,
      stats: () => ({ codec: audioCodec, dropped: audioDropped, studio: studioLive }),
      format: () => liveFmt,
    };
  };

  const startPeer = async () => {
    // TURN relay credentials for guests with no direct path (cached; instant
    // after the first fetch, and never more than a few seconds).
    await prefetchTurn(opts.signalUrl);
    if (stopped) return;
    teardownPeer(); // reset any prior session
    if (!sig) return;
    slogReset("peer session starting");
    // Per-guest decoder facts arrive with each DIRECT opt-in; never inherit them.
    guestDecoderMaxKbps = 0;
    lossCeilKbps = 0;
    vsLoss = -1;
    if (opts.fixedMonitor == null && guestH264High) {
      guestH264High = false;
      try {
        void api.remoteSetH264High(false);
      } catch {
        /* not on desktop */
      }
    }
    if (opts.fixedMonitor == null && guestRfi) {
      guestRfi = false;
      try {
        void api.remoteSetRfi(false);
      } catch {
        /* not on desktop */
      }
    }
    guestHevcCap = false;
    codecLowSince = 0;
    codecHighSince = 0;
    codecSwitchAt = 0;
    if (opts.fixedMonitor == null && guestHevc) {
      guestHevc = false;
      try {
        void api.remoteSetHevc(false);
      } catch {
        /* not on desktop */
      }
    }
    // Access gate: the screen/audio capture and input injection stay off until the
    // guest is authorized (trusted device, correct secret, or user approval).
    let authorized = false;
    let authorizedAccess: RemoteAccessLevel = 'none';
    let grantLease: RemoteGrantLease | null = null;
    let authAnnounced=false;
    let presenceSession: HostPresenceSession | null = null;
    // Latest auth message from this peer asked for the clipboard secret. Reset per
    // session and re-read on every auth message (the guest resends auth periodically).
    let lastAuthWantedSecret = false;
    // True while an auth decision is in flight (checkAuth call or approval prompt).
    // Guests RE-SEND their auth every few seconds until answered (the first ask can
    // be lost around channel-open) — this guard keeps a retry from stacking a
    // second checkAuth/prompt on top of the one already running.
    let authBusy = false;
    let startVideoCapture: (() => Promise<void>) | null = null;
    let startAudioCapture: (() => Promise<void>) | null = null;
    let setAudioDirectSink: ((ch: RTCDataChannel | null) => void) | null = null;
    let setAudioRedundantSink: ((ch: RTCDataChannel | null) => void) | null = null;
    let setAudioDirectCodec:
      | ((codecs: string[], studio?: boolean) => Promise<{ codec: "opus" | "f32"; studio: boolean }>)
      | null = null;
    let audioStats: (() => { codec: "opus" | "f32"; dropped: number; studio: boolean }) | null = null;
    /** Live capture format — re-posting the worklet envelope must not change it
     *  (a framing change makes the worklet drop its buffer and re-prime). */
    let audioFormat: (() => { sampleRate: number; channels: number } | null) | null = null;
    let audioDirect = false;
    // Encoder-stall watchdog bookkeeping (see below): counts consecutive 500ms
    // ticks where Rust produces frames but the WebRTC encoder sends none.
    let encStallTicks = 0;
    let stallProduced = -1;
    let stallProducedAt = 0;
    // Guest-requested video resets ("vreset", sent when ITS decoder sees bytes
    // but no decoded frames). Rate-limited so a misbehaving guest can't make the
    // host thrash the encoder.
    let lastVresetAt = 0;

    // Self-heal for a wedged WebRTC VIDEO ENCODER. Raising the stream resolution
    // resizes the canvas, and some hardware H.264 encoders never recover from the
    // mid-stream size increase: the track keeps accepting frames but the encoder
    // outputs nothing, so the guest freezes on the last frame — and lowering the
    // resolution again doesn't help because the encoder itself is dead. Rebuild
    // the canvas + generator track and swap it in with `replaceTrack` (no
    // renegotiation, keeps the session/auth), then restart the Rust feed.
    const rebuildVideoPipeline = async () => {
      if (pc !== myPc || !videoSender || !authorized) return;
      console.warn("[remote] video encoder stalled — rebuilding the video track in place");
      if(supportsRemote(presenceSession?.negotiated??null,'view-epoch-input-v1')){
        const identity=viewHost.identity;if(identity)captureFeeds?.rebuild(identity);return;
      }
      await stopCapture();
      if (!sessionAlive || pc !== myPc || !authorized) return;
      videoWriter?.close().catch(() => {});
      videoWriter = null;
      try {
        videoTrack?.stop();
      } catch {
        /* ignore */
      }
      const v = await buildVideoTrack();
      if (!v || pc !== myPc) return;
      videoTrack = v.track;
      startVideoCapture = v.start;
      try {
        await videoSender.replaceTrack(v.track);
      } catch (e) {
        console.warn("[remote] replaceTrack failed:", e);
        return;
      }
      applyContentHint();
      applyBitrate();
      try {
        await v.start();
      } catch (e) {
        console.warn("[remote] capture restart after rebuild failed:", e);
      }
    };

    // WebView2 can throttle the host page while its window is minimized. The
    // native capture keeps running, but the browser-side video pipeline may wake
    // with a stale generator/encoder queue. Re-prime capture and request a fresh
    // keyframe immediately when the page returns instead of waiting for the
    // periodic watchdog (or making the user reconnect/restart the app).
    let lastVisibilityRecovery = 0;
    const recovery=new HostCaptureRecovery(
      ()=>sessionAlive&&pc===myPc&&activeSessionId===sessionId&&!stopped&&authorized,
      stopCapture,
      ()=>startVideoCapture?.(),
      error=>console.warn('[remote] capture recovery failed:',error),
    );
    const recoverAfterVisibility = () => {
      if (document.visibilityState !== "visible" || !authorized || pc !== myPc) return;
      const now = Date.now();
      if (now - lastVisibilityRecovery < 1500) return;
      lastVisibilityRecovery = now;
      void (async () => {
        try {
          await recovery.restart();
          if(sessionAlive&&pc===myPc&&!stopped)await api.remoteRequestKeyframe();
        } catch (e) {
          console.warn("[remote] visibility recovery failed:", e);
        }
      })();
    };
    document.addEventListener("visibilitychange", recoverAfterVisibility);
    window.addEventListener("focus", recoverAfterVisibility);
    visibilityRecoveryCleanup = () => {
      document.removeEventListener("visibilitychange", recoverAfterVisibility);
      window.removeEventListener("focus", recoverAfterVisibility);
    };

    const rejectGrant = (reason: GrantFailure) => {
      if (!sessionAlive || pc !== myPc || activeSessionId !== sessionId || stopped) return;
      authorized = false; authorizedAccess = 'none'; authAnnounced = false;
      // A revoked/expired grant is terminal. A transient verification failure
      // only closes this transport, allowing normal reconnection to retry safely.
      if ((reason === 'revoked' || reason === 'expired') && dataCh?.readyState === 'open') {
        dataCh.send(JSON.stringify({ event: 'auth', state: 'denied', reason }));
      }
      guestNeedsOffer = true;
      teardownPeer();
    };
    const bindGrant = async (deviceId: string) => {
      if (grantLease && grantLease.deviceId !== deviceId) { rejectGrant('revoked'); return false; }
      grantLease ??= new RemoteGrantLease(deviceId, () => api.remoteListGrants(), rejectGrant);
      if (!await grantLease.refresh() || !sessionAlive || pc !== myPc || stopped) return false;
      authorizedAccess = grantLease.accessLevel;
      return grantLease.check();
    };
    const authorize = async () => {
      if (authorized) return;
      await runAuthorizedStartup({
        isAlive: () => sessionAlive && pc === myPc && activeSessionId === sessionId && !stopped && !!grantLease?.check(),
        registerPresence: () => presenceSession?.authorize() ?? Promise.resolve(),
        activate: () => { authorized = true; },
        startVideo: () => startVideoCapture?.(),
        startAudio: () => startAudioCapture?.(),
        requestRecoveryFrame: () => (videoSender as (RTCRtpSender & { generateKeyFrame?: () => Promise<void> }) | null)?.generateKeyFrame?.(),
        showTrack: () => {
          if (videoTrack) { videoTrack.enabled = false; videoTrack.enabled = true; }
        },
        acknowledge: () => {
          if (dataCh?.readyState !== "open") return;
          const authOk: Record<string, unknown> = { event: "auth", state: "ok", ...presenceSession?.authFields() };
          // Secret is only read/sent after every asynchronous startup boundary
          // has proved that this is still the authorized peer.
          if (opts.clipboardSecret && lastAuthWantedSecret && maySharePermanentSecret(grantLease?.accessLevel ?? 'none')) authOk.secret = opts.clipboardSecret;
          dataCh.send(JSON.stringify(authOk));authAnnounced=true;
        },
        onVideoError: (error) => console.warn("[remote] start capture failed:", error),
      });
    };

    // Pre-gather a small candidate pool so a reconnect/ICE-restart has paths ready
    // to try immediately instead of waiting on a fresh gathering round.
    // One pre-gathered pool is enough for a fast ICE restart; four pools meant up to
    // four sets of TURN allocations on a public relay for every session.
    pc = new RTCPeerConnection({ iceServers: defaultIceServers(opts.iceServers), iceCandidatePoolSize: 1 });
    // Capture this session's connection so async handlers (auth/approval) can tell
    // whether they're still the live session after an await. A superseded session's
    // late-resolving approval must NOT send its verdict over the *current* session's
    // channels — that was denying a freshly-connected phone before its own prompt
    // even appeared (and the phone treats "denied" as fatal, giving up entirely).
    const myPc = pc;
    // Unique id for THIS peer session. Sent with every offer so the guest can tell
    // an in-place ICE restart (re-route the same live session) from a fresh session.
    const sessionId = Math.random().toString(36).slice(2);
    presenceSession = new HostPresenceSession(sessionId, opts.fixedMonitor,overlay=>{
      if(sessionAlive&&pc===myPc&&activeSessionId===sessionId&&!stopped&&data.readyState==='open')data.send(JSON.stringify({event:'remote-overlay-status',sessionId,overlay}));
    });
    sessionCleanups.add(() => presenceSession?.end());
    activeSessionId = sessionId;
    // Liveness for THIS session's timers. `pc !== myPc` covers most async
    // handlers, but a session that lost a concurrent-start race never becomes
    // `pc` at all — it needs a flag its own callbacks can read. Anything that
    // touches the process-wide Rust capture (keyframe requests, encoder pause)
    // must check it first: those globals are shared with the live session.
    let sessionAlive = true;
    sessionCleanups.add(() => {
      sessionAlive = false;
      grantLease?.close();
    });
    const grantTimer = window.setInterval(() => {
      if (!sessionAlive || pc !== myPc || activeSessionId !== sessionId || stopped || !authorized) return;
      if (grantLease?.check()) void grantLease.refresh();
    }, 1000);
    sessionCleanups.add(() => window.clearInterval(grantTimer));
    let iceRestartTimer: number | null = null;
    let deadTimer: number | null = null;
    let restartAttempts = 0;
    const clearRecoveryTimers = () => {
      if (iceRestartTimer) {
        clearTimeout(iceRestartTimer);
        iceRestartTimer = null;
      }
      if (deadTimer) {
        clearTimeout(deadTimer);
        deadTimer = null;
      }
    };

    // Re-route a live-but-degraded session without tearing it down: restartIce()
    // re-gathers candidates and picks a new network path while DTLS, the media
    // tracks, the encoder, and the app-level auth all stay up. This is the
    // AnyDesk-style "the link hiccuped but never dropped" recovery — sub-second and
    // invisible, versus a full rebuild (new offer + re-auth + capture restart).
    const doIceRestart = async () => {
      if (pc !== myPc || !sig || myPc.connectionState === "closed") return;
      try {
        myPc.restartIce();
        const offer = await myPc.createOffer({ iceRestart: true });
        if (pc !== myPc) return; // superseded while awaiting
        await myPc.setLocalDescription(offer);
        sig.send({ type: "offer", sdp: await gatheredLocalSdp(myPc), sid: sessionId });
      } catch (e) {
        console.warn("[remote] ICE restart failed:", e);
      }
    };

    pipeIce(pc, sig, sessionId);
    pc.onconnectionstatechange = () => {
      const st = pc?.connectionState;
      if (st === "connected") {
        opts.onClients?.(1);
        applyBitrate();
        restartAttempts = 0;
        clearRecoveryTimers();
      }
      // Transient "disconnected": give ICE a moment to self-heal, then force an ICE
      // restart to re-route — without tearing anything down.
      if (st === "disconnected" && !iceRestartTimer && pc === myPc) {
        iceRestartTimer = window.setTimeout(() => {
          iceRestartTimer = null;
          const s = myPc.connectionState;
          if (s === "disconnected" || s === "failed") {
            restartAttempts++;
            void doIceRestart();
          }
        }, 1200);
      }
      // Hard ICE failure: try an in-place restart first (cheap, keeps the session);
      // only if repeated restarts don't recover within a grace window do we tear the
      // session down — by then the guest's own watchdog is rebuilding anyway.
      if (st === "failed" && pc === myPc) {
        if (restartAttempts < 3) {
          restartAttempts++;
          void doIceRestart();
          if (!deadTimer) {
            deadTimer = window.setTimeout(() => {
              deadTimer = null;
              if (pc === myPc && myPc.connectionState !== "connected") teardownPeer();
            }, 8000);
          }
        } else {
          teardownPeer();
        }
      }
      if (st === "closed") {
        clearRecoveryTimers();
        teardownPeer();
      }
    };

    // Screen now rides a real video track (added before the offer so no
    // renegotiation is needed). control = input, data = stats + events + heartbeat.
    // Channels are created before the offer so no renegotiation is needed.
    // control = input, data = stats + events + heartbeat.
    const control = pc.createDataChannel("control");
    // High-rate pointer moves ride a separate UNORDERED, NO-RETRANSMIT channel:
    // a lost absolute move is superseded by the next one ~16ms later anyway, so
    // retransmitting it only delays fresher input — and on the ordered control
    // stream a lost move head-of-line blocks the clicks/keys queued behind it.
    // The guest anchors a reliable move before every button event (see links.ts),
    // so click positions never depend on the lossy stream.
    const move = pc.createDataChannel("move", { ordered: false, maxRetransmits: 0 });
    const data = pc.createDataChannel("data");
    dataCh = data;
    // Reliable+ordered channel for the WebCodecs direct-video path. Created up
    // front (no renegotiation); carries nothing until the guest opts in.
    const videoCh = pc.createDataChannel("video");
    let baseVideoSender:RTCRtpSender|null=null;
    const liveView=()=>sessionAlive&&pc===myPc&&activeSessionId===sessionId&&!stopped&&authorized&&authAnnounced;
    const sendView=(message:Record<string,unknown>)=>{if(!liveView()||data.readyState!=='open')return false;data.send(JSON.stringify(message));return true;};
    const viewHost=new HostViewSession(sessionId,()=>supportsRemote(presenceSession?.negotiated??null,'view-epoch-input-v1'),liveView,sendView,
      identity=>{captureFeeds?.select(identity);},
      (identity,mode)=>{
        // A queued DIRECT acknowledgment may finish after an explicit RTC
        // fallback. It cannot reclaim transport ownership or commit its new feed.
        if(mode==='direct'&&!wcSink&&!nativeActive)return;
        captureFeeds?.commit(identity);if(mode==='direct'){
        epochHost.directCommit(identity);activeVideoPc=null;videoSender=baseVideoSender;videoTrack=baseVideoSender?.track??null;
      }});
    const epochHost=new EpochVideoHost(sessionId,sendView,()=>myPc.getConfiguration(),liveView,
      identity=>viewHost.acknowledge(identity,'rtc'),
      (sender,videoPc,identity)=>{if(!liveView())return;videoSender=sender;activeVideoPc=videoPc;videoTrack=sender.track;applyContentHint();applyBitrate();captureFeeds?.commit(identity);},
      (identity,message,track)=>{if(!liveView())return;captureFeeds?.reject(identity,track);void viewHost.fail(identity,message);});
    currentViewHost=viewHost;epochVideoHost=epochHost;currentPresenceHandshake=()=>presenceSession?.negotiated??null;
    viewHost.start();sessionCleanups.add(()=>{viewHost.close();epochHost.close();});

    videoCh.binaryType = "arraybuffer";
    // DIRECT audio: Opus (preferred) or raw float32. Created up front (no
    // renegotiation); idle until the guest opts in with `{type:"amode",mode:"pcm"}`.
    //
    // Ordered + time-bounded reliability: most Wi-Fi losses recover inside an
    // RTT, while a packet can head-of-line block newer sound for at most 60ms.
    // Keeping order also preserves compatibility with legacy headerless raw PCM.
    // This avoids the zero-retransmit loss clusters that made concealment robotic
    // without accepting the unbounded stalls of a fully reliable channel.
    const audioCh = pc.createDataChannel("audio", {
      ordered: true,
      maxPacketLifeTime: 60,
      // Chromium accepts RTCPriorityType; ignored harmlessly elsewhere.
      priority: "high",
    } as RTCDataChannelInit);
    audioCh.binaryType = "arraybuffer";
    // STUDIO audio: UNORDERED + zero retransmits. Every packet carries the
    // previous one's payload, so a single loss needs no repair at all and there
    // is nothing worth waiting for — which is exactly when ordering and
    // retransmission stop being protection and become latency. Created up front
    // (no renegotiation); silent until a guest opts in with `red:true`.
    const audioRedCh = pc.createDataChannel("audio2", {
      ordered: false,
      maxRetransmits: 0,
      priority: "high",
    } as RTCDataChannelInit);
    audioRedCh.binaryType = "arraybuffer";

    // ---- WebCodecs direct-video encoder (bypasses the receiver jitter buffer).
    // The phone's dominant latency term was Chromium's video jitter buffer:
    // `jitterBufferTarget` is only a MINIMUM, and the UA's own estimate (fed by
    // the bursty JPEG→canvas arrival cadence) pinned playout ~170-260ms behind.
    // Encoding H.264 ourselves and shipping it over a data channel lets the guest
    // decode + present each frame the moment it arrives — Moonlight-style — while
    // the WebRTC track stays negotiated as an instant fallback.
    let wcEncoder: VideoEncoder | null = null;
    let wcCodec = "";
    let wcHw: HardwareAcceleration = "prefer-hardware";
    let wcW = 0;
    let wcH = 0;
    let wcBps = 0;
    let wcFps = 0;
    let wcSeq = 0;
    let directIdentity:CaptureIdentity|null=null;
    let lastVideoConfig:Record<string,unknown>|null=null;
    const encodedIdentities=new Map<number,CaptureIdentity|null>();
    let encodedTimestamp=0;
    let wcForceKey = false;
    let wcLastKeyAt = 0;
    /** Last periodic intra-refresh request (the safety net no longer sends IDRs). */
    let wcLastRefreshAt = 0;
    let wcEncMs = 0; // EWMA encode latency (frame submit → encoded chunk out)
    let wcFrames = 0;
    let wcBytes = 0;
    let wcKeys = 0;
    let wcSkipped = 0;
    let wcErrors = 0; // transient encoder faults; enough of them → wcDead
    let wcDead = false; // hard failure this session — don't retry until a new peer

    const wcTargetBps = () => (quality.bitrate > 0 ? quality.bitrate * 1000 : bitrateFor(quality));

    // ---- DIRECT over RTP: the "append carrier" (carrier.ts, research R5) -------
    // Reliable SCTP turns any packet loss into hundreds of ms of stall; RTP (NACK,
    // pacer, GCC) doesn't. The carrier is a VP8 transceiver of 64×64 dummy frames
    // whose encoded frames carry our access units (carrier.worker.ts). It is added
    // by RENEGOTIATION only once the guest says it can take it — an older guest
    // would mistake a second video track for the screen. Frames then take whichever
    // transport `pickTransport` chose; both share wcSeq, so the guest merges them in
    // order and a switch needs no keyframe.
    type CarrierState = {
      tx: RTCRtpTransceiver;
      writer: WritableStreamDefaultWriter<VideoFrame>;
      worker: Worker;
      ready: boolean;
      lastTs: number;
    };
    let carrier: CarrierState | null = null;
    let carrierFailed = false;
    let transport: "sctp" | "rtp" = "sctp";
    let transportCleanSince = 0;
    let carrierFrames = 0;
    let carrierBytes = 0;
    let carrierLossPct = -1;
    let lastCarrierPoll = 0;
    /** After this long without any measured loss, auto mode returns to SCTP (it is
     *  ~5–10 ms faster on a clean link). */
    const TRANSPORT_CLEAN_MS = 20_000;
    /** 64×64 grey I420 — the cheapest frame VP8 will encode; one per carried frame. */
    const dummyI420 = new Uint8Array((64 * 64 * 3) / 2).fill(128);
    const carrierPossible = () =>
      typeof (window as unknown as { RTCRtpScriptTransform?: unknown }).RTCRtpScriptTransform === "function" &&
      typeof (window as unknown as { MediaStreamTrackGenerator?: unknown }).MediaStreamTrackGenerator === "function" &&
      typeof VideoFrame === "function";
    sessionCleanups.add(() => {
      carrierMid = null;
      onAnswerApplied = null;
      onRtpTransport = false;
      rtpCapKbps = 0;
    });

    const setTransport = (next: "sctp" | "rtp", why: string) => {
      if (next === transport) return;
      transport = next;
      onRtpTransport = next === "rtp";
      transportCleanSince = 0;
      slog("transport", `${next === "rtp" ? "RTP carrier" : "SCTP video channel"} (${why})`);
      try {
        data.send(JSON.stringify({ event: "vtransport", mode: next }));
      } catch {
        /* HUD only */
      }
      pushAdaptBitrate(true);
      if(lastVideoConfig)sendVideoConfig(lastVideoConfig);
    };

    /** Auto: RTP as soon as the link loses packets (reliable SCTP would stall on
     *  them), back to SCTP after a clean stretch. Tune can force either. */
    const pickTransport = () => {
      if (!carrier?.ready) {
        setTransport("sctp", "carrier not negotiated");
        return;
      }
      if (quality.videoTransport === "rtp") return setTransport("rtp", "Tune: RTP");
      if (quality.videoTransport === "sctp") return setTransport("sctp", "Tune: data channel");
      const lossy = lossCeilKbps > 0 || carrierLossPct > 0.05;
      if (lossy) {
        transportCleanSince = 0;
        setTransport("rtp", `loss ${vsLoss >= 0 ? (vsLoss * 100).toFixed(2) : "?"}% (audio) / ${carrierLossPct.toFixed(2)}% (RTP)`);
        return;
      }
      if (transport === "rtp") {
        const now = Date.now();
        if (!transportCleanSince) transportCleanSince = now;
        else if (now - transportCleanSince > TRANSPORT_CLEAN_MS) setTransport("sctp", "link clean for 20 s");
      }
    };

    /** GCC's estimate (the RTP bitrate cap) and the carrier's RTCP-reported loss. */
    const pollCarrier = async () => {
      const c = carrier;
      if (!c?.ready || pc !== myPc) return;
      try {
        const stats = await c.tx.sender.getStats();
        let avail = 0;
        let lossFrac = -1;
        stats.forEach((r: Record<string, unknown>) => {
          if (r.type === "candidate-pair" && r.nominated && typeof r.availableOutgoingBitrate === "number") {
            avail = r.availableOutgoingBitrate;
          }
          if (r.type === "remote-inbound-rtp" && typeof r.fractionLost === "number") lossFrac = r.fractionLost;
        });
        // Leave room for audio (STUDIO ~260 kb/s) and the RTCP/RTX overhead.
        rtpCapKbps = avail > 0 ? Math.max(0, Math.round((avail * 0.9) / 1000) - 300) : 0;
        carrierLossPct = lossFrac >= 0 ? lossFrac * 100 : -1;
      } catch {
        /* keep the last values */
      }
    };

    const setupCarrier = async () => {
      const s = sig;
      if (carrier || carrierFailed || !carrierPossible() || !s || pc !== myPc) return;
      if (myPc.signalingState !== "stable") {
        // An ICE-restart offer is in flight; try again once it settles.
        window.setTimeout(() => void setupCarrier(), 1000);
        return;
      }
      try {
        const Gen = (window as unknown as {
          MediaStreamTrackGenerator: new (init: { kind: "video" }) => MediaStreamTrack & { writable: WritableStream<VideoFrame> };
        }).MediaStreamTrackGenerator;
        const gen = new Gen({ kind: "video" });
        const tx = myPc.addTransceiver(gen, { direction: "sendonly", sendEncodings: [{ maxBitrate: 60_000_000 }] });
        const codecs = RTCRtpSender.getCapabilities("video")?.codecs ?? [];
        const vp8 = codecs.filter((c) => /VP8/i.test(c.mimeType));
        if (!vp8.length) throw new Error("no VP8 encoder");
        tx.setCodecPreferences([...vp8, ...codecs.filter((c) => /rtx/i.test(c.mimeType))]);
        const worker = new Worker(new URL("./carrier.worker.ts", import.meta.url), { type: "module", name: "gt-carrier-send" });
        const Transform = (window as unknown as { RTCRtpScriptTransform: new (w: Worker, o: unknown) => unknown }).RTCRtpScriptTransform;
        (tx.sender as unknown as { transform: unknown }).transform = new Transform(worker, { side: "send" });
        const writer = gen.writable.getWriter();
        const st: CarrierState = { tx, writer, worker, ready: false, lastTs: 0 };
        carrier = st;
        sessionCleanups.add(() => {
          try {
            worker.terminate();
          } catch {
            /* gone */
          }
          writer.close().catch(() => {});
          gen.stop();
          if (carrier === st) carrier = null;
        });
        try {
          const p = tx.sender.getParameters() as RTCRtpSendParameters & { degradationPreference?: string };
          p.degradationPreference = "maintain-framerate";
          await tx.sender.setParameters(p);
        } catch {
          /* optional */
        }
        const offer = await myPc.createOffer();
        if (pc !== myPc) return;
        await myPc.setLocalDescription(offer);
        carrierMid = tx.mid;
        onAnswerApplied = () => {
          if (carrier === st && !st.ready && st.tx.currentDirection === "sendonly") {
            st.ready = true;
            slog("transport", `RTP carrier negotiated (mid ${st.tx.mid})`);
            pickTransport();
          }
        };
        try {
          data.send(JSON.stringify({ event: "carrier", mid: tx.mid }));
        } catch {
          /* the guest also identifies it as the non-primary video m-line */
        }
        s.send({ type: "offer", sdp: await gatheredLocalSdp(myPc), sid: sessionId });
        slog("transport", `RTP carrier offered (mid ${tx.mid})`);
      } catch (e) {
        carrierFailed = true;
        console.warn("[remote] RTP carrier unavailable — DIRECT stays on the data channel:", e);
      }
    };

    /** One access unit (or a config JSON) onto the carrier: queue it in the send
     *  worker, then push one dummy frame for VP8 to encode it into. */
    const carrierSend = (payload: Uint8Array, key: boolean, tsMs: number, config = false,identity:CaptureIdentity|null=null): boolean => {
      const c = carrier;
      if (!c?.ready) return false;
      // Own buffer: the payload may be a view into a larger pipe buffer, and the
      // worker takes it by transfer.
      let copy=payload.slice();
      if(!config&&identity){const framed=new Uint8Array(copy.length+8);new DataView(framed.buffer).setFloat64(0,identity.view.epoch,true);framed.set(copy,8);copy=framed;}
      const seq = config ? 0 : wcSeq++ >>> 0;
      try {
        c.worker.postMessage(
          { type: "rec", flags: (key ? REC_KEY : 0) | (config ? REC_CONFIG : 0) | (!config&&identity?REC_VIEW:0), seq, tsMs, data: copy.buffer },
          [copy.buffer],
        );
        const ts = Math.max(c.lastTs + 1, Math.round(performance.now() * 1000));
        c.lastTs = ts;
        c.writer.write(new VideoFrame(dummyI420, { format: "I420", codedWidth: 64, codedHeight: 64, timestamp: ts })).catch(() => {});
      } catch {
        return false;
      }
      if (!config) {
        carrierFrames++;
        carrierBytes += payload.byteLength;
      }
      return true;
    };

    /** Codec announces go on the video channel always, and on the carrier too while
     *  it carries the frames — a keyframe must never overtake its own announce. */
    const sendVideoConfig = (cfg: Record<string, unknown>) => {
      lastVideoConfig={...cfg,...(directIdentity?{identity:directIdentity}:{})};
      const json = JSON.stringify(lastVideoConfig);
      try {
        videoCh.send(json);
      } catch {
        /* the next announce / keyframe resyncs the guest */
      }
      if (transport === "rtp" && carrier?.ready) carrierSend(new TextEncoder().encode(json), false, performance.now(), true);
    };

    /** Ship one encoded frame: 20-byte header, then bounded fragments. The payload is
     *  a view (not a copy) so the native path can forward Rust's bytes as-is. */
    // `Uint8Array<ArrayBuffer>` (not the default `ArrayBufferLike`): RTCDataChannel.send
    // won't take a possibly-SharedArrayBuffer-backed view.
    const wcSendBytes = (payload: Uint8Array<ArrayBuffer>, key: boolean, tsMs: number, fast = false,identity:CaptureIdentity|null=null): boolean => {
      if (transport === "rtp" && carrier?.ready) {
        if (!carrierSend(payload, key, tsMs,false,identity)) return false;
        wcFrames++;
        wcBytes += payload.byteLength;
        if (key) {
          wcKeys++;
          wcLastKeyAt = performance.now();
        }
        return true;
      }
      if (videoCh.readyState !== "open") return false;
      const head = new ArrayBuffer(identity?28:20);
      const dv = new DataView(head);
      dv.setUint8(0, 0x47); // 'G'
      dv.setUint8(1, 0x56); // 'V'
      dv.setUint8(2, key ? 1 : 0);
      dv.setUint8(3, identity?1:0);
      dv.setUint32(4, wcSeq++ >>> 0, true);
      dv.setFloat64(8, tsMs, true); // host perf.now() ms at capture
      dv.setUint32(16, payload.byteLength, true);
      if(identity)dv.setFloat64(20,identity.view.epoch,true);
      const fragment = videoFragmentSize(fast, myPc.sctp?.maxMessageSize);
      if (fragment < head.byteLength) return false;
      try {
        videoCh.send(head);
        for (let off = 0; off < payload.byteLength; off += fragment) {
          videoCh.send(payload.subarray(off, Math.min(off + fragment, payload.byteLength)));
        }
      } catch {
        // A partial frame is as harmful as a dropped one for an H.264 P-frame
        // chain. The native caller holds deltas and requests an IDR before it
        // resumes delivery.
        return false;
      }
      wcFrames++;
      wcBytes += payload.byteLength;
      if (key) {
        wcKeys++;
        wcLastKeyAt = performance.now();
      }
      return true;
    };

    const wcSend = (chunk: EncodedVideoChunk) => {
      const identity=encodedIdentities.get(chunk.timestamp)??null;encodedIdentities.delete(chunk.timestamp);
      if(supportsRemote(presenceSession?.negotiated??null,'view-epoch-input-v1')&&(!identity||!sameCapture(identity,directIdentity)))return;
      const payload = new ArrayBuffer(chunk.byteLength);
      chunk.copyTo(payload);
      wcSendBytes(new Uint8Array(payload), chunk.type === "key", chunk.timestamp / 1000,false,identity);
    };

    // ---- native path: Rust already produced the H.264 ------------------------
    // Nothing to encode here — forward the Annex-B frame straight to the guest.
    // Latest-wins still applies: a channel backlog can only ever become latency.
    //
    // First frame MUST announce a codec string on the video channel. The guest
    // builds its VideoDecoder from that JSON; without it every Annex-B frame is
    // dropped and the phone sits on "Waking your screen…" until the 6s opt-in
    // watchdog falls back to RTC. The canvas/WebCodecs path announces during
    // configure — the native path never touches the canvas, so we do it here.
    let nativeAnnounced = false;
    /** Codec string last announced for the native stream (read from keyframe SPS). */
    let nativeCodec = "";
    let nativeConfigW = 0;
    let nativeConfigH = 0;
    // HARD gate — set ONLY when the decoder truly cannot make progress on a P-frame:
    // a config/announce change, a channel that dropped mid-frame (partial access unit),
    // or a guest-reported decode stall. While set, P-frames are dropped until the next
    // IDR re-establishes a clean reference chain. NEVER set this for backpressure or
    // the periodic safety-net IDR — those request a recovery keyframe but keep frames
    // flowing (transient artifacts beat a frozen stream under high motion).
    let nativeAwaitKey = false;
    // SOFT recovery — an IDR has been requested but P-frames are still being forwarded.
    // Used by the HUD to surface "artifacting, recovering" without freezing the picture.
    let nativeRecovering = false;
    // A recovery IDR is wanted but the channel is backed up RIGHT NOW. Requesting it
    // mid-burst is counterproductive: the IDR costs ~2 P-frames of budget (2-frame
    // VBV), lands on a full pipe, and gets skipped by the same backpressure that
    // armed it — leaving the guest artifacting forever while NVENC burns budget on
    // IDRs nobody receives. Defer the request until the channel drains instead.
    let nativeRecoveryPending = false;
    let nativeRecoveryPendingAt = 0; // when the deferral started (time-caps the wait)
    let nativeKeyRequestAt = 0;
    let nativeArtifactEvents = 0; // count of soft-recovery armings (HUD "artifacts")
    let nativeRecoveredEvents = 0; // count of clean IDRs that closed a recovery
    // Research R4 — reference-frame invalidation. When a P-frame has to be dropped at
    // the 4x ceiling and the guest opted in, Rust invalidates it (and the frames
    // already encoded after it) and the next frame predicts from the last one the
    // guest got. Until that "clean" frame arrives, frames still in flight reference
    // the dropped one and are held back; no IDR, no blur, no hard gate. An
    // invalidation Rust can't do (too deep, old session) comes back as an IDR, and
    // one that never comes back falls through to the hard gate after RFI_GATE_MAX_MS.
    let rfiGateAt = 0;
    let rfiRequests = 0;
    let rfiRecovered = 0;
    let rfiFallbacks = 0;
    const RFI_GATE_MAX_MS = 1500;
    /** P-frames dropped by backpressure since the last on-wire IDR. */
    let skipsSinceKey = 0;
    /** Last time a soft-recovery IDR was armed — cooldown stops the skip→IDR sawtooth. */
    let lastSoftRecoverAt = 0;
    // A single skipped P-frame is often invisible (and an IDR hitch is worse).
    // Only spend a recovery IDR after a real skip burst, and at most ~every few
    // seconds — the periodic wcKeyMs safety net still cleans up anything left.
    const SKIP_RECOVER_AT = 4;
    const SOFT_RECOVER_MIN_MS = 4000;
    const requestNativeKeyframe = (reason = "unspecified") => {
      // Rust has ONE force-IDR flag for the whole process. A torn-down session
      // firing this steals keyframes from whoever is actually streaming.
      if (!sessionAlive) return;
      const now = performance.now();
      // Coalesce capture-rate calls while Rust's atomic request is still pending.
      if (now - nativeKeyRequestAt < 250) return;
      nativeKeyRequestAt = now;
      slog("idr", `requested (${reason})`);
      try {
        void api.remoteRequestKeyframe();
      } catch {
        /* not on desktop / no native encoder */
      }
    };
    // ---- reference-safe backpressure ------------------------------------
    // Every encoded P-frame is a reference for the frames encoded after it, so
    // dropping one host-side corrupts the picture until a recovery IDR — that
    // was the visible artifacting that "cleared every ~4s" (SOFT_RECOVER_MIN_MS).
    // Under backpressure the ENCODER is paused instead (Rust skips captures
    // pre-encode; the reference chain stays intact — same design as libwebrtc's
    // pre-encoder frame dropper), and already-encoded frames still go out.
    // Resume is driven by a drain poller, NOT by the next frame: a paused
    // encoder produces no frames, so nativeSink alone could never unpause.
    let encodePaused = false;
    let pauseEvents = 0;
    let pausePoll: number | null = null;
    let pausedAtMs = 0;
    /** The guest is backgrounded and rendering nothing (see the `power` message).
     *  Encoding for a phone that is throwing every frame away is pure battery. */
    let guestIdle = false;
    /** What Rust currently believes. Two owners share ONE process-wide pause flag
     *  (backpressure and guest-idle), so every write funnels through here — a
     *  drain poller clearing the flag out from under an idle guest would restart
     *  a 30Mbps encode into a screen nobody is looking at. */
    let encodePauseWire = false;
    const restoreMode = async () => {
      if (!sessionAlive || pc !== myPc || opts.fixedMonitor != null) return;
      if (wcSink || nativeActive) await api.remoteSetCaptureNative(quality.hostNvenc, quality.nvencFast);
      if (!sessionAlive || pc !== myPc || opts.fixedMonitor != null) return;
      await api.remoteSetEncodePaused(encodePaused || guestIdle);
    };
    restoreCaptureMode = restoreMode;
    sessionCleanups.add(() => { if (restoreCaptureMode === restoreMode) restoreCaptureMode = null; });
    // Do not put capture recovery behind focus/UI Automation or getStats(): an
    // unrelated hung poll used to prevent the only capture watchdog from running.
    if(opts.fixedMonitor==null){
      const captureWatchdog=new CaptureStallWatchdog(
        ()=>sessionAlive&&pc===myPc&&activeSessionId===sessionId&&!stopped&&authorized&&myPc.connectionState==='connected',
        ()=>guestIdle||encodePaused,
        ()=>api.remoteCaptureStats(),
        ()=>{slog('capture','no frame delivery for 5s; restarting capture');return recovery.restart();},
      );
      const timer=window.setInterval(()=>void captureWatchdog.poll(),1000);
      sessionCleanups.add(()=>window.clearInterval(timer));
    }
    const applyEncodePause = () => {
      const want = encodePaused || guestIdle;
      if (want === encodePauseWire) return;
      encodePauseWire = want;
      try {
        void api.remoteSetEncodePaused(want);
      } catch {
        /* not on desktop */
      }
    };
    const setGuestIdle = (idle: boolean) => {
      if (guestIdle === idle) return;
      guestIdle = idle;
      slog("power", `guest ${idle ? "backgrounded — encoder idle" : "foreground — encoder live"}`);
      applyEncodePause();
      // Coming back needs a fresh IDR: the guest dropped everything it received
      // while hidden, so its decoder has no valid reference to build on.
      if (!idle) {
        setNativeAwaitKey(true, "guest resumed from background");
        requestNativeKeyframe("guest resume");
      }
    };
    sessionCleanups.add(() => {
      if (pausePoll !== null) {
        window.clearInterval(pausePoll);
        pausePoll = null;
      }
      if (awaitKeyPoll !== null) {
        window.clearInterval(awaitKeyPoll);
        awaitKeyPoll = null;
      }
      // The encoder pause is a process-wide Rust flag. Whoever set it has to
      // clear it: an orphaned session leaving it latched is a frozen stream for
      // whatever session comes next.
      if (encodePaused || guestIdle) {
        encodePaused = false;
        guestIdle = false;
        applyEncodePause();
      }
    });
    /** While hard-gated on an IDR, keep asking even if no frames are flowing —
     *  otherwise a paused encoder + dropped recovery key leaves the guest frozen
     *  until its stall watchdog tears the session down (multi-second blackouts). */
    let awaitKeyPoll: number | null = null;
    /** Consecutive watchdog ticks with no IDR on the wire — bounds the ask. */
    let awaitKeyTicks = 0;
    const clearAwaitKeyWatchdog = () => {
      if (awaitKeyPoll !== null) {
        window.clearInterval(awaitKeyPoll);
        awaitKeyPoll = null;
      }
      awaitKeyTicks = 0;
    };
    const armAwaitKeyWatchdog = () => {
      if (awaitKeyPoll !== null) return;
      awaitKeyTicks = 0;
      awaitKeyPoll = window.setInterval(() => {
        if (!nativeAwaitKey || !sessionAlive) {
          clearAwaitKeyWatchdog();
          return;
        }
        // Keep the encoder unpaused enough to emit the IDR (keys bypass the
        // Rust pause flag, but a stuck pause + empty mailbox still delays it).
        if (encodePaused && videoCh.readyState === "open" && videoCh.bufferedAmount < wcBufBudget()) {
          setEncoderPaused(false, videoCh.bufferedAmount, wcBufBudget());
        }
        // Back off instead of hammering. An IDR that hasn't landed after a few
        // asks isn't going to land because we asked a seventh time, and each ask
        // costs the live stream a full keyframe: at 350ms flat that is ~3 IDR/s,
        // which on its own eats most of the bitrate on a modest link. Ask hard
        // for the first ~1s (a genuinely fresh decoder needs it fast), then once
        // a second — the guest's own vkf timer and the periodic safety net still
        // cover the rest.
        awaitKeyTicks++;
        if (awaitKeyTicks <= 3 || awaitKeyTicks % 3 === 0) {
          requestNativeKeyframe("await-key watchdog");
        }
      }, 350);
    };
    const setNativeAwaitKey = (on: boolean, reason = "") => {
      // The gate drops every P-frame until an IDR lands, so a stuck one is a
      // frozen picture *and* an IDR storm. Journal both edges with their cause —
      // without this, "why is 9% of the stream keyframes?" is unanswerable.
      if (on !== nativeAwaitKey) slog("gate", `${on ? "hard-gate ON" : "hard-gate OFF"}${reason ? ` (${reason})` : ""}`);
      nativeAwaitKey = on;
      if (on) armAwaitKeyWatchdog();
      else clearAwaitKeyWatchdog();
    };
    const setEncoderPaused = (paused: boolean, buffered: number, budget: number) => {
      if (encodePaused === paused) return;
      encodePaused = paused;
      if (paused) {
        pauseEvents++;
        pausedAtMs = performance.now();
      }
      slog(
        "pause",
        `encoder ${paused ? "paused" : "resumed"} buffered=${Math.round(buffered / 1024)}KB budget=${Math.round(budget / 1024)}KB kbps=${Math.round(adaptKbps)}`,
      );
      applyEncodePause();
      if (paused && pausePoll === null) {
        videoCh.bufferedAmountLowThreshold = Math.round(wcBufBudget() * 0.35);
        pausePoll = window.setInterval(() => {
          const open = videoCh.readyState === "open";
          const b = open ? videoCh.bufferedAmount : 0;
          const budgetNow = wcBufBudget();
          const minHoldMs = Math.max(16, Math.ceil(1000 / Math.max(1, adaptFps)));
          const held = performance.now() - pausedAtMs >= minHoldMs;
          if (!open || (held && b < budgetNow * 0.35)) {
            if (pausePoll !== null) window.clearInterval(pausePoll);
            pausePoll = null;
            setEncoderPaused(false, b, budgetNow);
          }
        }, 25);
      } else if (!paused && pausePoll !== null) {
        window.clearInterval(pausePoll);
        pausePoll = null;
      }
    };
    videoCh.onbufferedamountlow = () => {
      if (!encodePaused) return;
      const budgetNow = wcBufBudget();
      const minHoldMs = Math.max(16, Math.ceil(1000 / Math.max(1, adaptFps)));
      if (
        performance.now() - pausedAtMs >= minHoldMs &&
        videoCh.bufferedAmount < budgetNow * 0.35
      ) {
        setEncoderPaused(false, videoCh.bufferedAmount, budgetNow);
      }
    };
    /** Arm soft recovery: get an IDR on the way while P-frames keep flowing so the
     *  stream never freezes. Transient artifacting is expected until the IDR lands.
     *  `defer` postpones the actual encoder request until the channel has drained —
     *  used by the backpressure path so the recovery IDR isn't itself skipped.
     *  Returns false when the cooldown / coalescing gate refused the arm. */
    const armNativeRecovery = (defer = false, force = false) => {
      const now = performance.now();
      if (!force && nativeRecovering) {
        // Already waiting on an IDR — just keep/refresh the deferral.
        if (defer) {
          if (!nativeRecoveryPending) nativeRecoveryPendingAt = now;
          nativeRecoveryPending = true;
        }
        return false;
      }
      if (!force && now - lastSoftRecoverAt < SOFT_RECOVER_MIN_MS) return false;
      if (!nativeRecovering) {
        nativeRecovering = true;
        nativeArtifactEvents++;
        lastSoftRecoverAt = now;
        slog(
          "recover",
          `armed #${nativeArtifactEvents} (defer=${defer} force=${force} skipsSinceKey=${skipsSinceKey} kbps=${Math.round(adaptKbps)})`,
        );
      }
      if (defer) {
        if (!nativeRecoveryPending) nativeRecoveryPendingAt = now;
        nativeRecoveryPending = true;
      } else {
        requestNativeKeyframe("recovery");
      }
      return true;
    };
    /** After a skip burst, ask for one deferred IDR — not on every skipped frame. */
    const maybeRecoverAfterSkips = () => {
      if (skipsSinceKey < SKIP_RECOVER_AT) return;
      if (armNativeRecovery(true)) skipsSinceKey = 0;
    };
    nativeSink = (payload, key, w = 0, h = 0, tsMs = performance.now(), fast = false, frameId = -1, rfiClean = false,identity=null) => {
      if (!sessionAlive || pc !== myPc) return;
      if (videoCh.readyState !== "open") return;
      if(identity&&!sameCapture(identity,directIdentity)){directIdentity=identity;nativeAnnounced=false;setNativeAwaitKey(!key,'view epoch');}
      // Announce what the stream IS: a keyframe carries the SPS. A profile switch
      // (R3) arrives as a fresh session's IDR at the same size, so the codec is
      // compared too — the guest must rebuild its decoder before that IDR.
      // HEVC and H.264 parameter-set NAL headers can't be mistaken for each other.
      const keyCodec = key ? (hevcCodecFromAnnexB(payload) ?? h264CodecFromAnnexB(payload)) : null;
      if (
        !nativeAnnounced ||
        w !== nativeConfigW ||
        h !== nativeConfigH ||
        (keyCodec !== null && keyCodec !== nativeCodec)
      ) {
        nativeAnnounced = true;
        nativeConfigW = w;
        nativeConfigH = h;
        const codec = keyCodec ?? (guestHevc ? HEVC_MAIN_CODEC : guestH264High ? H264_HIGH_CODEC : H264_BASELINE_CODEC);
        nativeCodec = codec;
        try {
          sendVideoConfig({ codec, w, h });
        } catch {
          /* guest resyncs from the next announce / keyframe */
        }
        // A decoder configuration/resize genuinely cannot decode a P-frame sent under
        // the old SPS — HARD-gate until the IDR arrives.
        if (!key) setNativeAwaitKey(true, `config/announce ${w}x${h}`);
        slog("config", `announce ${w}x${h} ${codec}`);
        requestNativeKeyframe("config/announce");
      }
      // Periodic safety net (Tune wcKeyMs), now an intra-refresh WAVE, not an IDR.
      // An IDR of a still, detailed desktop is squeezed into ~2 frames of VBV:
      // it decoded at 25–31 dB and needed ~30 encodes to sharpen, longer than the
      // 10 s interval, so a still screen never looked sharp (research R2). The
      // wave heals silent corruption the same way without that blur. Routine
      // hygiene, NOT an artifact event — never arm the recovering/HUD counters.
      if (!key) {
        const now = performance.now();
        if (now - Math.max(wcLastKeyAt, wcLastRefreshAt) >= quality.wcKeyMs) {
          wcLastRefreshAt = now;
          if (sessionAlive) {
            slog("idr", "intra-refresh wave (periodic safety net)");
            try {
              void api.remoteRequestRefresh();
            } catch {
              /* not on desktop / no native encoder */
            }
          }
        }
      }
      const maxBuffered = wcBufBudget();
      const buffered = videoCh.bufferedAmount;
      // The 4× "channel dead" ceiling (or the device-test hook standing in for it).
      const channelDead = buffered > maxBuffered * 4 || (!key && takeTestDrop());
      // HARD gate: only set on a true reference-chain break (config/resize/partial AU).
      if (nativeAwaitKey && !key) {
        // Gated frames never reach the send path below, so a deferred recovery
        // request must be able to fire from here too — otherwise a keyframe shed
        // at the 4× ceiling would leave nobody asking for the next one until the
        // guest's own 1s vkf timer noticed.
        if (nativeRecoveryPending && buffered < maxBuffered * 0.5) {
          nativeRecoveryPending = false;
          requestNativeKeyframe("deferred recovery (gated drain)");
        }
        return;
      }
      // R4 gate: waiting for the first frame encoded after an invalidation.
      if (rfiGateAt > 0) {
        const waited = Math.round(performance.now() - rfiGateAt);
        if (key) {
          rfiGateAt = 0;
          slog("rfi", `answered by an IDR after ${waited} ms (invalidation not possible)`);
        } else if (rfiClean) {
          rfiGateAt = 0;
          rfiRecovered++;
          slog("rfi", `recovered by clean P-frame #${frameId} after ${waited} ms (no IDR)`);
        } else if (waited > RFI_GATE_MAX_MS) {
          rfiGateAt = 0;
          rfiFallbacks++;
          wcSkipped++;
          slog("rfi", `no clean frame after ${waited} ms — falling back to an IDR`);
          setNativeAwaitKey(true, "RFI unanswered");
          armNativeRecovery(false, true);
          return;
        } else {
          // Encoded before the invalidation reached Rust: it predicts from a frame
          // the guest never got. Rust invalidated it too; just don't send it.
          wcSkipped++;
          return;
        }
      }
      // Reference-safe backpressure: NEVER latest-wins an already-encoded frame —
      // every encoded P-frame is a reference for the ones after it, and each
      // post-encode drop was a visible artifact until the next recovery IDR.
      // Pause the ENCODER instead (pre-encode skip, chain intact) and let the
      // reliable channel absorb the few frames already in flight.
      //
      // CRITICAL: never hard-drop KEYFRAMES. With a tiny budget (old 8KB floor),
      // 4× was ~32KB — smaller than a typical IDR — so recovery keys were shed,
      // the guest stayed gated for seconds, then the stall watchdog tore the
      // whole DIRECT session down ("stream drops then reconnects").
      if (!key && channelDead && guestRfi && frameId >= 0) {
        wcSkipped++;
        rfiRequests++;
        rfiGateAt = performance.now();
        slog(
          "rfi",
          `P-frame #${frameId} dropped — channel dead (buffered=${Math.round(buffered / 1024)}KB, 4× budget); invalidating it instead of an IDR`,
        );
        setEncoderPaused(true, buffered, maxBuffered);
        try {
          void api.remoteRequestRfi(frameId);
        } catch {
          /* not on desktop */
        }
        adaptFromBuffer(buffered, maxBuffered, true);
        return;
      }
      if (!key && channelDead) {
        wcSkipped++;
        skipsSinceKey++;
        slog(
          "drop",
          `P-frame dropped — channel dead (buffered=${Math.round(buffered / 1024)}KB, 4× budget); hard-gating until IDR`,
        );
        setEncoderPaused(true, buffered, maxBuffered);
        setNativeAwaitKey(true, "P-frame dropped at 4x budget");
        armNativeRecovery(true, true);
        adaptFromBuffer(buffered, maxBuffered, true);
        return;
      }
      if (key && buffered > maxBuffered * 4) {
        // IDR must go out. Pause production so we don't pile more on top, but
        // fall through to send — SCTP will absorb one keyframe.
        slog(
          "drop",
          `keyframe allowed through dead channel (buffered=${Math.round(buffered / 1024)}KB) — pause only`,
        );
        setEncoderPaused(true, buffered, maxBuffered);
        adaptFromBuffer(buffered, maxBuffered, true);
      }
      // Soft backpressure: pause production, still send this frame. Do NOT treat
      // pause as a hard drop — that was the death spiral (pause → 15% cut → ceil
      // pin → smaller budget → more pauses → stuck at 1.5 Mbps mush). Only adapt
      // once on entering pause, and only with the soft fill signal.
      // Let the adaptive shed signal act before stopping production. One budget
      // is ~80ms of wire data; pausing exactly there made normal Wi-Fi batching
      // discard half the capture cadence. The 1.5× gate remains bounded and the
      // hard 4× reference-break protection below is unchanged.
      if (!key && buffered > maxBuffered * 1.5) {
        const entering = !encodePaused;
        setEncoderPaused(true, buffered, maxBuffered);
        if (entering) adaptFromBuffer(buffered, maxBuffered, false);
      } else if (!(key && buffered > maxBuffered * 4)) {
        const minHoldMs = Math.max(16, Math.ceil(1000 / Math.max(1, adaptFps)));
        if (
          encodePaused &&
          buffered < maxBuffered * 0.35 &&
          performance.now() - pausedAtMs >= minHoldMs
        ) {
          setEncoderPaused(false, buffered, maxBuffered);
        }
        adaptFromBuffer(buffered, maxBuffered, false);
      }
      // Fast delivery carries the native encode-submission time, converted to
      // this clock on arrival. Classic retains its original arrival timestamp.
      noteFrameBytes(payload.byteLength);
      noteEncodedBytes(payload.byteLength, key, encodePaused);
      if (!wcSendBytes(payload, key, tsMs, fast,identity)) {
        // Channel threw mid-frame — the guest received a partial access unit, which
        // IS a true reference-chain break for H.264. HARD-gate until the IDR lands.
        slog("fault", `channel send threw mid-${key ? "keyframe" : "P-frame"} (partial AU) — hard gate`);
        setNativeAwaitKey(true, "partial access unit on the wire");
        armNativeRecovery(false, true);
        return;
      }
      if (key) {
        // The IDR is CONFIRMED on the wire (send succeeded) — only now may it close
        // the soft-recovery window and the hard gate. Clearing these before the
        // backpressure check (the old order) let a skipped IDR mark the stream
        // healthy while the guest never received it: the guest kept vkf-ing, each
        // vkf re-armed the hard gate, and the picture froze in a loop.
        if (nativeRecovering) {
          nativeRecoveredEvents++;
          nativeRecovering = false;
          slog("recover", `closed by IDR on wire (recovered=${nativeRecoveredEvents})`);
        }
        nativeRecoveryPending = false;
        setNativeAwaitKey(false, "IDR confirmed on the wire");
        skipsSinceKey = 0;
      } else {
        // Channel accepted a P-frame — if a skip burst just ended, one recovery IDR.
        maybeRecoverAfterSkips();
        if (
          nativeRecoveryPending &&
          (buffered < maxBuffered * 0.5 || performance.now() - nativeRecoveryPendingAt > 600)
        ) {
          // The burst that deferred the recovery has drained (or hovered near-full
          // long enough that waiting further just prolongs the artifacting) —
          // request the IDR now; keyframes may jump the ceiling, so it WILL go out.
          nativeRecoveryPending = false;
          requestNativeKeyframe("deferred recovery (drained)");
        }
      }
    };

    /**
     * Stop the wc path. `notifyGuest` asks the phone to fall back to the track.
     * `permanent` tells it not to bother asking again this session (no encoder at
     * all) — omit it for transient faults so the guest's retry can bring DIRECT
     * back instead of stranding the session on RTC's jitter buffer.
     */
    const wcTeardown = (notifyGuest: boolean, permanent = false) => {
      wcSink = null;
      if(epochHost.resumeRtc()&&liveView()&&viewHost.identity)captureFeeds?.rebuild(viewHost.identity);
      // Rust must go back to JPEG: the RTC track we're falling back to composites a
      // canvas, and a canvas cannot be fed an H.264 bitstream. Keep `nativeSink`
      // installed — a later DIRECT re-opt-in (guest retry after RTC fallback) only
      // flips CAP_NATIVE_OK; if we null the sink here those GN frames go nowhere
      // and the phone sits on "Waking your screen…" again.
      nativeActive = false;
      if(sessionAlive&&pc===myPc){activeVideoPc=epochHost.peer;videoSender=epochHost.sender??baseVideoSender;videoTrack=videoSender?.track??null;applyContentHint();applyBitrate();}
      nativeAnnounced = false;
      nativeCodec = "";
      nativeConfigW = 0;
      nativeConfigH = 0;
      rfiGateAt = 0;
      // Path is stopping — gate any stray frames but don't arm the IDR watchdog
      // (nothing will encode until DIRECT is re-opted in).
      clearAwaitKeyWatchdog();
      nativeAwaitKey = true;
      nativeRecovering = false;
      nativeRecoveryPending = false;
      skipsSinceKey = 0;
      slog("teardown", `wc path stopped (notifyGuest=${notifyGuest} permanent=${permanent})`);
      // Release the backpressure pause — set_capture_native(false) clears the
      // Rust flag too, but the JS state and poller must not leak into the next
      // session.
      setEncoderPaused(false, 0, 1);
      try {
        api.remoteSetCaptureNative(false);
      } catch {
        /* not on desktop */
      }
      try {
        wcEncoder?.close();
      } catch {
        /* already closed */
      }
      wcEncoder = null;
      wcW = 0;
      wcH = 0;
      if (notifyGuest && dataCh?.readyState === "open") {
        try {
          dataCh.send(JSON.stringify({ event: "vmode", mode: "rtc", permanent }));
        } catch {
          /* ignore */
        }
      }
    };
    wcStop = () => wcTeardown(false);

    /** Encode one composited canvas frame (called from pushFrame via wcSink). */
    const wcEncodeFrame = (canvas: HTMLCanvasElement,identity:CaptureIdentity|null=null) => {
      const enc = wcEncoder;
      if (!enc || enc.state === "closed" || videoCh.readyState !== "open") return;
      if(identity&&!sameCapture(identity,directIdentity)){directIdentity=identity;encodedIdentities.clear();enc.reset();wcW=0;wcH=0;wcForceKey=true;}
      const w = canvas.width;
      const h = canvas.height;
      if (w < 2 || h < 2) return;
      const bps = wcTargetBps();
      // (Re)configure on size/bitrate/fps changes. Cheap (no encoder rebuild) and
      // the next frame is forced to a keyframe so the guest resyncs instantly.
      if (w !== wcW || h !== wcH || bps !== wcBps || Math.round(adaptFps) !== wcFps) {
        try {
          enc.configure({
            codec: wcCodec,
            width: w,
            height: h,
            bitrate: bps,
            framerate: Math.round(adaptFps),
            latencyMode: "realtime",
            hardwareAcceleration: wcHw,
            avc: { format: "annexb" },
          });
        } catch (e) {
          // Configure is per size/bitrate/fps, so a rejection here is about THIS
          // shape, not the encoder as a whole — dropping the Res slider can make
          // the very next attempt succeed. Stay retryable.
          wcErrors++;
          const permanent = wcErrors > 3;
          if (permanent) wcDead = true;
          console.warn(
            `[remote] wc encoder configure failed at ${w}×${h} (${wcErrors})${permanent ? " — DIRECT off for this session" : " — will retry"}:`,
            e,
          );
          wcTeardown(true, permanent);
          return;
        }
        wcW = w;
        wcH = h;
        wcBps = bps;
        wcFps = Math.round(adaptFps);
        wcForceKey = true;
        try {
          sendVideoConfig({ codec: wcCodec, w, h });
        } catch {
          /* guest resyncs from the next keyframe's in-band SPS/PPS */
        }
      }
      // Latest-wins: a backlog in the channel or the encoder can only ever AGE the
      // stream — skip this frame and let the next one carry the fresher pixels.
      // The "Feel" slider widens how much backlog is tolerated before skipping:
      // dropped frames are what make motion look choppy, so smoothness buys
      // evenness by accepting staleness the responsive end refuses. The Tune
      // panel sets the base ceilings; pace scales them from there.
      const pace = clamp(quality.pace, 0, 100) / 100;
      const maxBuffered = wcBufBudget();
      const maxQueue = quality.wcQueueMax + Math.round(pace * 2);
      if (videoCh.bufferedAmount > maxBuffered || enc.encodeQueueSize > maxQueue) {
        wcSkipped++;
        return;
      }
      const key = wcForceKey || performance.now() - wcLastKeyAt > quality.wcKeyMs;
      wcForceKey = false;
      encodedTimestamp=Math.max(encodedTimestamp+1,Math.round(performance.now()*1000));
      const vf = new VideoFrame(canvas, { timestamp: encodedTimestamp });
      encodedIdentities.set(encodedTimestamp,identity);while(encodedIdentities.size>16)encodedIdentities.delete(encodedIdentities.keys().next().value!);
      try {
        enc.encode(vf, { keyFrame: key });
      } catch {
        wcSkipped++;
      } finally {
        vf.close();
      }
    };

    /** Guest opted in: pick a codec, build the encoder, divert the frame feed. */
    const wcActivate = async () => {
      if (wcSink || wcDead || pc !== myPc) return;
      // Let Rust encode with NVENC if it can. When it does, frames arrive already
      // H.264 and `nativeSink` ships them — the canvas/JPEG/WebCodecs chain below is
      // never touched. We still build the WebCodecs encoder underneath as a live
      // safety net: if NVENC faults mid-session Rust silently reverts to JPEG, and
      // the canvas path has to be ready to carry the stream.
      let nativeOk = false;
      try {
        nativeOk = quality.hostNvenc && (await api.remoteSetCaptureNative(true, quality.nvencFast));
      } catch {
        /* not on desktop */
      }
      if (pc !== myPc || wcSink) return; // superseded while awaiting
      if (typeof VideoEncoder === "undefined") {
        // No WebCodecs encoder here. That's only fatal if Rust can't encode either.
        if (nativeOk) {
          // Announce immediately — native frames may already be in flight, and the
          // guest refuses to build a decoder until it sees a codec string.
          try {
            nativeCodec = guestH264High ? H264_HIGH_CODEC : H264_BASELINE_CODEC;
            sendVideoConfig({ codec: nativeCodec });
          } catch {
            /* guest picks it up from the first-frame announce in nativeSink */
          }
          nativeAnnounced = true;
          return;
        }
        wcDead = true;
        wcTeardown(true, true);
        return;
      }
      // Probe at 4K60 so a codec accepted here always covers the live resolution.
      let picked = "";
      let pickedHw: HardwareAcceleration = "prefer-hardware";
      for (const hw of ["prefer-hardware", "no-preference"] as HardwareAcceleration[]) {
        for (const codec of WC_CODECS) {
          try {
            const r = await VideoEncoder.isConfigSupported({
              codec,
              width: 3840,
              height: 2160,
              bitrate: 12_000_000,
              framerate: 60,
              latencyMode: "realtime",
              hardwareAcceleration: hw,
              avc: { format: "annexb" },
            });
            if (r.supported) {
              picked = codec;
              pickedHw = hw;
              break;
            }
          } catch {
            /* try next */
          }
        }
        if (picked) break;
      }
      if (pc !== myPc || wcSink) return; // superseded while probing
      if (!picked) {
        // Nothing on the H.264 ladder encodes here. Only fatal if Rust can't encode
        // natively either — with NVENC up, DIRECT is perfectly healthy without a
        // webview encoder (we just have no canvas fallback if NVENC later dies).
        if (nativeOk) {
          try {
            nativeCodec = guestH264High ? H264_HIGH_CODEC : H264_BASELINE_CODEC;
            sendVideoConfig({ codec: nativeCodec });
          } catch {
            /* first-frame announce in nativeSink covers this */
          }
          nativeAnnounced = true;
          return;
        }
        wcDead = true;
        wcTeardown(true, true);
        return;
      }
      wcCodec = picked;
      wcHw = pickedHw;
      // NVENC live: do NOT announce `picked` here. `picked` is the WEBVIEW encoder's
      // codec (often High/Main when it rejects Baseline at the 4K probe), while the
      // stream on the wire is NVENC's Constrained Baseline. nativeSink announces that
      // codec *with the picture size* on the first native frame; a second, different
      // announce made the guest tear down and rebuild its decoder (MediaCodec
      // teardown + init + a fresh IDR wait) right at session start. The canvas
      // encoder announces its own codec at configure time if it ever takes over.
      wcEncoder = new VideoEncoder({
        output: (chunk) => {
          const ms = performance.now() - chunk.timestamp / 1000;
          wcEncMs = wcEncMs === 0 ? ms : wcEncMs * 0.9 + ms * 0.1;
          wcSend(chunk);
        },
        error: (e) => {
          // A single encoder fault used to kill DIRECT for the whole session.
          // Drop to RTC so the screen keeps moving, but stay retryable — the
          // guest re-asks on its backoff and we rebuild. Only give up for good
          // once the encoder proves it's reliably broken.
          wcErrors++;
          const permanent = wcErrors > 3;
          if (permanent) wcDead = true;
          console.warn(
            `[remote] wc encoder error (${wcErrors}) — falling back to the RTC track${permanent ? " for this session" : ", will retry"}:`,
            e,
          );
          wcTeardown(true, permanent);
        },
      });
      wcW = 0; // force configure on the first frame
      wcH = 0;
      wcForceKey = true;
      wcSink = wcEncodeFrame;
    };

    // Video and audio ride SEPARATE media streams on purpose: receivers only
    // lip-sync tracks grouped in the same signaled stream, and that sync makes
    // video wait for the audio jitter buffer. For screen control the freshest
    // frame beats A/V alignment; the phone re-merges them locally for playback.
    const v = await buildVideoTrack();
    if(!sessionAlive||pc!==myPc||stopped){v?.track.stop();return;}
    if (v) {
      videoTrack = v.track;
      videoSender = pc.addTrack(videoTrack, new MediaStream([videoTrack]));
      baseVideoSender=videoSender;
      startVideoCapture = v.start;
    }
    // Aux pop-out hosts skip desktop audio — the primary session already carries it.
    if (opts.fixedMonitor == null) {
      const a = await buildAudioTrack();
      if(!sessionAlive||pc!==myPc||stopped){a?.track.stop();return;}
      if (a) {
        audioTrack = a.track;
        pc.addTrack(audioTrack, new MediaStream([audioTrack]));
        startAudioCapture = a.start;
        setAudioDirectSink = a.setDirectSink;
        setAudioRedundantSink = a.setRedundantSink;
        setAudioDirectCodec = a.setDirectCodec;
        audioStats = a.stats;
        audioFormat = a.format;
        // Register the unordered channel once, up front: `setDirectCodec` reads
        // it to decide whether STUDIO is even possible, and that decision has to
        // be made BEFORE the first packet leaves.
        setAudioRedundantSink(audioRedCh);
      }
    }

    // Prefer H.264 for the screen: hardware encode on the PC and hardware decode
    // on virtually every phone — lower per-frame latency and CPU than software
    // VP8/VP9 at high resolutions. Other codecs stay in the list as fallbacks, so
    // negotiation still succeeds if either end lacks H.264.
    if (videoSender) {
      try {
        const caps = RTCRtpReceiver.getCapabilities("video");
        const h264 = caps?.codecs.filter((c) => /h264/i.test(c.mimeType)) ?? [];
        if (caps && h264.length) {
          const rest = caps.codecs.filter((c) => !/h264/i.test(c.mimeType));
          pc.getTransceivers()
            .find((t) => t.sender === videoSender)
            ?.setCodecPreferences([...h264, ...rest]);
        }
      } catch {
        /* keep default codec order */
      }
    }

    const onControlMsg = onlyLiveSession(() => sessionAlive && pc === myPc && activeSessionId === sessionId && !stopped, async (e: MessageEvent) => {
      try {
        const msg = JSON.parse(e.data as string);
        lastGuestMsg = Date.now();
        if (authorized && !grantLease?.check()) return;
        // Explicit goodbye from the phone (user tapped Disconnect): tear down now
        // instead of waiting ~30s for ICE to notice the peer is gone.
        if (msg && msg.type === "bye") {
          presenceSession?.end(true);
          guestNeedsOffer = true;
          teardownPeer();
          return;
        }
        // Auth handshake: the guest sends this on connect. Decide access, and (if
        // the device isn't already trusted) ask the desktop UI to approve it.
        // IDEMPOTENT: guests retry the handshake until they hear a verdict, so an
        // already-authorized session re-acks "ok" instead of staying silent (a lost
        // "ok" used to wedge the phone in "authorizing" until an app restart).
        if (msg && msg.type === "auth") {
          if (!authorized && !authBusy) presenceSession?.learnAuth(msg);
          // The guest may ask the host to include the shared-clipboard secret on
          // the auth-ok event (so the companion's clipboard can derive its key
          // without the user typing the permanent key). Captured here and read by
          // the authorize() callback above — the secret only ships post-approval.
          lastAuthWantedSecret = msg.wantSecret === true;
          if (authorized) {
            if (String(msg.deviceId ?? '') !== grantLease?.deviceId) { rejectGrant('revoked'); return; }
            if (!await bindGrant(grantLease.deviceId)) return;
            const ack: Record<string, unknown> = { event: "auth", state: "ok", ...presenceSession?.authFields() };
            if (opts.clipboardSecret && lastAuthWantedSecret && maySharePermanentSecret(grantLease?.accessLevel ?? 'none')) ack.secret = opts.clipboardSecret;
            if (dataCh?.readyState === "open") dataCh.send(JSON.stringify(ack));
            return;
          }
          if (authBusy) {
            // A decision is already in flight — restate "pending" so the retrying
            // guest knows it was heard, but never stack a second prompt.
            if (dataCh?.readyState === "open") dataCh.send(JSON.stringify({ event: "auth", state: "pending" }));
            return;
          }
          authBusy = true;
          try {
            const deviceId = String(msg.deviceId ?? "");
            if (!/^[A-Za-z0-9._:-]{8,128}$/.test(deviceId)) { rejectGrant('revoked'); return; }
            const name = String(msg.name ?? "Phone");
            const secret = typeof msg.secret === "string" ? msg.secret : undefined;
            let level: RemoteAccessLevel;
            try {
              level = remoteAccessLevel(await api.remoteCheckAuth(deviceId, name, secret));
            } catch {
              level = "none";
            }
            if (pc !== myPc) return; // session superseded/torn down while we awaited
            if (level !== "none") {
              if (!await bindGrant(deviceId)) return;
              await authorize();
              return;
            }
            // Untrusted → prompt the user on the desktop.
            if (dataCh?.readyState === "open") dataCh.send(JSON.stringify({ event: "auth", state: "pending" }));
            const decision: ApprovalDecision = opts.onApprovalRequest
              ? await opts.onApprovalRequest({ deviceId, name })
              : { kind: "deny" };
            // A superseded prompt (the store auto-dismissed it because a newer request
            // arrived) is never a refusal — stay completely silent so we don't send a
            // terminal "denied" to a phone that's still waiting. The newer session runs
            // its own prompt and decides. This is the primary guard against "access
            // denied before the PC user chose".
            if (decision.kind === "superseded") return;
            // Bail if this session was replaced while the prompt was open — any verdict
            // now belongs to the OLD session; forwarding it would disturb the new one.
            if (pc !== myPc) return;
            if (decision.kind === "deny") {
              if (dataCh?.readyState === "open") dataCh.send(JSON.stringify({ event: "auth", state: "denied" }));
              teardownPeer();
            } else {
              try {
                await api.remoteGrant(
                  deviceId,
                  name,
                  decision.kind,
                  decision.kind === "temporary" ? decision.durationSecs : undefined,
                );
              } catch {
                // A failed durable grant must not start an untracked session.
                if (pc !== myPc) return;
                if (dataCh?.readyState === 'open') dataCh.send(JSON.stringify({ event: 'auth', state: 'denied' }));
                teardownPeer();
                return;
              }
              if (pc !== myPc) return;
              if (!await bindGrant(deviceId)) return;
              await authorize();
            }
          } finally {
            authBusy = false;
          }
          return;
        }
        // Every non-handshake control message requires a current grant, including
        // stream tuning, audio/video negotiation, probes and pointer input.
        if (!authorized || !grantLease?.check()) return;
        // Guest video-reset request: its decoder is receiving bytes but decoding
        // nothing. Rebuild the canvas + generator track + Rust feed in place
        // (replaceTrack keeps the session/auth) — a fresh encoder emits a fresh
        // keyframe/SPS, which un-wedges a stalled HOST-side pipeline.
        if (msg && msg.type === "vreset") {
          const now = Date.now();
          if (authorized && now - lastVresetAt > 4000) {
            lastVresetAt = now;
            setNativeAwaitKey(true, "guest vreset");
            slog("idr", "requested (guest vreset — decoder wedged)");
            // On the native path the canvas/generator track isn't in the picture at
            // all — the equivalent un-wedge is a fresh IDR + SPS from Rust.
            try {
              void api.remoteRequestKeyframe();
            } catch {
              /* not on desktop / no native encoder */
            }
            void rebuildVideoPipeline();
          }
          return;
        }
        // Guest link report (ABR v2): what the phone actually received and how
        // much standing delay the link is carrying. Not an input event, and it
        // arrives ~4×/s, so it is handled before the auth gate falls through to
        // injection — but it still only feeds the controller once authorized
        // (an unauthorized peer has no stream to rate-control anyway).
        if (msg && msg.type === "vstat") {
          if (authorized && opts.fixedMonitor == null) {
            adaptFromReport({
              recvKbps: Math.max(0, Number(msg.recvKbps) || 0),
              owdMs: Math.max(0, Number(msg.owdMs) || 0),
              owdMinMs: Math.max(0, Number(msg.owdMinMs) || 0),
              fps: Math.max(0, Number(msg.fps) || 0),
              queue: Math.max(0, Number(msg.queue) || 0),
              loss: typeof msg.loss === "number" && Number.isFinite(msg.loss) ? Math.min(1, msg.loss) : undefined,
              lossN: Math.max(0, Number(msg.lossN) || 0),
              rttMs: Math.max(0, Number(msg.rttMs) || 0),
              bw: msg.bw === "overuse" || msg.bw === "underuse" || msg.bw === "normal" ? msg.bw : undefined,
              trend: Number.isFinite(Number(msg.trend)) ? Number(msg.trend) : 0,
              thr: Number.isFinite(Number(msg.thr)) ? Number(msg.thr) : 0,
            });
            pickCodec("rate");
            // Transport choice rides the same 4 Hz tick (it keys off the loss above).
            if (carrier?.ready) {
              const now = Date.now();
              if (now - lastCarrierPoll > 1000) {
                lastCarrierPoll = now;
                void pollCarrier();
              }
              pickTransport();
            }
          }
          return;
        }
        // Video-mode negotiation: "wc" = guest can decode H.264 off the data
        // channel (WebCodecs) — no receiver jitter buffer; "rtc" = revert to the
        // WebRTC track (guest decoder failed or the path underperformed there).
        if (msg && msg.type === "vmode") {
          // Guests only ask for "wc" after the auth-ok event, so `authorized` is
          // normally already true; an unauthorized ask is simply ignored (the
          // guest's own timeout then reverts it to the track).
          if (msg.mode === "wc") {
            if (authorized) {
              // Decoder facts ride the opt-in: its declared bitrate ceiling, and
              // whether it can take Constrained High (R3). Older guests send
              // neither → Baseline, no cap. Set BEFORE activation so the first
              // NVENC session is already built with the right profile.
              const maxKbps = Number(msg.maxKbps) || 0;
              guestDecoderMaxKbps = maxKbps >= 1000 ? Math.round(maxKbps) : 0;
              setGuestH264High(msg.high === true, "DIRECT opt-in");
              setGuestRfi(msg.rfi === true, "DIRECT opt-in");
              // R8: HEVC capability. Starts on H.264 unless forced; auto decides later.
              guestHevcCap = msg.hevc === true;
              pickCodec("DIRECT opt-in");
              // The guest can take DIRECT over RTP too: negotiate the carrier now
              // (once per session); pickTransport decides when to use it.
              if (msg.carrier === true) void setupCarrier();
              if (guestDecoderMaxKbps > 0 && adaptKbps > targetKbps()) pushAdaptBitrate(true);
              void wcActivate();
            }
          } else {
            wcTeardown(false);
          }
          return;
        }
        // Mid-session profile change: the Tune toggle, or the guest found it can't
        // decode High after all. A change rebuilds the NVENC session (one IDR) and
        // the codec re-announce makes the guest rebuild its decoder first.
        if (msg && msg.type === "vprofile") {
          if (authorized) {
            setGuestH264High(msg.high === true, "guest vprofile");
            // Guests before 3.9.105 send only `high`.
            if (typeof msg.rfi === "boolean") setGuestRfi(msg.rfi, "guest vprofile");
            // R8: capability (false after HEVC failed to decode there).
            if (typeof msg.hevc === "boolean") {
              guestHevcCap = msg.hevc;
              pickCodec("guest vprofile");
            }
          }
          return;
        }
        // Audio-mode: "pcm" = DIRECT float32 over the data channel (lean phone
        // worklet); "rtc" = classic Opus track. Mirrors vmode for the sound path.
        if (msg && msg.type === "amode") {
          if (msg.mode === "pcm" && authorized) {
            audioDirect = true;
            // The guest advertises what it can DECODE, in preference order. An
            // older APK sends no list at all → raw f32, byte-for-byte what it
            // expects. Codec selection must finish before the sink is attached,
            // otherwise the first chunks go out in a format the guest hasn't
            // been told about yet.
            const codecs = Array.isArray(msg.codecs)
              ? (msg.codecs as unknown[]).map((c) => String(c))
              : [];
            // `red` = the guest wants the STUDIO wire. Only ever GRANTED if the
            // encoder actually built at 10ms low-delay, and the ack carries what
            // we ended up with — the guest must route on that, not on its ask.
            const wantRed = msg.red === true;
            void (async () => {
              const wire = (await setAudioDirectCodec?.(codecs, wantRed)) ?? { codec: "f32" as const, studio: false };
              if (pc !== myPc) return; // session replaced while negotiating
              setAudioDirectSink?.(audioCh);
              if (audioTrack) audioTrack.enabled = false;
              if (dataCh?.readyState === "open") {
                try {
                  dataCh.send(
                    JSON.stringify({ event: "amode", mode: "pcm", codec: wire.codec, red: wire.studio }),
                  );
                } catch {
                  /* ignore */
                }
              }
            })();
          } else {
            audioDirect = false;
            setAudioDirectSink?.(null);
            if (audioTrack) audioTrack.enabled = true;
            if (dataCh?.readyState === "open") {
              try {
                dataCh.send(JSON.stringify({ event: "amode", mode: "rtc" }));
              } catch {
                /* ignore */
              }
            }
          }
          return;
        }
        // Guest lost decode sync (error/reconfigure) — resync with a keyframe.
        // Both encoders run an infinite GOP, so without this the guest would wait out
        // the whole keyframe interval staring at nothing.
        if (msg && msg.type === "vkf") {
          wcForceKey = true;
          setNativeAwaitKey(true, "guest vkf");
          slog("idr", "requested (guest vkf — decoder lost sync)");
          try {
            void api.remoteRequestKeyframe();
          } catch {
            /* not on desktop / no native encoder */
          }
          return;
        }
        // Guest went to the background (or came back). It throws away every
        // frame it receives while hidden, so keeping the encoder + radio at full
        // rate was burning its battery for nothing.
        if (msg && msg.type === "power" && typeof msg.idle === "boolean") {
          setGuestIdle(msg.idle);
          return;
        }
        // Multi-monitor pop-out: spin up (or keep) an aux host for that display.
        if (msg && msg.type === "auxHost" && typeof msg.monitor === "number") {
          ensureAuxHost(msg.monitor);
          return;
        }
        if (msg && msg.type === "auxStop" && typeof msg.monitor === "number") {
          auxStops.get(msg.monitor)?.();
          auxStops.delete(msg.monitor);
          return;
        }
        // The `quality` message re-tunes the capture + encoder; not an input event.
        if (msg && msg.type === "quality") {
          if (opts.fixedMonitor != null) return; // aux quality is fixed at start
          const prevMaxW = quality.maxW;
          const prevBitrate = quality.bitrate;
          const prevFps = quality.fps;
          if (typeof msg.maxW === "number") quality.maxW = clamp(msg.maxW, 320, 3840);
          if (typeof msg.quality === "number") quality.jpeg = clamp(msg.quality, 20, 95);
          if (typeof msg.fps === "number") quality.fps = clamp(msg.fps, 1, 120);
          if (typeof msg.adaptiveFps === "boolean") quality.adaptiveFps = msg.adaptiveFps;
          if (typeof msg.bitrate === "number") quality.bitrate = msg.bitrate <= 0 ? 0 : clamp(msg.bitrate, 500, 40000);
          if (msg.mode === "auto" || msg.mode === "text" || msg.mode === "video") quality.mode = msg.mode;
          if (typeof msg.jpegCap === "number") quality.jpegCap = clamp(msg.jpegCap, 40, 95);
          if (typeof msg.bitrateHeadroom === "number") quality.bitrateHeadroom = clamp(msg.bitrateHeadroom, 1.0, 2.5);
          if (typeof msg.minBitrateKbps === "number") quality.minBitrateKbps = clamp(msg.minBitrateKbps, 500, 8000);
          if (typeof msg.startBitrateKbps === "number") quality.startBitrateKbps = clamp(msg.startBitrateKbps, 1000, 20000);
          if (typeof msg.pace === "number") quality.pace = clamp(msg.pace, 0, 100);
          if (typeof msg.wcKeyMs === "number") quality.wcKeyMs = clamp(msg.wcKeyMs, 1000, 30000);
          if (typeof msg.wcBufKB === "number") quality.wcBufKB = clamp(msg.wcBufKB, 64, 1024);
          if (typeof msg.wcQueueMax === "number") quality.wcQueueMax = clamp(msg.wcQueueMax, 1, 6);
          if (typeof msg.encPreset === "number") quality.encPreset = clamp(Math.round(msg.encPreset), 1, 4);
          if (typeof msg.encMultipass === "number") quality.encMultipass = clamp(Math.round(msg.encMultipass), 0, 2);
          if (msg.videoTransport === "auto" || msg.videoTransport === "sctp" || msg.videoTransport === "rtp") {
            quality.videoTransport = msg.videoTransport;
          }
          if ((msg.codec === "auto" || msg.codec === "h264" || msg.codec === "hevc") && msg.codec !== quality.codec) {
            quality.codec = msg.codec;
            pickCodec(`tune: ${msg.codec}`);
          }
          if (typeof msg.abrGradient === "boolean") quality.abrGradient = msg.abrGradient;
          if (typeof msg.abrV2 === "boolean" && msg.abrV2 !== quality.abrV2) {
            quality.abrV2 = msg.abrV2;
            // Switching controllers mid-stream must not inherit the other one's
            // shed state — that is how an A/B test reads as "the new one is
            // stuck at 2Mbps" when it merely started there.
            resetAdaptiveTarget(`abr ${msg.abrV2 ? "v2" : "v1"}`, false);
          }
          // RTC audio buffer: re-post the envelope so the slider is audible on
          // the live worklet without a reconnect. The worklet only resets its
          // adaptive target when the BASE actually changes, so re-sending an
          // unchanged value is a genuine no-op (quality messages repeat on every
          // connect and twice more after).
          if (typeof msg.audioHostMs === "number") {
            const want = clamp(msg.audioHostMs, 20, 200);
            if (want !== quality.audioHostMs) {
              quality.audioHostMs = want;
              const fmt = audioFormat?.();
              try {
                audioNode?.port.postMessage({
                  cfg: {
                    channels: fmt?.channels ?? 2,
                    captureRate: fmt?.sampleRate ?? audioCtx?.sampleRate ?? 48000,
                    ...audioEnvelope(quality.audioHostMs),
                  },
                });
              } catch {
                /* node torn down */
              }
            }
          }
          // Only reset adaptive bitrate when the user actually changed the Tune
          // target (or res/fps). Re-asserts on connect / every slider tick used
          // to slam adaptKbps back to 16 Mbps mid-shed, then the next fat frame
          // shed it again — that sawtooth is what pinned Enc cap at 1500k.
          const targetChanged =
            quality.bitrate !== prevBitrate ||
            quality.maxW !== prevMaxW ||
            quality.fps !== prevFps;
          if (targetChanged || adaptKbps <= 0) {
            resetAdaptiveTarget(`tune ${targetChanged ? "target changed" : "init"}`, false);
          }
          // Native encode on/off takes effect live — the whole point is to A/B it (or
          // escape a bad picture) without reconnecting. Only meaningful while DIRECT
          // is up; wcActivate reads `quality.hostNvenc` when it isn't.
          const nativeChanged = typeof msg.hostNvenc === "boolean" && msg.hostNvenc !== quality.hostNvenc;
          const fastChanged = typeof msg.nvencFast === "boolean" && msg.nvencFast !== quality.nvencFast;
          if (nativeChanged || fastChanged) {
            if (typeof msg.hostNvenc === "boolean") quality.hostNvenc = msg.hostNvenc;
            if (typeof msg.nvencFast === "boolean") quality.nvencFast = msg.nvencFast;
            if (wcSink || nativeActive) {
              try {
                void api.remoteSetCaptureNative(quality.hostNvenc, quality.nvencFast).catch(() => {});
              } catch {
                /* not on desktop */
              }
              // Turning it OFF hands the stream to a different encoder mid-GOP, so the
              // guest's decoder needs a fresh keyframe from whoever takes over.
              wcForceKey = true;
              if (!quality.hostNvenc) {
                nativeActive = false;
                // No webview encoder to hand off to (a host with NVENC but no
                // WebCodecs): DIRECT has nothing left to produce frames, so drop to
                // the RTC track now rather than let the guest stare at a dead channel
                // until its stall watchdog fires ~12s later.
                if (!wcSink) wcTeardown(true);
              }
            }
          }
          try {
            api.remoteSetCaptureQuality(
              quality.maxW,
              Math.round(adaptFps),
              jpegForRtc(quality.jpeg, quality.jpegCap),
              CONTENT_NUM[quality.mode] ?? 0,
              // The native encoder needs a real bitrate, not a JPEG quality. Prefer
              // the adaptive value (phone-network shed) when it's running; else the
              // Tune target / auto curve. Overshoot-corrected like every command (R7).
              nvencCommandKbps(adaptKbps > 0 ? adaptKbps : quality.bitrate),
              quality.encPreset,
              quality.encMultipass,
            );
          } catch {
            /* ignore */
          }
          applyContentHint();
          applyBitrate();
          // Resolution changes resize the canvas mid-stream, which makes some
          // hardware encoders hiccup. Ask for a fresh keyframe once frames at the
          // new size start flowing; a still-wedged encoder is then caught by the
          // encoder-stall watchdog (rebuildVideoPipeline).
          if (quality.maxW !== prevMaxW) {
            window.setTimeout(() => {
              const sender = videoSender as (RTCRtpSender & { generateKeyFrame?: () => Promise<void> }) | null;
              sender?.generateKeyFrame?.().catch(() => {});
            }, 700);
          }
          return;
        }
        // Controller-mode probe: the phone asks whether this PC can create a
        // virtual gamepad (ViGEmBus installed). Answer over the data channel so the
        // phone can prompt the user to install the driver if not. Not an input event.
        if (msg && msg.type === "gamepadprobe") {
          let ok = false;
          try {
            ok = await api.remoteGamepadAvailable();
          } catch {
            ok = false;
          }
          if (dataCh?.readyState === "open")
            dataCh.send(JSON.stringify({ event: "gamepad", available: ok }));
          return;
        }
        // Everything else is an input event — never inject before authorization.
        if (!authorized) return;
        if (presenceSession?.handle(msg)) return;
        if(msg.type==='view-request'||msg.type==='view-frame'){await viewHost.handle(msg);return;}
        if(String(msg.type).startsWith('epoch-video-')){await epochHost.handle(msg);return;}
        if(!liveView())return;
        const inputMsg=msg.type==='viewinput'&&msg.event&&typeof msg.event==='object'?msg.event as Record<string,unknown>:msg;
        if (inputMsg && (inputMsg.type === "move" || inputMsg.type === "moverel" ||
          ((inputMsg.type === "click" || inputMsg.type === "down" || inputMsg.type === "up") &&
            (Number.isFinite(inputMsg.x) || Number.isFinite(inputMsg.y))))) {
          lastRemotePointerAt = Date.now();
        }
        injectInput(e.data as string, msg,presenceSession?.inputSessionId());
        // A click can move focus into (or out of) a PC text field. Poll focus a few
        // times right after so the phone learns to pop its keyboard with minimal
        // lag — while the tap's user-activation is still fresh on the phone.
        if (inputMsg && (inputMsg.type === "click" || inputMsg.type === "up")) pokeFocus();
      } catch {
        /* ignore malformed */
      }
    });
    control.onmessage = onControlMsg;
    // Lossy pointer-move stream feeds the same handler (auth gate included).
    move.onmessage = onControlMsg;

    data.onmessage = async (e) => {
      if (!sessionAlive || pc !== myPc || activeSessionId !== sessionId || stopped) return;
      let req: { id?: number; path?: string; body?: any; ping?: number };
      try {
        req = JSON.parse(e.data as string);
      } catch {
        return;
      }
      lastGuestMsg = Date.now();
      // Heartbeat: bounce a pong so the guest can detect a silently-dead link.
      // `t` (host perf clock) lets the guest sync clocks (NTP-style midpoint) and
      // turn per-frame host timestamps into a real end-to-end latency reading.
      if (typeof req.ping === "number") {
        if (data.readyState === "open") data.send(JSON.stringify({ pong: req.ping, t: performance.now() }));
        return;
      }
      if (typeof req.id !== "number" || typeof req.path !== "string") return;
      const id = req.id;
      // Don't answer stats/data requests until the device is authorized.
      if (!authorized || !grantLease?.check() || !await grantLease.refresh()) {
        if (data.readyState === "open") data.send(JSON.stringify({ id, ok: false, error: "awaiting approval" }));
        return;
      }
      // Responses can exceed the SCTP max message size (e.g. base64 cover art).
      // Split anything large into ordered chunks the guest reassembles by id.
      const respond = (payloadObj: unknown) => {
        if (!sessionAlive || pc !== myPc || stopped || !authorized || !grantLease?.check() || data.readyState !== "open") return;
        const payload = JSON.stringify(payloadObj);
        const MAX = 15000;
        if (payload.length <= MAX) {
          data.send(payload);
          return;
        }
        const total = Math.ceil(payload.length / MAX);
        for (let i = 0; i < total; i++) {
          if (!grantLease?.check()) return;
          data.send(JSON.stringify({ c: id, i, n: total, s: payload.slice(i * MAX, (i + 1) * MAX) }));
        }
      };
      try {
        const result = await handleData(req.path, req.body);
        if (!await grantLease.refresh()) return;
        respond({ id, ok: true, data: result });
      } catch (err) {
        if (!await grantLease.refresh()) return;
        respond({ id, ok: false, error: String(err) });
      }
    };

    // Watch the PC's focused control; when a text field gains focus, tell the
    // phone so it can pop its keyboard automatically. Also push capture telemetry
    // so the phone's debug HUD can show where the frame-rate bottleneck is.
    let statsTick = 0;
    let lastSend: { bytes: number; at: number } | null = null;
    // Read outbound video RTP stats (send bitrate/fps) + RTT so the desktop Remote
    // page can show a live session panel.
    const readSendStats = async (): Promise<{
      kbps: number;
      fps: number;
      rtt: number;
      keyFramesEncoded: number;
      framesEncoded: number;
      nackCount: number;
      pliCount: number;
      firCount: number;
      qpAvg: number;
      codec: string;
      bytesSent: number;
    }> => {
      const empty = {
        kbps: 0,
        fps: 0,
        rtt: 0,
        keyFramesEncoded: 0,
        framesEncoded: 0,
        nackCount: 0,
        pliCount: 0,
        firCount: 0,
        qpAvg: 0,
        codec: "",
        bytesSent: 0,
      };
      if (!pc) return empty;
      let report: RTCStatsReport;
      try {
        report = await (activeVideoPc??pc).getStats();
      } catch {
        return empty;
      }
      let out: any = null;
      let codecId = "";
      let rtt = 0;
      const codecs = new Map<string, string>();
      report.forEach((s: any) => {
        if (s.type === "codec" && s.mimeType) codecs.set(s.id, String(s.mimeType).replace(/^video\//i, ""));
        if (s.type === "outbound-rtp" && s.kind === "video") {
          out = s;
          codecId = s.codecId ?? "";
        }
        if (s.type === "candidate-pair" && s.nominated && typeof s.currentRoundTripTime === "number") {
          rtt = s.currentRoundTripTime;
        }
      });
      let kbps = 0;
      if (out) {
        const now = out.timestamp ?? Date.now();
        if (lastSend && now > lastSend.at) kbps = Math.round(((out.bytesSent - lastSend.bytes) * 8) / (now - lastSend.at));
        lastSend = { bytes: out.bytesSent, at: now };
      }
      const framesEncoded = out?.framesEncoded ?? 0;
      const qpSum = out?.qpSum ?? 0;
      return {
        kbps,
        fps: Math.round(out?.framesPerSecond ?? 0),
        rtt: Math.round(rtt * 1000),
        keyFramesEncoded: out?.keyFramesEncoded ?? 0,
        framesEncoded,
        nackCount: out?.nackCount ?? 0,
        pliCount: out?.pliCount ?? 0,
        firCount: out?.firCount ?? 0,
        qpAvg: framesEncoded > 0 ? Math.round(qpSum / framesEncoded) : 0,
        codec: codecs.get(codecId) ?? "",
        bytesSent: out?.bytesSent ?? 0,
      };
    };
    data.onopen = () => {
      // If authorization somehow completed before this channel opened, make sure
      // the guest still learns it's allowed (otherwise it stays "pending").
      if (authorized && data.readyState === "open") data.send(JSON.stringify({ event: "auth", state: "ok", ...presenceSession?.authFields() }));
      // Session-scoped, not just module-scoped. This loop drives `adaptFromBuffer`
      // → `remoteSetCaptureQuality`, which is PROCESS-wide: an orphan from a
      // start that lost a race would sit there re-setting the live session's
      // bitrate every 500ms. `focusTimer` is a single slot, so it cannot reach
      // an orphan — the cleanup registry can.
      // Last outbound RTP read; reused on the ticks DIRECT skips (see below).
      let lastLink: Awaited<ReturnType<typeof readSendStats>> | null = null;
      const myFocusTimer = window.setInterval(async () => {
        if (!sessionAlive) return;
        // Focus (auto-keyboard) + the live desktop cursor shape/position, so the
        // phone's cursor follows the PC (hand over links, I-beam over text…).
        // One backend call per tick — this used to be three sequential invokes.
        try {
          await pollFocusAndCursor(false);
        } catch {
          /* ignore */
        }
        if(!sessionAlive||pc!==myPc||stopped)return;
        // Every ~500ms, forward host capture stats (produced fps, capture/scale/
        // encode ms, frame bytes, native/out resolution) to both the phone HUD and
        // the desktop Remote page's live session panel.
        if (++statsTick % 2 === 0) {
          let cs: RemoteCaptureStats | null = null;
          // `remote_capture_stats` reports the PRIMARY pipeline only, so aux
          // (pop-out) hosts skip it — forwarding it would show the phone the
          // wrong display's telemetry.
          if (opts.fixedMonitor == null) {
            try {
              cs = await api.remoteCaptureStats();
            } catch {
              /* ignore */
            }
          }
          if(!sessionAlive||pc!==myPc||stopped)return;
          // Primary hosts read the outbound link stats — the encoder-stall
          // watchdog needs them even when no desktop UI is subscribed. One read
          // feeds the phone HUD, the stall watchdog, and the desktop panel.
          // On DIRECT the RTC video track is idle (frames ride the data channel)
          // and the stall watchdog is off, so a full getStats() sweep every 500ms
          // bought nothing: refresh it every ~2s there and reuse the last read.
          const directLive = !!(wcSink || nativeActive);
          const wantLink = opts.fixedMonitor == null || !!opts.onStats;
          const link =
            wantLink && (!directLive || !lastLink || statsTick % 8 === 0)
              ? (lastLink = await readSendStats())
              : wantLink && lastLink
                ? lastLink
                : {
                  kbps: 0,
                  fps: 0,
                  rtt: 0,
                  keyFramesEncoded: 0,
                  framesEncoded: 0,
                  nackCount: 0,
                  pliCount: 0,
                  firCount: 0,
                  qpAvg: 0,
                  codec: "",
                  bytesSent: 0,
                };
          if(!sessionAlive||pc!==myPc||stopped)return;
          if (cs && opts.fixedMonitor == null && data.readyState === "open") {
            // Periodic adapt even when no frames were skipped this tick — a slow
            // drain (fill 0.2–0.5) still wants a gentle shed before it hits the wall.
            if (nativeActive || wcSink) {
              adaptFromBuffer(videoCh.bufferedAmount, wcBufBudget(), false);
            }
            try {
              data.send(
                JSON.stringify({
                  event: "capstats",
                  streamFps: Math.round(adaptFps),
                  stats: cs,
                  rtc: {
                    sendKbps: link.kbps,
                    sendFps: link.fps,
                    rtt: link.rtt,
                    keyFrames: link.keyFramesEncoded,
                    framesEnc: link.framesEncoded,
                    nack: link.nackCount,
                    pli: link.pliCount,
                    fir: link.firCount,
                    qp: link.qpAvg,
                    codec: link.codec,
                    encMaxKbps: Math.round(appliedCapBps / 1000),
                    jpegQ: jpegForRtc(quality.jpeg, quality.jpegCap),
                    content: quality.mode,
                  },
                  // DIRECT-path telemetry (all cumulative except encMs/buf). Live
                  // whenever EITHER encoder is feeding the video channel: `nativeSink`
                  // (Rust/NVENC) or `wcSink` (webview WebCodecs).
                  wc:
                    wcSink || nativeActive
                      ? {
                          on: true,
                          // `native` tells the HUD which encoder produced these
                          // numbers — "H264 enc 1.2ms" is only believable with it.
                          native: nativeActive,
                          deliveryMs: nativeActive && cs?.fastDelivery ? Math.round(nativeDeliveryMs * 10) / 10 : undefined,
                          codec: nativeActive ? "NVENC/H264" : wcCodec,
                          // On the native path the webview never encodes, so wcEncMs
                          // would sit at 0 forever; report Rust's real NVENC time.
                          encMs: nativeActive
                            ? Math.round((cs?.encodeMs ?? 0) * 10) / 10
                            : Math.round(wcEncMs * 10) / 10,
                          frames: wcFrames,
                          bytes: wcBytes,
                          keys: wcKeys,
                          skipped: wcSkipped,
                          bufKB: Math.round(videoCh.bufferedAmount / 1024),
                          kbpsMax: Math.round((adaptKbps > 0 ? adaptKbps : wcTargetBps() / 1000)),
                          adaptKbps: Math.round(adaptKbps),
                          targetKbps: targetKbps(),
                          // ABR v2 state, so "why is my bitrate here?" is answerable
                          // from the HUD: which controller is live, the standing
                          // queue it measured, and any ceiling it is respecting.
                          abr: abrV2Live() ? "v2" : quality.abrV2 ? "v2-idle" : "v1",
                          abrQueueMs: Math.round(vsQueueMs),
                          abrBw: vsBw,
                          abrTrend: vsTrend,
                          abrThr: vsThr,
                          abrRecvKbps: Math.round(vsRecvKbps),
                          abrCeilKbps: Math.round(abrCeilKbps),
                          abrGuestFps: Math.round(vsFps),
                          abrDecQueue: vsDecoderQueue,
                          // R6 / decoder cap: the other two things that can hold the target
                          // below the Tune value, so the HUD can say which one is.
                          lossPct: vsLoss >= 0 ? Math.round(vsLoss * 10000) / 100 : -1,
                          lossCeilKbps: Math.round(lossCeilKbps),
                          decCapKbps: guestDecoderMaxKbps,
                          h264High: guestH264High,
                          // R4: invalidations asked / healed by a clean P-frame / fell back to an IDR.
                          rfi: guestRfi,
                          // R8: HEVC capability of this guest and whether it is live.
                          hevcCap: guestHevcCap,
                          hevc: guestHevc,
                          rfiRequests,
                          rfiRecovered,
                          rfiFallbacks,
                          encOvershoot: Math.round(overshoot.factor * 100) / 100,
                          // DIRECT transport (carrier.ts): which one carries the frames now,
                          // whether the RTP carrier is negotiated, GCC's cap and RTCP loss.
                          transport: carrier?.ready ? transport : "sctp",
                          carrierReady: !!carrier?.ready,
                          carrierFrames,
                          carrierKB: Math.round(carrierBytes / 1024),
                          rtpCapKbps: onRtpTransport ? rtpCapKbps : 0,
                          carrierLossPct: carrierLossPct >= 0 ? Math.round(carrierLossPct * 100) / 100 : -1,
                          // Artifact / recovery telemetry for the HUD. The host is the
                          // single source of truth: it knows every backpressure skip,
                          // every soft-recovery arming, and every clean IDR that closed
                          // one. `recovering` flips true the moment a soft recovery is
                          // armed and false when the IDR lands — the phone shows
                          // "artifacting, recovering" while this is true.
                          artifacts: nativeArtifactEvents,
                          recovered: nativeRecoveredEvents,
                          recovering: nativeRecovering,
                          // Reference-safe backpressure telemetry: how often the
                          // encoder was paused instead of dropping encoded frames.
                          paused: pauseEvents,
                          pausedNow: encodePaused,
                        }
                      : { on: false },
                  // Audio path telemetry for the phone HUD. `codec` says whether
                  // DIRECT is paying 128kbps (Opus) or ~3.1Mbps (raw f32), and
                  // `dropped` counts chunks the backpressure guard refused —
                  // a climbing count means the link can't even carry the audio.
                  audio: {
                    mode: audioDirect ? "pcm" : "rtc",
                    chBufKB: Math.round(
                      ((audioStats?.().studio ? audioRedCh.bufferedAmount : audioCh.bufferedAmount) || 0) / 1024,
                    ),
                    codec: audioStats?.().codec ?? "f32",
                    dropped: audioStats?.().dropped ?? 0,
                    studio: audioStats?.().studio ?? false,
                  },
                  at: Date.now(),
                }),
              );
            } catch {
              /* ignore */
            }
          }
          // Encoder-stall watchdog: Rust producing frames at a real rate while the
          // WebRTC encoder sends 0 fps for ~5s means the encoder wedged (classic
          // trigger: a mid-stream resolution increase). Rebuild the track in place.
          if (cs && authorized && opts.fixedMonitor == null && pc?.connectionState === "connected") {
            const now = Date.now();
            let producedRate = 0;
            if (stallProduced >= 0 && now > stallProducedAt) {
              producedRate = ((cs.producedFrames - stallProduced) * 1000) / (now - stallProducedAt);
            }
            stallProduced = cs.producedFrames;
            stallProducedAt = now;
            // wc mode intentionally starves the WebRTC encoder (frames go out the
            // data channel instead) — 0 RTP fps is healthy then, not a stall.
            if (producedRate > 3 && link.fps === 0 && !wcSink) {
              encStallTicks++;
              if (encStallTicks >= 10) {
                encStallTicks = -30; // ~15s cooldown before it may fire again
                void rebuildVideoPipeline();
              }
            } else if (encStallTicks > 0) {
              encStallTicks = 0;
            } else if (encStallTicks < 0) {
              encStallTicks++; // count the cooldown back up to 0
            }
          }
          if (opts.onStats) {
            opts.onStats({
              capture: cs,
              sendKbps: link.kbps,
              sendFps: link.fps,
              rttMs: link.rtt,
              connState: pc?.connectionState ?? "unknown",
              content: CONTENT_NUM[quality.mode] ?? 0,
              encoderMaxKbps: Math.round(appliedCapBps / 1000),
              direct:
                wcSink || nativeActive
                  ? {
                      on: true,
                      native: nativeActive,
                      adaptKbps: Math.round(adaptKbps),
                      targetKbps: targetKbps(),
                      dropped: wcSkipped,
                      paused: pauseEvents,
                      pausedNow: encodePaused,
                      artifacts: nativeArtifactEvents,
                      recovered: nativeRecoveredEvents,
                      recovering: nativeRecovering,
                      bufKB: Math.round(videoCh.bufferedAmount / 1024),
                      pauseSkips: cs?.pauseSkips,
                    }
                  : { on: false, native: false, adaptKbps: 0, targetKbps: targetKbps(), dropped: 0, paused: 0, pausedNow: false, artifacts: 0, recovered: 0, recovering: false, bufKB: 0 },
            });
          }
        }
      }, 250);
      focusTimer = myFocusTimer;
      sessionCleanups.add(() => {
        window.clearInterval(myFocusTimer);
        if (focusTimer === myFocusTimer) focusTimer = null;
      });
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    sig.send({ type: "offer", sdp: await gatheredLocalSdp(pc), sid: sessionId });
    lastOfferSentAt = Date.now();
    guestNeedsOffer = false;
  };

  /** Coalesce peer-joined + ready arriving back-to-back into one offer. */
  const requestPeerStart = () => {
    if (stopped || peerStartPending) return;
    peerStartPending = true;
    void startPeer()
      .catch((e) => {
        guestNeedsOffer = true;
        console.warn("[remote] peer offer failed:", e);
      })
      .finally(() => {
        peerStartPending = false;
      });
  };

  // Keep a signaling socket alive for the whole host lifetime, reconnecting with
  // backoff. The guest re-joins on its own drops, which lands here as peer-joined
  // and rebuilds the peer — so recovery is automatic on both sides.
  const connectSignaling = () => {
    if (stopped || hostReplaced) return;
    const mySig = new Signaling(opts.signalUrl, opts.code, "host");
    sig = mySig;
    void prefetchTurn(opts.signalUrl);
    mySig.onMessage(async (m) => {
      // Drop events from superseded sockets — a message delivered to an old
      // socket right as we swap in a new one must not drive current state.
      if (stopped || sig !== mySig) return;
      if (m.type === "replaced") {
        // Another host instance took over this room. Every monitor pop-out now
        // has its own room, so a live collision means a second app instance is
        // hosting the same code — stand down (newest wins) instead of fighting.
        console.warn("[remote] another host took over the signaling room — standing down");
        hostReplaced = true;
        teardownPeer();
        return;
      }
      if (m.type === "peer-joined") {
        // A "peer-joined" can be an echo of a guest that's *already* attached:
        // when our own signaling socket drops and reconnects, the server
        // re-announces every peer in the room. Rebuilding then would kill a
        // healthy session. BUT: after an explicit bye / peer-left the guest is
        // gone even if ICE hasn't noticed yet — `guestNeedsOffer` forces a new
        // offer so immediate reconnect doesn't hang waiting for one.
        const liveSession =
          !guestNeedsOffer &&
          pc?.connectionState === "connected" &&
          Date.now() - lastGuestMsg < 8000;
        if (!liveSession) {
          requestPeerStart();
        }
      } else if (m.type === "ready") {
        // A new guest socket can replace its predecessor while the old P2P link
        // still reports connected and has a recent ping. peer-joined is therefore
        // ambiguous; ready's per-join nonce is the authoritative fresh-offer ask.
        if (m.nonce !== lastGuestJoinNonce) {
          lastGuestJoinNonce = m.nonce;
          guestNeedsOffer = true;
          const offerAlreadyInFlight =
            peerStartPending ||
            (pc?.signalingState === "have-local-offer" && Date.now() - lastOfferSentAt < 5000);
          if (!offerAlreadyInFlight) requestPeerStart();
        }
      } else if (m.type === "answer" && pc) {
        if (m.sid && activeSessionId && m.sid !== activeSessionId) return;
        // Munge the guest's answer so the video encoder starts near its working
        // bitrate instead of ramping up from Chromium's ~300kbps default.
        let answerSdp = boostStartBitrate(m.sdp, quality.startBitrateKbps, Math.min(quality.minBitrateKbps, 4000));
        // The carrier's VP8 has no fmtp line for boostStartBitrate to extend; without
        // its own hint it starts at ~300 kb/s and queues every appended frame.
        if (carrierMid) {
          answerSdp = boostCarrierSdp(answerSdp, carrierMid, Math.max(quality.startBitrateKbps, 6000), Math.min(quality.minBitrateKbps, 4000), 60000);
        }
        await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });
        const pending = pendingGuestCandidates;
        pendingGuestCandidates = [];
        for (const item of pending) {
          if (item.sid && activeSessionId && item.sid !== activeSessionId) continue;
          try {
            await pc.addIceCandidate(item.candidate);
          } catch {
            /* stale/malformed candidate; do not poison the next negotiation */
          }
        }
        onAnswerApplied?.();
      } else if (m.type === "candidate") {
        const item = { candidate: m.candidate, sid: m.sid };
        if (
          pc?.remoteDescription &&
          (!m.sid || !activeSessionId || m.sid === activeSessionId)
        ) {
          try {
            await pc.addIceCandidate(m.candidate);
          } catch {
            /* stale/malformed candidate; a retry cannot change its ICE ufrag */
          }
        } else {
          pendingGuestCandidates.push(item);
        }
      } else if (m.type === "peer-left") {
        // Guest signaling socket closed. Always mark that the next join needs a
        // fresh offer — keeping a zombie PC "live" across an immediate reconnect
        // is what stranded phones on auth / "Waiting for PC".
        guestNeedsOffer = true;
        // If the peer link is already dead, tear capture down now; if ICE is
        // still connected, leave it until bye / ICE failure / the next join
        // rebuilds (startPeer → teardownPeer).
        if (pc?.connectionState !== "connected") teardownPeer();
      }
    });
    mySig.onClose(() => {
      if (stopped || sig !== mySig) return;
      scheduleSignalingRetry();
    });
    mySig
      .connect()
      .then(() => {
        sigBackoff = 1000; // reset backoff on a good connect
      })
      .catch(() => {
        scheduleSignalingRetry();
      });
  };

  const scheduleSignalingRetry = () => {
    if (stopped || hostReplaced || sigRetry !== null) return;
    const wait = sigBackoff;
    sigBackoff = Math.min(sigBackoff * 2, 30000);
    sigRetry = window.setTimeout(() => {
      sigRetry = null;
      try {
        sig?.close();
      } catch {
        /* ignore */
      }
      connectSignaling();
    }, wait);
  };

  connectSignaling();

  return () => {
    stopped = true;
    if (sigRetry !== null) {
      clearTimeout(sigRetry);
      sigRetry = null;
    }
    for (const stop of auxStops.values()) stop();
    auxStops.clear();
    teardownPeer();
    sig?.close();
    sig = null;
  };
}
