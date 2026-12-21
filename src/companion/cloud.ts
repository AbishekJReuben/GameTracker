/**
 * Phone-side WebRTC **guest**. Joins the signaling room by connection code, accepts
 * the host's offer, and exposes:
 *   - request(path)   : id-correlated stats request over the "data" channel
 *   - onStream(cb)    : the inbound screen video track (WebRTC media, hardware-decoded)
 *   - onEvent(cb)     : unsolicited host events (e.g. PC text-field focus)
 *   - sendControl(m)  : input events over the "control" channel
 *
 * The connection is **self-healing**: once it has connected at least once, any drop
 * (peer left, ICE failure, signaling hiccup, or a silently-wedged link caught by
 * the data-channel heartbeat) schedules a reconnect with exponential backoff, so
 * the phone reattaches automatically when the PC comes back — no re-pairing needed.
 */

import {
  Signaling,
  defaultIceServers,
  prefetchTurn,
  gatheredLocalSdp,
  pipeIce,
  type IceServer,
} from "@/lib/rtc";
import {
  AUDIO_HDR_BYTES,
  audioSeqGap,
  audioSeqOf,
  isOpusPacket,
  parseOpusRed,
} from "@/lib/audioWire";
import audioFeederWorkletUrl from "@/lib/audioFeeder.worklet.js?url";
import { SeqLossWindow } from "@/lib/lossCeiling";
import { REC_CONFIG, REC_KEY, REC_VIEW, SeqOrderer } from "@/lib/carrier";
import { H264_HIGH_CODEC, HEVC_MAIN_CODEC, isHevcCodec } from "@/lib/nativeDelivery";
import {
  dumpNativeDecoderDiag,
  feedNativeDecoder,
  getNativeDecoderStats,
  initNativeDecoder,
  resetNativeDecoder,
  nativeDecoderPossible,
  nativeFrameProofAvailable,nativeFeedGeneration,nativeBoundsSequence,nativeBoundsViewEpoch,nativePresentationTimestamp,
  revealNativeFrame,clearNativeTransition,
  nativeFeedReady,
  probeNativeDecoder,
  setStreamPowerActive,
  teardownNativeDecoder,
} from "./nativeDecoder";
import { hitchMaybeE2eJump, hitchMaybeFrameGap, hitchNote } from "./hitchLog";
import { isImmersiveActive, onImmersiveActiveChange } from "./runtime";
import { loadStreamTune, resetStreamTune, type StreamTune } from "./streamTune";
import { DelayTrendline } from "../lib/trendline";
import { VideoAssembler, decodeOverloaded, type VideoHeader } from "./videoReceive";
import { ClientPresence } from './clientPresence';
import { readControllerName } from './remotePreferences';
import { REMOTE_CAPABILITIES, type ClientViewReport } from '@/lib/remoteProtocol';
import { ClientViewSession } from './clientViewSession';
import { parseCaptureIdentity,sameCapture,type CaptureIdentity } from '@/lib/captureView';
import type { EpochStream } from '@/lib/epochVideo';
import {coordinateIndependent,includesRelease} from './inputPolicy';
import { NativeDecoderRecovery } from './nativeDecoderRecovery';

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };
/** "pending" = link up, awaiting host approval; "denied" = host rejected us. */
export type Status = RTCPeerConnectionState | "error" | "pending" | "denied";
type HostEvent = { event: string; [k: string]: unknown };

export type ConnectPhase =
  | "idle"
  | "signaling"
  | "waiting_offer"
  | "negotiating"
  | "authenticating"
  | "pending_approval"
  | "connected"
  | "reconnecting"
  | "denied";

/** Where the auth handshake actually is (independent of the coarse phase). */
export type AuthState = "none" | "sent" | "pending" | "ok" | "denied";

/**
 * Low-level connection diagnostics for the progress UI — the REAL states of the
 * signaling socket, the peer connection, the data channels, and the auth
 * handshake, so a stuck stage shows exactly which layer is wedged.
 */
export type ConnectDetail = {
  /** How long the connection has sat in the current phase (ms). */
  phaseMs: number;
  /** Signaling WebSocket state. */
  sig: string;
  /** RTCPeerConnection connectionState. */
  pc: string;
  /** ICE connection state. */
  ice: string;
  /** ICE gathering state. */
  gather: string;
  /** SDP signaling state (offer/answer machine). */
  sdp: string;
  /** Data-channel readyStates: control / data / video. */
  chCtl: string;
  chData: string;
  chVid: string;
  /** Offers received from the host this session. */
  offers: number;
  /** ICE candidates received from the host. */
  candIn: number;
  /** Auth handshake state + how many times we've asked + ms since the last ask. */
  authState: AuthState;
  authSent: number;
  authAgeMs: number;
  /** Whether a permanent key is saved for this PC. */
  hasSecret: boolean;
  /** Current host session id (short), if any. */
  sid?: string;
  /** Last notable transition (e.g. "offer received", "auth re-sent") + age. */
  lastEvent: string;
  lastEventAgoMs: number;
};

/** One step in the connect journal (t = ms since this connect attempt started). */
export type ConnectHistEntry = {
  t: number;
  phase: ConnectPhase;
  job: string;
  event?: string;
};

export type ConnectSnapshot = {
  phase: ConnectPhase;
  status: Status;
  attempt: number;
  backoffMs: number;
  iceState?: RTCIceConnectionState;
  job: string;
  detail: ConnectDetail;
  /** Phase / event trail for stuck-connect debugging (copy-to-clipboard). */
  history: ConnectHistEntry[];
};

/** Format a connect snapshot (+ history) for clipboard paste when stuck. */
export function formatConnectDiag(snapshot: ConnectSnapshot): string {
  const d = snapshot.detail;
  const lines = [
    `GameTracker connect diag @ ${new Date().toISOString()}`,
    `ua: ${typeof navigator !== "undefined" ? navigator.userAgent : "?"}`,
    `phase=${snapshot.phase} status=${snapshot.status} attempt=${snapshot.attempt} backoffMs=${snapshot.backoffMs}`,
    `job: ${snapshot.job}`,
    d
      ? [
          `sig=${d.sig} pc=${d.pc} ice=${d.ice} gather=${d.gather} sdp=${d.sdp}`,
          `channels c/d/v=${d.chCtl}/${d.chData}/${d.chVid}`,
          `offers=${d.offers} candIn=${d.candIn} phaseMs=${d.phaseMs}`,
          `auth=${d.authState} sent×${d.authSent} ageMs=${d.authAgeMs} secret=${d.hasSecret} sid=${d.sid ?? "—"}`,
          `lastEvent: ${d.lastEvent} (${d.lastEventAgoMs}ms ago)`,
        ].join("\n")
      : "(no detail)",
    "",
    `=== phase history (last ${snapshot.history?.length ?? 0}, t=ms since connect) ===`,
    ...(snapshot.history?.length
      ? snapshot.history.map(
          (h) =>
            `+${(h.t / 1000).toFixed(3)}s [${h.phase}]${h.event ? ` ${h.event}` : ""} — ${h.job}`,
        )
      : ["(empty)"]),
  ];
  return lines.join("\n");
}

/** Identity + optional secret key the host uses to authorize this device. */
export interface AuthInfo {
  deviceId: string;
  name: string;
  secret?: string;
}

/** Decode-side WebRTC video telemetry, sampled from `RTCPeerConnection.getStats`. */
export type RtcInboundVideoStats = {
  framesPerSecond: number;
  framesDecoded: number;
  framesDropped: number;
  bytesReceived: number;
  frameWidth: number;
  frameHeight: number;
  jitter: number;
  packetsLost: number;
  freezeCount: number;
  /** Round-trip time (ms) over the active ICE candidate pair (0 if unknown). */
  rttMs: number;
  /** Cumulative seconds frames sat in the receiver jitter buffer (delta / emitted = dwell). */
  jitterBufferDelay: number;
  /** Cumulative frames emitted from the jitter buffer (pairs with jitterBufferDelay). */
  jitterBufferEmittedCount: number;
  /** Cumulative seconds spent decoding (delta / framesDecoded = per-frame decode ms). */
  totalDecodeTime: number;
  /** App-requested jitterBufferTarget currently applied (ms). */
  jitterTargetMs: number;
  /** UA's own minimum delay estimate (ms) — when this ≫ target, A/V sync or network is padding. */
  jitterBufferMinimumMs: number;
  /** Packets received (cumulative). */
  packetsReceived: number;
  /** NACK count (receiver asked for retransmits). */
  nackCount: number;
  /** PLI count (picture loss → keyframe requests). */
  pliCount: number;
  /** FIR count (full intra requests). */
  firCount: number;
  /** Keyframes decoded (cumulative). */
  keyFramesDecoded: number;
  /** Frames rendered (if reported). */
  framesRendered: number;
  /**
   * The ICE path actually in use, e.g. "host·udp·wifi" (direct on the LAN),
   * "srflx·udp" (through the router's NAT) or "relay·tcp" (via a TURN server —
   * far slower). Empty when unknown. See `describeIcePath`.
   */
  path: string;
  at: number;
};

/** Monotonic epoch-ms clock. Clock sync and one-way-delay maths must not use
 *  `Date.now()`: a wall-clock step (NTP / network time on the phone) would shift
 *  every OWD sample, and ABR v2 reads `owd − min(owd)` as the standing queue — so a
 *  step looked exactly like congestion and cut the bitrate for nothing. */
export const monoNow = () => performance.timeOrigin + performance.now();

type IceCandidateStat = { candidateType?: string; protocol?: string; networkType?: string; relayProtocol?: string };

/** Compact, human-readable description of the selected ICE candidate pair. */
export function describeIcePath(local?: IceCandidateStat | null, remote?: IceCandidateStat | null): string {
  if (!local && !remote) return "";
  const lt = local?.candidateType ?? "?";
  const rt = remote?.candidateType ?? "?";
  // Either side relayed ⇒ the media hairpins through a TURN server.
  const kind = lt === "relay" || rt === "relay" ? "relay" : lt === rt ? lt : `${lt}/${rt}`;
  const parts = [kind];
  const proto = lt === "relay" && local?.relayProtocol ? local.relayProtocol : local?.protocol ?? remote?.protocol;
  if (proto) parts.push(proto);
  if (local?.networkType && local.networkType !== "unknown") parts.push(local.networkType);
  return parts.join("·");
}

/** Live telemetry for the DIRECT audio path (PCM over data channel). */
export type AudioStats = {
  /** "pcm" = DIRECT data-channel path; "rtc" = classic WebRTC Opus track. */
  mode: "pcm" | "rtc";
  /** Phone-side playout buffer (ms), DIRECT only. */
  bufMs: number;
  /** Target the worklet is steering toward (ms). */
  targetMs: number;
  /** Cumulative underruns this session. */
  underruns: number;
  /** Inbound PCM bitrate (kbps) over the last ~1s, DIRECT only. */
  kbps: number;
  /** DIRECT wire format: Opus (~128kbps) or raw interleaved float32 (~3.1Mbps). */
  codec?: "opus" | "f32";
  /** Opus sequence gaps after the channel's bounded retransmit window expires. */
  lost?: number;
  /** STUDIO wire live: 10ms low-delay Opus with a redundant copy per packet. */
  studio?: boolean;
  /** Losses the redundant copy repaired — packets that never became a gap. */
  repaired?: number;
};

/** Live telemetry for the WebCodecs direct-video path (data-channel H.264). */
export type WcStats = {
  active: boolean;
  /** Decoded frames per second over the last ~1s window. */
  fps: number;
  /** Inbound video bitrate (kbps) over the last ~1s window. */
  kbps: number;
  frames: number;
  keyFrames: number;
  bytes: number;
  /** Average encoded frame size over the last window (KB). */
  avgFrameKB: number;
  /** Arrival → decoded-frame-out latency, EWMA (includes decoder queueing). */
  decodeMs: number;
  /** Host frame-capture → decoded on phone, clock-synced EWMA (excludes render). */
  e2eMs: number;
  /** Host frame-capture → arrival on phone, clock-synced EWMA (host encode + network). */
  netMs: number;
  /** Frames sitting in the decoder right now. */
  queue: number;
  codec: string;
  /** RTT of the best clock-sync sample (quality of the e2e estimate). */
  clockRttMs: number;
  /** True when Annex-B is decoded by native MediaCodec → Surface (APK only). */
  native?: boolean;
  /** Cumulative artifact events the host reported this session (backpressure skips
   *  + soft-recovery armings). Lets the HUD show "artifacts: N" without parsing
   *  encoder internals. */
  artifacts?: number;
  /** Cumulative clean recoveries (IDRs that closed a soft-recovery window). */
  recovered?: number;
  /** True when the host has an outstanding recovery IDR but is still forwarding
   *  P-frames — the picture may show transient artifacting until the IDR lands. */
  recovering?: boolean;
  /** Cumulative guest-side decode errors that armed a keyframe request. */
  guestErrors?: number;
  /** Transport carrying DIRECT frames now (lib/carrier.ts). */
  transport?: "sctp" | "rtp";
  /** Frames received over the RTP carrier this session. */
  carrierFrames?: number;
};

const HEARTBEAT_MS = 5000; // ping cadence
const HEARTBEAT_DEAD_MS = 13000; // no pong within this → treat link as dead
const OFFER_TIMEOUT_MS = 8000; // joined the room but no offer arrived → rejoin
const BACKOFF_MIN = 1500;
const BACKOFF_MAX = 30000;
/** Backgrounded, the retry loop is invisible — but every attempt still opens a
 *  socket and gathers ICE, and eight hours at 30s is ~960 radio wakeups. Stretch
 *  it out; `onVisibility` retries immediately the moment anyone is looking. */
const BACKOFF_MAX_HIDDEN = 300_000;
const WATCHDOG_MS = 3000; // health-check cadence
/** How long the page must stay hidden (and not in PiP / VR) before we tell the
 *  host to stop encoding. Longer than any PiP enter/exit handoff (~0.5 s on a
 *  moto g57 running Android 17), short enough that a real background stops
 *  burning radio and GPU almost at once. Shared with Control.tsx's radio lock. */
export const POWER_IDLE_GRACE_MS = 1500;
const HARD_RESET_MS = 60000; // transport down this long → full teardown + rebuild
// First-connection wedges (cold start) get a much shorter fuse: nothing is
// established yet, so a fast clean rebuild beats waiting out the full backstop.
const HARD_RESET_FIRST_MS = 25000;
// Transport connected but the host never answered our auth handshake → rebuild.
// (Auth is also re-SENT every watchdog tick in that window; see startWatchdog.)
const AUTH_STALL_MS = 15000;
// Peer negotiation (offer applied, ICE checking) stuck without ever connecting
// or failing — Chromium can sit in "connecting" limbo after glare with a zombie
// session; don't wait the full hard-reset for that on any connection.
const NEG_STALL_MS = 20000;
// Receiver jitter buffer (ms). This is the dominant phone-side latency term
// (stats HUD: "buffer"). Target ~40ms so glass-to-glass stays near one frame
// of headroom on a LAN/Tailscale link (RTT/2 + buffer + decode ≈ 40–60ms).
//
// IMPORTANT: do NOT grow the buffer off freezeCount. Chromium's ~1Hz HW-H.264
// IDR hitch increments freezeCount even with a fat buffer (we measured 239
// freezes at 258ms dwell) — freeze-driven growth only added latency without
// curing the hitch. Host-side timestamp pacing + bitrate headroom handle IDRs;
// the buffer only reacts to real DROP ratio (late frames discarded).
//
// Never force 0 (Selkies anti-pattern — stutter when the UA wants room).
// Soft-spot defaults; runtime values come from StreamTune (stats Tune panel).
const JITTER_BASE_DEFAULT = 40;
const JITTER_MAX_DEFAULT = 120;
const JITTER_MIN_DEFAULT = 40;
/** Consecutive clean watchdog ticks (3s each) before easing from a raised target. */
const JITTER_CLEAN_TICKS = 2;
/**
 * Hardware decoders that take the 4-frame RFI reference buffer (research R4) at
 * full speed: Qualcomm's, as in Moonlight's refFrameInvalidationAvc list — Codec2
 * ("c2.qti.", Android 10+) only: Moonlight turns RFI off on the old low-end
 * Snapdragons above 720p, and those are the ones still on the OMX ("omx.qcom.") stack.
 */
const RFI_DECODERS = /^c2\.qti\./i;
// H.264 decode candidates — MUST mirror rtcHost.ts. Baseline first so Android HW
// can enter low-latency mode (Moonlight errata #8); High stays for JPEG→WC fallback.
const WC_CODECS = ["avc1.42C028", "avc1.42E028", "avc1.4d0028", "avc1.640028", "avc1.640034"];
// A soft DIRECT failure (opt-in timeout, flow stall, host encoder hiccup) used to
// latch the path OFF for the whole session — only a page refresh or an app restart
// brought it back. Retry on a backoff instead: DIRECT is where the latency budget
// lives, so RTC is a waiting room, never a destination.
/** Default backoff floor; the Tune panel's "Direct retry" overrides it per device. */
const WC_RETRY_MIN_MS = 15000;
const WC_RETRY_MAX_MS = 120000;
/** Never hold a decoded frame longer than this while pacing (stale > uneven). */
const WC_PACE_MAX_WAIT_MS = 150;
/** Paced frames waiting on the playout clock; beyond this, pacing is losing. */
const WC_PACE_MAX_QUEUE = 6;

const clampNum = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number(v) || 0));

export class CloudConn {
  private sig: Signaling | null = null;
  private pc: RTCPeerConnection | null = null;
  private chControl?: RTCDataChannel;
  /** Unordered / no-retransmit channel for high-rate pointer moves (see rtcHost). */
  private chMove?: RTCDataChannel;
  private chData?: RTCDataChannel;
  private reqId = 1;
  private pending = new Map<number, Pending>();
  private chunks = new Map<number, { parts: string[]; got: number; n: number }>();
  /** Multi-subscriber: Control + Quest VR both need the same stream without clobbering. */
  private streamCbs = new Set<(s: MediaStream) => void>();
  /** Multi-subscriber: Control + ImmersiveScreen both need cursor/focus events. */
  private eventCbs = new Set<(e: HostEvent) => void>();
  private statusCb: ((s: Status) => void) | null = null;
  // A dedicated terminal-denial callback the *app shell* owns for the whole life
  // of the connection. `statusCb` gets reassigned by whichever screen subscribes
  // last (Control overwrites the shell's subscription), so a "denied" arriving
  // while the Control screen is up would otherwise be observed by nobody and the
  // UI would sit on "Reconnecting…" forever. This is never reassigned by screens.
  private deniedCb: (() => void) | null = null;
  private stream: MediaStream | null = null;
  /** Desktop audio — kept OFF the video MediaStream so Chromium never A/V-syncs
   *  (lip-sync delays video to the audio jitter buffer — the classic ~200ms lag
   *  with JB target still reporting 40). See discuss-webrtc "Chromium audio/video
   *  sync leads to unexpected latency". */
  private audioStream: MediaStream | null = null;
  private audioCbs = new Set<(s: MediaStream | null) => void>();
  private lastStatus: Status | null = null;
  private closed = false;
  private connectedOnce = false;
  // True only during the fragile signaling handshake (socket open → offer received).
  // Serializes reconnects so overlapping attempts can't spawn duplicate sockets/PCs
  // that make the host churn. Cleared once we have a live PC (onOffer) or the attempt
  // fails, so it can never wedge reconnection shut.
  private connecting = false;
  private reconnectTimer: number | null = null;
  private backoff = BACKOFF_MIN;
  private hbTimer: number | null = null;
  private lastPong = 0;
  /** Do not race a full peer rebuild against an in-place ICE restart. */
  private iceRecoveryUntil = 0;
  private offerTimer: number | null = null;
  /** Trickle candidates may precede their offer. Hold them until SDP is ready. */
  private pendingIceCandidates: { candidate: RTCIceCandidateInit; sid?: string }[] = [];
  // Auth + resilience state.
  private authed = false; // host approved this device (streaming allowed)
  private denied = false; // host rejected us — stop auto-reconnecting
  private videoReceiver: RTCRtpReceiver | null = null;
  /** Inbound Opus track (RTC audio path). Only used to steer NetEQ's target
   *  delay from the Tune panel — DIRECT audio never touches this receiver. */
  private audioReceiver: RTCRtpReceiver | null = null;
  /** Tune "RTC aud delay" (ms). 0 = leave the browser's adaptive default. */
  private audioJbMs = 0;
  private jbBase = JITTER_BASE_DEFAULT;
  private jbMax = JITTER_MAX_DEFAULT;
  private jbMin = JITTER_MIN_DEFAULT;
  /** Windowed drop RATIO (0–1) above which the jitter buffer grows (Tune: "JB grow at"). */
  private jbGrowAt = 0.15;
  private preferDirect = true;
  /** Android APK: MediaCodec Surface decode when true (Tune: "Phone decoder"). */
  private preferNativeDecode = true;
  /** Tune (R9 A/B): the MediaCodec sink — TextureView (default) or SurfaceView. */
  private preferVideoLayer: "texture" | "surface" = "texture";
  /** DIRECT PCM audio over data channel (Tune: "PC sound"). Default ON. */
  private preferDirectAudio = true;
  private jitterTarget = JITTER_BASE_DEFAULT;
  /** Current lower bound for jitterTarget; eases toward jbMin on clean links. */
  private jitterFloor = JITTER_BASE_DEFAULT;
  private jitterCleanTicks = 0;
  private watchdogTimer: number | null = null;
  private lastHealthyAt = Date.now();
  private lastDecoded = -1;
  // Baselines for the WINDOWED drop-ratio (deltas per watchdog tick). Cumulative
  // totals were used before, which meant one early burst of drops kept the ratio
  // (and thus the jitter buffer / latency) elevated for the whole session.
  private winDecoded = 0;
  private winDropped = 0;
  // Decode-stall self-heal state. `sinkActive` = a Control screen has the video
  // mounted and expects frames — the gate that makes stall detection safe (the
  // old blanket decode-stall reconnect was removed because framesDecoded also
  // stalls when the video simply isn't rendered, e.g. on the Stats tab).
  private sinkActive = false;
  private remotePresence = new ClientPresence((message)=>this.sendControl(message),(remote)=>this.emitEvent({event:'remote-capabilities',remote}));
  private views=new ClientViewSession(message=>this.sendControl(message),event=>this.emitEvent(event),()=>this.pc?.getConfiguration()??{},()=>!this.closed&&this.authed,
    stream=>void this.showEpochStream(stream),
    (identity,layout)=>{this.remotePresence.applyView(identity.view,layout);this.emitEvent({event:'remote-view-applied',identity});},
    message=>this.emitEvent({event:'remote-view-error',message}));

  private winBytes = 0;
  private stallTicks = 0;
  // Freeze counter baseline — tracked for the HUD only (not used to inflate buffer).
  private winFreezes = 0;
  // Session id of the offer that built the current pc. A later offer with the SAME
  // id is an ICE-restart renegotiation (apply in place); a different id is a new
  // session (full rebuild). Lets a transient network drop re-route sub-second
  // without re-pairing, re-auth, or a decoder reset.
  private currentSid?: string;
  // ---- WebCodecs direct-video path (bypasses the WebRTC jitter buffer). The
  // host ships H.264 over the "video" data channel; we decode with VideoDecoder
  // and hand frames straight to the Control screen's canvas — no playout delay.
  private chVideo?: RTCDataChannel;
  /**
   * DEVICE capability only: null = not probed yet, false = this device has no
   * usable H.264 `VideoDecoder` at all. Never set false for a transient failure —
   * that's what `wcRetryAt` is for, and conflating the two is what pinned sessions
   * on RTC until the user restarted the app.
   */
  private wcSupported: boolean | null = null;
  private wcActive = false;
  /** Consecutive handshake-shaped rebuilds; ≥3 falls the Tune back to defaults. */
  private rebuildStrikes = 0;
  private wcRequestedAt = 0; // vmode "wc" sent; frames must arrive or we revert
  /** Earliest time we may re-attempt DIRECT after a soft failure (0 = now). */
  private wcRetryAt = 0;
  /** Backoff floor for DIRECT re-attempts (Tune: "Direct retry"). */
  private wcRetryMin = WC_RETRY_MIN_MS;
  /** Backoff for repeated soft failures, so a hopeless link stops thrashing. */
  private wcRetryBackoff = WC_RETRY_MIN_MS;
  /** Host said "my encoder is gone" — respect it until the next peer session. */
  private wcHostRefused = false;
  /** DEVICE fact (probed with wcSupported): the decoder lists H.264 High. */
  private wcHighCap = false;
  /** A High stream failed to decode here — ask for Baseline for the rest of this app run. */
  private wcHighFailed = false;
  /** Tune: allow asking the PC for Constrained High (research R3). */
  private preferH264High = true;
  /** DEVICE fact: this decoder is one known to take the 4-frame RFI DPB at full speed. */
  private wcRfiCap = false;
  /** Tune: reference-frame invalidation (research R4). */
  private preferRfi: "auto" | "on" | "off" = "auto";
  /** DEVICE fact (probed with wcSupported): a hardware HEVC Main decoder (research R8). */
  private wcHevcCap = false;
  /** An HEVC stream failed to decode here — tell the PC to stay on H.264 this app run. */
  private wcHevcFailed = false;
  /** Native decoder's declared bitrate ceiling (kbps; 0 = unknown) — sent with the opt-in. */
  private wcMaxKbps = 0;
  /** Frames the CURRENT WebCodecs decoder has output (0 ⇒ it never decoded anything). */
  private wcDecodedOut = 0;
  private wcDecoder: VideoDecoder | null = null;
  /**
   * Android APK: decode via MediaCodec → Surface (Moonlight/Chiaki pattern) instead
   * of WebCodecs → canvas. Web/Quest keep WebCodecs — browsers don't expose MediaCodec.
   */
  private wcNative = false;
  private nativeTransitionPending=false;
  private wcNativeReady = false;
  private wcNativeFrames = 0;
  private wcNativePoll: number | null = null;
  private wcNativePollBusy = false;
  private wcNativeQueue = 0;
  private wcNativePollAt = 0;
  private wcNativeFps = 0;
  /** Invalidate async native init/polls when a mode/session changes. */
  private wcBuildGeneration = 0;
  private readonly nativeRecovery = new NativeDecoderRecovery();
  private wcCodec = "";
  /** Coded frame size from the host's codec announce — fed into VideoDecoderConfig
   *  so Android MediaCodec allocates the right buffers up front (avoids a mid-stream
   *  reconfigure that costs a keyframe + several frames of black). */
  private wcCodedW = 0;
  private wcCodedH = 0;
  private wcAwaitKey = true;
  private wcKfReqAt = 0;
  private wcErrors = 0;
  /** Recent decoder-error timestamps (ms). Fallback to RTC is decided on error
   *  RATE, not the session-lifetime count: a broken reference chain after a
   *  host-side backpressure skip is expected and recoverable (rebuild + IDR),
   *  and five of those spread over an hour must not permanently demote a
   *  perfectly good DIRECT session to the jittery RTC track. */
  private wcErrorTimes: number[] = [];
  /** Host-reported artifact/recovery counters (capstats → HUD). `-1` means "not
   *  reported yet" so the first real sample doesn't read as a regression. */
  private wcHostArtifacts = -1;
  private wcHostRecovered = -1;
  private wcHostRecovering = false;
  private wcFrameCb: ((f: VideoFrame,identity?:CaptureIdentity|null) => boolean|void) | null = null;
  private wcIdentity:CaptureIdentity|null=null;
  private decodedViews=new WeakMap<VideoFrame,CaptureIdentity>();
  private nativeFrameViews=new Map<number,{identity:CaptureIdentity;build:number;feed:number}>();
  private wcAssembler = new VideoAssembler(() => {
    this.wcAwaitKey = true;
    this.wcRequestKeyframe();
  });
  /** Orders DIRECT frames by the host's sequence across the SCTP video channel AND
   *  the RTP carrier (lib/carrier.ts) — both share one counter, so a transport
   *  switch needs no keyframe. A gap that doesn't fill in time is a real loss:
   *  wait for a keyframe (a delta after a lost frame is garbage). */
  private wcOrder = new SeqOrderer<{ head: VideoHeader; bytes: Uint8Array<ArrayBuffer> }>();
  private wcOrderTimer: number | null = null;
  /** RTP carrier: its m-line mid (host-announced), the primary video's mid (any
   *  other video m-line is the carrier), the receive worker, frames it delivered. */
  private carrierMid: string | null = null;
  private videoMid: string | null = null;
  private carrierWorker: Worker | null = null;
  private carrierFrames = 0;
  /** Which transport the host says carries DIRECT frames right now. */
  private wcTransport: "sctp" | "rtp" = "sctp";
  /** Per-frame bookkeeping keyed by chunk timestamp (µs) for latency stats. */
  private wcMeta = new Map<number, { arrivedAt: number; submittedAt: number; tsMs: number; bytes: number;identity?:CaptureIdentity|null }>();
  private wcFrames = 0;
  private wcKeys = 0;
  private wcBytes = 0;
  private wcDecMs = 0;
  private wcE2eMs = 0;
  private wcNetMs = 0;
  private wcTimes: number[] = []; // decoded-frame times (fps window)
  private wcByteWin: { at: number; bytes: number }[] = []; // arrival bytes (kbps window)
  private wcLastFrameAt = 0;
  private wcStallTicks = 0;
  /** Hitch journal helpers — see hitchLog.ts. */
  private hitchLastFramePerf = 0;
  private expectedStreamFps=60;
  private hitchLastE2e = 0;
  private hitchLastHostSkipped = -1;
  /** Playout pacing (Quality dock "Feel"): 0 = paint on decode, >0 = clock-paced. */
  private wcPaceMs = 0;
  private wcPlayQ: { frame: VideoFrame; showAt: number }[] = [];
  private wcPlayTimer: number | null = null;
  private wcImmediateFrame: VideoFrame | null = null;
  private wcImmediateScheduled = false;
  /** NTP-style clock samples from the data-channel heartbeat (host perf clock). */
  private clockSamples: { rtt: number; off: number }[] = [];
  // ---- link reports for the host's ABR v2 controller ------------------------
  // The host cannot see its own link: its only local signal is how full its
  // send queue is, which on a healthy connection always holds about one
  // bandwidth-delay product and so reads as permanent mild congestion. What it
  // needs is what WE measure — bytes actually delivered, and the ONE-WAY delay
  // together with the rolling minimum of that delay. Delay minus its own
  // minimum is the standing queue the stream is putting on the link, which is
  // the only signal that tells "the pipe is full" apart from "the pipe is fast".
  /** Raw per-frame one-way delay samples (host capture → our arrival), 10s. */
  private owdWin: { at: number; ms: number }[] = [];
  private owdMin = 0;
  private vstatTimer: number | null = null;
  /** R7: GCC trendline over the data channel's frame headers (lib/trendline.ts). */
  private trendline = new DelayTrendline();
  /** An overuse was seen since the last report (the state can flip between reports). */
  private trendOveruse = false;
  private trendFedAt = 0;
  /** Host has been told to stop encoding because we're backgrounded. */
  private powerIdle = false;
  /** Pending "go idle" — see POWER_IDLE_GRACE_MS. */
  private powerIdleTimer: number | null = null;

  // ---- DIRECT audio (PCM over data channel) ---------------------------------
  private chAudio?: RTCDataChannel;
  /** STUDIO wire: unordered/zero-retransmit channel carrying redundant Opus. */
  private chAudioRed?: RTCDataChannel;
  /** Tune preference; granted only when the host acks `red:true`. */
  private preferStudioAudio = true;
  /** The host is actually sending the redundant wire right now. */
  private audioStudio = false;
  /** Reorder/repair window keyed by wire sequence (STUDIO only). */
  private redPending = new Map<number, Uint8Array>();
  /** Next sequence we owe the decoder. -1 until the first packet lands. */
  private redNextSeq = -1;
  /** Raw loss on audio2 (primary sequences, before RED repair) — the R6 signal. */
  private a2Loss = new SeqLossWindow();
  /** Units per packet the host is actually sending — how far back redundancy
   *  reaches, and therefore how long a missing sequence is still recoverable. */
  private redDepth = 1;
  /** Frame duration the host announced (ms) — how much timeline a gap costs. */
  private audioFrameMs = 20;
  /** Losses redundancy repaired (HUD: proof the extra bytes are earning). */
  private audioRepaired = 0;
  private audioDirect = false;
  private audioCtx: AudioContext | null = null;
  private audioNode: AudioWorkletNode | null = null;
  private audioWorkletReady = false;
  private audioBytes = 0;
  private audioByteWin: { at: number; bytes: number }[] = [];
  private audioBufMs = 0;
  private audioTargetMs = 40;
  private audioUnderruns = 0;
  private audioStatsTimer: number | null = null;

  private progressListeners = new Set<(s: ConnectSnapshot) => void>();
  private progressPhase: ConnectPhase = "idle";
  private progressJob = "Starting…";
  private reconnectAttempt = 0;
  private reconnectBackoffMs = 0;
  private reconnectAt = 0;
  private iceState?: RTCIceConnectionState;
  // ---- connection diagnostics (surfaced in ConnectSnapshot.detail) ----
  private phaseChangedAt = Date.now();
  private offersReceived = 0;
  private candidatesIn = 0;
  private authState: AuthState = "none";
  private authSentCount = 0;
  private lastAuthSentAt = 0;
  /** First watchdog tick that saw "transport up but auth unanswered" (0 = none). */
  private authStallSince = 0;
  private lastEvent = "created";
  private lastEventAt = Date.now();
  /** Connect attempt journal — phase changes + notable events for copy-diag. */
  private connectHist: ConnectHistEntry[] = [];
  private connectHistOrigin = 0;
  /** 1s UI ticker so phase age / channel states stay live while connecting. */
  private progressTickTimer: number | null = null;
  /** Drop WebCodecs while Quest ImmersiveScreen needs the RTC `<video>` track. */
  private unsubImmersive: (() => void) | null = null;

  /** Record a notable transition for the diagnostics panel. */
  private noteEvent(what: string) {
    this.lastEvent = what;
    this.lastEventAt = Date.now();
    this.pushConnectHist(undefined, what);
  }

  private pushConnectHist(phase?: ConnectPhase, event?: string) {
    if (!this.connectHistOrigin) this.connectHistOrigin = Date.now();
    this.connectHist.push({
      t: Date.now() - this.connectHistOrigin,
      phase: phase ?? this.progressPhase,
      job: this.progressJob,
      event,
    });
    while (this.connectHist.length > 100) this.connectHist.shift();
  }

  private resetConnectHist(note: string) {
    this.connectHist = [];
    this.connectHistOrigin = Date.now();
    this.pushConnectHist(this.progressPhase, note);
  }

  constructor(
    private signalUrl: string,
    private code: string,
    private auth?: AuthInfo,
    private iceServers?: IceServer[],
  ) {
    // Android throttles/suspends timers while the app is backgrounded, so on
    // resume `lastPong` looks ancient and the heartbeat would declare a healthy
    // link dead and force a visible reconnect. Give the link a fresh window and
    // probe it immediately instead.
    document.addEventListener("visibilitychange", this.onVisibility);
    // Android PiP: entering the mini window keeps decode running (the gates check
    // __GT_PIP_ACTIVE__), but frames may have been skipped between "hidden" and
    // the PiP flag landing — ask for a keyframe so the floating window repaints
    // immediately instead of waiting out the (long) DIRECT GOP.
    window.addEventListener("gt:pip", this.onPipChange);
    // Flat Quest Control uses WebCodecs like the phone; ImmersiveScreen textures
    // the RTC video element, so enter VR must fall back and exit can re-opt-in.
    this.unsubImmersive = onImmersiveActiveChange((active) => {
      if (active) {
        // Hard: VR owns the <video> element for as long as it's up.
        this.wcFallback("immersive VR needs the RTC video track", true);
      } else {
        // ...but leaving VR must lift that block, or flat Quest Control would
        // stay on RTC for the rest of the session.
        this.wcRetryAt = 0;
        this.wcRetryBackoff = this.wcRetryMin;
        if (this.authState === "ok") void this.maybeStartWc();
      }
      // WebXR renders with the page marked hidden, so entering VR looks exactly
      // like backgrounding from `document.hidden` alone.
      this.syncPowerIdle();
    });
    // Apply persisted Tune-panel soft spot (JB + preferDirect) before first connect.
    this.applyStreamTune(loadStreamTune(), false);
  }

  /**
   * Apply guest-side tune knobs (jitter buffer + WebCodecs preference). Host-side
   * capture/bitrate fields travel via the quality message from Control.
   */
  applyStreamTune(tune: StreamTune, reassert = true) {
    // "Feel" slider → one budget spent on both paths: extra jitter-buffer floor on
    // RTC, extra playout slack on DIRECT. 0 leaves both exactly as they shipped.
    const paceMs = Math.round(clampNum(tune.pace, 0, 100) * 0.6);
    this.wcPaceMs = paceMs;
    this.jbGrowAt = clampNum(tune.jbGrowAt, 5, 40) / 100;
    const retryMin = clampNum(tune.directRetrySec, 5, 120) * 1000;
    if (retryMin !== this.wcRetryMin) {
      this.wcRetryMin = retryMin;
      // Moving this slider is an explicit ask, so reset the backoff to the new
      // floor and pull in any wait already in flight — otherwise lowering it
      // wouldn't take effect until the OLD (longer) timer expired.
      this.wcRetryBackoff = retryMin;
      // ...but never pull in a HARD block (VR / Direct off), which parks wcRetryAt
      // at MAX_SAFE_INTEGER and is not a backoff at all.
      if (this.wcRetryAt && this.wcRetryAt !== Number.MAX_SAFE_INTEGER) {
        this.wcRetryAt = Math.min(this.wcRetryAt, Date.now() + retryMin);
      }
    }
    // Fold pace into the effective JB so the adaptation logic below needs no
    // knowledge of it — the Tune panel's own JB knobs still compose on top.
    this.jbBase = tune.jbBase + paceMs;
    this.jbMax = Math.max(tune.jbMax, this.jbBase);
    this.jbMin = tune.jbMin + paceMs;
    const wantDirect = tune.preferDirect;
    if (!wantDirect && this.preferDirect && (this.wcActive || this.wcRequestedAt)) {
      this.wcFallback("Tune: direct path off", true);
    }
    this.preferDirect = wantDirect;
    const wantNative = tune.preferNativeDecode !== false;
    const wantLayer = tune.videoLayer === "surface" ? "surface" : "texture";
    // A layer change rebuilds the native decoder on the new view (APK only).
    const layerChanged = wantLayer !== this.preferVideoLayer && this.wcNative;
    this.preferVideoLayer = wantLayer;
    if (wantNative !== this.preferNativeDecode || layerChanged) {
      this.nativeRecovery.reset();
      this.preferNativeDecode = wantNative;
      // Flip takes effect on the next decoder build / keyframe.
      if (this.wcActive) {
        this.wcAwaitKey = true;
        this.wcBuildDecoder();
        this.wcRequestKeyframe();
      }
    } else {
      this.preferNativeDecode = wantNative;
    }
    const wantHigh = tune.h264High !== false;
    const wantRfi = tune.rfi === "on" || tune.rfi === "off" ? tune.rfi : "auto";
    if (wantHigh !== this.preferH264High || wantRfi !== this.preferRfi) {
      this.preferH264High = wantHigh;
      this.preferRfi = wantRfi;
      // Live: the host rebuilds its NVENC session and re-announces the codec.
      if (this.wcActive || this.wcRequestedAt) {
        this.sendControl({ type: "vprofile", high: this.wcWantHigh(), rfi: this.wcWantRfi(), hevc: this.wcHevcOk() });
      }
    }
    // RTC audio playout delay — applies live to the existing receiver, so the
    // slider is audible mid-stream without a reconnect.
    const wantAudioJb = clampNum(Number(tune.audioJbMs) || 0, 0, 400);
    if (wantAudioJb !== this.audioJbMs) {
      this.audioJbMs = wantAudioJb;
      this.applyAudioJitter();
    }
    // STUDIO rides on top of DIRECT, so flipping it re-negotiates the wire
    // rather than switching paths — hence the explicit re-ask below.
    const wantStudio = tune.audioStudio !== false;
    const studioChanged = wantStudio !== this.preferStudioAudio;
    this.preferStudioAudio = wantStudio;
    const wantAudio = tune.preferDirectAudio !== false;
    if (wantAudio !== this.preferDirectAudio) {
      this.preferDirectAudio = wantAudio;
      if (this.authState === "ok") {
        if (wantAudio) void this.maybeStartAudioDirect();
        else this.audioFallback("Tune: direct audio off");
      }
    } else {
      this.preferDirectAudio = wantAudio;
      if (studioChanged && wantAudio && this.authState === "ok") {
        // Re-ask on the SAME path: the host rebuilds its encoder for the new
        // wire and acks what it managed, so nothing has to be torn down.
        this.audioDirect = false;
        void this.maybeStartAudioDirect();
      }
    }
    this.jitterTarget = Math.min(this.jbMax, Math.max(this.jbMin, this.jitterTarget || this.jbBase));
    this.jitterFloor = this.jbBase;
    if (paceMs === 0) this.wcFlushPaceQueue();
    if (reassert) {
      this.applyJitter();
      if (wantDirect) {
        // Turning Direct back on is an explicit ask — clear the backoff so it
        // re-attempts now instead of waiting out a previous failure's timer.
        this.wcRetryAt = 0;
        this.wcRetryBackoff = this.wcRetryMin;
        if (this.authState === "ok" && !this.wcActive) void this.maybeStartWc();
      }
    }
  }

  /** Wipe tune prefs to shipped defaults and re-apply (used when connect is stuck). */
  resetStreamDefaults() {
    const t = resetStreamTune();
    this.applyStreamTune(t, true);
    return t;
  }

  /** Stuck-connect recovery: defaults + force a clean peer rebuild. */
  resetAndRebuild() {
    this.resetStreamDefaults();
    this.forceRebuild("manual tune reset");
  }

  private onPipChange = (event: Event) => {
    if (this.closed) return;
    const active = !!(event as CustomEvent<{ active?: boolean }>).detail?.active;
    if (active && this.wcActive) {
      this.wcAwaitKey = true;
      this.wcRequestKeyframe();
    }
    // PiP arrives AFTER the page has already gone hidden, so this is what lifts
    // the idle the visibilitychange just asked for.
    this.syncPowerIdle();
  };

  private onVisibility = () => {
    if (this.closed) return;
    this.syncPowerIdle();
    if (document.visibilityState !== "visible") return;
    // A retry scheduled while hidden can be up to five minutes out. Nobody
    // should watch a "Reconnecting… in 240s" countdown they can do nothing
    // about — collapse it to the foreground cap and try now.
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.reconnectAt = 0;
      this.backoff = Math.min(this.backoff, BACKOFF_MAX);
      this.openSignaling(false).catch(() => this.scheduleReconnect());
    }
    this.lastPong = Date.now();
    if (this.chData?.readyState === "open") {
      try {
        this.chData.send(JSON.stringify({ ping: monoNow() }));
      } catch {
        /* ignore */
      }
    }
  };

  /**
   * Tell the host to stop encoding while we're backgrounded. Every frame that
   * arrives hidden is thrown away anyway (see the `document.hidden` gates in the
   * decode paths) — receiving and dropping 30Mbps was keeping the radio, the
   * SCTP stack and the decoder busy for eight hours of nothing.
   *
   * PiP is NOT idle: the mini window is on screen and genuinely rendering.
   * Immersive VR is not idle either — WebXR runs with the page hidden.
   */
  private syncPowerIdle(commit = false) {
    this.syncRemotePresence();
    const w = window as Window & { __GT_PIP_ACTIVE__?: boolean };
    const idle = document.hidden && !w.__GT_PIP_ACTIVE__ && !document.pictureInPictureElement && !isImmersiveActive();
    // Going idle is DEBOUNCED; waking is immediate. Android reports the page
    // hidden a beat before the PiP flag lands (enter) and drops the flag a beat
    // before the page turns visible again (exit), so every PiP transition used
    // to look like "backgrounded" for a few hundred ms: host encoder paused,
    // decoder gated to the next IDR, then resumed — a visible freeze on the way
    // into AND out of the mini window. A real background outlasts the grace.
    if (!idle && this.powerIdleTimer !== null) {
      window.clearTimeout(this.powerIdleTimer);
      this.powerIdleTimer = null;
    }
    if (idle === this.powerIdle) return;
    if (idle && !commit) {
      if (this.powerIdleTimer === null) {
        // Timers are throttled once hidden; the grace is a floor, not a promise.
        this.powerIdleTimer = window.setTimeout(() => {
          this.powerIdleTimer = null;
          if (!this.closed) this.syncPowerIdle(true);
        }, POWER_IDLE_GRACE_MS);
      }
      return;
    }
    this.powerIdle = idle;
    this.hitchLastFramePerf=0;
    this.nativeRecovery.resetProgress();
    this.syncRemotePresence();
    if (idle) this.wcFlushPaceQueue(false);
    // Resuming: the decoder threw away everything that arrived while hidden, so
    // ask for the IDR before the host's own resume keyframe races us.
    if (!idle) {
      this.wcAwaitKey = true;
      this.wcRequestKeyframe();
    }
    this.sendControl({ type: "power", idle });
  }

  /** True once the peer link has been established at least one time. */
  get established(): boolean {
    return this.connectedOnce;
  }

  getSnapshot(): ConnectSnapshot {
    const backoffMs =
      this.progressPhase === "reconnecting" && this.reconnectAt > 0
        ? Math.max(0, this.reconnectAt - Date.now())
        : this.reconnectBackoffMs;
    const now = Date.now();
    const pc = this.pc;
    const ch = (c?: RTCDataChannel) => c?.readyState ?? "—";
    const sigState = this.sig?.state ?? "none";
    return {
      phase: this.progressPhase,
      status: this.lastStatus ?? "new",
      attempt: this.reconnectAttempt,
      backoffMs,
      iceState: this.iceState,
      job: this.progressJob,
      detail: {
        phaseMs: now - this.phaseChangedAt,
        sig: sigState,
        pc: pc?.connectionState ?? "none",
        ice: pc?.iceConnectionState ?? "—",
        gather: pc?.iceGatheringState ?? "—",
        sdp: pc?.signalingState ?? "—",
        chCtl: ch(this.chControl),
        chData: ch(this.chData),
        chVid: ch(this.chVideo),
        offers: this.offersReceived,
        candIn: this.candidatesIn,
        authState: this.authState,
        authSent: this.authSentCount,
        authAgeMs: this.lastAuthSentAt ? now - this.lastAuthSentAt : -1,
        hasSecret: !!this.auth?.secret,
        sid: this.currentSid ? this.currentSid.slice(0, 6) : undefined,
        lastEvent: this.lastEvent,
        lastEventAgoMs: now - this.lastEventAt,
      },
      history: this.connectHist.slice(),
    };
  }

  private setProgress(phase: ConnectPhase, job: string) {
    const changed = phase !== this.progressPhase;
    if (changed) this.phaseChangedAt = Date.now();
    this.progressPhase = phase;
    this.progressJob = job;
    if (changed) this.pushConnectHist(phase);
    this.emitProgress();
  }

  private emitProgress() {
    const snap = this.getSnapshot();
    for (const cb of this.progressListeners) cb(snap);
  }

  onProgress(cb: (s: ConnectSnapshot) => void): () => void {
    this.progressListeners.add(cb);
    cb(this.getSnapshot());
    return () => this.progressListeners.delete(cb);
  }

  /** Record and broadcast the latest connection status, healing terminal drops. */
  private emit(s: Status) {
    this.lastStatus = s;
    if (s === "connected") {
      this.connectedOnce = true;
      this.backoff = BACKOFF_MIN;
      this.lastHealthyAt = Date.now();
      this.clearReconnect();
      this.reconnectAttempt = 0;
      this.reconnectBackoffMs = 0;
      this.reconnectAt = 0;
      this.setProgress("connected", "Connected to your PC");
    } else if (s === "pending") {
      // Only claim "waiting for approval" once the host actually said so —
      // before that, "pending" just means the transport connected while the
      // auth handshake is still in flight (a very different failure mode).
      if (this.authState === "pending") {
        this.setProgress("pending_approval", "Waiting for approval on your PC…");
      } else {
        this.setProgress("authenticating", "Authorizing this device…");
      }
    } else if (s === "denied") {
      this.setProgress("denied", "Access declined on your PC");
    } else if (s === "disconnected" || s === "failed" || s === "closed") {
      if (this.progressPhase !== "reconnecting") {
        this.setProgress(
          this.connectedOnce ? "reconnecting" : this.progressPhase,
          s === "disconnected" ? "Connection lost" : "Connection failed",
        );
      }
    } else if (s === "connecting") {
      if (this.progressPhase !== "negotiating" && this.progressPhase !== "authenticating") {
        this.setProgress("negotiating", "Establishing peer connection…");
      }
    }
    this.statusCb?.(s);
    if (!this.closed && !this.denied && (s === "failed" || s === "closed")) this.scheduleReconnect();
  }

  async connect(): Promise<void> {
    this.closed = false;
    this.denied = false;
    this.reconnectAttempt = 0;
    this.resetConnectHist("connect() start");
    this.setProgress("idle", "Starting connection…");
    this.startWatchdog();
    this.startProgressTicker();
    await this.openSignaling(true);
  }

  /** While connecting, refresh subscribers every second so the diagnostics
   *  (phase age, channel states) tick live instead of only on transitions. */
  private startProgressTicker() {
    this.stopProgressTicker();
    this.progressTickTimer = window.setInterval(() => {
      if (this.closed || this.progressListeners.size === 0) return;
      if (this.progressPhase !== "connected") this.emitProgress();
    }, 1000);
  }

  private stopProgressTicker() {
    if (this.progressTickTimer !== null) {
      window.clearInterval(this.progressTickTimer);
      this.progressTickTimer = null;
    }
  }

  /**
   * Open (or reopen) the signaling socket and wait for the host's offer. When
   * `throwOnFail` is set (first attempt) a signaling failure propagates so the
   * pairing screen can show it; on reconnects we swallow it and retry instead.
   */
  private async openSignaling(throwOnFail: boolean): Promise<void> {
    if (this.closed) return;
    this.connecting = true;
    this.setProgress("signaling", "Connecting to signaling server…");
    // Relay credentials before any peer exists: networks with no direct path
    // (carrier-grade NAT, UDP blocked) only connect through TURN. Cached, and
    // capped at a few seconds, so this costs nothing after the first connect.
    await prefetchTurn(this.signalUrl);
    if (this.closed) return;
    this.stopHeartbeat();
    this.clearOfferTimeout();
    this.pc?.close();
    this.pc = null;
    this.currentSid = undefined;
    this.pendingIceCandidates = [];
    this.sig?.close();

    const sig = new Signaling(this.signalUrl, this.code, "guest");
    const joinNonce = Math.random().toString(36).slice(2);
    this.sig = sig;
    sig.onMessage(async (m) => {
      if (this.sig !== sig || this.closed) return; // stale socket from a prior attempt
      if (m.type === "offer") await this.onOffer(m.sdp, (m as { sid?: string }).sid);
      else if (m.type === "candidate") {
        this.candidatesIn++;
        const item = { candidate: m.candidate, sid: m.sid };
        if (
          this.pc?.remoteDescription &&
          (!m.sid || !this.currentSid || m.sid === this.currentSid)
        ) {
          try {
            await this.pc.addIceCandidate(m.candidate);
          } catch {
            /* stale/malformed candidate; a retry cannot change its ICE ufrag */
          }
        } else {
          this.pendingIceCandidates.push(item);
        }
      } else if (m.type === "peer-left") {
        // The host's *signaling* socket closed — not the P2P session. While the
        // peer link is healthy, keep streaming; tearing down here caused visible
        // "reconnecting" flaps every time the idle socket died on the way to the
        // signaling server. A truly dead session is caught by the heartbeat.
        if (!this.connectedViaPeer()) {
          this.emit("disconnected");
          this.setProgress("reconnecting", "PC left the room — reconnecting…");
          this.scheduleReconnect();
        }
      } else if (m.type === "room-full") {
        this.setProgress("reconnecting", "Room busy — retrying…");
        this.scheduleReconnect();
      } else if (m.type === "replaced") {
        // The server evicted this socket because a NEWER guest joined the same
        // room. Our own reconnects never see this (the `sig !== this.sig` guard
        // above drops messages to superseded sockets), so a live "replaced"
        // means the user genuinely opened this room in another tab/device.
        // Newest wins: auto-reconnecting from here would evict the newcomer
        // right back and the two tabs would trade the room forever (screen for
        // a second → kicked → reconnect → …). Stand down terminally instead —
        // reuse the `denied` latch, which every reconnect path already respects.
        this.denied = true;
        this.clearReconnect();
        this.clearOfferTimeout();
        this.stopHeartbeat();
        this.lastStatus = "denied";
        this.statusCb?.("denied");
        this.setProgress("denied", "Taken over by another tab or device");
        this.pc?.close();
        this.deniedCb?.();
      }
    });
    sig.onClose(() => {
      if (this.sig === sig && !this.closed && !this.connectedViaPeer()) this.scheduleReconnect();
    });

    try {
      await sig.connect();
      // This is emitted only by a genuinely fresh guest socket. It removes the
      // ambiguity in peer-joined, which the host also receives when only its own
      // signaling socket reconnects around an otherwise healthy peer session.
      sig.send({ type: "ready", nonce: joinNonce });
      this.setProgress("waiting_offer", "Waiting for your PC…");
      this.armOfferTimeout();
    } catch (e) {
      this.connecting = false;
      this.setProgress("signaling", "Couldn't reach signaling server");
      if (throwOnFail && !this.connectedOnce) throw e;
      this.scheduleReconnect();
    }
  }

  private armOfferTimeout() {
    this.clearOfferTimeout();
    this.offerTimer = window.setTimeout(() => {
      this.offerTimer = null;
      if (!this.closed && !this.connectedViaPeer()) {
        this.connecting = false;
        this.setProgress("reconnecting", "No response from PC — retrying…");
        this.scheduleReconnect();
      }
    }, OFFER_TIMEOUT_MS);
  }

  private clearOfferTimeout() {
    if (this.offerTimer !== null) {
      window.clearTimeout(this.offerTimer);
      this.offerTimer = null;
    }
  }

  private connectedViaPeer(): boolean {
    return this.pc?.connectionState === "connected";
  }

  private scheduleReconnect() {
    if (this.closed || this.denied || this.reconnectTimer !== null || this.connecting) return;
    const cap = document.hidden ? BACKOFF_MAX_HIDDEN : BACKOFF_MAX;
    const wait = Math.min(this.backoff, cap);
    this.backoff = Math.min(this.backoff * 2, cap);
    this.reconnectAttempt += 1;
    this.reconnectBackoffMs = wait;
    this.reconnectAt = Date.now() + wait;
    const secs = Math.ceil(wait / 1000);
    this.setProgress(
      "reconnecting",
      this.connectedOnce
        ? `Reconnecting… attempt ${this.reconnectAttempt} (retry in ${secs}s)`
        : `Retrying… attempt ${this.reconnectAttempt} (in ${secs}s)`,
    );
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.reconnectAt = 0;
      this.openSignaling(false).catch(() => this.scheduleReconnect());
    }, wait);
  }

  private clearReconnect() {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private async onOffer(sdp: string, sid?: string) {
    this.clearOfferTimeout();
    this.offersReceived++;
    this.noteEvent(sid && sid === this.currentSid ? "ICE-restart offer" : "offer received");
    // ICE-restart renegotiation of the SAME session: apply the new offer to the
    // existing peer connection instead of rebuilding. Keeps the media track, the
    // hardware decoder, and the host's authorization — the screen just re-routes
    // onto a fresh network path with no visible drop. Only when this fails (or the
    // pc is gone/closed) do we fall through to a clean rebuild below.
    if (sid && sid === this.currentSid && this.pc && this.pc.connectionState !== "closed" && this.sig) {
      try {
        this.iceRecoveryUntil = Date.now() + 10_000;
        this.lastPong = Date.now();
        await this.pc.setRemoteDescription({ type: "offer", sdp });
        await this.flushIceCandidates(sid);
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        this.sig.send({ type: "answer", sdp: await gatheredLocalSdp(this.pc), sid });
        this.noteEvent("answer sent (ICE restart)");
        this.sendHeartbeatPing();
        return;
      } catch {
        /* renegotiation failed — fall through and rebuild the session cleanly */
      }
    }
    this.currentSid = sid;
    this.setProgress("negotiating", "Setting up secure peer connection…");
    this.pc?.close();
    this.stream = null; // new session → new tracks; don't accumulate dead ones
    this.audioStream = null;
    this.stopJitterHold();
    this.videoReceiver = null;
    this.audioReceiver = null;
    this.authed = false; // every fresh peer requires re-authorization by the host
    this.remotePresence.reset();
    this.views.accept(null);
    this.authState = "none";
    this.authSentCount = 0;
    this.lastAuthSentAt = 0;
    this.authStallSince = 0;
    this.videoReceiver = null;
    // A new PC restarts inbound-RTP counters from 0, so the old frame count is
    // meaningless — reset it so the jitter-adaptation baseline is correct.
    this.lastDecoded = -1;
    this.winDecoded = 0;
    this.winDropped = 0;
    this.winBytes = 0;
    this.stallTicks = 0;
    this.winFreezes = 0;
    // Fresh session → fresh WebCodecs negotiation (re-probed after auth-ok).
    this.wcReset(true);
    this.audioDirect = false;
    this.audioStudio = false;
    this.teardownAudioPlayer();
    this.audioBytes = 0;
    this.audioByteWin = [];
    this.audioLost = 0;
    this.audioRepaired = 0;
    this.redPending.clear();
    this.redNextSeq = -1;
    this.redDepth = 1;
    this.chAudio = undefined;
    this.chAudioRed = undefined;
    // A new peer session: new transceivers, new host sequence.
    this.carrierMid = null;
    this.videoMid = null;
    this.carrierWorker?.terminate();
    this.carrierWorker = null;
    this.wcTransport = "sctp";
    this.wcOrderReset();
    // One pre-gathered pool is enough for a fast ICE restart; four pools meant up to
    // four sets of TURN allocations on a public relay for every session.
    const pc = new RTCPeerConnection({ iceServers: defaultIceServers(this.iceServers), iceCandidatePoolSize: 1 });
    this.pc = pc;
    pipeIce(pc, this.sig!, sid);
    // Guard every handler against firing for a superseded connection. The peer
    // reaching "connected" only means the transport is up — we stay in "pending"
    // (authenticating) until the host sends {event:"auth", state:"ok"}.
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      const st = pc.connectionState;
      if (st === "connected") this.emit(this.authed ? "connected" : "pending");
      else this.emit(st);
    };
    pc.oniceconnectionstatechange = () => {
      if (this.pc !== pc) return;
      this.iceState = pc.iceConnectionState;
      if (pc.iceConnectionState === "checking") {
        this.iceRecoveryUntil = Date.now() + 10_000;
        this.lastPong = Date.now();
        this.setProgress("negotiating", "Finding network path (ICE)…");
      } else if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
        this.iceRecoveryUntil = 0;
        this.emitProgress();
      }
      if (pc.iceConnectionState === "failed" && !this.closed) {
        this.setProgress("reconnecting", "Network path failed — retrying…");
        this.scheduleReconnect();
      }
    };
    // The screen arrives as a real media track (hardware-decoded video). The
    // host puts video and audio on SEPARATE signaled streams so Chromium's
    // lip-sync synchronizer never delays video to the audio NetEq buffer.
    // CRITICAL: keep them separate on the guest too — merging into one
    // MediaStream for <video> re-enables A/V sync and was the cause of
    // measured buffer ~200ms while jitterBufferTarget stayed at 40
    // (jitterBufferTarget is only a MINIMUM in Chromium — A/V sync pads above it).
    this.pc.ontrack = (e) => {
      if (this.pc !== pc) return;
      if (e.track.kind === "audio") {
        if (!this.audioStream) this.audioStream = new MediaStream();
        // Replace any prior audio track (ICE restart / renegotiation).
        for (const t of this.audioStream.getAudioTracks()) this.audioStream.removeTrack(t);
        this.audioStream.addTrack(e.track);
        this.audioReceiver = e.receiver;
        this.applyAudioJitter();
        this.emitAudio();
        return;
      }
      // The RTP carrier (lib/carrier.ts) is a second, tiny VP8 track the host adds
      // by renegotiation once we opted in. It must never replace the screen track.
      const mid = e.transceiver?.mid ?? null;
      if (e.track.kind === "video" && ((this.carrierMid && mid === this.carrierMid) ||
        (this.videoMid !== null && mid !== null && mid !== this.videoMid))) {
        this.attachCarrier(e.receiver);
        return;
      }
      if (e.track.kind === "video" && this.videoMid === null) this.videoMid = mid;
      // A negotiated screen is bound to its own immutable epoch peer. The base
      // peer retains audio/control and its separately classified RTP carrier.
      if(e.track.kind==='video'&&this.views.enabled)return;
      if (!this.stream) this.stream = new MediaStream();
      // Video only — never add audio here.
      for (const t of this.stream.getVideoTracks()) this.stream.removeTrack(t);
      this.stream.addTrack(e.track);
      if (e.track.kind === "video") {
        this.videoReceiver = e.receiver;
        this.jitterTarget = this.jbBase;
        this.jitterFloor = this.jbBase;
        this.jitterCleanTicks = 0;
        this.applyJitter();
        this.startJitterHold();
        e.track.onunmute = () => this.emitStream();
        e.track.onmute = () => {
          /* keep listeners; frames may resume after auth */
        };
      }
      this.emitStream();
    };
    this.pc.ondatachannel = (e) => {
      if (this.pc !== pc) return; // superseded before channels arrived
      const ch = e.channel;
      if (ch.label === "control") {
        this.chControl = ch;
        // Send the auth handshake as soon as the guest→host channel is open.
        if (ch.readyState === "open") this.sendAuth();
        ch.onopen = () => this.sendAuth();
      } else if (ch.label === "move") {
        this.chMove = ch;
      } else if (ch.label === "video") {
        // WebCodecs direct-video path: H.264 frames as [20-byte header + fragments].
        this.chVideo = ch;
        ch.binaryType = "arraybuffer";
        ch.onmessage = (ev) => {
          if (!this.closed && this.pc === pc && this.chVideo === ch) this.onWcMsg(ev.data);
        };
      } else if (ch.label === "audio") {
        // DIRECT audio: float32 PCM (or JSON cfg).
        this.chAudio = ch;
        ch.binaryType = "arraybuffer";
        ch.onmessage = (ev) => this.onAudioMsg(ev.data);
      } else if (ch.label === "audio2") {
        // STUDIO audio: unordered, zero-retransmit, redundancy-carrying Opus.
        // Its presence is also how we know the host is new enough to offer it.
        this.chAudioRed = ch;
        ch.binaryType = "arraybuffer";
        ch.onmessage = (ev) => this.onAudioRedMsg(ev.data);
      } else if (ch.label === "data") {
        this.chData = ch;
        ch.onmessage = (ev) => this.onData(ev.data as string);
        ch.onopen = () => this.startHeartbeat();
      }
    };
    await this.pc.setRemoteDescription({ type: "offer", sdp });
    await this.flushIceCandidates(sid);
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    this.sig!.send({ type: "answer", sdp: await gatheredLocalSdp(this.pc), sid });
    this.noteEvent("answer sent");
    // We have a live PC now; the signaling handshake is done. Further recovery is
    // driven by the PC's own state + the data-channel heartbeat, so drop the
    // serialization guard (leaving it set here would wedge reconnection if the PC
    // later got stuck in "disconnected" without ever reaching "connected").
    this.connecting = false;
  }

  /** Ping the host regularly; if pongs stop, tear the link down and rebuild. */
  private startHeartbeat() {
    this.stopHeartbeat();
    this.lastPong = Date.now();
    // Immediate first ping, then a short burst: the clock offset is taken from the
    // LOWEST-RTT sample of the last eight, and one sample at connect time (often
    // taken while ICE/DTLS is still settling) made the first ~40s of E2E and ABR v2
    // delay readings noisy. Five samples in the first second fix that for free.
    this.sendHeartbeatPing();
    for (const ms of [200, 400, 700, 1000]) {
      window.setTimeout(() => {
        if (!this.closed) this.sendHeartbeatPing();
      }, ms);
    }
    this.hbTimer = window.setInterval(() => {
      if (this.closed) return;
      // Backgrounded: timers are throttled and pongs may sit unprocessed, so a
      // stale lastPong proves nothing. Skip the dead-check (and keep the window
      // fresh); onVisibility probes the link the moment we're visible again.
      if (document.hidden) {
        this.lastPong = Date.now();
        return;
      }
      if (Date.now() - this.lastPong > HEARTBEAT_DEAD_MS) {
        // The host owns ICE restarts. Do not launch a second, destructive peer
        // rebuild while its new candidate pair is still checking.
        if (Date.now() < this.iceRecoveryUntil) {
          this.sendHeartbeatPing();
          return;
        }
        this.stopHeartbeat();
        this.setProgress("reconnecting", "Link timed out — reconnecting…");
        this.emit("disconnected");
        this.scheduleReconnect();
        return;
      }
      this.sendHeartbeatPing();
    }, HEARTBEAT_MS);
  }

  private sendHeartbeatPing() {
    if (this.chData?.readyState !== "open") return;
    try {
      this.chData.send(JSON.stringify({ ping: monoNow() }));
    } catch {
      /* channel is being replaced */
    }
  }

  private async flushIceCandidates(sid?: string) {
    const pc = this.pc;
    if (!pc?.remoteDescription || this.pendingIceCandidates.length === 0) return;
    const pending = this.pendingIceCandidates;
    this.pendingIceCandidates = [];
    for (const item of pending) {
      if (item.sid && sid && item.sid !== sid) {
        continue;
      }
      try {
        await pc.addIceCandidate(item.candidate);
      } catch {
        /* stale/malformed candidate; do not poison later ICE restarts */
      }
    }
  }

  private stopHeartbeat() {
    if (this.hbTimer !== null) {
      window.clearInterval(this.hbTimer);
      this.hbTimer = null;
    }
  }

  /**
   * Send the identity + optional secret so the host can authorize this device.
   * Idempotent and safe to REPEAT: the host re-acks an already-authorized
   * session, so the watchdog re-sends this while the handshake is unanswered
   * (a first ask lost around channel-open used to wedge "authorizing" forever).
   */
  private sendAuth() {
    if (this.chControl?.readyState !== "open") return;
    if (this.authState !== "pending") this.setProgress("authenticating", "Authorizing this device…");
    const a = this.auth;
    try {
      this.chControl.send(
        JSON.stringify({
          type: "auth",
          deviceId: a?.deviceId ?? "",
          name: a?.name ?? "Phone",
          secret: a?.secret || undefined,
          // Ask the host to include the shared-clipboard secret on its auth-ok.
          // Lets the companion derive its clip key without the user typing the
          // permanent key by hand. The host only honors this AFTER approving us.
          wantSecret: true,
          displayName: readControllerName(),
          capabilities: nativeFrameProofAvailable()?REMOTE_CAPABILITIES:REMOTE_CAPABILITIES.filter(c=>c!=='all-screens-v1'&&c!=='view-epoch-input-v1'),
        }),
      );
      this.authSentCount++;
      this.lastAuthSentAt = Date.now();
      if (this.authState === "none") this.authState = "sent";
      this.noteEvent(this.authSentCount > 1 ? `auth re-sent (×${this.authSentCount})` : "auth sent");
    } catch {
      /* ignore */
    }
  }

  /**
   * Tell the connection whether a screen view is actively consuming the video
   * (the Control screen sets this on mount/unmount). Gates the decode-stall
   * self-heal so it can never fire while the stream is intentionally unwatched.
   */
  setVideoSink(active: boolean) {
    this.sinkActive = active;
    this.syncRemotePresence();
    if (!active) this.stallTicks = 0;
    if (!active) this.wcStallTicks = 0;
    if (active) {
      // The connection and native decoder outlive the Control route. Replay
      // their state when the screen remounts so it cannot wait on a stale edge.
      queueMicrotask(() => {
        if (!this.sinkActive) return;
        this.emitStream();
        if (this.wcActive) {
          this.emitEvent({ event: "wc", active: true, native: this.wcNative });
          this.wcAwaitKey = true;
          this.wcRequestKeyframe();
        }
      });
    }
  }

  private syncRemotePresence() {
    this.remotePresence.setScope({sink:this.sinkActive,idle:this.powerIdle,pip:!!(window as Window & {__GT_PIP_ACTIVE__?:boolean}).__GT_PIP_ACTIVE__||!!document.pictureInPictureElement,immersive:isImmersiveActive()});
  }
  get remoteHandshake(){return this.remotePresence.negotiated;}
  get remoteOverlayStatus(){return this.remotePresence.overlayStatus;}
  reportRemoteView(view:ClientViewReport){this.remotePresence.setView(view);}
  get displayedView(){return this.views.current;}
  get viewChanging(){return this.views.enabled&&(!this.views.current||this.views.changing);}
  get epochStream(){return this.views.rtc;}
  get epochSurfaceStage(){return this.views.surfaceStage;}
  requestRemoteView(mode:'single'|'all',selectedDisplayId:string,maxWidth:number){return this.views.request(mode,selectedDisplayId,maxWidth);}
  presentedRtcView(peerId:string,element:HTMLVideoElement){if(this.wcActive)return false;const accepted=this.views.rtcPresented(peerId,element);if(accepted){this.finishNativeTransition();this.decoderPresented();}return accepted;}
  presentedDirectView(identity:CaptureIdentity){const accepted=this.views.directPresented(identity);if(accepted){if(this.wcNative)this.nativeTransitionPending=false;else this.finishNativeTransition();this.decoderPresented();}return accepted;}
  presentedLegacyRtc(){if(!this.views.enabled&&!this.wcActive){this.finishNativeTransition();this.decoderPresented();}}
  private finishNativeTransition(){if(this.nativeTransitionPending){this.nativeTransitionPending=false;void teardownNativeDecoder();}}
  sendViewInput(message:Record<string,unknown>,lossy=false,anchor?:[number,number]):boolean{
    if(!this.views.enabled)return lossy?this.sendMove(message):this.sendControl(message);
    if(this.viewChanging&&!coordinateIndependent(message)&&!includesRelease(message))return false;
    const wrapped={type:'viewinput',epoch:this.views.current?.view.epoch??0,event:message,...(anchor?{anchor}:{})};
    return lossy?this.sendMove(wrapped):this.sendControl(wrapped);
  }
  private async showEpochStream(stream:EpochStream){
    if(this.closed||!this.authed||!this.views.accepts(stream.identity))return;
    const generation=++this.wcBuildGeneration;this.wcFlushPaceQueue(false);this.wcStopNativePoll();
    this.wcMeta.clear();this.nativeFrameViews.clear();try{this.wcDecoder?.close();}catch{}this.wcDecoder=null;
    const wasNative=this.wcNative;this.wcNative=false;this.wcNativeReady=false;
    if(wasNative){this.nativeTransitionPending=true;await teardownNativeDecoder(true);}
    if(this.closed||!this.authed||generation!==this.wcBuildGeneration||this.views.rtc?.peerId!==stream.peerId||!this.views.accepts(stream.identity))return;
    this.wcActive=false;this.stream=stream.stream;this.jitterTarget=this.jbBase;this.jitterFloor=this.jbBase;this.jitterCleanTicks=0;this.winDecoded=0;this.winDropped=0;this.winBytes=0;this.stallTicks=0;this.applyJitter();this.startJitterHold();this.emitEvent({event:'wc',active:false,native:false});this.emitStream();
  }

  // ---- WebCodecs direct-video path ------------------------------------------

  /** Reset all wc state (new session / teardown). `reprobe` re-allows opt-in. */
  private wcReset(reprobe: boolean) {
    this.views.useRtc();this.hitchLastFramePerf=0;
    this.decoderNoticeRevision++;this.decoderNoticePending=false;
    this.wcNativeErrorSince=null;this.wcNativeErrorAnnounced=false;this.wcNativePresentedStamp='';
    this.nativeRecovery.reset();
    this.nativeTransitionPending=false;
    this.wcBuildGeneration++;
    this.wcIdentity=null;this.nativeFrameViews.clear();
    const wasActive = this.wcActive;
    this.wcActive = false;
    this.stopLinkReports();
    this.wcRequestedAt = 0;
    this.wcAwaitKey = true;
    this.wcAssembler.reset();
    this.trendline.reset();
    this.wcOrderReset();
    this.wcMeta.clear();
    this.wcStallTicks = 0;
    this.wcErrors = 0;
    this.wcErrorTimes = [];
    this.chVideo = undefined;
    this.wcFlushPaceQueue(false);
    this.wcStopNativePoll();
    if (this.wcNative) {
      void teardownNativeDecoder();
      this.wcNative = false;
      this.wcNativeFrames = 0;
    }
    try {
      this.wcDecoder?.close();
    } catch {
      /* already closed */
    }
    this.wcDecoder = null;
    if (reprobe) {
      // A fresh peer session earns a clean slate: new host encoder, new channels,
      // so nothing learned from the last session's failures still applies.
      this.wcRetryAt = 0;
      this.wcRetryBackoff = this.wcRetryMin;
      this.wcHostRefused = false;
      // NOTE: wcSupported is a DEVICE fact — deliberately NOT cleared here. The
      // probe is expensive and its answer can't change within a page load.
    }
    if (wasActive) this.emitEvent({ event: "wc", active: false, native: false });
  }

  /** True when DIRECT is worth attempting right now (capability + policy + backoff). */
  private wcEligible(): boolean {
    if (this.closed || this.denied || this.wcActive || this.wcRequestedAt) return false;
    // Immersive VR textures the RTC `<video>` element — canvas WebCodecs would
    // leave the big screen black. Flat Quest / web / APK all opt in.
    if (isImmersiveActive()) return false;
    if (!this.preferDirect) return false;
    if (this.wcSupported === false) return false; // device genuinely can't decode
    if (this.wcHostRefused) return false; // host has no encoder this session
    if (this.wcRetryAt && Date.now() < this.wcRetryAt) return false;
    return true;
  }

  /**
   * Audio wire formats we can decode, best first. Opus costs ~128kbps against
   * raw float32's ~3.1Mbps — on a phone link the raw stream was big enough to
   * back the data channel up by seconds, which is what made DIRECT sound
   * robotic. The host picks the first entry it can produce; an empty/unknown
   * list means raw f32 (what every build shipped before this).
   */
  private async audioDecodeCodecs(): Promise<string[]> {
    const list: string[] = [];
    if (typeof AudioDecoder !== "undefined" && typeof AudioData !== "undefined") {
      try {
        const sup = await AudioDecoder.isConfigSupported({
          codec: "opus",
          sampleRate: 48000,
          numberOfChannels: 2,
        });
        if (sup?.supported) list.push("opus");
      } catch {
        /* no Opus decode here (older Safari) — raw PCM it is */
      }
    }
    list.push("f32");
    return list;
  }

  /** After auth-ok: ask the host to ship DIRECT audio over the data channel. */
  private async maybeStartAudioDirect() {
    if (this.closed || this.denied || !this.preferDirectAudio) return;
    if (this.audioDirect) return;
    const codecs = await this.audioDecodeCodecs();
    if (this.closed || this.denied || !this.preferDirectAudio) return;
    // STUDIO needs Opus (the redundancy carries Opus payloads) and a host new
    // enough to have offered the unordered channel. Asking otherwise is
    // harmless — an older host ignores the flag — but there is no point.
    const red = this.preferStudioAudio && codecs.includes("opus") && !!this.chAudioRed;
    // Need the channel (or it will arrive shortly — still ask; host queues).
    this.sendControl({ type: "amode", mode: "pcm", codecs, red });
    await this.ensureAudioPlayer();
  }

  private audioFallback(reason: string) {
    console.warn("[remote] DIRECT audio off — using the WebRTC track:", reason);
    this.audioDirect = false;
    this.audioStudio = false;
    this.redPending.clear();
    this.redNextSeq = -1;
    this.teardownAudioPlayer();
    this.sendControl({ type: "amode", mode: "rtc" });
    if (this.audioStream) {
      for (const t of this.audioStream.getAudioTracks()) t.enabled = true;
    }
    this.emitEvent({ event: "amode", mode: "rtc" });
  }

  /**
   * Playout envelope for the worklet, per wire.
   *
   * The classic DIRECT wire has to hold enough audio to ride out a burst of
   * unrecoverable losses, because it has no way to recover them — hence 65ms.
   * STUDIO's losses are repaired by the next packet, so the buffer only has to
   * cover jitter, not damage: it runs leaner AND asks for pitch-aware repair
   * (`conceal: "plc"`) instead of the hold-and-decay filler, which is what gave
   * concealed stretches their metallic edge.
   */
  private audioPlayoutProfile() {
    return this.audioStudio
      ? { primeMs: 25, targetMs: 35, maxMs: 180, conceal: "plc" as const }
      : { primeMs: 40, targetMs: 65, maxMs: 240, conceal: "hold" as const };
  }

  /** Build (or resume) the lean phone-side PCM worklet. */
  private async ensureAudioPlayer() {
    if (this.audioWorkletReady && this.audioNode) return;
    try {
      if (!this.audioCtx) {
        try {
          this.audioCtx = new AudioContext({ sampleRate: 48000 });
        } catch {
          this.audioCtx = new AudioContext();
        }
      }
      // A fresh AudioContext often starts "suspended" (autoplay policy). Resume
      // through the gesture-armed path so first-connect audio actually plays
      // instead of silently staying suspended until the user toggles sound.
      await this.resumeAudioCtx();
      if (!this.audioWorkletReady) {
        await this.audioCtx.audioWorklet.addModule(audioFeederWorkletUrl);
        this.audioWorkletReady = true;
      }
      if (!this.audioNode) {
        const node = new AudioWorkletNode(this.audioCtx, "gt-pcm-feeder", {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        node.connect(this.audioCtx.destination);
        node.port.onmessage = (e) => {
          const s = e.data?.stats;
          if (s) {
            this.audioBufMs = s.bufMs ?? 0;
            this.audioTargetMs = s.targetMs ?? 40;
            this.audioUnderruns = s.underruns ?? 0;
          }
        };
        // Hold-based DIRECT envelope. Shares SCTP with video, so the cushion has
        // to clear a real burst gap — 40/65 sits above typical Wi-Fi/SCTP jitter
        // without matching NetEQ's 150ms+. The worklet holds (not fades) on a
        // brief underrun and grows toward maxMs if the link is burstier.
        node.port.postMessage({
          cfg: { channels: 2, captureRate: this.audioCtx.sampleRate, ...this.audioPlayoutProfile() },
        });
        this.audioNode = node;
        this.startAudioStatsPoll();
      }
    } catch (e) {
      console.warn("[remote] DIRECT audio player failed:", e);
      this.audioFallback("worklet init failed");
    }
  }

  private teardownAudioPlayer() {
    this.stopAudioStatsPoll();
    try {
      this.audioNode?.disconnect();
    } catch {
      /* ignore */
    }
    this.audioNode = null;
    // A rebuilt node starts from defaults — forget the dedupe so the next host
    // cfg is forwarded even if the format itself didn't change. The Opus
    // decoder goes with it: the host re-negotiates on every DIRECT re-opt-in.
    this.audioCfgRate = 0;
    this.audioCfgCh = 0;
    this.audioCfgStudio = false;
    this.audioWireCodec = "f32";
    this.audioDecRate = 0;
    this.audioDecCh = 0;
    this.closeAudioDecoder();
    // Keep the AudioContext + loaded module for a fast re-opt-in.
  }

  private startAudioStatsPoll() {
    this.stopAudioStatsPoll();
    this.audioStatsTimer = window.setInterval(() => {
      try {
        this.audioNode?.port.postMessage({ cfg: { stats: true } });
      } catch {
        /* ignore */
      }
    }, 500);
  }

  private stopAudioStatsPoll() {
    if (this.audioStatsTimer !== null) {
      window.clearInterval(this.audioStatsTimer);
      this.audioStatsTimer = null;
    }
  }

  /** Last format forwarded to the worklet. The host re-sends its cfg every ~2s
   *  (time-bounded delivery can still expire an old one-shot); forwarding
   *  an identical cfg would reset the worklet's adaptive targetMs back to base
   *  every time — deduplicate so repeats are true no-ops. */
  private audioCfgRate = 0;
  private audioCfgCh = 0;
  /** ...and which playout profile it was told to use (STUDIO runs leaner). */
  private audioCfgStudio = false;

  /** Wire format the host announced (`cfg.codec`). Opus packets carry a 'GA'
   *  header; raw f32 is headerless, exactly as older hosts sent it. */
  private audioWireCodec: "opus" | "f32" = "f32";
  private audioDec: AudioDecoder | null = null;
  /** Opus packets that missed the bounded delivery window (seq gaps). An
   *  occasional gap is recoverable; a rising count indicates congestion. */
  private audioLost = 0;
  private audioLastSeq = -1;
  /** Format the live Opus decoder was configured for (cfg-change detection). */
  private audioDecRate = 0;
  private audioDecCh = 0;
  /** Monotonic timestamp counter for decode submissions (see feedAudioChunk). */
  private audioDecTsUs = 0;

  /** Tear the Opus decoder down (format change / mode switch / teardown). */
  private closeAudioDecoder() {
    const dec = this.audioDec;
    this.audioDec = null;
    this.audioLastSeq = -1;
    this.audioDecTsUs = 0;
    if (!dec) return;
    try {
      if (dec.state !== "closed") dec.close();
    } catch {
      /* already gone */
    }
  }

  /** Build the Opus decoder for the host's announced format. */
  private buildAudioDecoder(rate: number, channels: number): boolean {
    this.closeAudioDecoder();
    if (typeof AudioDecoder === "undefined") return false;
    try {
      const dec = new AudioDecoder({
        output: (frame) => this.onAudioFrameOut(frame),
        error: (e) => {
          console.warn("[remote] Opus decoder error:", e);
          this.closeAudioDecoder();
          // Ask the host for raw PCM rather than going silent: re-advertising
          // f32-only makes it re-negotiate on the spot.
          this.sendControl({ type: "amode", mode: "pcm", codecs: ["f32"] });
        },
      });
      dec.configure({ codec: "opus", sampleRate: rate, numberOfChannels: channels });
      this.audioDec = dec;
      return true;
    } catch (e) {
      console.warn("[remote] Opus decoder configure failed:", e);
      this.closeAudioDecoder();
      return false;
    }
  }

  /** Decoded Opus → interleaved float32 → the same worklet the raw path feeds. */
  private onAudioFrameOut(frame: AudioData) {
    try {
      const ch = frame.numberOfChannels;
      const frames = frame.numberOfFrames;
      const out = new Float32Array(frames * ch);
      // Copy per plane and interleave by hand: "f32" (interleaved) is not a
      // guaranteed copyTo target across engines, but "f32-planar" always is.
      const plane = new Float32Array(frames);
      for (let c = 0; c < ch; c++) {
        frame.copyTo(plane, { planeIndex: c, format: "f32-planar" });
        for (let i = 0; i < frames; i++) out[i * ch + c] = plane[i];
      }
      this.pushAudioSamples(out.buffer);
    } catch (e) {
      console.warn("[remote] Opus frame copy failed:", e);
    } finally {
      frame.close();
    }
  }

  /** One message on the "audio" channel: JSON cfg, an Opus packet, or raw PCM. */
  private onAudioMsg(data: unknown) {
    if (typeof data === "string") {
      try {
        const msg = JSON.parse(data) as {
          cfg?: {
            sampleRate?: number;
            channels?: number;
            codec?: string;
            studio?: boolean;
            frameMs?: number;
          };
        };
        if (msg.cfg) {
          const rate = msg.cfg.sampleRate ?? 48000;
          const ch = msg.cfg.channels ?? 2;
          const codec = msg.cfg.codec === "opus" ? "opus" : "f32";
          // The host repeats this announce, and it is the authority on which
          // wire is live: STUDIO framing changes how much timeline one lost
          // packet costs, and which channel the samples are even arriving on.
          const studio = msg.cfg.studio === true;
          this.audioFrameMs = clampNum(Number(msg.cfg.frameMs) || (studio ? 10 : 20), 2.5, 60);
          if (studio !== this.audioStudio) {
            this.audioStudio = studio;
            // A wire switch invalidates the reorder window (sequences restart
            // with the encoder) — start it fresh rather than declaring a
            // several-billion-packet gap.
            this.redPending.clear();
            this.redNextSeq = -1;
          }
          // 1. Decoder lifecycle — independent of the worklet being up yet.
          if (codec !== this.audioWireCodec || rate !== this.audioDecRate || ch !== this.audioDecCh) {
            this.audioWireCodec = codec;
            this.audioDecRate = rate;
            this.audioDecCh = ch;
            if (codec === "opus") {
              if (!this.buildAudioDecoder(rate, ch)) {
                // Can't decode what the host announced — demand raw PCM.
                this.audioWireCodec = "f32";
                this.sendControl({ type: "amode", mode: "pcm", codecs: ["f32"] });
              }
            } else {
              this.closeAudioDecoder();
            }
          }
          // 2. Worklet format. Latch the dedupe ONLY once the node has actually
          // been told: the cfg can arrive before the player exists, and marking
          // it applied then would leave the worklet on its default format for
          // the whole session (the host's cfg burst is finite).
          if (
            this.audioNode &&
            (rate !== this.audioCfgRate || ch !== this.audioCfgCh || studio !== this.audioCfgStudio)
          ) {
            this.audioCfgRate = rate;
            this.audioCfgCh = ch;
            this.audioCfgStudio = studio;
            // The worklet always consumes interleaved f32 at the capture rate —
            // Opus changes what crosses the wire, not what gets played.
            this.audioNode.port.postMessage({
              cfg: { channels: ch, captureRate: rate, ...this.audioPlayoutProfile() },
            });
          }
        }
      } catch {
        /* ignore */
      }
      return;
    }
    if (!(data instanceof ArrayBuffer)) return;
    if (!this.audioDirect) {
      // Host started shipping before our ack — latch on and play.
      this.audioDirect = true;
      void this.ensureAudioPlayer().then(() => this.feedAudioChunk(data));
      if (this.audioStream) {
        for (const t of this.audioStream.getAudioTracks()) t.enabled = false;
      }
      this.emitEvent({ event: "amode", mode: "pcm" });
      return;
    }
    this.feedAudioChunk(data);
  }

  private feedAudioChunk(ab: ArrayBuffer) {
    const now = Date.now();
    this.audioBytes += ab.byteLength;
    this.audioByteWin.push({ at: now, bytes: ab.byteLength });
    while (this.audioByteWin.length && now - this.audioByteWin[0].at > 2000) this.audioByteWin.shift();
    // Route on the FRAMING, not on the negotiated codec: the cfg (audio channel)
    // and the host's format switch race, and the control-channel ack is a third
    // stream with no ordering guarantee between them. The 'GA' header makes each
    // packet self-describing, so neither side can ever hand Opus bytes to the
    // PCM worklet — or PCM to the Opus decoder — during a switch.
    if (isOpusPacket(ab)) {
      const seq = audioSeqOf(ab);
      const gap = audioSeqGap(this.audioLastSeq, seq);
      if (gap > 0) {
        this.audioLost += gap;
        // Tell the worklet how much timeline just vanished (20ms per packet —
        // host AUDIO_OPUS_FRAME_US). WebCodecs has no FEC/PLC path, so
        // unconcealed losses drain the buffer into an underrun. Posted before
        // decode so the filler lands ahead of this packet's PCM.
        try {
          this.audioNode?.port.postMessage({ gap: gap * 20 });
        } catch {
          /* node torn down */
        }
      }
      this.audioLastSeq = seq;
      const dec = this.audioDec;
      // No decoder yet ⇒ the cfg naming Opus hasn't landed (it repeats every 2s).
      // Dropping a few packets beats decoding with a guessed sample rate.
      if (!dec || dec.state !== "configured") return;
      try {
        dec.decode(
          new EncodedAudioChunk({
            type: "key", // every Opus packet is independently decodable
            // Playout is buffer-driven (the worklet owns timing) so the value is
            // never read back — it only has to be monotonic for the decoder.
            timestamp: this.audioDecTsUs,
            data: new Uint8Array(ab, AUDIO_HDR_BYTES),
          }),
        );
        this.audioDecTsUs += 20_000;
      } catch (e) {
        console.warn("[remote] Opus decode submit failed:", e);
      }
      return;
    }
    // Headerless ⇒ raw interleaved float32 (the host only sends this while its
    // codec is f32), which is exactly what the worklet consumes.
    this.pushAudioSamples(ab);
  }

  /**
   * One message on the STUDIO channel. Packets arrive UNORDERED and may be
   * missing, so this is where the wire is put back into a playable sequence:
   *
   *  - each packet contributes its own payload AND the previous one(s), so a
   *    single loss is repaired by its successor before anyone notices;
   *  - arrivals are held in a tiny map keyed by sequence and drained strictly
   *    in order, which is what makes an unordered channel safe to use;
   *  - only when a sequence is still missing after its successors have piled up
   *    (redundancy could not cover it) is a real gap declared, and then it is
   *    declared exactly once, for exactly the timeline that vanished.
   */
  private onAudioRedMsg(data: unknown) {
    if (!(data instanceof ArrayBuffer)) return;
    const units = parseOpusRed(data);
    if (units.length === 0) return;
    if (!this.audioDirect) {
      // Host started shipping before our ack — latch on and play.
      this.audioDirect = true;
      this.audioStudio = true;
      void this.ensureAudioPlayer();
      if (this.audioStream) {
        for (const t of this.audioStream.getAudioTracks()) t.enabled = false;
      }
      this.emitEvent({ event: "amode", mode: "pcm" });
    }
    const now = Date.now();
    let bytes = 0;
    for (const u of units) bytes += u.payload.byteLength;
    this.audioBytes += bytes;
    this.audioByteWin.push({ at: now, bytes });
    while (this.audioByteWin.length && now - this.audioByteWin[0].at > 2000) this.audioByteWin.shift();

    const newest = units[0].seq;
    this.a2Loss.push(newest, now);
    this.redDepth = Math.max(1, units.length);
    if (this.redNextSeq < 0) this.redNextSeq = newest;
    for (const u of units) {
      // Already played, or so far behind that the sequence restarted — either
      // way feeding it now would go out of order.
      const behind = (this.redNextSeq - u.seq) >>> 0;
      if (behind > 0 && behind < 1000) continue;
      if (this.redPending.has(u.seq)) continue;
      // A non-primary unit we did not already hold means the packet that
      // carried it as PRIMARY never arrived — this copy is the repair.
      if (u.seq !== newest) this.audioRepaired++;
      // `payload` is a view onto the received buffer; copy so the map can
      // outlive it.
      this.redPending.set(u.seq, u.payload.slice());
    }
    this.drainStudioAudio(newest);
  }

  /** Play everything now contiguous; skip past a hole redundancy couldn't fill. */
  private drainStudioAudio(newest: number) {
    for (let guard = 0; guard < 256; guard++) {
      const next = this.redPending.get(this.redNextSeq);
      if (next) {
        this.redPending.delete(this.redNextSeq);
        this.redNextSeq = (this.redNextSeq + 1) >>> 0;
        this.feedStudioUnit(next);
        continue;
      }
      // Nothing for the sequence we owe. Wait only as long as redundancy could
      // still deliver it. With `redDepth` units per packet, sequence N is
      // carried by packets N … N+redDepth-1, so it is unrecoverable once the
      // newest we hold is that far along — plus one packet of slack, because
      // the channel is unordered and a straggler is not yet a loss. Waiting
      // longer than that would trade real latency for nothing.
      const ahead = (newest - this.redNextSeq) >>> 0;
      if (ahead < this.redDepth + 1 || ahead > 1000) return;
      // Count the whole run of missing sequences as ONE gap so the worklet
      // bridges it in a single splice rather than a stutter per packet.
      let lost = 0;
      while (lost < 64 && !this.redPending.has((this.redNextSeq + lost) >>> 0)) lost++;
      this.audioLost += lost;
      this.redNextSeq = (this.redNextSeq + lost) >>> 0;
      try {
        this.audioNode?.port.postMessage({ gap: lost * this.audioFrameMs });
      } catch {
        /* node torn down */
      }
    }
  }

  /** Submit one recovered/arrived Opus unit to the decoder. */
  private feedStudioUnit(payload: Uint8Array) {
    const dec = this.audioDec;
    // No decoder yet ⇒ the cfg naming Opus hasn't landed (it repeats every 2s).
    if (!dec || dec.state !== "configured") return;
    try {
      dec.decode(
        new EncodedAudioChunk({
          type: "key", // every Opus packet is independently decodable
          timestamp: this.audioDecTsUs,
          data: payload,
        }),
      );
      this.audioDecTsUs += this.audioFrameMs * 1000;
    } catch (e) {
      console.warn("[remote] Opus decode submit failed:", e);
    }
  }

  /** Hand interleaved float32 to the playout worklet (both wire formats end here). */
  private pushAudioSamples(ab: ArrayBuffer) {
    if (!this.audioNode) return;
    try {
      this.audioNode.port.postMessage(ab, [ab]);
    } catch {
      /* node torn down */
    }
  }

  /** True while the DIRECT AudioContext should be playing (mirrors the sound
   *  toggle so a deferred/gesture resume knows the user's intent). */
  private audioWantPlaying = false;
  private audioGestureArmed = false;

  /** Mute/unmute DIRECT audio playback (RTC path still uses the <audio> element). */
  setAudioMuted(muted: boolean) {
    this.audioWantPlaying = !muted;
    if (this.audioCtx) {
      if (muted) this.audioCtx.suspend().catch(() => {});
      else void this.resumeAudioCtx();
    }
  }

  /** Resume the DIRECT AudioContext, and if the platform blocks it (no user
   *  gesture yet — standard autoplay policy on a fresh page), retry on the FIRST
   *  tap. This is the "no sound until I toggle audio off/on" fix: resume() was
   *  failing silently at connect time and nothing ever retried. */
  private async resumeAudioCtx() {
    const ctx = this.audioCtx;
    if (!ctx) return;
    try {
      await ctx.resume();
    } catch {
      /* fall through to the gesture retry */
    }
    if (ctx.state !== "suspended" || this.audioGestureArmed) return;
    this.audioGestureArmed = true;
    const retry = () => {
      this.audioGestureArmed = false;
      if (!this.audioWantPlaying || !this.audioCtx) return;
      this.audioCtx.resume().catch(() => {
        /* still blocked — the next setAudioMuted(false) re-arms */
      });
    };
    window.addEventListener("pointerdown", retry, { once: true, capture: true });
    window.addEventListener("keydown", retry, { once: true, capture: true });
  }

  /** Live audio-path telemetry for the HUD. */
  audioInfo(): AudioStats {
    const now = Date.now();
    let winBytes = 0;
    for (const b of this.audioByteWin) {
      if (now - b.at <= 1000) winBytes += b.bytes;
    }
    return {
      mode: this.audioDirect ? "pcm" : "rtc",
      bufMs: Math.round(this.audioBufMs),
      targetMs: Math.round(this.audioTargetMs),
      underruns: this.audioUnderruns,
      kbps: this.audioDirect ? Math.round((winBytes * 8) / 1000) : 0,
      codec: this.audioWireCodec,
      lost: this.audioLost,
      studio: this.audioStudio,
      repaired: this.audioRepaired,
    };
  }

  /** After auth-ok (and on watchdog retries): probe decode support, opt in. */
  private async maybeStartWc() {
    if (!this.wcEligible()) return;
    if (this.wcSupported == null) {
      this.wcSupported = await this.wcProbeDecoder();
      if (!this.wcSupported) {
        console.warn("[remote] no usable H.264 VideoDecoder — DIRECT unavailable on this device");
        return;
      }
    }
    if (this.closed || this.denied) return;
    this.wcRequestedAt = Date.now();
    // Decoder facts ride the opt-in (hosts before 3.9.103 ignore them): Constrained
    // High when this decoder can take it (R3), and its declared bitrate ceiling.
    this.sendControl({
      type: "vmode",
      mode: "wc",
      high: this.wcWantHigh(),
      // Reference-frame invalidation (R4) and HEVC capability (R8): hosts before 3.9.105 ignore them.
      rfi: this.wcWantRfi(),
      hevc: this.wcHevcOk(),
      ...(this.wcMaxKbps > 0 ? { maxKbps: this.wcMaxKbps } : {}),
      // RTP carrier (lib/carrier.ts): hosts before 3.9.105 ignore it.
      carrier: this.carrierCapable(),
    });
  }

  /** Ask the PC for Constrained High? Capability AND Tune AND no failure this run. */
  private wcWantHigh(): boolean {
    return this.preferH264High && this.wcHighCap && !this.wcHighFailed;
  }

  /**
   * Ask the PC for reference-frame invalidation (R4)? It needs a 4-frame DPB here.
   * A conforming decoder still outputs every frame at once (reorder stays 0), but
   * some size their output delay off the DPB, so "auto" trusts only decoders known
   * to handle it at full speed — Moonlight whitelists RFI the same way.
   */
  private wcWantRfi(): boolean {
    return this.preferRfi === "on" || (this.preferRfi === "auto" && this.wcRfiCap);
  }

  /** This decoder can take HEVC and hasn't failed on it (research R8). */
  private wcHevcOk(): boolean {
    return this.wcHevcCap && !this.wcHevcFailed;
  }

  /** The stream is HEVC (by the host's announce). */
  private wcIsHevc(): boolean {
    return isHevcCodec(this.wcCodec);
  }

  /**
   * An HEVC stream would not decode here. Withdraw the capability for this app run;
   * the PC switches back to H.264 (new session, re-announce, decoder rebuild).
   */
  private wcDropHevc(reason: string) {
    if (this.wcHevcFailed) return;
    this.wcHevcFailed = true;
    console.warn(`[remote] HEVC failed here (${reason}) — asking for H.264`);
    hitchNote("other", `HEVC failed: ${reason}`, {});
    if (this.wcActive || this.wcRequestedAt) {
      this.sendControl({ type: "vprofile", high: this.wcWantHigh(), rfi: this.wcWantRfi(), hevc: false });
    }
  }

  /** The stream is High (by the host's announce). */
  private wcIsHigh(): boolean {
    return this.wcCodec.startsWith("avc1.64");
  }

  /**
   * A High stream would not decode on this device. Stop asking for it (for the rest
   * of the app run) and, when still on DIRECT, switch the live stream to Baseline:
   * the host rebuilds its encoder and re-announces, which rebuilds our decoder.
   */
  private wcDropHigh(reason: string) {
    if (this.wcHighFailed) return;
    this.wcHighFailed = true;
    console.warn(`[remote] H.264 High failed here (${reason}) — using Baseline`);
    hitchNote("high-failed", `H.264 High failed: ${reason}`, {});
    if (this.wcActive || this.wcRequestedAt) {
      this.sendControl({ type: "vprofile", high: false, rfi: this.wcWantRfi(), hevc: this.wcHevcOk() });
    }
  }

  /** Can this device decode ANY codec on the host's ladder? (device fact, cached) */
  private async wcProbeDecoder(): Promise<boolean> {
    // Prefer native MediaCodec on the APK — same silicon WebCodecs uses, but with
    // Moonlight's FEATURE_LowLatency / vendor keys and a Surface present (no canvas).
    if (nativeDecoderPossible() && this.preferNativeDecode) {
      const p = await probeNativeDecoder();
      if (p.available) {
        this.wcHighCap = p.high === true;
        this.wcMaxKbps = p.maxBitrateKbps > 0 ? p.maxBitrateKbps : 0;
        this.wcRfiCap = RFI_DECODERS.test(p.name || "");
        this.wcHevcCap = p.hevc === true;
        console.info(
          `[remote] native MediaCodec available (${p.name || "hw"}${p.lowLatency ? ", low-latency" : ""}` +
            `${this.wcHighCap ? ", High" : ""}${this.wcMaxKbps ? `, ≤${this.wcMaxKbps}k` : ""})`,
        );
        return true;
      }
      // Native was preferred but unavailable. Log the bridge's reason so it's
      // visible even if the fallback toast was dismissed — `wcSupported` will
      // then be set by the WebCodecs probe below (or DIRECT is off entirely).
      if (p.detail) console.warn(`[remote] native MediaCodec unavailable: ${p.detail}`);
    }
    try {
      if (typeof VideoDecoder === "undefined") return false;
      for (const hw of ["prefer-hardware", "no-preference"] as const) {
        for (const codec of WC_CODECS) {
          try {
            const r = await VideoDecoder.isConfigSupported({
              codec,
              optimizeForLatency: true,
              hardwareAcceleration: hw,
            });
            if (r.supported) {
              try {
                const hi = await VideoDecoder.isConfigSupported({
                  codec: H264_HIGH_CODEC,
                  optimizeForLatency: true,
                  hardwareAcceleration: hw,
                });
                this.wcHighCap = hi.supported === true;
              } catch {
                this.wcHighCap = false;
              }
              // R8: HEVC only in hardware — a software HEVC decode would cost more
              // than the bits it saves.
              try {
                const hv = await VideoDecoder.isConfigSupported({
                  codec: HEVC_MAIN_CODEC,
                  optimizeForLatency: true,
                  hardwareAcceleration: "prefer-hardware",
                });
                this.wcHevcCap = hv.supported === true;
              } catch {
                this.wcHevcCap = false;
              }
              return true;
            }
          } catch {
            /* try next */
          }
        }
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * Drop back to the WebRTC track. `hard` means "don't come back on your own"
   * (the user switched Direct off, or VR needs the video element) — everything
   * else is a SOFT failure that re-arms on a backoff, because a transient stall
   * used to cost the whole session its latency budget until an app restart.
   */
  private wcFallback(reason: string, hard = false) {
    this.views.useRtc();
    if (!this.wcActive && !this.wcRequestedAt) return;
    // A decoder that fails on a High stream gets Baseline on the retry (R3).
    if (this.wcIsHigh() && /decoder|configure|native init/.test(reason)) this.wcDropHigh(reason);
    const wasActive = this.wcActive;
    this.wcBuildGeneration++;
    this.wcActive = false;
    this.stopLinkReports();
    this.wcRequestedAt = 0;
    this.wcAwaitKey = true;
    this.wcFlushPaceQueue(false);
    this.wcMeta.clear();
    this.wcAssembler.reset();
    this.wcOrderReset();
    this.wcStopNativePoll();
    if (this.wcNative) {
      void teardownNativeDecoder(true);
      this.nativeTransitionPending=true;
      this.wcNative = false;
    }
    try {
      this.wcDecoder?.close();
    } catch {
      /* ignore */
    }
    this.wcDecoder = null;
    if (hard) {
      this.wcRetryAt = Number.MAX_SAFE_INTEGER;
      console.warn("[remote] DIRECT off — using the WebRTC track:", reason);
    } else {
      this.wcRetryAt = Date.now() + this.wcRetryBackoff;
      console.warn(
        `[remote] DIRECT off — using the WebRTC track: ${reason} (retrying in ${Math.round(this.wcRetryBackoff / 1000)}s)`,
      );
      this.wcRetryBackoff = Math.min(this.wcRetryBackoff * 2, WC_RETRY_MAX_MS);
    }
    this.sendControl({ type: "vmode", mode: "rtc" });
    if (wasActive) this.emitEvent({ event: "wc", active: false, native: false });
  }

  /** Build (or rebuild) the VideoDecoder / native MediaCodec for the host codec. */
  private wcBuildDecoder(): boolean {
    const generation = ++this.wcBuildGeneration;
    this.wcMeta.clear();this.nativeFrameViews.clear();
    this.wcFlushPaceQueue(false);
    // Safety net for hosts that ship NVENC frames without a prior codec JSON
    // (pre-announce bug): Constrained Baseline matches what NVENC emits; the
    // in-band SPS is what the decoder actually keys off of once configured.
    if (!this.wcCodec) this.wcCodec = WC_CODECS[0];
    if (!this.wcCodec) return false;

    // Android APK: MediaCodec → Surface (Moonlight/Chiaki). Init is async; the
    // feed path buffers on awaitKey until __GT_DECODER__ is ready.
    //
    // `nativeFeedReady()` is a HARD precondition, not a wait-for-it: the JS
    // interface is installed at page-load time (MainActivity.onWebViewCreate),
    // so if it isn't here now it never will be this session — and choosing the
    // native path without it means feeding MediaCodec nothing while the guest
    // re-requests keyframes forever (blank screen, "Frames 0 / Keyframes N").
    // Prefer a decoder that can actually receive frames.
    if (nativeDecoderPossible() && this.preferNativeDecode && !nativeFeedReady()) {
      console.warn("[remote] __GT_DECODER__ missing — native decode impossible, using WebCodecs");
      this.emitEvent({
        event: "decoder",
        state: "fallback",
        reason: "Phone decode bridge unavailable — using WebCodecs",
        detail:
          "window.__GT_DECODER__ is not installed. The JavascriptInterface must be bound before the page loads " +
          "(MainActivity.onWebViewCreate → WcDecoderBridge.installJsInterface). This APK predates that fix, or the " +
          "WebView was rebuilt after onCreate.",
      });
      return this.wcBuildWebCodecsDecoder();
    }
    if (nativeDecoderPossible() && this.preferNativeDecode) {
      const w = this.wcCodedW > 0 ? this.wcCodedW : 1920;
      const h = this.wcCodedH > 0 ? this.wcCodedH : 1080;
      // Switching INTO native: drop any WebCodecs decoder so two decoders never
      // race for the same stream (mid-stream Tune flip).
      try {
        this.wcDecoder?.close();
      } catch {
        /* already closed */
      }
      this.wcDecoder = null;
      this.wcNative = true;
      this.wcNativeReady = false;
      this.wcAwaitKey = true;
      this.wcNativeFrames = 0;
      this.wcNativePollAt = 0;
      this.wcNativeFps = 0;
      this.nativeRecovery.resetProgress();
      this.wcStartNativePoll();
      void (async () => {
        const p = await probeNativeDecoder();
        if (generation !== this.wcBuildGeneration || this.closed) return;
        if (!p.available) {
          this.wcStopNativePoll();
          // Surface the bridge's own reason so "MediaCodec unavailable" stops
          // being a mystery — `detail` carries the FULL diagnostic (which decoder
          // was considered, the Java throwable + stack if the probe threw). The
          // toast shows it scrollable with a copy-to-clipboard button.
          void this.emitDecoderFallback("MediaCodec unavailable — using WebCodecs", p.detail || "");
          if (!this.wcBuildWebCodecsDecoder()) this.wcFallback("no native or WebCodecs decoder");
          return;
        }
        const hevc = this.wcIsHevc();
        const initErr = await initNativeDecoder(w, h, hevc ? "hevc" : "avc", this.preferVideoLayer);
        if (generation !== this.wcBuildGeneration || this.closed) return;
        if (initErr) {
          console.warn("[remote] native MediaCodec init failed — WebCodecs fallback:", initErr);
          this.wcStopNativePoll();
          // Lead with the real init error (Rust now attaches the Java throwable
          // + stack); the probe detail is secondary context.
          const detail = p.detail ? `${initErr}\nprobe: ${p.detail}` : initErr;
          if (hevc) this.wcDropHevc("MediaCodec HEVC init failed");
          void this.emitDecoderFallback("MediaCodec failed to start — using WebCodecs", detail);
          if (!this.wcBuildWebCodecsDecoder()) this.wcFallback("native init failed");
          return;
        }
        // Do NOT resetNativeDecoder() here — init already starts the codec.
        // A follow-up reset stop+start'd a second session (journal: double
        // "MediaCodec started"), wiped the pre-Surface keyframe backlog, and
        // left the media-overlay Surface black until the next IDR / stall fallback.
        this.wcNativeReady = true;
        if (this.wcActive) this.emitEvent({ event: "wc", active: true, native: true });
        this.emitEvent({ event: "decoder", state: "native", name: p.name || "hw" });
        console.info(`[remote] DIRECT via native MediaCodec (${p.name || "hw"})`);
        this.wcRequestKeyframe();
      })();
      return true;
    }

    return this.wcBuildWebCodecsDecoder();
  }

  /** WebCodecs path — used on discovery web / Quest and as Android fallback. */
  private wcBuildWebCodecsDecoder(): boolean {
    this.wcBuildGeneration++;
    this.wcMeta.clear();
    this.wcFlushPaceQueue(false);
    // Leaving the native path: the MediaCodec SurfaceView sits ON TOP of the
    // WebView, so merely flipping `wcNative` left the Surface visible and
    // covering the canvas we're about to paint into — the picture stayed frozen
    // until a full reconnect ran wcReset(). Tear the codec down (teardown()
    // also hides the SurfaceView) and tell the UI, so a mid-stream Tune flip
    // switches decoders live.
    if (this.wcNative) {
      this.wcNative = false;
      this.nativeTransitionPending=true;
      this.wcNativeFrames = 0;
      this.nativeRecovery.resetProgress();
      this.wcStopNativePoll();
      void teardownNativeDecoder(true);
      if (this.wcActive) this.emitEvent({ event: "wc", active: true, native: false });
    }
    if (typeof VideoDecoder === "undefined") {
      this.wcFallback("no WebCodecs VideoDecoder");
      return false;
    }
    try {
      this.wcDecoder?.close();
    } catch {
      /* ignore */
    }
    this.wcDecodedOut = 0;
    const dec = new VideoDecoder({
      output: (frame) => {
        if (this.wcDecoder === dec) this.wcDecodedOut++;
        if (this.wcDecoder !== dec || this.closed || this.powerIdle) frame.close();
        else this.onWcFrameOut(frame);
      },
      error: (e) => {
        if (this.wcDecoder !== dec) return;
        console.warn("[remote] wc decoder error:", e);
        this.wcErrors++;
        const now = Date.now();
        this.wcErrorTimes.push(now);
        while (this.wcErrorTimes.length && now - this.wcErrorTimes[0] > 20000) this.wcErrorTimes.shift();
        if (this.wcDecoder === dec) this.wcDecoder = null;
        this.wcMeta.clear();
        this.wcFlushPaceQueue(false);
        try {
          dec.close();
        } catch {
          /* ignore */
        }
        this.wcAwaitKey = true;
        // A High stream this decoder never managed a single frame of: switch the
        // stream to Baseline now instead of burning the whole error budget.
        if (this.wcIsHigh() && this.wcDecodedOut === 0 && this.wcErrorTimes.length >= 2) {
          this.wcDropHigh("WebCodecs decoded nothing");
          this.wcRequestKeyframe();
          return;
        }
        if (this.wcIsHevc() && this.wcDecodedOut === 0 && this.wcErrorTimes.length >= 2) {
          this.wcDropHevc("WebCodecs decoded nothing");
          this.wcRequestKeyframe();
          return;
        }
        // >4 errors inside 20s = the decoder genuinely can't hold this stream —
        // fall back. Sparser errors are transients (artifact recovery after a
        // host backpressure skip): rebuild and resync from the next IDR instead.
        if (this.wcErrorTimes.length > 4) this.wcFallback("repeated decoder errors");
        else this.wcRequestKeyframe();
      },
    });
    const cfg: VideoDecoderConfig = {
      codec: this.wcCodec,
      optimizeForLatency: true,
      hardwareAcceleration: "prefer-hardware",
      ...(this.wcCodedW > 0 && this.wcCodedH > 0
        ? { codedWidth: this.wcCodedW, codedHeight: this.wcCodedH }
        : {}),
    };
    (cfg as VideoDecoderConfig & { avc?: { format: string } }).avc = { format: "annexb" };
    try {
      dec.configure(cfg);
    } catch {
      try {
        dec.configure({
          codec: this.wcCodec,
          optimizeForLatency: true,
          ...(this.wcCodedW > 0 && this.wcCodedH > 0
            ? { codedWidth: this.wcCodedW, codedHeight: this.wcCodedH }
            : {}),
        });
      } catch (e2) {
        console.warn("[remote] wc decoder configure failed:", e2);
        try {
          dec.close();
        } catch {
          /* ignore */
        }
        this.wcFallback("decoder configure failed");
        return false;
      }
    }
    this.wcDecoder = dec;
    this.wcNative = false;
    this.wcAwaitKey = true;
    return true;
  }

  private wcStartNativePoll() {
    if (this.wcNativePoll !== null) return;
    this.wcNativePoll = window.setInterval(() => {
      // Backgrounded there is no decode to report on, and this is a JNI hop 4×
      // a second. Skip rather than stop, so resuming needs no re-arm.
      if (this.powerIdle) return;
      void this.wcPollNativeStats();
    }, 250);
  }

  private wcStopNativePoll() {
    if (this.wcNativePoll !== null) {
      window.clearInterval(this.wcNativePoll);
      this.wcNativePoll = null;
    }
  }

  /** Keep the connection, capture identity, surface kind and geometry. Only the
   * codec/feed are replaced; old callbacks cannot acknowledge the new picture. */
  private async wcRecoverNative() {
    const generation = ++this.wcBuildGeneration;
    this.wcNativeReady = false;
    this.wcAwaitKey = true;
    this.nativeFrameViews.clear();
    this.wcNativeFrames = 0;
    this.wcNativePollAt = 0;
    this.wcNativeFps = 0;
    const error = await resetNativeDecoder();
    if (this.closed || generation !== this.wcBuildGeneration || !this.wcNative) return;
    this.nativeRecovery.resetProgress();
    if (error) {
      void this.emitDecoderFallback('Phone decoder recovery failed — using WebCodecs', error);
      this.wcBuildWebCodecsDecoder();
    } else {
      this.wcNativeReady = true;
    }
    this.wcRequestKeyframe();
  }

  /** One warning per interrupted picture stream, cleared by presentation. */
  private wcNativeErrorSince:number|null=null;
  private wcNativeErrorAnnounced=false;
  private wcNativePresentedStamp='';
  private decoderNoticeRevision=0;
  private decoderNoticePending=false;

  /** Configuration success alone cannot dismiss a warning: a fresh picture
   * must cross the existing presentation boundary first. */
  private decoderPresented(){
    this.wcNativeErrorSince=null;this.wcNativeErrorAnnounced=false;
    if(!this.decoderNoticePending)return;
    this.decoderNoticePending=false;this.decoderNoticeRevision++;
    this.emitEvent({event:'decoder',state:'recovered'});
  }

  /**
   * Native-decode fallback toast with the FULL Java-side diagnostics attached:
   * device identity, decoder inventory, the view hierarchy above the hole
   * punch, and the bridge's lifecycle journal. The toast's copy-to-clipboard is
   * the only debugging channel we have into a stranger's phone, so every
   * fallback pays the (one-off, off-hot-path) cost of the dump.
   */
  private async emitDecoderFallback(reason: string, detail: string) {
    const revision=++this.decoderNoticeRevision;this.decoderNoticePending=true;
    const diag = await dumpNativeDecoderDiag();
    if(this.closed||revision!==this.decoderNoticeRevision||!this.decoderNoticePending)return;
    this.emitEvent({
      event: "decoder",
      state: "fallback",
      reason,
      detail: diag ? `${detail}\n\n${diag}` : detail,
    });
  }

  /** Pull decode-ms / frame count from Kotlin (Surface path has no VideoFrame). */
  private async wcPollNativeStats() {
    if (!this.wcNative || !this.wcActive || this.wcNativePollBusy) return;
    const generation = this.wcBuildGeneration;
    this.wcNativePollBusy = true;
    let st;
    try { st = await getNativeDecoderStats(); }
    finally { this.wcNativePollBusy = false; }
    if (!st || generation !== this.wcBuildGeneration || !this.wcNative) return;
    let presentedStamp='';
    if(this.views.enabled&&st.rendered?.version===2){
      const proof=st.rendered,submitted=this.nativeFrameViews.get(proof.ptsUs),bounds=nativeBoundsSequence();
      if(submitted&&submitted.build===generation&&submitted.feed===proof.feedSession&&proof.feedSession===nativeFeedGeneration()&&this.views.accepts(submitted.identity))this.emitEvent({event:'native-view-frame',identity:submitted.identity});
      if(submitted&&submitted.build===generation&&submitted.feed===proof.feedSession&&proof.feedSession===nativeFeedGeneration()
        &&proof.codecGeneration>=0&&proof.frames>0&&bounds>0&&proof.boundsSequence===bounds&&nativeBoundsViewEpoch()===submitted.identity.view.epoch&&this.views.accepts(submitted.identity)){
        revealNativeFrame(proof);
        const visible=this.nativeFrameViews.get(proof.visiblePtsUs??0);
        if(visible&&visible.build===generation&&visible.feed===proof.feedSession&&proof.visibleBoundsSequence===bounds&&this.views.accepts(visible.identity)){
          presentedStamp=`${proof.feedSession}:${proof.codecGeneration}:${proof.visiblePtsUs}:${bounds}`;
          this.emitEvent({event:'native-view-visible',identity:visible.identity});
          for(const pts of this.nativeFrameViews.keys())if(pts<=(proof.visiblePtsUs??0))this.nativeFrameViews.delete(pts);
        }
      }
    }else if(!this.views.enabled&&st.rendered?.version===2){
      const proof=st.rendered,bounds=nativeBoundsSequence();
      // A new APK connected to an old host still reveals resized native video.
      // No epoch acknowledgment is inferred on that compatibility path.
      if(proof.feedSession===nativeFeedGeneration()&&proof.codecGeneration>=0&&proof.frames>0&&bounds>0&&proof.boundsSequence===bounds)revealNativeFrame(proof);
      if(proof.feedSession===nativeFeedGeneration()&&proof.codecGeneration>=0&&(proof.visiblePtsUs??0)>0&&bounds>0&&proof.visibleBoundsSequence===bounds)presentedStamp=`${proof.feedSession}:${proof.codecGeneration}:${proof.visiblePtsUs}:${bounds}`;
    }
    if(!st.rendered&&st.active&&!st.error&&st.frames>0&&st.frames!==this.wcNativeFrames)presentedStamp=`legacy:${st.frames}`;
    if(st.active&&presentedStamp&&presentedStamp!==this.wcNativePresentedStamp){this.wcNativePresentedStamp=presentedStamp;this.decoderPresented();}
    this.wcNativeQueue = st.queue;
    if (st.awaitKey) this.wcRequestKeyframe();
    // A releaseOutputBuffer counter is not proof that the TextureView rendered.
    // Prefer the existing real-presentation proof, with old-APK compatibility.
    const proof=st.rendered;
    const recovery = this.wcNativeReady && !this.powerIdle ? this.nativeRecovery.observe({
      now: performance.now(), fed: this.wcFrames,
      output: proof?.version===2 ? `${proof.feedSession}:${proof.codecGeneration}:${proof.frames}` : `${st.frames}`,
      receiving: Date.now()-this.wcLastFrameAt < 1500, csdQueued: st.csdQueued===true,
    }) : null;
    if (recovery?.action === 'keyframe') this.wcRequestKeyframe();
    if (recovery?.action === 'restart' || recovery?.action === 'fallback') {
        // An HEVC stream that stalls MediaCodec (seen on the moto g57's
        // c2.qti.hevc.decoder.low_latency: 1 frame out, inputs never returned) is a
        // codec problem, not a decoder-path one: withdraw HEVC so the PC goes back to
        // H.264 and the re-announce rebuilds this same native decoder.
        if (this.wcIsHevc() && !this.wcHevcFailed) {
          this.wcDropHevc("MediaCodec HEVC produced no frames");
          this.wcAwaitKey = true;
          this.wcRequestKeyframe();
          return;
        }
        if (recovery.action === 'restart') {
          hitchNote('native-recovery', 'MediaCodec picture stalled — restarting phone decoder', {
            fed: recovery.fedSinceProgress, stalledMs: recovery.stalledMs, output: st.frames,
          });
          void this.wcRecoverNative();
          return;
        }
        console.warn("[remote] native decoder stopped producing frames — falling back to WebCodecs");
        hitchNote("native-stall", "MediaCodec stopped producing frames — falling back to WebCodecs", {
          fed: recovery.fedSinceProgress,
          csdQueued: st.csdQueued ? 1 : 0,
          awaitKey: st.awaitKey ? 1 : 0,
        });
        void this.emitDecoderFallback(
          "Phone decoder produced no picture — using WebCodecs",
          `MediaCodec accepted ${recovery.fedSinceProgress} bridge frame(s) without picture progress for ${Math.round(recovery.stalledMs / 1000)}s after two recovery attempts.` +
            `\nSession bridge frames=${this.wcFrames}; codec output=${st.frames}; rendered=${proof?.frames ?? "unavailable"}.` +
            (st.error ? `\ncodec error: ${st.error}` : "") +
            `\ncodec active=${st.active} surfaceReady=${st.surfaceReady ?? "?"} ` +
            `csdQueued=${st.csdQueued ?? "?"} awaitKey=${st.awaitKey ?? "?"} ` +
            `size=${st.width}x${st.height} queue=${st.queue}` +
            (!st.active && !st.error && st.surfaceReady === false
              ? `\ncause: the SurfaceView never produced a Surface, so the codec was never configured.`
              : ""),
        );
        // MediaCodec produced nothing from a High stream: Baseline is what this
        // path was proven on, so switch the stream before blaming the decoder.
        if (this.wcIsHigh() && st.frames === 0) this.wcDropHigh("MediaCodec output nothing");
        this.wcBuildWebCodecsDecoder();
        this.wcRequestKeyframe();
        return;
    }
    if (st.decodeMs > 0) {
      this.wcDecMs = this.wcDecMs === 0 ? st.decodeMs : this.wcDecMs * 0.7 + st.decodeMs * 0.3;
    }
    const pollAt = performance.now();
    if (this.wcNativePollAt > 0) {
      // A 250ms poll normally covers 15 frames at 60fps. Capping its delta at
      // eight falsely reported a healthy native decoder as at most 32fps.
      this.wcNativeFps = Math.max(0, st.frames - this.wcNativeFrames) * 1000 /
        Math.max(1, pollAt - this.wcNativePollAt);
    }
    this.wcNativePollAt = pollAt;
    if (st.frames > this.wcNativeFrames) {
      this.wcNativeFrames = st.frames;
      // Approximate e2e = net+enc (at arrival) + native decode — jump-clamped.
      if (this.wcNetMs > 0 && this.wcDecMs > 0) {
        this.wcE2eMs = this.smoothLatency(this.wcE2eMs, this.wcNetMs + this.wcDecMs);
      }
    }
    this.wcNativeFrames = st.frames;
    // Only surface a decoder error when the codec is NOT producing frames. The
    // Java bridge's `lastError` is sticky across the progressive-configure
    // ladder: attempt 0 may log a configure failure that attempt 1 recovered
    // from. A sustained fault is announced once until fresh pictures resume.
    if (st.error && st.frames === 0) {
      this.wcNativeErrorSince??=performance.now();
      // Android can replace a faulted codec within one or two polls. Only
      // persistent failure needs a banner, and only real presentation clears it.
      if(!this.wcNativeErrorAnnounced&&performance.now()-this.wcNativeErrorSince>=750){
        this.wcNativeErrorAnnounced=true;this.decoderNoticePending=true;this.decoderNoticeRevision++;
        console.warn("[remote] native decoder:", st.error);
        this.emitEvent({ event: "decoder", state: "error", reason: "Phone decoder error", detail: st.error });
      }
    } else {
      this.wcNativeErrorSince=null;
    }
  }

  private wcRequestKeyframe() {
    const now = Date.now();
    if (now - this.wcKfReqAt < 1000) return;
    this.wcKfReqAt = now;
    this.sendControl({ type: "vkf" });
  }

  /** One message on the "video" channel: JSON config, frame header, or fragment. */
  private onWcMsg(data: unknown) {
    // Config (string JSON): sent on activation and every encoder reconfigure.
    if (typeof data === "string") {
      try {
        const cfg = JSON.parse(data) as { codec?: string; w?: number; h?: number;identity?:unknown };
        if (cfg && typeof cfg.codec === "string" && cfg.codec) {
          let epochChanged=false;
          if(this.views.enabled){const identity=this.views.observe(cfg.identity);if(!identity||cfg.w!==identity.view.width||cfg.h!==identity.view.height)return;epochChanged=!sameCapture(this.wcIdentity,identity);if(epochChanged){this.wcIdentity=identity;this.wcOrderReset();this.wcAssembler.reset();this.nativeFrameViews.clear();}}
          const w = typeof cfg.w === "number" && cfg.w > 0 ? Math.round(cfg.w) : this.wcCodedW;
          const h = typeof cfg.h === "number" && cfg.h > 0 ? Math.round(cfg.h) : this.wcCodedH;
          const sizeChanged = w !== this.wcCodedW || h !== this.wcCodedH;
          if (cfg.codec !== this.wcCodec || (!this.wcDecoder && !this.wcNative) || sizeChanged || epochChanged) {
            this.wcCodec = cfg.codec;
            this.wcCodedW = w;
            this.wcCodedH = h;
            this.wcBuildDecoder();
          }
        }
      } catch {
        /* malformed config */
      }
      return;
    }
    if (!(data instanceof ArrayBuffer)) return;
    const frame = this.wcAssembler.push(data, performance.now());
    if (frame) {
      // R7: only data-channel frames — their header's arrival is the queue in front
      // of the frame. Carrier frames arrive whole, after RTP's own recovery.
      if (frame.head.firstAt) {
        if (this.trendline.update(frame.head.tsMs, frame.head.firstAt) === "overuse") this.trendOveruse = true;
        this.trendFedAt = Date.now();
      }
      this.wcIngest(frame.head, frame.bytes);
    }
  }

  /** Every DIRECT frame, from either transport, goes through the orderer. */
  private wcIngest(head: VideoHeader, bytes: Uint8Array<ArrayBuffer>) {
    if(this.views.enabled&&(!this.wcIdentity||head.epoch!==this.wcIdentity.view.epoch||!this.views.accepts(this.wcIdentity)))return;
    this.wcRelease(this.wcOrder.push(head.seq, head.key, { head, bytes }, performance.now()));
  }

  private wcRelease(r: { out: { head: VideoHeader; bytes: Uint8Array<ArrayBuffer> }[]; lost: boolean }) {
    if (r.lost) {
      // Skipped a gap: everything until the next keyframe would decode as garbage.
      this.wcAwaitKey = true;
      this.wcRequestKeyframe();
      hitchNote("other", `DIRECT frame lost on ${this.wcTransport} — waiting for a keyframe`, {});
    }
    for (const f of r.out) this.wcFeedFrame(f.head, f.bytes);
    if (this.wcOrder.holding > 0 && this.wcOrderTimer === null) {
      this.wcOrderTimer = window.setTimeout(() => {
        this.wcOrderTimer = null;
        this.wcRelease(this.wcOrder.poll(performance.now()));
      }, 60);
    }
  }

  private wcOrderReset() {
    this.wcOrder.reset();
    if (this.wcOrderTimer !== null) {
      window.clearTimeout(this.wcOrderTimer);
      this.wcOrderTimer = null;
    }
  }

  /** This browser can receive DIRECT over the RTP carrier (receiver transforms run
   *  before the jitter buffer — verified on WebView 151). Immersive VR keeps RTC. */
  private carrierCapable(): boolean {
    return (
      typeof (globalThis as { RTCRtpScriptTransform?: unknown }).RTCRtpScriptTransform === "function" &&
      typeof Worker === "function" &&
      !isImmersiveActive()
    );
  }

  /** The host's carrier track: cut our access units out of each VP8 frame. */
  private attachCarrier(receiver: RTCRtpReceiver) {
    if (!this.carrierCapable()) return;
    const pc = this.pc;
    try {
      this.carrierWorker?.terminate();
      const w = new Worker(new URL("../lib/carrier.worker.ts", import.meta.url), { type: "module", name: "gt-carrier-recv" });
      w.onmessage = (ev: MessageEvent) => {
        if (this.closed || this.pc !== pc || this.carrierWorker !== w) return;
        const m = ev.data as { type?: string; recs?: { flags: number; seq: number; tsMs: number; data: ArrayBuffer }[] };
        if (m?.type !== "recs" || !m.recs) return;
        for (const r of m.recs) {
          if (r.flags & REC_CONFIG) {
            this.onWcMsg(new TextDecoder().decode(r.data));
            continue;
          }
          this.carrierFrames++;
          let bytes = new Uint8Array(r.data);let epoch:number|undefined;
          if(r.flags&REC_VIEW){if(bytes.length<=8)continue;epoch=new DataView(r.data).getFloat64(0,true);if(!Number.isSafeInteger(epoch)||epoch<1)continue;bytes=bytes.subarray(8);}
          this.wcIngest({ ...(epoch!==undefined?{epoch}:{}), key: (r.flags & REC_KEY) !== 0, seq: r.seq, tsMs: r.tsMs, len: bytes.byteLength }, bytes);
        }
      };
      const Transform = (globalThis as unknown as { RTCRtpScriptTransform: new (w: Worker, o: unknown) => unknown })
        .RTCRtpScriptTransform;
      (receiver as unknown as { transform: unknown }).transform = new Transform(w, { side: "recv" });
      this.carrierWorker = w;
      this.noteEvent("RTP carrier attached");
    } catch (e) {
      console.warn("[remote] RTP carrier receive unavailable:", e);
    }
  }

  /** A complete encoded frame arrived — account for it and hand it to the decoder. */
  private wcFeedFrame(head: VideoHeader, bytes: Uint8Array<ArrayBuffer>) {
    const now = Date.now();
    if (!this.wcActive) {
      this.wcActive = true;
      this.wcRequestedAt = 0;
      this.startLinkReports();
      this.emitEvent({ event: "wc", active: true, native: this.wcNative });
    }
    this.wcLastFrameAt = now;
    // Use the requested/adapted cadence, never a fixed 40 fps assumption.
    const perfNow = performance.now();
    // Backgrounded (NOT PiP — a PiP window counts as visible): skip decoding to
    // save battery; resync off a fresh keyframe when the app comes back. Gated on
    // the DEBOUNCED idle, not raw document.hidden: frames that land during a PiP
    // handoff must keep the reference chain alive, or the mini window (and the
    // full screen after it) freezes until the next IDR.
    if (this.powerIdle) {
      this.hitchLastFramePerf=0;
      this.wcAwaitKey = true;
      return;
    }
    hitchMaybeFrameGap(this.hitchLastFramePerf,perfNow,1000/this.expectedStreamFps);
    this.hitchLastFramePerf=perfNow;
    this.wcBytes += head.len;
    this.wcByteWin.push({ at: now, bytes: head.len });
    while (this.wcByteWin.length && now - this.wcByteWin[0].at > 2000) this.wcByteWin.shift();
    if (head.key) this.wcKeys++;
    // A delta frame without its reference chain is garbage — wait for a keyframe.
    if (this.wcAwaitKey && !head.key) {
      this.wcRequestKeyframe();
      return;
    }

    // ---- native MediaCodec path (APK) ----------------------------------------
    if (this.wcNative) {
      if (!this.wcNativeReady || !nativeFeedReady()) {
        // Bridge still attaching — hold for a keyframe once JS interface is up.
        if (head.key) this.wcAwaitKey = true;
        this.wcRequestKeyframe();
        return;
      }
      if (head.key) this.wcAwaitKey = false;
      const tsUs = nativePresentationTimestamp();
      // Net+enc at arrival; e2e ≈ net + native decode (updated again in the poll).
      const clk = this.bestClock();
      if (clk) {
        const capturedAtGuest = head.tsMs - clk.off;
        const net = monoNow() - capturedAtGuest;
        this.wcNetMs = this.smoothLatency(this.wcNetMs, net);
        this.noteOwd(net);
        if (this.wcDecMs > 0) {
          const sample = this.wcNetMs + this.wcDecMs;
          hitchMaybeE2eJump(this.hitchLastE2e || this.wcE2eMs, sample);
          this.hitchLastE2e = sample;
          this.wcE2eMs = this.smoothLatency(this.wcE2eMs, sample);
        }
      }
      if (!feedNativeDecoder(tsUs, head.key, bytes)) {
        this.wcAwaitKey = true;
        this.wcRequestKeyframe();
        return;
      }
      if(this.wcIdentity){this.nativeFrameViews.set(tsUs,{identity:this.wcIdentity,build:this.wcBuildGeneration,feed:nativeFeedGeneration()});while(this.nativeFrameViews.size>64)this.nativeFrameViews.delete(this.nativeFrameViews.keys().next().value!);}
      this.wcFrames++;
      return;
    }

    // ---- WebCodecs path (web / Quest / Android fallback) ---------------------
    if (!this.wcDecoder && !this.wcBuildDecoder()) return;
    if (this.wcNative) {
      // Build flipped us onto native mid-frame — retry via native branch next key.
      this.wcAwaitKey = true;
      this.wcRequestKeyframe();
      return;
    }
    const oldest = this.wcMeta.values().next().value;
    if (decodeOverloaded(this.wcDecoder!.decodeQueueSize, this.wcMeta.size,
      oldest ? perfNow - oldest.submittedAt : 0)) {
      // Dropping one P-frame then submitting its dependants corrupts H.264.
      // Abandon the old decoder/outputs and restart only from an IDR. A keyframe
      // already in hand can recover immediately without another network roundtrip.
      if (!this.wcBuildWebCodecsDecoder()) return;
      if (!head.key) {
        this.wcRequestKeyframe();
        return;
      }
    }
    if (head.key) this.wcAwaitKey = false;
    const tsUs = Math.round(head.tsMs * 1000);
    this.wcMeta.set(tsUs, { arrivedAt: monoNow(), submittedAt: perfNow, tsMs: head.tsMs, bytes: head.len,identity:this.wcIdentity });
    try {
      // These bytes belong exclusively to this AU. Chrome 120+ can adopt their
      // buffer; older WebCodecs implementations ignore the optional dictionary
      // member and keep the ordinary copy. No pixel readback/conversion needed.
      const chunk: EncodedVideoChunkInit & { transfer: ArrayBuffer[] } = {
        type: head.key ? "key" : "delta", timestamp: tsUs, data: bytes, transfer: [bytes.buffer],
      };
      this.wcDecoder!.decode(new EncodedVideoChunk(chunk));
      this.wcFrames++;
    } catch (e) {
      console.warn("[remote] wc decode submit failed:", e);
      this.wcMeta.delete(tsUs);
      this.wcAwaitKey = true;
      this.wcRequestKeyframe();
    }
  }

  /** Decoded frame out: update latency stats and deliver to the render sink. */
  private onWcFrameOut(frame: VideoFrame) {
    // Monotonic: compared with clock-synced capture times and pacing deadlines.
    const now = monoNow();
    const meta = this.wcMeta.get(frame.timestamp);
    if(this.views.enabled&&(!meta?.identity||!this.views.accepts(meta.identity))){this.wcMeta.delete(frame.timestamp);frame.close();return;}
    if(meta?.identity)this.decodedViews.set(frame,meta.identity);
    let capturedAtGuest = 0;
    if (meta) {
      this.wcMeta.delete(frame.timestamp);
      const dec = performance.now() - meta.submittedAt;
      this.wcDecMs = this.wcDecMs === 0 ? dec : this.wcDecMs * 0.85 + dec * 0.15;
      const clk = this.bestClock();
      if (clk) {
        // Host perf clock ≈ guest Date clock + off  ⇒  host ts in guest time.
        capturedAtGuest = meta.tsMs - clk.off;
        const e2e = now - capturedAtGuest;
        const net = meta.arrivedAt - capturedAtGuest;
        // Measured BEFORE pacing on purpose: these feed the playout target below,
        // and folding our own added delay back in would ratchet it upward.
        // Jump-clamped EWMA — raw 0.85 blend made NVENC E2E bounce every skip.
        const prevE2e = this.wcE2eMs;
        this.wcE2eMs = this.smoothLatency(this.wcE2eMs, e2e);
        this.wcNetMs = this.smoothLatency(this.wcNetMs, net);
        this.noteOwd(net);
        hitchMaybeE2eJump(prevE2e || this.hitchLastE2e, e2e);
        this.hitchLastE2e = e2e;
      }
    }
    const perfNow = performance.now();
    this.wcTimes.push(perfNow);
    while (this.wcTimes.length && perfNow - this.wcTimes[0] > 1000) this.wcTimes.shift();
    // A codec may emit multiple pictures in one output task after a burst.
    // A microtask paints only the newest, without waiting an extra rAF/vsync.
    if (this.wcPaceMs <= 0 || !capturedAtGuest) {
      this.wcDeliverSoon(frame);
      return;
    }
    // Smoothness: rebuild the HOST's capture cadence on the guest. Every frame is
    // shown at capture-time + a constant budget, so an irregular arrival pattern
    // (bursty JPEG→canvas→encode) stops translating into an irregular display.
    // Only a CONSTANT offset can do this — pacing off arrival time just re-prints
    // the jitter one step later.
    const showAt = capturedAtGuest + this.wcE2eMs + this.wcPaceMs;
    const wait = showAt - now;
    if (wait <= 1 || wait > WC_PACE_MAX_WAIT_MS) {
      // Already late, or the estimate drifted absurdly far — show it now.
      this.wcFlushPaceQueue(false);
      this.wcDeliver(frame);
      return;
    }
    this.wcPlayQ.push({ frame, showAt });
    if (this.wcPlayQ.length > WC_PACE_MAX_QUEUE) {
      // Backlog means the budget is too small for this link; draining beats
      // accumulating delay we can never pay back.
      this.wcFlushPaceQueue();
      return;
    }
    this.wcPlayDrain();
  }

  /** Hand a frame to the render sink (sink owns it and must close() it). */
  private wcDeliverSoon(frame: VideoFrame) {
    this.wcImmediateFrame?.close();
    this.wcImmediateFrame = frame;
    if (this.wcImmediateScheduled) return;
    this.wcImmediateScheduled = true;
    queueMicrotask(() => {
      this.wcImmediateScheduled = false;
      const latest = this.wcImmediateFrame;
      this.wcImmediateFrame = null;
      if (latest) this.wcDeliver(latest);
    });
  }

  /** Hand a frame to the render sink (sink owns it and must close() it). */
  private wcDeliver(frame: VideoFrame) {
    if (this.wcFrameCb) {
      try {
        const identity=this.decodedViews.get(frame)??null;
        if(this.views.enabled&&(!identity||!this.views.accepts(identity))){frame.close();return;}
        const painted=identity?this.wcFrameCb(frame,identity):this.wcFrameCb(frame);
        if(painted){if(identity)this.presentedDirectView(identity);else{this.finishNativeTransition();this.decoderPresented();}}
        return;
      } catch {
        /* fall through to close */
      }
    }
    frame.close();
  }

  /** Release paced frames whose playout time has come, in capture order. */
  private wcPlayDrain = () => {
    if (this.wcPlayTimer !== null) {
      window.clearTimeout(this.wcPlayTimer);
      this.wcPlayTimer = null;
    }
    const now = monoNow();
    let newest: VideoFrame | null = null;
    while (this.wcPlayQ.length && this.wcPlayQ[0].showAt <= now) {
      newest?.close();
      newest = this.wcPlayQ.shift()!.frame;
    }
    if (newest) this.wcDeliver(newest);
    if (this.wcPlayQ.length) {
      this.wcPlayTimer = window.setTimeout(this.wcPlayDrain, Math.max(1, this.wcPlayQ[0].showAt - monoNow()));
    }
  };

  /** Only the latest decoded picture can be displayed now. Retire the rest
   * without wasting GPU draws; teardown must not paint stale pictures at all. */
  private wcFlushPaceQueue(present = true) {
    if (!present) {
      this.wcImmediateFrame?.close();
      this.wcImmediateFrame = null;
    }
    if (this.wcPlayTimer !== null) {
      window.clearTimeout(this.wcPlayTimer);
      this.wcPlayTimer = null;
    }
    const newest = present ? this.wcPlayQ.pop()?.frame : undefined;
    for (const item of this.wcPlayQ) item.frame.close();
    this.wcPlayQ.length = 0;
    if (newest) this.wcDeliver(newest);
  }

  /** Best (lowest-RTT) clock-offset sample from the recent heartbeat window. */
  private bestClock(): { off: number; rtt: number } | null {
    if (this.clockSamples.length === 0) return null;
    let best = this.clockSamples[0];
    for (const s of this.clockSamples) if (s.rtt < best.rtt) best = s;
    return best;
  }

  /**
   * Smooth a latency EWMA so NVENC/DIRECT HUD (and Feel pacing) don't jump when
   * a single clock sample or skipped frame spikes. Rise is clamped (±18 ms) so
   * a blip doesn't spike the Feel playout target; fall is allowed much faster
   * (up to 200 ms/sample) so draining a standing send-buffer backlog is
   * reflected in the HUD within a second instead of hanging at ~1.4 s for minutes.
   */
  private smoothLatency(prev: number, sample: number): number {
    if (!(sample > -50 && sample < 5000)) return prev;
    if (prev === 0) return sample;
    const delta = sample - prev;
    const clamped = prev + (delta < 0 ? Math.max(-200, delta) : Math.min(18, delta));
    return prev * 0.85 + clamped * 0.15;
  }

  /**
   * Register the render sink for direct-video frames (Control's canvas). The
   * sink takes ownership of each VideoFrame and must close() it after drawing.
   */
  onWcFrame(cb: ((f: VideoFrame,identity?:CaptureIdentity|null) => boolean|void) | null): () => void {
    this.wcFrameCb = cb;
    return () => {
      if (this.wcFrameCb === cb) this.wcFrameCb = null;
    };
  }

  /**
   * Record one one-way-delay sample and keep the rolling minimum fresh.
   *
   * The MINIMUM is the whole point: host and guest clocks are only
   * approximately aligned (heartbeat midpoint), so the absolute value carries
   * an unknown constant offset — but that offset cancels in `owd - min(owd)`,
   * which is exactly the queue the stream is building. A 10s window keeps the
   * baseline honest when the route genuinely changes (Wi-Fi → cellular) while
   * still being long enough that a busy stretch cannot re-baseline its own
   * queue as "normal".
   */
  private noteOwd(ms: number) {
    if (!Number.isFinite(ms)) return;
    const now = Date.now();
    this.owdWin.push({ at: now, ms });
    while (this.owdWin.length && now - this.owdWin[0].at > 10_000) this.owdWin.shift();
    let min = Infinity;
    for (const s of this.owdWin) if (s.ms < min) min = s.ms;
    this.owdMin = min === Infinity ? 0 : min;
  }

  /** Start/stop the 4Hz link report the host's ABR v2 controller consumes. */
  private startLinkReports() {
    if (this.vstatTimer !== null) return;
    this.vstatTimer = window.setInterval(() => {
      if (this.closed || !this.wcActive || this.authState !== "ok") return;
      // Backgrounded: the host has stopped encoding for us, so a report of "0
      // kbps received" describes nothing and would only confuse its controller.
      if (this.powerIdle) return;
      const now = Date.now();
      let winBytes = 0;
      for (const b of this.wcByteWin) if (now - b.at <= 1000) winBytes += b.bytes;
      const perfNow = performance.now();
      while (this.wcTimes.length && perfNow - this.wcTimes[0] > 1000) this.wcTimes.shift();
      // R6: raw path loss from the STUDIO audio sequences + the base RTT, so the
      // host can cap video at what reliable SCTP can actually carry. −1 = no signal.
      const loss = this.audioStudio ? this.a2Loss.loss(now) : null;
      const clk = this.bestClock();
      // R7: delay-gradient state, only while data-channel frames are feeding it.
      const grad =
        now - this.trendFedAt < 1000
          ? {
              bw: this.trendOveruse ? "overuse" : this.trendline.state,
              trend: Math.round(this.trendline.modifiedTrend * 10) / 10,
              thr: Math.round(this.trendline.threshold * 10) / 10,
            }
          : {};
      this.trendOveruse = false;
      this.sendControl({
        type: "vstat",
        recvKbps: Math.round((winBytes * 8) / 1000),
        owdMs: Math.round(this.wcNetMs),
        owdMinMs: Math.round(this.owdMin),
        fps: this.wcNative ? this.wcNativeFps : this.wcTimes.length,
        queue: this.wcNative ? this.wcNativeQueue : this.wcMeta.size,
        loss: loss ? Math.round(loss.p * 1e5) / 1e5 : -1,
        lossN: loss ? loss.lost : 0,
        rttMs: clk ? Math.round(clk.rtt) : 0,
        ...grad,
      });
    }, 250);
  }

  private stopLinkReports() {
    if (this.vstatTimer !== null) {
      window.clearInterval(this.vstatTimer);
      this.vstatTimer = null;
    }
    this.owdWin = [];
    this.owdMin = 0;
    this.trendline.reset();
    this.trendOveruse = false;
  }

  /** Live wc-path telemetry for the HUD (null when the path isn't active). */
  wcInfo(): WcStats | null {
    if (!this.wcActive) return null;
    const now = Date.now();
    // Self-trim the fps window so a stalled flow reads 0, not the last value.
    const perfNow = performance.now();
    while (this.wcTimes.length && perfNow - this.wcTimes[0] > 1000) this.wcTimes.shift();
    let winBytes = 0;
    let winFrames = 0;
    for (const b of this.wcByteWin) {
      if (now - b.at <= 1000) {
        winBytes += b.bytes;
        winFrames++;
      }
    }
    const clk = this.bestClock();
    return {
      active: true,
      fps: this.wcNative ? (performance.now() - this.wcNativePollAt < 1500 ? Math.round(this.wcNativeFps) : 0) : this.wcTimes.length,
      kbps: Math.round((winBytes * 8) / 1000),
      frames: this.wcFrames,
      keyFrames: this.wcKeys,
      bytes: this.wcBytes,
      avgFrameKB: winFrames > 0 ? Math.round(winBytes / winFrames / 102.4) / 10 : 0,
      decodeMs: Math.round(this.wcDecMs * 10) / 10,
      e2eMs: Math.round(this.wcE2eMs),
      netMs: Math.round(this.wcNetMs),
      queue: this.wcNative ? this.wcNativeQueue : this.wcMeta.size,
      codec: this.wcCodec,
      clockRttMs: clk ? Math.round(clk.rtt) : 0,
      native: this.wcNative,
      artifacts: this.wcHostArtifacts >= 0 ? this.wcHostArtifacts : undefined,
      recovered: this.wcHostRecovered >= 0 ? this.wcHostRecovered : undefined,
      recovering: this.wcHostRecovering,
      guestErrors: this.wcErrors,
      transport: this.wcTransport,
      carrierFrames: this.carrierFrames,
    };
  }

  /** Apply the current jitter-buffer target to the inbound video receiver. */
  private applyJitter() {
    const rx = (this.views.receiver??this.videoReceiver) as unknown as {
      jitterBufferTarget?: number;
      playoutDelayHint?: number;
      jitterBufferDelayHint?: number;
    } | null;
    if (!rx) return;
    // Chromium treats jitterBufferTarget as a MINIMUM (w3c/webrtc-extensions#199),
    // not a cap. Re-asserting it (plus the legacy hints) keeps the UA from
    // drifting upward after underruns when A/V sync is disabled. Never force 0.
    try {
      rx.jitterBufferTarget = this.jitterTarget;
    } catch {
      /* unsupported */
    }
    try {
      rx.playoutDelayHint = this.jitterTarget / 1000;
    } catch {
      /* unsupported */
    }
    try {
      rx.jitterBufferDelayHint = this.jitterTarget / 1000;
    } catch {
      /* unsupported */
    }
  }

  /**
   * Steer NetEQ's target playout delay for the RTC audio track (Tune: "RTC aud
   * delay"). This is the ~150–250ms that made RTC sound lag behind the picture
   * once NVENC made video near-instant — but it is a MINIMUM, not a cap, and
   * NetEQ still pads above it on a jittery link. Asking too low buys the delay
   * back in concealment artifacts, which is why 0 (the browser's own adaptive
   * behaviour, i.e. what shipped) stays the default.
   *
   * DIRECT audio bypasses this receiver entirely, so the knob is a no-op there.
   */
  private applyAudioJitter() {
    const rx = this.audioReceiver as unknown as {
      jitterBufferTarget?: number | null;
      playoutDelayHint?: number;
    } | null;
    if (!rx) return;
    try {
      // null hands control back to the UA — a plain 0 would instead be read as
      // "target zero delay", which is not the same thing as "your call".
      rx.jitterBufferTarget = this.audioJbMs > 0 ? this.audioJbMs : null;
    } catch {
      /* unsupported (Safari / older Chromium) */
    }
    if (this.audioJbMs > 0) {
      try {
        rx.playoutDelayHint = this.audioJbMs / 1000;
      } catch {
        /* unsupported */
      }
    }
  }

  /** Re-assert the lean JB hint every 250ms so Chromium doesn't ratchet upward. */
  private jitterHoldTimer: number | null = null;
  private startJitterHold() {
    this.stopJitterHold();
    this.jitterHoldTimer = window.setInterval(() => {
      // On DIRECT the RTC track carries nothing, so re-asserting its jitter-buffer
      // hint 4×/s was pure overhead (each write posts to the WebRTC worker thread).
      // Falling back to RTC re-applies it on the very next tick.
      if (this.closed || !(this.views.receiver??this.videoReceiver) || this.wcActive) return;
      this.applyJitter();
    }, 250);
  }
  private stopJitterHold() {
    if (this.jitterHoldTimer != null) {
      window.clearInterval(this.jitterHoldTimer);
      this.jitterHoldTimer = null;
    }
  }

  /**
   * Force a clean teardown + rebuild NOW (bypasses the `connecting` guard and the
   * reconnect backoff). Used by the hard-reset backstop and the stage-stall
   * deadlines — the recoveries that fire when the normal event-driven paths
   * (ICE failed, heartbeat death) never trigger.
   */
  private forceRebuild(reason: string) {
    this.lastHealthyAt = Date.now();
    this.connecting = false;
    this.backoff = BACKOFF_MIN;
    this.clearReconnect();
    this.noteEvent(`rebuild: ${reason}`);
    console.warn("[remote] forcing session rebuild:", reason);
    // Cold-start / auth / negotiation wedges: extreme experimental Tune values
    // (JB / bitrate / etc.) CAN break the handshake — but a single stall is far
    // more often just the network hiccuping, and this used to nuke the user's
    // saved quality/audio settings on every flaky-Wi-Fi rebuild ("the app never
    // remembers my tuning"). Only fall back to defaults after several
    // consecutive failed rebuilds; a successful auth clears the strike counter.
    if (
      reason.includes("stalled") ||
      reason.includes("unanswered") ||
      reason.includes("no transport") ||
      reason.includes("authorization")
    ) {
      this.rebuildStrikes++;
      if (this.rebuildStrikes >= 3) {
        try {
          this.resetStreamDefaults();
          this.noteEvent("tune reset → defaults (3 failed rebuilds)");
        } catch {
          /* ignore */
        }
      }
    }
    this.setProgress("reconnecting", "Connection stalled — rebuilding…");
    this.emit("disconnected");
    this.openSignaling(false).catch(() => this.scheduleReconnect());
  }

  /**
   * Health watchdog: auto-recovers from wedged links the soft reconnect can't (the
   * Wi‑Fi-switch case), and adapts the receiver jitter buffer to the decoder so
   * fewer frames are dropped.
   */
  private startWatchdog() {
    this.stopWatchdog();
    this.lastHealthyAt = Date.now();
    this.watchdogTimer = window.setInterval(async () => {
      if (this.closed || this.denied) return;
      const transportUp = this.pc?.connectionState === "connected";
      const connected = transportUp && this.authed;
      // Transport being up counts as healthy for the hard-reset timer even while
      // we're still "pending" (awaiting the host's approval) — otherwise the link
      // would tear down and rebuild every HARD_RESET_MS while the user is reading
      // the approval prompt on the PC, and each rebuild races the approval (which
      // was surfacing as a spurious "access refused"). The decode-stall check below
      // still requires full authorization.
      if (transportUp) this.lastHealthyAt = Date.now();
      // Backgrounded: timers throttle and getStats is meaningless — skip checks.
      if (document.hidden && !(window as Window & { __GT_PIP_ACTIVE__?: boolean }).__GT_PIP_ACTIVE__) return;
      // Hard reset — the ultimate backstop: if the transport hasn't been "connected"
      // for the reset window, force a clean rebuild. Bypasses the `connecting` guard
      // so a PC wedged in "disconnected"/"connecting" (never firing "failed")
      // recovers. Cold starts (never connected yet) get a much shorter fuse: there's
      // nothing established to protect, and the old 60s wait read as "app is broken,
      // restart it".
      const resetAfter = this.connectedOnce ? HARD_RESET_MS : HARD_RESET_FIRST_MS;
      if (Date.now() - this.lastHealthyAt > resetAfter) {
        this.forceRebuild("no transport for too long");
        return;
      }
      // Peer negotiation stall: an offer was applied but the pc never reaches
      // "connected" OR "failed" (ICE limbo after glare with a zombie session from
      // a killed app — the classic cold-start "Peer connection takes forever").
      // Event-driven recovery never fires for this state, so deadline it.
      if (!transportUp && this.progressPhase === "negotiating" && Date.now() - this.phaseChangedAt > NEG_STALL_MS) {
        this.forceRebuild("peer negotiation stalled");
        return;
      }
      // Auth-handshake stall: transport is up but the host never answered our
      // auth (the ask or the verdict got lost around channel-open / a superseded
      // prompt). This used to wedge FOREVER — transportUp keeps the hard-reset
      // timer fed, and nothing ever re-sent the handshake. Now: re-ask every tick
      // (the host re-acks idempotently) and rebuild if it stays unanswered.
      // `authState === "pending"` is excluded — that's a real approval prompt
      // open on the PC, which legitimately takes as long as the user takes.
      if (transportUp && !this.authed && !this.denied && this.authState !== "pending") {
        if (!this.authStallSince) this.authStallSince = Date.now();
        this.sendAuth();
        if (Date.now() - this.authStallSince > AUTH_STALL_MS) {
          this.authStallSince = 0;
          this.forceRebuild("authorization unanswered");
          return;
        }
      } else if (this.authState !== "pending") {
        this.authStallSince = 0;
      }
      if (!connected) return;
      // WebCodecs-path health. Opt-in that never produced frames (old host, codec
      // mismatch) reverts to the track; a live path that stops flowing while a
      // screen is actually watching first asks for a keyframe, then reverts.
      // Sitting on RTC while DIRECT is possible → re-attempt. RTC is a waiting
      // room, not a destination: every tick we're on it, we're paying the jitter
      // buffer this whole path exists to avoid.
      if (this.wcEligible()) void this.maybeStartWc();
      if (this.wcRequestedAt && !this.wcActive && Date.now() - this.wcRequestedAt > 6000) {
        this.wcFallback("no direct-video frames after opt-in");
      }
      if (this.wcActive && this.sinkActive && (!document.hidden || (window as Window & { __GT_PIP_ACTIVE__?: boolean }).__GT_PIP_ACTIVE__)) {
        if (Date.now() - this.wcLastFrameAt > WATCHDOG_MS * 1.5) {
          this.wcStallTicks++;
          if (this.wcStallTicks === 2) this.wcRequestKeyframe();
          else if (this.wcStallTicks >= 4) {
            this.wcStallTicks = 0;
            this.wcFallback("direct-video flow stalled");
          }
        } else {
          this.wcStallTicks = 0;
          // A clean stretch on DIRECT clears the debt from earlier wobbles, so a
          // link that settles down doesn't inherit a 2-minute backoff.
          this.wcRetryBackoff = this.wcRetryMin;
        }
      }
      // Adaptive jitter buffer only. There is deliberately NO decode-stall reconnect:
      // `framesDecoded` stalls whenever the video isn't being *rendered* (e.g. the
      // user is on the Home/Library tab, not Control), which used to trigger a
      // spurious rebuild every ~10s → the connect→reconnect loop. Genuinely dead
      // links are caught by the data-channel heartbeat and ICE-"failed" instead.
      // Everything below adapts / self-heals the RTC video track. On DIRECT that
      // track is idle, so skip the getStats() sweep entirely (the HUD polls its own
      // RTT/path at a relaxed cadence).
      if (this.wcActive) return;
      const st = await this.videoStats().catch(() => null);
      if (!st) return;
      if (st.framesDecoded > this.lastDecoded) this.lastDecoded = st.framesDecoded;
      // Windowed drop ratio: only what happened since the LAST tick. RTP counters
      // are cumulative and reset with a new receiver, so guard against wrap/reset.
      if (st.framesDecoded < this.winDecoded || st.framesDropped < this.winDropped) {
        this.winDecoded = 0;
        this.winDropped = 0;
      }
      const dDecoded = st.framesDecoded - this.winDecoded;
      const dDropped = st.framesDropped - this.winDropped;
      this.winDecoded = st.framesDecoded;
      this.winDropped = st.framesDropped;

      // --- Decode-stall self-heal (the "raised resolution → frozen stream" fix).
      // A mid-stream resolution INCREASE can wedge the phone's hardware H.264
      // decoder: RTP bytes keep arriving but framesDecoded stops advancing, and
      // no quality change recovers it — only a fresh decoder does. Detection is
      // tightly gated (video mounted + page visible + real bytes flowing + zero
      // decodes) so it can't fire when the stream is merely unwatched. Two-stage
      // recovery: first ask the host to rebuild its encoder/track in place
      // (fixes a wedged HOST encoder cheaply, ~6s); if frames still don't decode
      // (~12s) rebuild the whole peer session — a new receiver + decoder, which
      // is exactly what a manual disconnect/reconnect did. Immersive VR is
      // excluded (off-DOM video + different visibility); flat Quest matches APK.
      const dBytes = st.bytesReceived >= this.winBytes ? st.bytesReceived - this.winBytes : 0;
      this.winBytes = st.bytesReceived;
      if (this.sinkActive && !isImmersiveActive() && dDecoded === 0 && dBytes > 30_000) {
        this.stallTicks++;
        if (this.stallTicks === 2) {
          this.sendControl({ type: "vreset" });
        } else if (this.stallTicks >= 4) {
          this.stallTicks = 0;
          this.connecting = false;
          this.backoff = BACKOFF_MIN;
          this.clearReconnect();
          this.setProgress("reconnecting", "Video stalled — rebuilding the stream…");
          this.emit("disconnected");
          this.openSignaling(false).catch(() => this.scheduleReconnect());
          return;
        }
      } else if (dDecoded > 0) {
        this.stallTicks = 0;
      }

      const total = dDecoded + dDropped;
      // Need a handful of frames in the window for the ratio to mean anything
      // (a static screen decodes ~1 keep-alive per second).
      if (total < 5) return;

      // Track freezes for the HUD only — IDR hitches inflate freezeCount even
      // with a huge buffer, so we never grow jitterTarget off them.
      if (st.freezeCount < this.winFreezes) this.winFreezes = 0;
      this.winFreezes = st.freezeCount;

      const ratio = dDropped / total;
      const prev = this.jitterTarget;
      if (ratio > this.jbGrowAt) {
        // Real late-frame drops: nudge up a little (capped lean).
        this.jitterCleanTicks = 0;
        this.jitterTarget = Math.min(this.jbMax, this.jitterTarget + 20);
      } else if (ratio < 0.05) {
        // Clean: snap back toward the low-latency base quickly.
        this.jitterCleanTicks++;
        if (this.jitterCleanTicks >= JITTER_CLEAN_TICKS) {
          this.jitterTarget = Math.max(this.jbMin, this.jitterTarget - 20);
        }
      } else {
        this.jitterCleanTicks = 0;
        // Mid-band: drift toward BASE so a temporary bump doesn't stick.
        if (this.jitterTarget > this.jbBase) {
          this.jitterTarget = Math.max(this.jbBase, this.jitterTarget - 10);
        }
      }
      // Keep the floor pinned to the lean base (no earned-lower floor — 40ms is
      // already the target latency budget).
      this.jitterFloor = this.jbBase;
      if (this.jitterTarget !== prev) this.applyJitter();
    }, WATCHDOG_MS);
  }

  private stopWatchdog() {
    if (this.watchdogTimer !== null) {
      window.clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private onData(raw: string) {
    let msg: {
      id?: number;
      ok?: boolean;
      data?: unknown;
      error?: string;
      pong?: number;
      event?: string;
      c?: number;
      i?: number;
      n?: number;
      s?: string;
    };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof msg.pong === "number") {
      this.lastPong = Date.now();
      // Same monotonic clock the ping was stamped with (see monoNow).
      const now = monoNow();
      // A pong may have been queued on the previous candidate pair. It proves
      // the data channel was recently alive, but must not cancel protection for
      // a replacement route that is still in ICE checking.
      if (this.iceState === "connected" || this.iceState === "completed") {
        this.iceRecoveryUntil = 0;
      }
      // Clock sync: `t` is the host's perf clock at pong time; midpoint of our
      // send/receive maps it onto our Date clock (best sample = lowest RTT).
      const t = (msg as { t?: number }).t;
      if (typeof t === "number") {
        const rtt = now - msg.pong;
        if (rtt >= 0 && rtt < 5000) {
          this.clockSamples.push({ rtt, off: t - (msg.pong + now) / 2 });
          if (this.clockSamples.length > 8) this.clockSamples.shift();
        }
      }
      return;
    }
    if (typeof msg.event === "string") {
      if(msg.event==='capstats')this.setExpectedStreamFps((msg as {streamFps?:unknown}).streamFps);
      if(this.views.handle(msg as Record<string,unknown>))return;
      if(msg.event==='remote-overlay-status'&&(msg as {sessionId?:string}).sessionId===this.remotePresence.negotiated?.sessionId)this.remotePresence.setOverlayStatus((msg as {overlay?:unknown}).overlay);
      // Auth handshake result from the host gates the "connected" status.
      if (msg.event === "auth") {
        const state = (msg as { state?: string }).state;
        if (state === "ok") {
          this.authState = "ok";
          this.authStallSince = 0;
          this.rebuildStrikes = 0; // healthy handshake — the tune wasn't the problem
          this.noteEvent("auth ok");
          this.authed = true;
          this.remotePresence.accept((msg as {remote?:unknown}).remote);
          this.views.accept(this.remotePresence.negotiated);
          this.syncRemotePresence();
          this.emit("connected");
          // Host just started capture on the existing track — nudge subscribers to
          // re-attach so the first-approval path doesn't stick on "Waking…".
          this.emitStream();
          // Opt in to the WebCodecs direct-video path when this device can decode
          // H.264 itself (bypasses the receiver jitter buffer entirely).
          void this.maybeStartWc();
          // Same for DIRECT audio — closes the lag behind near-instant video.
          void this.maybeStartAudioDirect();
          // A fresh host session assumes a foreground guest. If we reconnected
          // while backgrounded (the reconnect loop keeps running there), say so
          // now or it starts a full-rate encode into a hidden page.
          if (this.powerIdle) this.sendControl({ type: "power", idle: true });
          // Shared-clipboard secret: the host attaches it to auth-ok ONLY when we
          // asked (wantSecret) and only after it approved us. Forward as an event
          // so the companion's clip store can derive its key and start syncing
          // without the user typing the permanent key by hand. Older hosts won't
          // include it — the manual-entry path still works as a fallback.
          const secret = (msg as { secret?: string }).secret;
          if (typeof secret === "string" && secret) {
            this.emitEvent({ event: "secret", secret });
          }
        } else if (state === "pending") {
          this.authState = "pending";
          this.authStallSince = 0;
          this.noteEvent("host prompt open (approval pending)");
          this.emit("pending");
        } else if (state === "denied") {
          this.authState = "denied";
          this.noteEvent("auth denied");
          this.denied = true;
          this.clearReconnect();
          this.emit("denied");
          this.pc?.close();
          this.deniedCb?.();
        }
      }
      // Host revoked the wc path — resume the WebRTC track. `permanent` means the
      // host has no usable encoder at all; anything else is a fault it expects to
      // recover from, so we re-ask on the backoff rather than stranding the whole
      // session on RTC. Hosts before v3.9.24 send no flag — treat those as
      // retryable too; the backoff caps the cost of asking a hopeless host.
      if (msg.event === "vmode" && (msg as { mode?: string }).mode === "rtc") {
        const permanent = (msg as { permanent?: boolean }).permanent === true;
        if (permanent) {
          this.wcHostRefused = true;
          this.wcReset(false);
        } else {
          // Route through wcFallback so the retry timer + backoff get armed.
          this.wcFallback("host encoder fault", false);
        }
      }
      if (msg.event === "carrier") {
        const mid = (msg as { mid?: unknown }).mid;
        if (typeof mid === "string") this.carrierMid = mid;
      }
      if (msg.event === "vtransport") {
        const mode = (msg as { mode?: unknown }).mode;
        if (mode === "rtp" || mode === "sctp") {
          this.wcTransport = mode;
          this.noteEvent(`DIRECT over ${mode === "rtp" ? "RTP carrier" : "data channel"}`);
        }
      }
      if (msg.event === "amode") {
        const mode = (msg as { mode?: string }).mode;
        if (mode === "pcm") {
          this.audioDirect = true;
          // Only what the host GRANTED counts. Asking for STUDIO and being
          // handed the classic wire is a normal outcome (no 10ms low-delay
          // encoder on that machine), and mis-tracking it would leave the
          // reorder window waiting on packets that will never come.
          const granted = (msg as { red?: boolean }).red === true;
          if (granted !== this.audioStudio) {
            this.audioStudio = granted;
            this.redPending.clear();
            this.redNextSeq = -1;
          }
          void this.ensureAudioPlayer();
          // Mute the RTC audio track so we don't double-play.
          if (this.audioStream) {
            for (const t of this.audioStream.getAudioTracks()) t.enabled = false;
          }
        } else if (mode === "rtc") {
          this.audioDirect = false;
          this.audioStudio = false;
          this.redPending.clear();
          this.redNextSeq = -1;
          this.teardownAudioPlayer();
          if (this.audioStream) {
            for (const t of this.audioStream.getAudioTracks()) t.enabled = true;
          }
        }
      }
      this.emitEvent(msg as HostEvent);
      return;
    }
    // Chunked response (large payloads split by the host): reassemble by id.
    if (typeof msg.c === "number" && typeof msg.i === "number" && typeof msg.n === "number") {
      const cid = msg.c;
      let acc = this.chunks.get(cid);
      if (!acc) {
        acc = { parts: new Array(msg.n).fill(""), got: 0, n: msg.n };
        this.chunks.set(cid, acc);
      }
      if (acc.parts[msg.i] === "" && typeof msg.s === "string") {
        acc.parts[msg.i] = msg.s;
        acc.got++;
      }
      if (acc.got >= acc.n) {
        this.chunks.delete(cid);
        try {
          this.resolveResponse(JSON.parse(acc.parts.join("")));
        } catch {
          /* malformed reassembly */
        }
      }
      return;
    }
    if (typeof msg.id !== "number") return;
    this.resolveResponse(msg as { id: number; ok?: boolean; data?: unknown; error?: string });
  }

  private resolveResponse(msg: { id: number; ok?: boolean; data?: unknown; error?: string }) {
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.data);
    else p.reject(new Error(msg.error ?? "request failed"));
  }

  request<T>(path: string, body?: any, timeoutMs = 8000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!this.chData || this.chData.readyState !== "open") {
        reject(new Error("Not connected yet."));
        return;
      }
      const id = this.reqId++;
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.chData.send(JSON.stringify({ id, path, body }));
      window.setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error("Request timed out."));
        }
      }, timeoutMs);
    });
  }

  private emitStream() {
    if (!this.stream) return;
    for (const cb of this.streamCbs) {
      try {
        cb(this.stream);
      } catch {
        /* ignore subscriber errors */
      }
    }
  }
  private emitAudio() {
    for (const cb of this.audioCbs) {
      try {
        cb(this.audioStream);
      } catch {
        /* ignore */
      }
    }
  }
  /** Subscribe to the inbound screen video stream (fires immediately if present). */
  onStream(cb: (s: MediaStream) => void): () => void {
    this.streamCbs.add(cb);
    if (this.stream) cb(this.stream);
    return () => {
      this.streamCbs.delete(cb);
    };
  }
  /**
   * Desktop audio track — separate from {@link onStream} on purpose so the
   * <video> element never shares a MediaStream with audio (A/V sync lag).
   */
  onAudioStream(cb: (s: MediaStream | null) => void): () => void {
    this.audioCbs.add(cb);
    cb(this.audioStream);
    return () => {
      this.audioCbs.delete(cb);
    };
  }
  private emitEvent(e: HostEvent) {
    for (const cb of this.eventCbs) {
      try {
        cb(e);
      } catch {
        /* ignore subscriber errors */
      }
    }
  }
  /** Subscribe to unsolicited host events (e.g. `{event:"focus", textField}`). */
  onEvent(cb: (e: HostEvent) => void): () => void {
    this.eventCbs.add(cb);
    return () => {
      this.eventCbs.delete(cb);
    };
  }
  private setExpectedStreamFps(value:unknown){
    if(typeof value!=='number'||!Number.isFinite(value)||value<1||value>240)return;
    if(value!==this.expectedStreamFps)this.hitchLastFramePerf=0;
    this.expectedStreamFps=value;
  }
  /** Returns true when the message was handed to the open control channel. */
  sendControl(msg: unknown): boolean {
    if (this.chControl?.readyState !== "open") return false;
    try {
      this.chControl.send(JSON.stringify(msg));
      if(msg&&typeof msg==='object'&&(msg as {type?:string}).type==='quality')this.setExpectedStreamFps((msg as {fps?:unknown}).fps);
      return true;
    } catch {
      return false;
    }
  }
  /**
   * Send over the lossy move channel when it's open; falls back to the reliable
   * control channel (older hosts don't create "move"). Only for messages where
   * the next update supersedes a lost one (absolute pointer moves).
   */
  sendMove(msg: unknown): boolean {
    if (this.chMove?.readyState === "open") {
      try {
        this.chMove.send(JSON.stringify(msg));
        return true;
      } catch {
        /* fall through to reliable */
      }
    }
    return this.sendControl(msg);
  }
  /**
   * Snapshot the inbound video RTP stats (decode-side fps, bytes, resolution,
   * jitter, packet loss, dropped/frozen frames) so the phone's debug HUD can tell
   * whether the bottleneck is the host, the network, or the decoder.
   */
  async videoStats(): Promise<RtcInboundVideoStats | null> {
    if (!this.pc) return null;
    let report: RTCStatsReport;
    try {
      report = await (!this.wcActive&&this.views.peer?this.views.peer:this.pc).getStats();
    } catch {
      return null;
    }
    let inbound: any = null;
    let rtt = 0;
    let selectedPairId = "";
    let nominatedPair: any = null;
    const byId = new Map<string, any>();
    report.forEach((s: any) => {
      byId.set(s.id, s);
      if (s.type === "inbound-rtp" && s.kind === "video") inbound = s;
      if (s.type === "transport" && s.selectedCandidatePairId) selectedPairId = s.selectedCandidatePairId;
      // RTT of the nominated (active) candidate pair — the network leg of latency.
      if (s.type === "candidate-pair" && s.nominated && typeof s.currentRoundTripTime === "number") {
        rtt = s.currentRoundTripTime;
        if (!nominatedPair || s.state === "succeeded") nominatedPair = s;
      }
    });
    const pair = (selectedPairId && byId.get(selectedPairId)) || nominatedPair;
    if (pair && typeof pair.currentRoundTripTime === "number") rtt = pair.currentRoundTripTime;
    const path = pair ? describeIcePath(byId.get(pair.localCandidateId), byId.get(pair.remoteCandidateId)) : "";
    // DIRECT: the RTC video track may carry no RTP at all. Still report RTT + path
    // (the HUD's input-latency and path cells need them) with zeroed video counters.
    inbound ??= {};
    return {
      framesPerSecond: inbound.framesPerSecond ?? 0,
      framesDecoded: inbound.framesDecoded ?? 0,
      framesDropped: inbound.framesDropped ?? 0,
      bytesReceived: inbound.bytesReceived ?? 0,
      frameWidth: inbound.frameWidth ?? 0,
      frameHeight: inbound.frameHeight ?? 0,
      jitter: inbound.jitter ?? 0,
      packetsLost: inbound.packetsLost ?? 0,
      freezeCount: inbound.freezeCount ?? 0,
      rttMs: Math.round(rtt * 1000),
      jitterBufferDelay: inbound.jitterBufferDelay ?? 0,
      jitterBufferEmittedCount: inbound.jitterBufferEmittedCount ?? 0,
      totalDecodeTime: inbound.totalDecodeTime ?? 0,
      jitterTargetMs: this.jitterTarget,
      jitterBufferMinimumMs:
        (inbound.jitterBufferEmittedCount ?? 0) > 0
          ? Math.round(((inbound.jitterBufferMinimumDelay ?? 0) / inbound.jitterBufferEmittedCount) * 1000)
          : 0,
      packetsReceived: inbound.packetsReceived ?? 0,
      nackCount: inbound.nackCount ?? 0,
      pliCount: inbound.pliCount ?? 0,
      firCount: inbound.firCount ?? 0,
      keyFramesDecoded: inbound.keyFramesDecoded ?? 0,
      framesRendered: inbound.framesRendered ?? 0,
      path,
      at: Date.now(),
    };
  }
  onStatus(cb: (s: Status) => void) {
    this.statusCb = cb;
    // Fire immediately with the last known state: by the time the Control screen
    // subscribes, the peer connection has usually already reached "connected"
    // (it was established during pairing), so no further state-change event fires.
    if (this.lastStatus) cb(this.lastStatus);
  }
  /**
   * App-shell subscription for a terminal denial (host rejected this device). Owned
   * by CompanionApp for the connection's whole life — unlike `onStatus`, screens
   * never reassign it — so the app can always drop back to pairing even if the
   * denial arrives while the Control screen holds the status subscription.
   */
  onDenied(cb: () => void) {
    this.deniedCb = cb;
    if (this.denied) cb();
  }
  close() {
    clearNativeTransition();
    this.remotePresence.close();
    this.views.close();
    this.closed = true;
    if (this.powerIdleTimer !== null) {
      window.clearTimeout(this.powerIdleTimer);
      this.powerIdleTimer = null;
    }
    // Belt-and-braces: Control.tsx owns the Wi-Fi low-latency lock's lifetime
    // (mount/unmount), but a session close must never strand a held lock.
    void setStreamPowerActive(false);
    document.removeEventListener("visibilitychange", this.onVisibility);
    window.removeEventListener("gt:pip", this.onPipChange);
    this.unsubImmersive?.();
    this.unsubImmersive = null;
    // Tell the host we're leaving on purpose so it stops capturing immediately
    // (it no longer tears down on signaling-level "peer-left" alone).
    // Send on BOTH channels and give the stack a tick to flush — closing the PC
    // in the same turn used to drop the bye, leaving the host on a zombie
    // "liveSession" that blocked the next offer.
    try {
      const bye = JSON.stringify({ type: "bye" });
      if (this.chControl?.readyState === "open") this.chControl.send(bye);
      if (this.chData?.readyState === "open") this.chData.send(bye);
    } catch {
      /* ignore */
    }
    this.clearReconnect();
    this.clearOfferTimeout();
    this.stopHeartbeat();
    this.stopWatchdog();
    this.stopProgressTicker();
    this.stopJitterHold();
    // Drop the sink FIRST: wcReset flushes the pace queue, and on teardown those
    // frames should just be closed, not painted into a dying canvas.
    this.wcFrameCb = null;
    this.wcReset(false);
    this.audioDirect = false;
    this.teardownAudioPlayer();
    try {
      this.audioCtx?.close();
    } catch {
      /* ignore */
    }
    this.audioCtx = null;
    this.audioWorkletReady = false;
    this.clockSamples = [];
    // Defer PC/sig close one macrotask so the bye can leave the socket.
    const pc = this.pc;
    const sig = this.sig;
    this.pc = null;
    this.sig = null;
    this.stream = null;
    this.audioStream = null;
    this.streamCbs.clear();
    this.audioCbs.clear();
    this.eventCbs.clear();
    window.setTimeout(() => {
      try {
        pc?.close();
      } catch {
        /* ignore */
      }
      try {
        sig?.close();
      } catch {
        /* ignore */
      }
    }, 50);
  }
}
