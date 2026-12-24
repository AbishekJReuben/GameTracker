import { createContext, Suspense, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {lazyRoute} from '@/lib/lazyRoute';
import { frameToDesktop,displayAt,videoContentRect,visibleDisplayIds,visibleDesktopRect } from '@/lib/displayLayout';
import type { CaptureIdentity } from '@/lib/captureView';
import type { EpochStream } from '@/lib/epochVideo';
import {sameCapture} from '@/lib/captureView';
import {TransitionPicture} from '../transitionPicture';
import {foregroundEdit} from '../imeInput';
import {pipCrop,pipFit,type ViewCamera} from '../pipView';
import { supportsRemote } from '@/lib/remoteProtocol';
import { isHevcCodec } from "@/lib/nativeDelivery";
import { mainThreadStats, startMainThreadMonitor } from "../mainThreadMonitor";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { motion, AnimatePresence, useReducedMotion } from "motion/react";
import {
  MousePointer2,
  Hand,
  Pointer,
  ChevronUp,
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  ChevronsLeftRight,
  CornerDownLeft,
  Delete,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowDown,
  Keyboard,
  Loader2,
  X,
  Copy as CopyIcon,
  Check as CheckIcon,
  RotateCcw,
  LogOut,
  Gauge,
  Info,
  PictureInPicture2,
  Command,
  Maximize2,
  Minimize2,
  Expand,
  Shrink,
  Camera,
  MousePointerClick,
  MouseRight,
  Grip,
  Volume2,
  Volume1,
  VolumeX,
  PlayCircle,
  SkipForward,
  SkipBack,
  Wifi,
  Monitor,
  PanelsTopLeft,
  Scan,
  Undo2,
  Menu,
  BarChart3,
  Library as LibraryIcon,
  Clock as ClockIcon,
  Trophy as TrophyIcon,
  Headphones,
  Cpu as CpuIcon,
  Settings as SettingsIcon,
  Palette,
  NotebookPen,
  Send,
  Type as TypeIcon,
  Film,
  Sparkles,
  Waves,
  Pin,
  PinOff,
  TextCursor,
  Move,
  MoveHorizontal,
  MoveVertical,
  MoveDiagonal,
  MoveDiagonal2,
  Crosshair,
  Ban,
  Grab,
  Gamepad2,
  Headset,
  Plus,
  Trash2,
  AppWindow,
  SlidersHorizontal,
  LockKeyhole,
  UnlockKeyhole,
  KeyboardOff,
} from "lucide-react";
import type { ContentMode, ControlMsg, QualitySettings, RemoteLink } from "../links";
import {isControlInput} from '../links';
import { startGamepadBridge } from "../gamepad";
import { apiGet } from "../link";
import type { AudioStats, ConnectSnapshot, WcStats } from "../cloud";
import { POWER_IDLE_GRACE_MS } from "../cloud";
import { ConnectionProgress, statusLabel } from "../ConnectionProgress";
import type { RemoteMonitor, RemoteCaptureStats } from "@/lib/api";
import { tabAllowed } from "@/lib/setupMode";
import { isTauri } from "@/lib/tauri";
import { readView,saveView,readInputLocked,saveInputLocked,rotationDetent, rotationFromDetent } from "../remotePreferences";
import { useRemoteRotation } from "../useRemoteRotation";
import { GameMode } from "./GameMode";
import { DesktopAppearanceSheet } from './DesktopAppearanceSheet';
import { setNativePipAspect,clearNativeTransition,nativeDecoderPossible, setNativeDecoderBounds, setStreamPowerActive } from "../nativeDecoder";
import { TuneSheet } from "./TuneSheet";
import {
  hitchFormat,
  hitchNote,
  hitchReset,
  hitchSnapshot,
} from "../hitchLog";
import { isQuestBrowser } from "../device";
import { usePhysicalKeyboard, TOGGLE_CHORD_LABEL } from "../physicalKeyboard";
import { useTargetRightClick } from "../useTargetRightClick";
import { isImmersiveActive, onImmersiveActiveChange } from "../runtime";
import {
  loadStreamTune,
  resetStreamTune,
  saveStreamTune,
  streamTuneIsCustom,
  STREAM_TUNE_DEFAULTS,
  type StreamTune,
  PIP_MAX_FPS,
  PIP_MAX_KBPS,
  PIP_MAX_W,
} from "../streamTune";
import {
  GAME_KEY_WIRES,
  LMB_HOLD_ID,
  loadControlChrome,
  saveControlChrome,
  resolvePinStyle,
  patchPinStyle,
  pressMotion,
  shapeClass,
  chromeClass,
  PIN_STYLE_DEFAULTS,
  clampToolbarScale,
  toolbarScaleOf,
  TOOLBAR_SCALE_MIN,
  TOOLBAR_SCALE_MAX,
  SCROLL_SPEED_MIN,
  SCROLL_SPEED_MAX,
  type ScrollPadPrefs,
  type ControlChrome,
  type PinStyle,
  type ToolbarId,
} from "../controlChrome";
import { PinEditorSheet } from "../components/PinEditorSheet";
const BrowserNotesPanel=lazyRoute(()=>import('./BrowserNotesPanel'));

type HostRtcStats = {
  sendKbps: number;
  sendFps: number;
  rtt: number;
  keyFrames: number;
  framesEnc: number;
  nack: number;
  pli: number;
  fir: number;
  qp: number;
  codec: string;
  encMaxKbps: number;
  jpegQ: number;
  content: string;
};
type HostWcStats = {
  on: boolean;
  /** PC encoded this itself with NVENC (no JPEG/canvas/WebCodecs round trip). */
  native?: boolean;
  deliveryMs?: number;
  codec?: string;
  encMs?: number;
  frames?: number;
  bytes?: number;
  keys?: number;
  skipped?: number;
  bufKB?: number;
  kbpsMax?: number;
  /** Live adaptive encode bitrate (sheds when the phone network backs up). */
  adaptKbps?: number;
  /** Tune-panel target the adaptive layer eases back toward. */
  targetKbps?: number;
  /** Host-side artifact/recovery counters (see rtcHost.ts nativeSink). */
  artifacts?: number;
  recovered?: number;
  recovering?: boolean;
  /** Reference-safe backpressure: encoder pause events instead of frame drops. */
  paused?: number;
  pausedNow?: boolean;
  /** Which bitrate controller is live: "v2" (receiver-driven, reports arriving),
   *  "v2-idle" (selected but no reports yet), or "v1" (send-queue depth). */
  abr?: string;
  /** Standing delay this stream is adding to the link (ms) — the v2 signal. */
  abrQueueMs?: number;
  /** R7: this phone's delay-gradient state and GCC's modified trend / threshold. */
  abrBw?: string;
  abrTrend?: number;
  abrThr?: number;
  /** What the phone reported actually receiving (kbps). */
  abrRecvKbps?: number;
  /** Rate last proven to overuse the link; 0 once a clean stretch retires it. */
  abrCeilKbps?: number;
  abrGuestFps?: number;
  abrDecQueue?: number;
  /** Raw path loss (%) the phone measured on the STUDIO audio channel; −1 = no signal. */
  lossPct?: number;
  /** Target cap from that loss (0.6 × what reliable SCTP can carry); 0 = none. */
  lossCeilKbps?: number;
  /** Cap from this phone's decoder's declared bitrate range; 0 = none. */
  decCapKbps?: number;
  /** PC is encoding Constrained High for this phone. */
  h264High?: boolean;
  /** Reference-frame invalidation (R4): on for this phone, and what it has done. */
  rfi?: boolean;
  /** R8: this phone can take HEVC / the PC is sending HEVC now. */
  hevcCap?: boolean;
  hevc?: boolean;
  rfiRequests?: number;
  rfiRecovered?: number;
  rfiFallbacks?: number;
  /** NVENC output ÷ command, measured; the PC divides its command by it (R7). */
  encOvershoot?: number;
  /** DIRECT transport on the PC side (lib/carrier.ts) and the RTP carrier's state. */
  transport?: "sctp" | "rtp";
  carrierReady?: boolean;
  carrierFrames?: number;
  carrierKB?: number;
  /** GCC's estimate the PC stays under while on RTP (kbps); 0 = not on RTP. */
  rtpCapKbps?: number;
  /** Loss the phone reported for the carrier over RTCP (%); −1 = none yet. */
  carrierLossPct?: number;
};
type HostAudioStats = {
  mode: "pcm" | "rtc";
  chBufKB?: number;
  /** DIRECT wire format the host settled on (see rtcHost.ts setDirectCodec). */
  codec?: "opus" | "f32";
  /** Chunks the host's backpressure guard refused because the channel was full. */
  dropped?: number;
  /** STUDIO wire live (10ms low-delay Opus + a redundant copy per packet). */
  studio?: boolean;
};
type HostStats = RemoteCaptureStats & {
  producedFps?: number;
  rtc?: HostRtcStats;
  wc?: HostWcStats;
  audio?: HostAudioStats;
};
type NetStats = {
  fps: number;
  kbps: number;
  w: number;
  h: number;
  jitterMs: number;
  lostPkts: number;
  dropped: number;
  freezes: number;
  /** Network round-trip (ms) on the active ICE pair. */
  rttMs: number;
  /** Avg time a frame sat in the receiver jitter buffer over the last sample window (ms). */
  bufMs: number;
  /** Avg hardware/software decode time per frame over the last sample window (ms). */
  decMs: number;
  /** App-requested jitterBufferTarget (ms). */
  jbTargetMs: number;
  /** UA minimum delay estimate (ms). */
  jbMinMs: number;
  packetsReceived: number;
  nackCount: number;
  pliCount: number;
  firCount: number;
  keyFramesDecoded: number;
  framesRendered: number;
  framesDecoded: number;
  /** Selected ICE path, e.g. "host·udp·wifi" / "relay·tcp" (see describeIcePath). */
  path: string;
};

// ---------- tuning constants ----------
const TAP_MS = 260; // max press time still counted as a tap
const TAP_SLOP = 12; // max finger travel (px) still counted as a tap
const TWO_FINGER_TAP_MS = 260; // a right-click tap must be SHORT — a longer two-finger press is a scroll/pinch, not a tap
const TWO_FINGER_TAP_SLOP = 20; // and either finger drifting past this is a scroll, not a tap
const LONGPRESS_MS = 550; // stationary hold before left-button-down
const SCROLL_STEP = 20; // finger px per wheel notch
const WHEEL_UNIT = 40; // raw wheel delta per notch (one Chromium detent)
const QUEST_WHEEL_UNIT = 150; // the Quest thumbstick streams wheel events — damp it hard
const MIN_ZOOM = 0.25; // 25% — match toolbar / pin scale floor
const MAX_ZOOM = 10; // 1000%
const FOLLOW_MARGIN = 72; // keep the cursor this far from the viewport edge when zoomed
const EDGE_MARGIN = 56; // trackpad edge zone (px): a held finger here auto-pans the cursor
const EDGE_SPEED = 0.016; // max cursor movement (fraction of the screen) per frame at the very edge

type Mode = "trackpad" | "touch";
type Mod = "ctrl" | "alt" | "shift" | "win";
type KbMode = "direct" | "buffered";
type NavTab = "stats" | "library" | "timeline" | "collection" | "music" | "clipboard" | "control" | "system" | "settings";
/** Which bottom control panel is expanded (null = collapsed to just the tab strip).
 * Keyboard uses a ghost input (Surface Keyboard / IME); phone gets a flex compose row. */
type Panel = "mouse" | "keys" | "shortcuts" | "game" | "quality" | "gamepad";

/** A pinnable key / shortcut / action: `keys` are the keycap labels (>1 → combo). */
type KeyDef = {
  id: string;
  keys: string[];
  /** Optional friendly caption shown under the keycaps (e.g. "Copy"). */
  label?: string;
  run: () => void;
  /** For sticky modifiers, the modifier this key represents (drives active state). */
  mod?: Mod;
  /** The single wire key name this cap maps to — press-and-hold sends keydown
   *  while the finger is down and keyup on release (natural hold). Combos/media
   *  stay tap-only; sticky modifiers use `mod` instead. */
  wire?: string;
  /** Momentary mouse button hold (LMB select-drag). Mutually exclusive with wire. */
  holdMouse?: "left" | "right" | "middle";
};

/** User-defined chord stored in `gt.remote.customShortcuts`. */
type CustomShortcut = {
  id: string;
  label?: string;
  mods: Mod[];
  key: string;
};

const MOD_LABEL: Record<Mod, string> = { ctrl: "Ctrl", alt: "Alt", shift: "Shift", win: "Win" };
const ALL_MODS: Mod[] = ["ctrl", "alt", "shift", "win"];

/** Display label for a wire key name used in custom shortcuts. */
function keyCapLabel(k: string): string {
  const map: Record<string, string> = {
    escape: "Esc",
    tab: "Tab",
    enter: "↵",
    delete: "Del",
    backspace: "⌫",
    space: "Space",
    home: "Home",
    end: "End",
    pageup: "PgUp",
    pagedown: "PgDn",
    insert: "Ins",
    left: "←",
    up: "↑",
    down: "↓",
    right: "→",
  };
  if (map[k]) return map[k];
  if (/^f\d+$/i.test(k)) return k.toUpperCase();
  return k.length === 1 ? k.toUpperCase() : k;
}

/** Keys the custom-shortcut editor can pick as the final chord key. */
const SHORTCUT_KEY_OPTIONS: { value: string; label: string }[] = [
  ...Array.from({ length: 26 }, (_, i) => {
    const c = String.fromCharCode(97 + i);
    return { value: c, label: c.toUpperCase() };
  }),
  ...Array.from({ length: 10 }, (_, i) => ({ value: String(i), label: String(i) })),
  ...Array.from({ length: 12 }, (_, i) => ({ value: `f${i + 1}`, label: `F${i + 1}` })),
  { value: "escape", label: "Esc" },
  { value: "tab", label: "Tab" },
  { value: "enter", label: "Enter" },
  { value: "delete", label: "Del" },
  { value: "backspace", label: "Bksp" },
  { value: "space", label: "Space" },
  { value: "home", label: "Home" },
  { value: "end", label: "End" },
  { value: "pageup", label: "PgUp" },
  { value: "pagedown", label: "PgDn" },
  { value: "insert", label: "Ins" },
  { value: "left", label: "←" },
  { value: "up", label: "↑" },
  { value: "down", label: "↓" },
  { value: "right", label: "→" },
];

function loadCustomShortcuts(): CustomShortcut[] {
  try {
    const raw = localStorage.getItem("gt.remote.customShortcuts");
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is CustomShortcut => !!x && typeof x === "object" && typeof (x as CustomShortcut).id === "string" && typeof (x as CustomShortcut).key === "string")
      .map((x) => ({
        id: x.id,
        label: typeof x.label === "string" && x.label.trim() ? x.label.trim() : undefined,
        mods: Array.isArray(x.mods) ? x.mods.filter((m): m is Mod => ALL_MODS.includes(m as Mod)) : [],
        key: x.key,
      }));
  } catch {
    return [];
  }
}

// Content optimization: tunes the whole pipeline (downscale filter, JPEG chroma,
// encoder content-hint + bitrate-degradation) for the kind of thing on screen.
const CONTENT_MODES: { id: ContentMode; label: string; hint: string; icon: typeof TypeIcon }[] = [
  { id: "auto", label: "Auto", hint: "Balanced", icon: Sparkles },
  { id: "text", label: "Text", hint: "Crisp UI / code", icon: TypeIcon },
  { id: "video", label: "Video", hint: "Smooth motion", icon: Film },
];

// ---------- geometry helpers ----------
type Layout = { cw: number; ch: number; dispW: number; dispH: number; offX: number; offY: number };

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Container size + the object-contain image box within it (at zoom 1). Fallback only. */
function measure(el: HTMLElement | null, natW: number, natH: number): Layout | null {
  if (!el || !natW || !natH) return null;
  const r = el.getBoundingClientRect();
  const cw = r.width;
  const ch = r.height;
  const ratio = natW / natH;
  let dispW = cw;
  let dispH = cw / ratio;
  if (dispH > ch) {
    dispH = ch;
    dispW = ch * ratio;
  }
  return { cw, ch, dispW, dispH, offX: (cw - dispW) / 2, offY: (ch - dispH) / 2 };
}

/**
 * Pixels of an element's bottom edge that the soft keyboard is sitting on top of.
 *
 * Two Android layouts exist and both must work: when the IME *resizes* the page
 * (adjustResize / `interactive-widget=resizes-content`) the element already ends
 * at the keyboard, so this is 0. When the IME merely *covers* the page (pan mode,
 * Quest browser, OEM WebViews that ignore the resize request) the element's rect
 * still runs underneath the keyboard — every edge/pan calculation must then treat
 * the top of the keyboard as the bottom edge instead of the element's own bottom.
 */
function imeOverlap(el: HTMLElement | null): number {
  const vv = window.visualViewport;
  if (!el || !vv) return 0;
  // Only a real keyboard counts — sub-100px deltas are address bar / rounding noise.
  if (window.innerHeight - vv.height <= 100) return 0;
  const r = el.getBoundingClientRect();
  if (r.height < 2) return 0;
  return clamp(r.bottom - (vv.offsetTop + vv.height), 0, r.height);
}

/**
 * Clamp pan so the scaled image stays inside the *visible* part of the viewport.
 * `kb` is the keyboard overlap (see `imeOverlap`): the usable band is the top
 * `l.ch - kb` px, so the neutral offset shifts up by kb/2 to recentre the stream
 * above the keyboard instead of leaving half of it hidden underneath.
 * With no keyboard and zoom ≤ 1 (image fits / letterboxes) pan is forced to 0 —
 * otherwise a stale pan from a taller pre-keyboard layout shoves the stream off the top.
 */
function clampPan(l: Layout, zoom: number, panX: number, panY: number, kb = 0) {
  if (zoom <= 1.001 && kb <= 0) return { x: 0, y: 0 };
  const vh = Math.max(1, l.ch - kb);
  const maxX = Math.max(0, (l.dispW * zoom - l.cw) / 2);
  const spanY = Math.max(0, (l.dispH * zoom - vh) / 2);
  const centreY = -kb / 2; // move the image up into the visible band
  return {
    x: clamp(panX, -maxX, maxX),
    y: clamp(panY, centreY - spanY, centreY + spanY),
  };
}

/**
 * Map a client point → normalized image coords using the **live** video/canvas
 * bounding box (already includes CSS pan/zoom). This stays correct across
 * browser fullscreen, collapsing chrome, and orientation changes — unlike a
 * cached object-contain Layout that can lag a frame behind the real paint.
 */
function clientToNorm(media: HTMLElement | null, clientX: number, clientY: number): { x: number; y: number } | null {
  if (!media) return null;
  const r = media.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;
  return {
    x: clamp((clientX - r.left) / r.width, 0, 1),
    y: clamp((clientY - r.top) / r.height, 0, 1),
  };
}

/** Viewport-relative pixel of a normalized cursor, from the live media box. */
function normToViewport(
  viewport: HTMLElement | null,
  media: HTMLElement | null,
  nx: number,
  ny: number,
): { x: number; y: number } | null {
  if (!viewport || !media) return null;
  const vr = viewport.getBoundingClientRect();
  const mr = media.getBoundingClientRect();
  if (mr.width < 2 || mr.height < 2) return null;
  return {
    x: mr.left - vr.left + nx * mr.width,
    y: mr.top - vr.top + ny * mr.height,
  };
}

/** CSS cursor for absolute mouse/pen / Quest laser — mirrors the host desktop shape. */
function cssCursorFor(kind: string): string {
  switch (kind) {
    case "hand":
      return "pointer";
    case "text":
      return "text";
    case "busy":
      return "wait";
    case "move":
      return "move";
    case "resize-ns":
      return "ns-resize";
    case "resize-we":
      return "ew-resize";
    case "resize-nwse":
      return "nwse-resize";
    case "resize-nesw":
      return "nesw-resize";
    case "cross":
      return "crosshair";
    case "no":
      return "not-allowed";
    case "help":
      return "help";
    case "grab":
      return "grabbing";
    case "hidden":
      return "none";
    default:
      return "default";
  }
}

/** Clipboard write with a legacy fallback — navigator.clipboard needs a secure
 *  context + focus, and some Android webviews deny it silently. */
async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* fall through to execCommand */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

// ---------- component ----------
export function ControlScreen({
  link,
  onNavigate,
  onDisconnect,
  vrSupported,
  onEnterVr,
  vrMode = "pointer",
  onVrModeChange,
  popoutMonitor = null,
  remoteOnly = false,
}: {
  link: RemoteLink;
  onNavigate?: (tab: NavTab) => void;
  onDisconnect?: () => void;
  /** Quest: WebXR available — show Enter VR in the top bar. */
  vrSupported?: boolean;
  onEnterVr?: () => void;
  /** Quest: pointer vs virtual Xbox pad for immersive sessions. */
  vrMode?: "pointer" | "gamepad";
  onVrModeChange?: (mode: "pointer" | "gamepad") => void;
  /** When set, this tab is a multi-monitor pop-out locked to that display index. */
  popoutMonitor?: number | null;
  /** PC is in remote-only setup mode — the "Go to…" menu drops the hidden tabs. */
  remoteOnly?: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const transitionCanvasRef=useRef<HTMLCanvasElement|null>(null);
  const transitionPicture=useRef<TransitionPicture|null>(null);
  if(!transitionPicture.current)transitionPicture.current=new TransitionPicture(()=>transitionCanvasRef.current);
  const paintedDirect=useRef<CaptureIdentity|null>(null);const revealingPeer=useRef('');
  const viewportCache=useRef(new Map<string,{zoom:number;pan:{x:number;y:number};selected:string}>());const stagedViewport=useRef('');
  const [epochStream,setEpochStream]=useState<EpochStream|null>(link.epochStream?.()??null);
  const [appliedView,setAppliedView]=useState<CaptureIdentity|null>(link.appliedView?.()??null);
  const displayedViewRef=useRef<CaptureIdentity|null>(appliedView);
  const nativeViewRef=useRef<CaptureIdentity|null>(null);
  const [viewChanging,setViewChanging]=useState(link.viewChanging?.()??false);
  const [remoteHandshake,setRemoteHandshake]=useState(link.remoteHandshake?.()??null);
  const selectedDisplayRef=useRef(appliedView?.view.selectedDisplayId??'');
  const [selectedDisplay,setSelectedDisplay]=useState(selectedDisplayRef.current);
  const allViewportRef=useRef<{zoom:number;pan:{x:number;y:number};selected:string}|null>(null);
  const pendingViewportRef=useRef<{mode:'single'|'all';selected:string;zoom:number;pan:{x:number;y:number}}|null>(null);
  const lastViewportReport=useRef('');const presentedPeer=useRef('');
  const restoredViewSession=useRef('');
  const restoreViewRef=useRef<(()=>void)|null>(null);

  /** Separate from <video> — sharing a MediaStream with audio triggers A/V sync lag. */
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const kbdRef = useRef<HTMLInputElement | null>(null);
  const [inputLocked,setInputLocked]=useState(()=>link.inputLocked?.()??readInputLocked());
  const [notesOpen,setNotesOpen]=useState(false);
  const inputLockedRef=useRef(inputLocked);
  useLayoutEffect(()=>{const blocked=inputLocked||notesOpen;inputLockedRef.current=blocked;link.setInputLocked?.(blocked);},[inputLocked,notesOpen,link]);
  useEffect(()=>()=>{link.setInputLocked?.(readInputLocked());},[link]);
  /** Last WebRTC stream — kept so we can rebind after auth when the track was empty. */
  const pendingStreamRef = useRef<MediaStream | null>(null);

  const [connected, setConnected] = useState(false);
  const [progress, setProgress] = useState<ConnectSnapshot | null>(null);
  // Debounced "Reconnecting…" overlay: WebRTC dips into "disconnected" briefly on
  // packet-loss blips and usually self-heals within a second — flashing the
  // overlay for those made the link feel flakier than it is.
  const [showReconnect, setShowReconnect] = useState(false);
  const [hasStream, setHasStream] = useState(false);
  const [hasAudio, setHasAudio] = useState(false);
  // PC sound remembers its last state: restored automatically on connect. When
  // the platform blocks the auto-play (no user gesture yet on a fresh page —
  // standard WebView policy), the retry below re-plays on the FIRST tap instead
  // of flipping the preference off. The old `.catch(() => setSoundOn(false))`
  // is why sound "never stayed on": every app launch auto-played before any
  // gesture, got blocked, and overwrote the saved preference with off.
  const [soundOn, setSoundOn] = useState(() => localStorage.getItem("gt.remote.soundOn") === "1");
  const soundOnRef = useRef(false);
  soundOnRef.current = soundOn;
  const audioRetryArmed = useRef(false);
  const retryAudioOnGesture = (a: HTMLAudioElement) => {
    if (audioRetryArmed.current) return;
    audioRetryArmed.current = true;
    const retry = () => {
      audioRetryArmed.current = false;
      if (!soundOnRef.current || isImmersiveActive()) return;
      a.muted = false;
      a.play?.().catch(() => {
        /* still blocked — the next gesture re-arms via the callers */
      });
    };
    window.addEventListener("pointerdown", retry, { once: true, capture: true });
  };
  useEffect(() => {
    localStorage.setItem("gt.remote.soundOn", soundOn ? "1" : "0");
    // DIRECT audio plays through CloudConn's own AudioContext — keep it in sync.
    link.setAudioMuted?.(!soundOn || isImmersiveActive());
  }, [soundOn, link]);
  // Hand PC sound to ImmersiveScreen while WebXR is live; resume on exit.
  useEffect(() => {
    return onImmersiveActiveChange((active) => {
      link.setAudioMuted?.(!soundOnRef.current || active);
      const a = audioRef.current;
      if (!a) return;
      if (active) {
        a.muted = true;
        try {
          a.pause();
        } catch {
          /* ignore */
        }
      } else {
        a.muted = !soundOnRef.current;
        if (soundOnRef.current) a.play?.().catch(() => {});
      }
    });
  }, [link]);
  // Keep the display awake while streaming — Chrome on Android otherwise dims,
  // throttles rAF/timers, and tanks fps. No-op where Wake Lock isn't available
  // (older WebViews); APK + discovery web + Quest flat all benefit.
  useEffect(() => {
    if (!connected || !hasStream) return;
    type WakeLockSentinel = { release: () => Promise<void>; addEventListener: (t: string, fn: () => void) => void };
    type WakeLockNav = Navigator & { wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinel> } };
    const nav = navigator as WakeLockNav;
    if (!nav.wakeLock?.request) return;
    let lock: WakeLockSentinel | null = null;
    let cancelled = false;
    const acquire = async () => {
      if (cancelled || document.visibilityState !== "visible") return;
      try {
        lock = await nav.wakeLock!.request("screen");
        lock.addEventListener("release", () => {
          lock = null;
        });
      } catch {
        /* permission / power-save policy */
      }
    };
    const onVis = () => {
      if (document.visibilityState === "visible") void acquire();
    };
    void acquire();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVis);
      void lock?.release().catch(() => {});
      lock = null;
    };
  }, [connected, hasStream]);
  // Direct-video path (WebCodecs over the data channel): frames render on the
  // canvas — the <video> element (WebRTC track) hides while this is live.
  const [wcActive, setWcActive] = useState(false);
  const wcActiveRef = useRef(false);
  wcActiveRef.current = wcActive;
  /** APK MediaCodec → Surface path (no canvas paint). */
  const [wcNative, setWcNative] = useState(false);
  const [nativeRetained,setNativeRetained]=useState(false);const [canvasReady,setCanvasReady]=useState(false);
  const nativeBackdrop=wcNative||nativeRetained;const nativeBackdropRef=useRef(false);nativeBackdropRef.current=nativeBackdrop;
  const wcNativeRef = useRef(false);
  wcNativeRef.current = wcNative;
  // Video-box rect (viewport-relative CSS px) while native MediaCodec paints.
  // Drives the opaque letterbox backdrop that bounds the hole-punch
  // transparency to exactly the video box — everything else keeps an opaque
  // backing so semi-opaque chrome can't hit the Android-16 WebView
  // redraw-accumulation "smudge". Null = punch closed.
  const [punch, setPunch] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const punchRef = useRef<typeof punch>(null);
  const setPunchIfChanged = (r: typeof punch) => {
    const prev = punchRef.current;
    if (
      prev === r ||
      (prev !== null &&
        r !== null &&
        Math.abs(prev.x - r.x) < 0.5 &&
        Math.abs(prev.y - r.y) < 0.5 &&
        Math.abs(prev.w - r.w) < 0.5 &&
        Math.abs(prev.h - r.h) < 0.5)
    ) {
      return;
    }
    punchRef.current = r;
    setPunch(r);
  };
  /** Transient decoder status (fallback / error) shown above the viewport.
   *  `detail` carries the full diagnostic (Java throwable + stack from the
   *  native bridge) — rendered scrollable with a copy-to-clipboard button so a
   *  device-specific failure can be pasted into a bug report verbatim. */
  const [decoderMsg, setDecoderMsg] = useState<{ text: string; detail: string; source?:'decoder'|'view' } | null>(null);
  const decoderMsgTimer = useRef<number | null>(null);
  const [decoderCopied, setDecoderCopied] = useState(false);

  // ---- web picture-in-picture (browser only — the APK has native Android PiP) ----
  // Chrome Android does NOT expose the Media Session "enterpictureinpicture" action
  // (that's desktop-only), so a site cannot auto-PiP itself on app-switch. What it
  // DOES do — caniuse note #8 — is auto-shrink a *fullscreen, playing* <video> when
  // the user hits Home. And MediaStream-backed video has been PiP-able since Chrome
  // 71, including `canvas.captureStream()`, so the DIRECT path (canvas, no <video>
  // at all) can mint one on demand. Hence: a real PiP element, entered by tap.
  const pipVideoRef = useRef<HTMLVideoElement | null>(null);
  const pipStreamRef = useRef<MediaStream | null>(null);
  const pipCanvasRef=useRef<HTMLCanvasElement|null>(null);
  const [pipOn, setPipOn] = useState(false);
  const pipSupported = useMemo(
    () => typeof document !== "undefined" && !!document.pictureInPictureEnabled && !isTauri(),
    [],
  );

  /** The <video> to hand the OS: RTC already has one; DIRECT needs a canvas tap. */
  const pipSourceVideo = async (): Promise<HTMLVideoElement | null> => {
    // A persistent PiP carrier survives keyed RTC sink replacements and crops
    // exactly the selected output while the main all-screen view is retained.
    const canvas=pipCanvasRef.current??(pipCanvasRef.current=document.createElement('canvas'));
    const v = pipVideoRef.current;
    if (!canvas || !v) return null;
    if (!pipStreamRef.current) {
      // 0 = capture on every canvas commit, so the mini window tracks the real
      // frame cadence instead of resampling on a fixed timer.
      const cs = (canvas as HTMLCanvasElement & { captureStream?: (fps?: number) => MediaStream }).captureStream?.(0);
      if (!cs) return null;
      pipStreamRef.current = cs;
      v.srcObject = cs;
    }
    paintPipFrame();
    try {
      await v.play();
    } catch {
      // Muted + playsInline, so autoplay policy shouldn't block it — but if it
      // does, requestPictureInPicture below will reject and we surface nothing.
    }
    return v;
  };

  const togglePip = async () => {
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        return;
      }
      const v = await pipSourceVideo();
      if (!v) return;
      await v.requestPictureInPicture();
    } catch (e) {
      console.warn("[remote] picture-in-picture request failed:", e);
    }
  };

  // Track PiP from the element itself: the user can dismiss the mini window from
  // the OS, which never routes back through our button.
  useEffect(() => {
    const vids = [videoRef.current, pipVideoRef.current].filter(Boolean) as HTMLVideoElement[];
    const on = () => {setPipOn(true);window.dispatchEvent(new CustomEvent('gt:pip',{detail:{active:true,browser:true}}));};
    const off = () => {setPipOn(false);window.dispatchEvent(new CustomEvent('gt:pip',{detail:{active:false,browser:true}}));};
    for (const v of vids) {
      v.addEventListener("enterpictureinpicture", on);
      v.addEventListener("leavepictureinpicture", off);
    }
    return () => {
      for (const v of vids) {
        v.removeEventListener("enterpictureinpicture", on);
        v.removeEventListener("leavepictureinpicture", off);
      }
    };
  }, [pipSupported]);

  // The canvas element survives reconnects, so keep its capture track alive while
  // PiP is open. Stopping it on every transient disconnect froze the mini window.
  useEffect(() => {
    return () => {
      pipStreamRef.current?.getTracks().forEach((t) => t.stop());
      pipStreamRef.current = null;
      if (pipVideoRef.current) pipVideoRef.current.srcObject = null;
    };
  }, []);
  // Android PiP: the OS shrinks the whole webview into a mini floating window.
  // There is no direct signal inside the webview, but the PiP window is far
  // smaller than any phone layout — hide ALL chrome and show pure video there.
  const pipWindow=()=>(window as Window & {__GT_PIP_ACTIVE__?:boolean}).__GT_PIP_ACTIVE__===true||(window.innerWidth<=550&&window.innerHeight<=350);
  const [pipView, setPipView] = useState(pipWindow);
  const pipActiveRef=useRef(false);pipActiveRef.current=pipView||pipOn;
  // Game mode: full-screen thumb controls over the picture (GameMode.tsx). It
  // replaces every other control on the screen while it is open, including the
  // physical-controller bridge, since both would drive the same virtual pad.
  const [gameMode, setGameMode] = useState(false);
  const gameModeRef = useRef(false);
  gameModeRef.current = gameMode;
  const chromeHidden = pipView || gameMode;
  useEffect(() => {
    const check = () => setPipView(pipWindow());
    const onPip = (event: Event) => {const detail=(event as CustomEvent<{active?:boolean;browser?:boolean}>).detail;if(!detail?.browser)setPipView(!!detail?.active);};
    check();
    window.addEventListener("resize", check);
    window.addEventListener("gt:pip", onPip);
    return () => {
      window.removeEventListener("resize", check);
      window.removeEventListener("gt:pip", onPip);
    };
  }, []);
  const [mode, setMode] = useState<Mode>(() => (isQuestBrowser() ? "touch" : "trackpad"));
  // Expanded bottom panel (null = collapsed). It pushes the viewport up, never overlaps.
  const [panel, setPanel] = useState<Panel | null>(null);
  const [immersive, setImmersive] = useState(false);
  /** Browser Fullscreen API (web/Quest) — separate from in-app immersive chrome hide. */
  const [browserFs, setBrowserFs] = useState(false);
  // Collapse the whole bottom dock (tab strip + panels) so the viewport fills the
  // screen. A small handle restores it. Distinct from `immersive`, which hides both
  // top and bottom chrome. Persisted so it sticks.
  const [dockCollapsed, setDockCollapsed] = useState(() => localStorage.getItem("gt.remote.dockCollapsed") === "1");
  useEffect(() => {
    localStorage.setItem("gt.remote.dockCollapsed", dockCollapsed ? "1" : "0");
  }, [dockCollapsed]);
  // Same idea for the top toolbar — independent of the bottom dock.
  const [topCollapsed, setTopCollapsed] = useState(() => localStorage.getItem("gt.remote.topCollapsed") === "1");
  useEffect(() => {
    localStorage.setItem("gt.remote.topCollapsed", topCollapsed ? "1" : "0");
  }, [topCollapsed]);

  // Soft-keyboard / VisualViewport handling.
  // `interactive-widget=resizes-content` (companion.html) should shrink the layout
  // viewport, but many Android WebViews fall back to *pan* mode: the focused
  // ghost input is scrolled into view and the remote stream slides off the top.
  // Dragging near the bottom while the keyboard is open can nudge offsetTop
  // further. Fix: when a real keyboard is up, pin this screen to the *visual*
  // viewport (fixed top/left/width/height) and zero document scroll so the
  // stream can never leave the visible area. When resizes-content works,
  // offsetTop≈0 and covered≈0 so we stay in normal flow.
  const [kbInset, setKbInset] = useState(0);
  const [vvPin, setVvPin] = useState<{
    top: number;
    left: number;
    width: number;
    height: number;
  } | null>(null);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    let raf = 0;
    let keyboardWasOpen = false;
    const commit = () => {
      raf = 0;
      const covered = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      // Ignore sub-100px noise (address bar, rounding) — only real keyboards.
      const nextInset = covered > 100 ? Math.round(covered) : 0;
      setKbInset((prev) => (nextInset === prev ? prev : nextInset));

      if (nextInset > 0) {
        // Reset document pan once as the IME opens. Repeating scrollTo on every
        // pointer-driven viewport event causes a one-frame resize/flicker.
        if (!keyboardWasOpen) {
          window.scrollTo({ top: 0, left: 0, behavior: "instant" });
          document.documentElement.scrollTop = 0;
          document.body.scrollTop = 0;
        }
        keyboardWasOpen = true;
        const next = {
          top: Math.round(vv.offsetTop),
          left: Math.round(vv.offsetLeft),
          width: Math.round(vv.width),
          height: Math.round(vv.height),
        };
        setVvPin((prev) =>
          prev &&
          prev.top === next.top &&
          prev.left === next.left &&
          prev.width === next.width &&
          prev.height === next.height
            ? prev
            : next,
        );
      } else {
        keyboardWasOpen = false;
        setVvPin((prev) => (prev ? null : prev));
      }
    };
    const update = () => {
      if (!raf) raf = requestAnimationFrame(commit);
    };
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    update();
    return () => {
      if (raf) cancelAnimationFrame(raf);
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
    };
  }, []);
  const [kbMode, setKbMode] = useState<KbMode>("direct");
  const [pcTextField, setPcTextField] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [sensitivity, setSensitivity] = useState(1.6);
  const { holdMs: rotationHoldMs, setHoldMs: setRotationHoldMs, error: rotationError } = useRemoteRotation();
  const [dragLock, setDragLock] = useState(false);
  const [mods, setMods] = useState<Set<Mod>>(new Set());
  const autoKbdRef = useRef(false); // guards the once-per-focus auto keyboard pop
  const pcTextFieldRef = useRef(false);
  const lastPointerGestureAt = useRef(0);
  /** Quest: click armed keyboard; host hasn't confirmed text-field yet. */
  const questKbdArmedRef = useRef(false);
  /** Quest: host confirmed a PC text field — keep ghost focused, never timeout-blur. */
  const questKbdLockedRef = useRef(false);
  const kbdBlurTimer = useRef<number | null>(null);
  const focusFalseTimer = useRef<number | null>(null);

  // Remote-cursor polish: the live desktop cursor shape (mirrored from the host),
  // a transient action "flash" (click/right-click/scroll ripple), and a drag flag.
  const [cursorKind, setCursorKind] = useState("arrow");
  const [dragging, setDragging] = useState(false);
  const [cursorFx, setCursorFx] = useState<{ id: number; kind: "left" | "right" | "scroll"; dir?: number } | null>(null);
  const fxId = useRef(0);
  const fxClear = useRef<number | null>(null);
  const lastScrollFx = useRef(0);
  const flashCursor = (kind: "left" | "right" | "scroll", dir?: number) => {
    if (kind === "scroll") {
      const now = performance.now();
      if (now - lastScrollFx.current < 120) return; // don't spam ripples mid-scroll
      lastScrollFx.current = now;
    }
    fxId.current += 1;
    setCursorFx({ id: fxId.current, kind, dir });
    if (fxClear.current) clearTimeout(fxClear.current);
    fxClear.current = window.setTimeout(() => setCursorFx(null), 500);
  };
  // All input goes through this wrapper so the on-screen cursor can react to the
  // action (click ripple, right-click ripple, scroll pulse, grabbing while dragging).
  // Non-mouse messages (keys/quality/text) pass straight through untouched.
  // Returns the link's delivery result so gesture feedback (vibration) can be
  // tied to the input actually reaching the PC.
  const send: RemoteLink["send"] = (msg) => {
    if(inputLockedRef.current&&isControlInput(msg))return false;
    if(msg.type==='move')identifyDisplay(msg.x,msg.y);
    const accepted=link.send(msg);if(!accepted){if(msg.type==='up')setDragging(false);return false;}
    const m = msg as { type?: string; button?: string; dy?: number };
    if (m.type === "click") flashCursor(m.button === "right" ? "right" : m.button === "left" ? "left" : "left");
    else if (m.type === "scroll") flashCursor("scroll", m.dy ?? 0);
    else if (m.type === "down" && m.button) setDragging(true);
    else if (m.type === "up" && m.button) setDragging(false);
    return accepted;
  };
  /** Send a right click; vibrate ONLY if it was actually delivered to the PC. */
  const sendRightClick = () => {
    if (send({ type: "click", button: "right" })) navigator.vibrate?.(15);
  };
  const targetRightClick = useTargetRightClick(
    (x, y) => { moveAbsFromClient(x, y); flushMove(); }, sendRightClick,
  );
  useEffect(() => {
    if (!connected) targetRightClick.cancel();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected]);
  // A real keyboard on this device goes to the PC key by key (physicalKeyboard.ts).
  // On a desktop browser the hidden typing field forwards real keys too, so
  // shortcuts work while it has focus; phones keep their IME path there.
  const finePointer = typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: fine)").matches;
  const physicalKeys = usePhysicalKeyboard({
    active: connected && !inputLocked && !notesOpen,
    send,
    ghost: () => kbdRef.current,
    takeGhost: () => finePointer && !isQuestBrowser() && kbMode === "direct",
  });
  const showPcKeys = (finePointer || physicalKeys.seen) && !isQuestBrowser();
  // First frame received (video decoded or a canvas frame drawn) → hide the
  // app-icon "connecting" placeholder that fills the ~1s gap before pixels arrive.
  const [hasFrame, setHasFrame] = useState(false);

  // Floating compose bar: the hidden text field is ALWAYS mounted (so both the
  // auto-keyboard on PC focus and the collapsed floating keyboard button work,
  // regardless of dock state); `typing` reveals the compose chrome.
  const [typing, setTyping] = useState(false);
  // Live mirror of the ghost field so the compose bar shows WHAT you've typed
  // (not just a generic hint) — essential in buffered mode where nothing appears
  // on the PC until Send.
  const [composeText, setComposeText] = useState("");
  // Pinned keys/shortcuts → small, semi-transparent floating quick buttons pinned
  // to the screen edge so they're always one tap away without opening the dock.
  // Pinned keys/shortcuts/actions — free placement + per-pin chrome styles.
  const [chrome, setChrome] = useState<ControlChrome>(() => loadControlChrome());
  /** Functional persist — never clobber concurrent pin moves / other style edits. */
  const updateChrome = (fn: (prev: ControlChrome) => ControlChrome) => {
    setChrome((prev) => {
      const next = fn(prev);
      saveControlChrome(next);
      return next;
    });
  };
  const pinned = chrome.pinned;
  const pinLayout = chrome.layout;
  const [pinEdit, setPinEdit] = useState<null | { id: string; title: string; initial: PinStyle }>(null);
  const pinLayerRef = useRef<HTMLDivElement | null>(null);
  const reducedMotion = useReducedMotion();
  // Pin-edit mode: tap catalog to pin/unpin; drag floating pins; long-press/gear = style editor.
  const [pinMode, setPinMode] = useState(false);
  const togglePin = (id: string) => {
    navigator.vibrate?.(10);
    updateChrome((prev) => {
      const next = { ...prev };
      if (prev.pinned.includes(id)) {
        next.pinned = prev.pinned.filter((p) => p !== id);
        const layout = { ...prev.layout };
        delete layout[id];
        next.layout = layout;
        // Keep styles so re-pinning restores the customized look.
      } else {
        if (prev.pinned.length >= 24) return prev;
        next.pinned = [...prev.pinned, id];
        if (!prev.layout[id]) {
          next.layout = {
            ...prev.layout,
            [id]: { x: 90, y: Math.min(82, 16 + prev.pinned.length * 9) },
          };
        }
      }
      return next;
    });
  };
  /** Write an absolute toolbar scale (the slider); `bump` still cycles on tap. */
  const setToolbarScale = (id: ToolbarId, scale: number) => {
    updateChrome((prev) => {
      const prevTb = prev.toolbars[id];
      return {
        ...prev,
        toolbars: {
          ...prev.toolbars,
          [id]: {
            order: prevTb?.order ?? [],
            hidden: prevTb?.hidden ?? [],
            density: prevTb?.density ?? "comfy",
            scale: clampToolbarScale(scale),
          },
        },
      };
    });
  };
  /** Which toolbar's scale popover is open (only one at a time). */
  const [scaleChipOpen, setScaleChipOpen] = useState<ToolbarId | null>(null);
  // Outside tap closes it — mirrors the top-bar zoom chip's behaviour.
  useEffect(() => {
    if (!scaleChipOpen) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t?.closest("[data-scale-chip]")) setScaleChipOpen(null);
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [scaleChipOpen]);
  const setPinLayoutPos = (id: string, x: number, y: number) => {
    updateChrome((prev) => ({ ...prev, layout: { ...prev.layout, [id]: { x, y } } }));
  };
  const scrollPadLayerRef = useRef<HTMLDivElement | null>(null);
  const scrollPad = chrome.scrollPad;
  const scrollSpeed = chrome.scrollSpeed;
  const patchScrollPad = (patch: Partial<ScrollPadPrefs>) => {
    updateChrome((prev) => ({ ...prev, scrollPad: { ...prev.scrollPad, ...patch } }));
  };
  // Gestures read the speed from a ref: the wheel listener and the pointer
  // handlers are installed once, and a stale closure here would silently pin the
  // speed to whatever it was at mount.
  const scrollSpeedRef = useRef(scrollSpeed);
  scrollSpeedRef.current = scrollSpeed;
  /** Finger px per wheel notch at the current speed (higher speed = shorter throw). */
  const scrollStepPx = () => Math.max(4, SCROLL_STEP / scrollSpeedRef.current);

  // Natural hold: while a finger is down on a holdable key (has `wire`), we send
  // keydown and keep it in `heldKeys` for highlight; keyup on release. No manual
  // "Hold mode" toggle — press-and-hold is the normal gesture. Sticky modifiers
  // still latch via `mods` (they're meant to stay down across other taps).
  const [heldKeys, setHeldKeys] = useState<Set<string>>(new Set());
  const heldKeysRef = useRef<Set<string>>(new Set());
  const [heldMouse, setHeldMouse] = useState<Set<"left" | "right" | "middle">>(new Set());
  const heldMouseRef = useRef(heldMouse);
  useEffect(() => {
    heldKeysRef.current = heldKeys;
  }, [heldKeys]);
  useEffect(() => {
    heldMouseRef.current = heldMouse;
  }, [heldMouse]);
  const pressHold = (wire: string) => {
    if (heldKeysRef.current.has(wire)) return;
    if(!send({ type: "keydown", name: wire }))return;
    navigator.vibrate?.(6);
    setHeldKeys((prev) => {
      const next = new Set(prev);
      next.add(wire);
      return next;
    });
  };
  const releaseHold = (wire: string) => {
    if (!heldKeysRef.current.has(wire)) return;
    send({ type: "keyup", name: wire });
    setHeldKeys((prev) => {
      const next = new Set(prev);
      next.delete(wire);
      return next;
    });
  };
  const pressMouseHold = (btn: "left" | "right" | "middle") => {
    if (heldMouseRef.current.has(btn)) return;
    // Don't double-down if sticky drag-lock already has LMB down.
    if (btn === "left" && dragLock) return;
    if(!send({ type: "down", button: btn }))return;
    navigator.vibrate?.(6);
    setHeldMouse((prev) => new Set(prev).add(btn));
  };
  const releaseMouseHold = (btn: "left" | "right" | "middle") => {
    if (!heldMouseRef.current.has(btn)) return;
    send({ type: "up", button: btn });
    setHeldMouse((prev) => {
      const next = new Set(prev);
      next.delete(btn);
      return next;
    });
  };
  const releaseAllHeld = () => {
    heldKeysRef.current.forEach((w) => send({ type: "keyup", name: w }));
    heldMouseRef.current.forEach((b) => send({ type: "up", button: b }));
    navigator.vibrate?.(12);
    setHeldKeys(new Set());
    setHeldMouse(new Set());
  };
  // Never strand a held key/button on the PC: release everything when the screen unmounts.
  useEffect(
    () => () => {
      heldKeysRef.current.forEach((w) => link.send({ type: "keyup", name: w }));
      heldMouseRef.current.forEach((b) => link.send({ type: "up", button: b }));
    },
    [link],
  );

  // Custom shortcuts (user-defined chords), persisted separately from builtins.
  const [customShortcuts, setCustomShortcuts] = useState<CustomShortcut[]>(loadCustomShortcuts);
  useEffect(() => {
    localStorage.setItem("gt.remote.customShortcuts", JSON.stringify(customShortcuts));
  }, [customShortcuts]);
  const [addingShortcut, setAddingShortcut] = useState(false);
  const [draftLabel, setDraftLabel] = useState("");
  const [draftMods, setDraftMods] = useState<Set<Mod>>(() => new Set(["ctrl"]));
  const [draftKey, setDraftKey] = useState("c");
  const resetDraft = () => {
    setDraftLabel("");
    setDraftMods(new Set(["ctrl"]));
    setDraftKey("c");
  };
  const saveCustomShortcut = () => {
    const id = `custom-${Date.now()}`;
    const label = draftLabel.trim() || undefined;
    const mods = ALL_MODS.filter((m) => draftMods.has(m));
    setCustomShortcuts((prev) => [...prev, { id, label, mods, key: draftKey }]);
    setAddingShortcut(false);
    resetDraft();
    navigator.vibrate?.(10);
  };
  const deleteCustomShortcut = (id: string) => {
    setCustomShortcuts((prev) => prev.filter((c) => c.id !== id));
    updateChrome((prev) => {
      const pid = `s:${id}`;
      const layout = { ...prev.layout };
      delete layout[pid];
      const styles = { ...prev.styles };
      delete styles[pid];
      return {
        ...prev,
        pinned: prev.pinned.filter((p) => p !== pid),
        layout,
        styles,
      };
    });
    navigator.vibrate?.(12);
  };

  // View transform: refs drive the hot gesture path, state mirrors it for render.
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  // The remote cursor's POSITION is not React state: it moves on every pointer
  // event (90–120 Hz), and as state each move re-rendered this entire ~4,800-line
  // screen once per animation frame — on the same WebView main thread that
  // receives, reassembles and feeds every video frame and audio packet. Its DOM
  // node is positioned imperatively instead (placeCursorEl); only zoom/pan (rare)
  // and the cursor's shape remain state.
  const cursorElRef = useRef<HTMLDivElement | null>(null);
  const committedView = useRef({ zoom: 1, x: 0, y: 0 });
  /** Renders of this screen (the HUD shows renders/s — a UI-thread health signal). */
  const renderCount = useRef(0);
  renderCount.current++;
  const [zoomOpen, setZoomOpen] = useState(false);
  const zoomRef = useRef(1);
  const panRef = useRef({ x: 0, y: 0 });
  const cursorRef = useRef({ x: 0.5, y: 0.5 });
  const layoutRef = useRef<Layout | null>(null);
  const natRef = useRef({ w: 0, h: 0 });

  // Full streaming soft-spot (stats Tune panel + Quality dock). One object so
  // host pipeline + guest JB stay in sync with localStorage.
  const [tune, setTune] = useState<StreamTune>(() => loadStreamTune());
  const [tuneOpen, setTuneOpen] = useState(false);
  const [appearanceOpen,setAppearanceOpen]=useState(false);
  /** Per-knob explanations in the Tune panel — on by default; power users can fold them away. */
  const [tuneHints, setTuneHints] = useState(true);
  const patchTune = (partial: Partial<StreamTune>) => {
    setTune((prev) => {
      const next = { ...prev, ...partial };
      saveStreamTune(next);
      link.applyStreamTune?.(next);
      return next;
    });
  };
  const resetTuneToDefaults = () => {
    const t = link.resetStreamDefaults?.() ?? resetStreamTune();
    setTune(t ?? resetStreamTune());
  };
  // Legacy aliases used by the Quality dock row.
  const streamQ = {
    maxW: tune.maxW,
    quality: tune.jpeg,
    fps: tune.fps,
    bitrate: tune.bitrateKbps,
  };
  const setStreamQ = (updater: (p: typeof streamQ) => typeof streamQ) => {
    const next = updater(streamQ);
    patchTune({ maxW: next.maxW, jpeg: next.quality, fps: next.fps, bitrateKbps: next.bitrate });
  };
  const contentMode = tune.contentMode;
  const setContentMode = (m: ContentMode) => patchTune({ contentMode: m });
  const [showStats, setShowStats] = useState(false);
  /** Long labels + a plain-language line per stat. Off by default — the dense grid
   *  is the at-a-glance view; this is the "what does JB tgt/min even mean" view. */
  const [statsVerbose, setStatsVerbose] = useState(false);
  /** Compact stats strip: header row only (mode badges, fps, lag, bitrate).
   *  Persisted — whoever collapses the HUD wants it to stay collapsed. */
  const [statsCompact, setStatsCompact] = useState(() => {
    try {
      return localStorage.getItem("gt.statsCompact") !== "0";
    } catch {
      return true;
    }
  });
  const toggleStatsCompact = () => {
    setStatsCompact((c) => {
      try {
        localStorage.setItem("gt.statsCompact", c ? "0" : "1");
      } catch {
        /* private mode */
      }
      return !c;
    });
  };
  /** "Copy diag" feedback: flips to true for a beat after a successful copy. */
  const [diagCopied, setDiagCopied] = useState(false);
  /** "Host log" (stream journal) copy feedback in the artifact row. */
  const [streamLogCopied, setStreamLogCopied] = useState(false);
  const copyDiagnostics = async () => {
    // Everything a bug report needs, phone-side: the native bridge's full dump
    // (device, decoder inventory, view stack above the hole punch, lifecycle
    // journal) plus the JS view of the session. Works even when nothing has
    // failed — the "decodes fine but the screen is black" class of bug never
    // raises an error toast, so this button is its only evidence channel.
    const { dumpNativeDecoderDiag } = await import("../nativeDecoder");
    const native = await dumpNativeDecoderDiag();
    // The host's stream-pipeline flight recorder: every backpressure pause,
    // frame drop, IDR request (with reason) and bitrate move — the "why did it
    // artifact?" half of the story that phone-side stats can't see.
    let hostLog = "";
    try {
      const r = await apiGet<{ log?: string }>("/api/remote/streamlog", 4000);
      hostLog = r?.log ?? "";
    } catch {
      /* LAN mode or an old host without the endpoint */
    }
    const lines = [
      `GameTracker Remote diagnostics @ ${new Date().toISOString()}`,
      `ua: ${navigator.userAgent}`,
      `screen: ${window.innerWidth}x${window.innerHeight} dpr=${window.devicePixelRatio}`,
      `path: ${wcStats ? (wcStats.native ? "DIRECT native MediaCodec" : "DIRECT WebCodecs") : hasStream ? "RTC" : "LAN"}`,
      `fps=${fps} res=${res || "?"}`,
      wcStats ? `wc: ${JSON.stringify(wcStats)}` : "wc: null",
      net ? `rtc: ${JSON.stringify(net)}` : "rtc: null",
      audioStats ? `audio: ${JSON.stringify(audioStats)}` : "audio: null",
      hostStats ? `host: ${JSON.stringify(hostStats)}` : "host: null",
      "",
      hitchFormat(),
      hostLog ? `\n${hostLog}` : "",
      native ? `\n${native}` : "",
    ];
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setDiagCopied(true);
      window.setTimeout(() => setDiagCopied(false), 1500);
    } catch {
      /* clipboard denied — the toast path still works */
    }
  };
  const [fps, setFps] = useState(0);
  const [res, setRes] = useState("");
  const frameTimes = useRef<number[]>([]);
  // Debug telemetry: host capture pipeline + decode-side WebRTC stats.
  const [hostStats, setHostStats] = useState<HostStats | null>(null);
  const [net, setNet] = useState<NetStats | null>(null);
  const [wcStats, setWcStats] = useState<WcStats | null>(null);
  const [audioStats, setAudioStats] = useState<AudioStats | null>(null);
  const prodRef = useRef<{ frames: number; at: number } | null>(null);
  const netRef = useRef<{ bytes: number; at: number; jbDelay: number; jbCount: number; decT: number; decoded: number } | null>(null);
  const hostSkipRef = useRef(-1);
  /** Cumulative encoder-pause events — hitch when they jump (radio stall, not a drop). */
  const hostPauseRef = useRef(-1);
  const audioUnderrunRef = useRef(0);

  // Multi-monitor.
  const [discoveredMonitors, setMonitors] = useState<RemoteMonitor[]>([]);
  const monitors=remoteHandshake?.layout.displays??discoveredMonitors;
  const [legacyMonitorIdx, setMonitorIdx] = useState(0);
  // Epoch-based switches commit a display ID, not a legacy monitor event. The
  // button must follow that displayed ID on every switch, including rollback.
  const monitorIdx=monitors.find(d=>d.id===selectedDisplay)?.index??legacyMonitorIdx;
  const persistCurrentView=()=>{
    const identity=displayedViewRef.current;
    if(!identity||popoutMonitor!=null||pipActiveRef.current||link.viewChanging?.()||restoredViewSession.current!==identity.sessionId)return;
    saveView({version:1,mode:identity.view.mode,selectedDisplayId:selectedDisplayRef.current,zoom:zoomRef.current,panX:panRef.current.x,panY:panRef.current.y});
  };
  const selectDisplayId=(id:string)=>{
    const view=displayedViewRef.current?.view;if(!view?.displays.some(d=>d.id===id)||selectedDisplayRef.current===id)return;
    selectedDisplayRef.current=id;setSelectedDisplay(id);const display=view.displays.find(d=>d.id===id);if(display)setMonitorIdx(display.index);
    reportRemoteViewport();
    persistCurrentView();
  };
  const identifyDisplay=(x:number,y:number)=>{
    const view=displayedViewRef.current?.view;if(view?.mode!=='all')return;
    const point=frameToDesktop(view.source,{x,y});const display=point?displayAt(view.displays,point):undefined;if(display)selectDisplayId(display.id);
  };
  const reportRemoteViewport=()=>{
    const identity=displayedViewRef.current,vp=viewportRef.current;if(!identity||!vp)return;const view=identity.view,rect=vp.getBoundingClientRect();
    const content=videoContentRect(view.width,view.height,{width:rect.width,height:rect.height,zoom:zoomRef.current,panX:panRef.current.x,panY:panRef.current.y});
    const ids=visibleDisplayIds(view,content,{x:0,y:0,width:rect.width,height:rect.height});const selected=view.displays.some(d=>d.id===selectedDisplayRef.current)?selectedDisplayRef.current:view.selectedDisplayId;
    // The PC's viewing-area lens: what is actually on screen, above the keyboard.
    const viewRect=visibleDesktopRect(view,content,{x:0,y:0,width:rect.width,height:Math.max(1,rect.height-imeOverlap(vp))});
    const report={mode:view.mode,epoch:view.epoch,selectedDisplayId:selected,visibleDisplayIds:ids,viewRect},key=JSON.stringify(report);if(lastViewportReport.current===key)return;lastViewportReport.current=key;link.reportView?.(report);
  };
  const requestCaptureMode=(mode:'single'|'all',id=selectedDisplayRef.current)=>{
    const current=displayedViewRef.current;if(!current||!id)return false;
    if(current.view.mode==='all'&&mode==='single')allViewportRef.current={zoom:zoomRef.current,pan:{...panRef.current},selected:selectedDisplayRef.current};
    const saved=mode==='all'?allViewportRef.current:null;
    pendingViewportRef.current={mode,selected:id,zoom:saved?.zoom??1,pan:saved?{...saved.pan}:{x:0,y:0}};
    rememberViewport(current);const sent=link.requestView?.(mode,id,streamQ.maxW)??false;if(sent)restoredViewSession.current=current.sessionId;else pendingViewportRef.current=null;return sent;
  };
  const cameraKey=(identity:CaptureIdentity)=>{const v=identity.view;return JSON.stringify([v.layoutRevision,v.mode,v.source,v.mode==='single'?v.selectedDisplayId:'']);};
  const rememberViewport=(identity=displayedViewRef.current)=>{if(!identity)return;const cache=viewportCache.current;cache.set(cameraKey(identity),{zoom:zoomRef.current,pan:{...panRef.current},selected:selectedDisplayRef.current});while(cache.size>8)cache.delete(cache.keys().next().value!);};
  const stageViewport=(identity:CaptureIdentity)=>{
    const key=`${identity.sessionId}:${identity.view.epoch}`;if(stagedViewport.current===key)return;stagedViewport.current=key;
    const pending=pendingViewportRef.current;const requested=pending&&identity.view.mode===pending.mode&&(pending.mode==='all'||identity.view.selectedDisplayId===pending.selected)?pending:null;
    const camera=requested??viewportCache.current.get(cameraKey(identity));
    zoomRef.current=camera?.zoom??1;panRef.current=camera?{...camera.pan}:{x:0,y:0};
    const selected=camera&&identity.view.displays.some(d=>d.id===camera.selected)?camera.selected:identity.view.selectedDisplayId;selectedDisplayRef.current=selected;setSelectedDisplay(selected);commitView();if(requested)pendingViewportRef.current=null;
  };
  const retainPicture=()=>{
    if(wcNativeRef.current)return;const vp=viewportRef.current;if(!vp)return;const rect=vp.getBoundingClientRect(),video=videoRef.current,canvas=canvasRef.current;
    const source=wcActiveRef.current?canvas:video;if(!source)return;const width=source instanceof HTMLVideoElement?source.videoWidth:source.width,height=source instanceof HTMLVideoElement?source.videoHeight:source.height;
    if(source instanceof HTMLVideoElement&&source.readyState<2)return;
    transitionPicture.current?.retain(source,width,height,{width:rect.width,height:rect.height,zoom:zoomRef.current,panX:panRef.current.x,panY:panRef.current.y});
  };
  const finishRtcPicture=(epoch:EpochStream,video:HTMLVideoElement)=>{
    if(revealingPeer.current===epoch.peerId||presentedPeer.current===epoch.peerId)return;revealingPeer.current=epoch.peerId;stageViewport(epoch.identity);
    transitionPicture.current?.finish(()=>videoRef.current===video&&video.srcObject===epoch.stream&&link.epochStream?.()?.peerId===epoch.peerId,()=>{
      revealingPeer.current='';clearNativeTransition();if(link.presentedRtcView?.(epoch.peerId,video))presentedPeer.current=epoch.peerId;
    });
    setNativeRetained(false);
  };
  useEffect(()=>()=>{transitionPicture.current?.dispose();clearNativeTransition();},[]);
  useLayoutEffect(()=>{reportRemoteViewport();},[appliedView,selectedDisplay,zoom,pan,pipView,gameMode,immersive,topCollapsed,dockCollapsed,kbInset]);
  useLayoutEffect(()=>{
    const v=videoRef.current;if(!epochStream||!v)return;let retired=false,callback=0;
    pendingStreamRef.current=epochStream.stream;v.srcObject=epochStream.stream;v.muted=true;void v.play().catch(()=>{});
    if(v.requestVideoFrameCallback)callback=v.requestVideoFrameCallback(()=>{
      if(retired||v.srcObject!==epochStream.stream||link.epochStream?.()?.peerId!==epochStream.peerId)return;
      onVideoSized();setHasFrame(true);
      finishRtcPicture(epochStream,v);
    });
    return()=>{retired=true;if(callback)v.cancelVideoFrameCallback?.(callback);};
  },[epochStream?.peerId]);

  // Controller mode: forward a physical gamepad attached to the phone to a virtual
  // Xbox pad on the PC so games are playable. `padAvailable` reflects whether the
  // PC has the ViGEmBus driver (null = not yet probed / answered).
  const [controllerOn, setControllerOn] = useState(false);
  const [padConnected, setPadConnected] = useState(false);
  const [padName, setPadName] = useState("");
  const [padAvailable, setPadAvailable] = useState<boolean | null>(null);

  const activeQuality = useMemo<QualitySettings>(
    () => ({
      maxW: tune.maxW,
      quality: tune.jpeg,
      fps: tune.fps,
      adaptiveFps: tune.adaptiveFps,
      bitrate: tune.bitrateKbps,
      mode: tune.contentMode,
      jpegCap: tune.jpegCap,
      bitrateHeadroom: tune.bitrateHeadroom,
      minBitrateKbps: tune.minBitrateKbps,
      startBitrateKbps: tune.startBitrateKbps,
      pace: tune.pace,
      wcKeyMs: tune.wcKeyMs,
      wcBufKB: tune.wcBufKB,
      wcQueueMax: tune.wcQueueMax,
      hostNvenc: tune.hostNvenc,
      nvencFast: tune.nvencFast,
      audioHostMs: tune.audioHostMs,
      abrV2: tune.abrV2,
      abrGradient: tune.abrGradient,
      codec: tune.codec,
      encPreset: tune.encPreset,
      encMultipass: tune.encMultipass,
      videoTransport: tune.videoTransport,
      // Picture-in-picture: the window is a few hundred px wide, so ask for a light
      // stream instead of decoding (and sending) 1080p60 into it. Resolution and
      // fps changes rebuild the PC encoder and our decoder (one keyframe each way).
      ...((pipView||pipOn) && tune.pipLite
        ? {
            maxW: Math.min(tune.maxW, PIP_MAX_W),
            fps: Math.min(tune.fps, PIP_MAX_FPS),
            bitrate: tune.bitrateKbps > 0 ? Math.min(tune.bitrateKbps, PIP_MAX_KBPS) : tune.bitrateKbps,
          }
        : {}),
    }),
    [tune, pipView,pipOn],
  );

  // Push guest-side JB / preferDirect as soon as the link is up.
  useEffect(() => {
    link.applyStreamTune?.(tune);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [link]);

  // ----- frame + status lifecycle -----
  useEffect(() => {
    const clearDecoderMessage=()=>{
      if(decoderMsgTimer.current!==null){window.clearTimeout(decoderMsgTimer.current);decoderMsgTimer.current=null;}
      setDecoderMsg(msg=>msg?.source==='decoder'?null:msg);
    };
    link.onStatus((c) => {
      setConnected(c);
      if(!c){clearDecoderMessage();setDecoderMsg(null);}
      if (c) {
        hitchReset();
        hostSkipRef.current = -1;
        hostPauseRef.current = -1;
        audioUnderrunRef.current = 0;
      }
    });
    // Hitches are shown inside the Stream stats HUD (HitchSection polls the
    // journal) — the old always-on toast covered the video and outstayed its
    // welcome on links that hitch often.
    const unsubProgress = link.onProgress?.(setProgress);
    const bindStream = (stream: MediaStream, force = false) => {
      pendingStreamRef.current = stream;
      const epoch=link.epochStream?.();if(epoch&&epoch.stream===stream){retainPicture();revealingPeer.current='';setEpochStream(epoch);setHasStream(true);return;}
      const v = videoRef.current;
      if (!v) return;
      if (force || v.srcObject !== stream) v.srcObject = stream;
      setHasStream(true);
      // Video element stays muted forever — PC sound rides audioRef.
      v.muted = true;
      stream.addEventListener?.("addtrack", () => {
        /* video-only stream */
      });
      v.play?.().catch(() => {});
      // Persistent tracks can already have a decoded frame before remount, in
      // which case no new loadeddata edge is guaranteed.
      if (v.readyState >= 2 && v.videoWidth > 0) setHasFrame(true);
      else v.requestVideoFrameCallback?.(() => setHasFrame(true));
    };
    // Cloud: the screen arrives as a hardware-decoded WebRTC video track.
    const unsubStream = link.onStream((stream) => bindStream(stream, true));
    const unsubAudio = link.onAudioStream?.((stream) => {
      setHasAudio(!!stream && stream.getAudioTracks().length > 0);
      const a = audioRef.current;
      if (!a) return;
      a.srcObject = stream;
      // ImmersiveScreen owns PC sound while WebXR is up (avoids double audio).
      a.muted = !soundOnRef.current || isImmersiveActive();
      if (soundOnRef.current && !isImmersiveActive()) a.play?.().catch(() => retryAudioOnGesture(a));
    });
    const restoreRemoteView=()=>{
      const handshake=link.remoteHandshake?.()??null;setRemoteHandshake(handshake);
      if(!handshake||popoutMonitor!=null||pipActiveRef.current||!supportsRemote(handshake,'all-screens-v1')||restoredViewSession.current===handshake.sessionId)return;
      const saved=readView();
      const available=handshake.layout.displays.some(d=>d.id===saved.selectedDisplayId);
      const selected=available?saved.selectedDisplayId!:handshake.view.selectedDisplayId;
      pendingViewportRef.current={mode:saved.mode,selected,zoom:available?saved.zoom:1,pan:available?{x:saved.panX,y:saved.panY}:{x:0,y:0}};
      const current=link.appliedView?.();
      if(current&&current.view.mode===saved.mode&&current.view.selectedDisplayId===selected&&!link.viewChanging?.()){
        restoredViewSession.current=handshake.sessionId;stagedViewport.current='';stageViewport(current);persistCurrentView();return;
      }
      if(saved.mode!==handshake.view.mode||selected!==handshake.view.selectedDisplayId){
        // A refused send synchronously republishes the old displayed view. Do
        // not allow that callback to overwrite the saved monitor being restored.
        if(link.requestView?.(saved.mode,selected,streamQ.maxW))restoredViewSession.current=handshake.sessionId;
        else pendingViewportRef.current=null;
      }else restoredViewSession.current=handshake.sessionId;
    };
    // Host events: auto-pop the keyboard on PC text-field focus + capture telemetry.
    const unsubEvent = link.onEvent((e) => {
      if(e.event==='remote-capabilities'){
        restoreRemoteView();
      }
      else if(e.event==='remote-view'){
        if(e.pending){rememberViewport();retainPicture();}
        setViewChanging(!!e.changing);const identity=e.applied as CaptureIdentity|null;
        if(identity){displayedViewRef.current=identity;setAppliedView(identity);
          if(!identity.view.displays.some(d=>d.id===selectedDisplayRef.current)||identity.view.mode==='single'){selectedDisplayRef.current=identity.view.selectedDisplayId;setSelectedDisplay(identity.view.selectedDisplayId);}
          const pending=pendingViewportRef.current;if(pending&&identity.view.mode===pending.mode&&(pending.mode==='all'||identity.view.selectedDisplayId===pending.selected)){zoomRef.current=pending.zoom;panRef.current={...pending.pan};if(identity.view.displays.some(d=>d.id===pending.selected)){selectedDisplayRef.current=pending.selected;setSelectedDisplay(pending.selected);}pendingViewportRef.current=null;commitView();}
          reportRemoteViewport();
          if(!e.changing)persistCurrentView();
        }
      }else if(e.event==='remote-view-applied'){restoreRemoteView();reportRemoteViewport();persistCurrentView();}
      else if(e.event==='remote-view-error'){setDecoderMsg({text:String(e.message??'View change failed'),detail:'',source:'view'});}
      else if(e.event==='remote-view-recovered'){setDecoderMsg(msg=>msg?.source==='view'?null:msg);}
      else if(e.event==='native-view-frame'){
        const identity=e.identity as CaptureIdentity;nativeViewRef.current=identity;natRef.current={w:identity.view.width,h:identity.view.height};stageViewport(identity);syncNativeSurface();
      }else if(e.event==='native-view-visible'){
        const identity=e.identity as CaptureIdentity;if(!sameCapture(nativeViewRef.current,identity))return;
        syncNativeSurface(true);transitionPicture.current?.finish(()=>wcNativeRef.current&&sameCapture(nativeViewRef.current,identity),()=>link.presentedDirectView?.(identity));
      }
      if (e.event === "focus") handleFocusEvent(!!(e as { textField?: boolean }).textField);
      else if (e.event === "cursor") {
        const cur = e as { kind?: string; x?: number; y?: number; selectedDisplayId?:string; source?: "desktop" | "remote" };
        setCursorKind(String(cur.kind || "arrow"));
        if(cur.selectedDisplayId&&displayedViewRef.current?.view.mode==='all')selectDisplayId(cur.selectedDisplayId);
        if (cur.source !== "remote" && Number.isFinite(cur.x) && Number.isFinite(cur.y)) {
          followHostCursor(cur.x!, cur.y!);
        }
      }
      else if (e.event === "gamepad") setPadAvailable(!!(e as { available?: boolean }).available);
      else if (e.event === "wc") {
        // Direct-video path toggled: swap the render surface (canvas ↔ video).
        // `native` = MediaCodec → Surface (APK); canvas stays for hit-testing only.
        const active = !!(e as { active?: boolean }).active;
        const native = !!(e as { native?: boolean }).native;
        retainPicture();
        if(wcNativeRef.current&&!native){setNativeRetained(true);setCanvasReady(false);}
        setWcActive(active);
        setWcNative(active && native);
        if (active) setHasFrame(native); // Surface paints without a VideoFrame callback
        if (!active) setWcNative(false);
      } else if (e.event === "decoder") {
        const state = String((e as { state?: string }).state || "");
        const reason = String((e as { reason?: string }).reason || "");
        const detail = String((e as { detail?: string }).detail || "");
        if (state === "fallback" || state === "error") {
          setDecoderMsg({ text: reason || "Decoder issue — check Tune → Phone decoder", detail,source:'decoder' });
          if (decoderMsgTimer.current) window.clearTimeout(decoderMsgTimer.current);
          // With a diagnostic attached, linger long enough to read/copy it.
          decoderMsgTimer.current = window.setTimeout(() => {decoderMsgTimer.current=null;setDecoderMsg(msg=>msg?.source==='decoder'?null:msg);}, detail ? 20000 : 6000);
        } else if (state === "recovered") {
          clearDecoderMessage();
        }
      } else if (e.event === "amode") {
        // DIRECT audio owns playback — mute the RTC <audio> so we don't double.
        const mode = (e as { mode?: string }).mode;
        const a = audioRef.current;
        if (mode === "pcm") {
          if (a) a.muted = true;
          link.setAudioMuted?.(!soundOnRef.current || isImmersiveActive());
        } else if (a) {
          a.muted = !soundOnRef.current || isImmersiveActive();
          if (soundOnRef.current && !isImmersiveActive()) a.play?.().catch(() => retryAudioOnGesture(a));
        }
      } else if (e.event === "auth" && (e as { state?: string }).state === "ok") {
        // Capture just started on the existing track — force a rebind + play.
        const s = pendingStreamRef.current;
        if (s) bindStream(s, true);
      } else if (e.event === "capstats") {
        const cs = (e as { stats?: RemoteCaptureStats; rtc?: HostRtcStats }).stats;
        if (!cs) return;
        const rtc = (e as { rtc?: HostRtcStats }).rtc;
        const wc = (e as { wc?: HostWcStats }).wc;
        const audio = (e as { audio?: HostAudioStats }).audio;
        const now = performance.now();
        const prev = prodRef.current;
        let producedFps: number | undefined;
        if (prev && now > prev.at) {
          const df = cs.producedFrames - prev.frames;
          if (df >= 0) producedFps = Math.round((df * 1000) / (now - prev.at));
        }
        prodRef.current = { frames: cs.producedFrames, at: now };
        // Hard drops (4× channel budget) still break H.264 refs — rare after the
        // pre-encode pause fix. Soft backpressure now pauses the encoder instead.
        const skipped = wc?.skipped ?? 0;
        const prevSkipped = hostSkipRef.current;
        if (prevSkipped >= 0 && skipped > prevSkipped) {
          hitchNote("host-drop", `host hard-dropped ${skipped - prevSkipped} frame(s) (total ${skipped})`, {
            delta: skipped - prevSkipped,
            skipped,
          });
        }
        hostSkipRef.current = skipped;
        const paused = wc?.paused ?? 0;
        const prevPaused = hostPauseRef.current;
        if (prevPaused >= 0 && paused > prevPaused) {
          hitchNote("host-pause", `encoder paused ×${paused - prevPaused} (total ${paused}${wc?.pausedNow ? ", still paused" : ""})`, {
            delta: paused - prevPaused,
            paused,
            pausedNow: !!wc?.pausedNow,
            adaptKbps: wc?.adaptKbps ?? 0,
            bufKB: wc?.bufKB ?? 0,
          });
        }
        hostPauseRef.current = paused;
        setHostStats({ ...cs, producedFps, rtc, wc, audio });
        // Native Surface path never gets VideoFrame sizes — seed letterbox from host out res.
        if (wcNativeRef.current && cs.outW > 0 && cs.outH > 0) {
          const w = nativeViewRef.current?.view.width??cs.outW;
          const h = nativeViewRef.current?.view.height??cs.outH;
          natRef.current = { w, h };
          const canvas = canvasRef.current;
          if (canvas && (canvas.width !== w || canvas.height !== h)) {
            canvas.width = w;
            canvas.height = h;
          }
          setRes(`${w}×${h}`);
          setHasFrame(true);
          // `natRef` is a ref, so this never re-renders and the layout effect
          // that positions the Surface won't re-run on its own. Re-sync here or
          // the Surface keeps whatever geometry it was given before the aspect
          // was known — on the native path that's the pre-first-frame fallback.
          // Also re-sync on every tick: bounds calls are de-duplicated (see
          // nativeDecoder.setNativeDecoderBounds), so this costs one rect read
          // unless something changed — and it heals the geometry within 500ms
          // after a decoder re-init (Java forgets its desired rect on init).
          syncNativeSurface();
        }
      }
    });
    // The handshake may precede mounting Control; onEvent does not replay it.
    restoreViewRef.current=restoreRemoteView;
    restoreRemoteView();
    return () => {
      if(restoreViewRef.current===restoreRemoteView)restoreViewRef.current=null;
      if(viewRaf.current!=null){cancelAnimationFrame(viewRaf.current);viewRaf.current=null;}
      unsubProgress?.();
      unsubStream?.();
      unsubAudio?.();
      unsubEvent?.();
      clearDecoderMessage();
      setDecoderMsg(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [link]);

  // Wi-Fi low-latency lock + keep-screen-on for exactly as long as the remote
  // screen is open. Android Wi-Fi power save parks the radio between beacons
  // when traffic looks idle; inbound video then arrives in bursts — the
  // periodic 100–700 ms frame gaps (with healthy RTT in between) the hitch log
  // kept recording on the moto g57. No-op outside the Tauri companion shell.
  //
  // Released again the moment nothing is on screen: this used to be held for as
  // long as the Control screen stayed MOUNTED, which meant an eight-hour
  // background sit kept the Wi-Fi radio out of power save for a session nobody
  // was watching. PiP and immersive VR still count as on-screen.
  //
  // Release is debounced by the same grace the host-encoder idle uses: a PiP
  // enter/exit briefly reads as "hidden, not PiP", and dropping the lock plus
  // the 120 Hz display mode there cost a radio power-save round trip and a
  // display mode switch on every transition — part of the resume hitch.
  useEffect(() => {
    const w = window as Window & { __GT_PIP_ACTIVE__?: boolean };
    const onScreen = () => !document.hidden || !!w.__GT_PIP_ACTIVE__ || isImmersiveActive();
    let held: boolean | null = null;
    let releaseTimer: number | null = null;
    const set = (on: boolean) => {
      if (held === on) return;
      held = on;
      void setStreamPowerActive(on);
    };
    const apply = () => {
      if (onScreen()) {
        if (releaseTimer !== null) {
          window.clearTimeout(releaseTimer);
          releaseTimer = null;
        }
        set(true);
        return;
      }
      if (releaseTimer !== null) return;
      releaseTimer = window.setTimeout(() => {
        releaseTimer = null;
        if (!onScreen()) set(false);
      }, POWER_IDLE_GRACE_MS);
    };
    apply();
    document.addEventListener("visibilitychange", apply);
    window.addEventListener("gt:pip", apply);
    const unsub = onImmersiveActiveChange(apply);
    return () => {
      document.removeEventListener("visibilitychange", apply);
      window.removeEventListener("gt:pip", apply);
      unsub?.();
      if (releaseTimer !== null) window.clearTimeout(releaseTimer);
      void setStreamPowerActive(false);
    };
  }, []);

  // Keep MediaCodec SurfaceView locked to the letterboxed video box (zoom/pan/resize).
  //
  // The SurfaceView renders BEHIND the WebView (setZOrderMediaOverlay never
  // lifts a surface above the window — 3.9.47 shipped exactly that assumption
  // and the picture sat invisible behind an opaque WebView while the codec
  // decoded merrily). So the video shows through a hole punch: EVERY layer
  // between this screen and the Android window must be transparent where the
  // video is. The native side clears window/decor/wrappers/WebView; here we
  // clear the DOM ancestor chain (companion.html styles `#root { background:
  // #06070d }` inline — one opaque layer anywhere blacks the picture with no
  // error whatsoever). Walk the real DOM chain instead of naming wrappers, so
  // the next wrapper div someone adds can't regress this.
  //
  // The transparency is BOUNDED to the video box: the `punch` rect drives
  // opaque letterbox bars around it. That containment is the fix for the old
  // "Live / fps smudge" — with the whole window transparent, Android 16's
  // WebView accumulated semi-opaque chrome across redraws because nothing
  // opaque ever backed it.
  useEffect(() => {
    if (!nativeBackdrop) {
      setPunchIfChanged(null);
      void setNativeDecoderBounds({ x: 0, y: 0, w: 0, h: 0, visible: false });
      return;
    }
    // Also clear backgroundColor / backgroundImage separately — some OEM
    // WebViews honour those over the shorthand `background`, and restoring
    // only `background` left a solid #06070d paint over the punch.
    type Cleared = { el: HTMLElement; bg: string; bgc: string; bgi: string };
    const cleared: Cleared[] = [];
    const clearBg = (el: HTMLElement) => {
      if (cleared.some((c) => c.el === el)) return;
      cleared.push({
        el,
        bg: el.style.background,
        bgc: el.style.backgroundColor,
        bgi: el.style.backgroundImage,
      });
      el.style.background = "transparent";
      el.style.backgroundColor = "transparent";
      el.style.backgroundImage = "none";
    };
    let el: HTMLElement | null = viewportRef.current;
    while (el) {
      clearBg(el);
      el = el.parentElement;
    }
    // Belt-and-braces: companion.html sets these on html/body/#root.
    for (const sel of [document.documentElement, document.body, document.getElementById("root")]) {
      if (sel instanceof HTMLElement) clearBg(sel);
    }
    syncNativeSurface();
    const onResize = () => syncNativeSurface();
    window.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("resize", onResize);
    return () => {
      for (const { el: e, bg, bgc, bgi } of cleared) {
        e.style.background = bg;
        e.style.backgroundColor = bgc;
        e.style.backgroundImage = bgi;
      }
      window.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("resize", onResize);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nativeBackdrop, zoom, pan, immersive, topCollapsed, dockCollapsed, hasStream, kbInset]);

  // Direct-video render sink: decoded VideoFrames are painted straight onto the
  // canvas the instant they leave the decoder — no <video> element, no playout
  // buffer, no compositor sampling. This is the whole point of the wc path.
  // (Skipped visually when MediaCodec Surface is live — canvas stays for hit-test.)
  useEffect(() => {
    if (!link.onWcFrame) return;
    const un = link.onWcFrame((frame,identity) => {
      if (wcNativeRef.current) {
        frame.close();
        setHasFrame(true);
        return;
      }
      const canvas = canvasRef.current;
      if (!canvas) {
        frame.close();
        return;
      }
      const w = frame.displayWidth;
      const h = frame.displayHeight;
      if (w > 0 && h > 0 && (canvas.width !== w || canvas.height !== h)) {
        canvas.width = w;
        canvas.height = h;
        natRef.current = { w, h };
        setRes(`${w}×${h}`);
        const l = measure(viewportRef.current, w, h);
        if (l) layoutRef.current = l;
        ctxRef.current = null; // canvas resize invalidates the 2d context state
      }
      // alpha:true — an opaque (alpha:false) canvas promotes a compositor layer
      // that blacks the MediaCodec SurfaceView hole punch even at opacity:0 on
      // several Android WebViews. WebCodecs paint doesn't need the opaque hint.
      if (!ctxRef.current) ctxRef.current = canvas.getContext("2d", { alpha: true, desynchronized: true });
      let painted=false;
      try {
        if(ctxRef.current){ctxRef.current.drawImage(frame, 0, 0);painted=true;}
      } catch {
        /* decoder handed us a closed frame — skip */
      } finally {
        frame.close();
      }
      const now = performance.now();
      const t = frameTimes.current;
      t.push(now);
      while (t.length && now - t[0] > 1000) t.shift();
      setHasFrame(true);if(painted){setCanvasReady(true);setNativeRetained(false);}
      if(painted&&identity){
        paintedDirect.current=identity;stageViewport(identity);
        if(transitionPicture.current?.visible||!sameCapture(displayedViewRef.current,identity)){
          transitionPicture.current?.finish(()=>sameCapture(paintedDirect.current,identity)&&!wcNativeRef.current,()=>{clearNativeTransition();link.presentedDirectView?.(identity);});return false;
        }
      }else if(painted&&transitionPicture.current?.visible){
        transitionPicture.current.finish(()=>!wcNativeRef.current,clearNativeTransition);
      }
      return painted;
    });
    return () => {
      un?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [link]);

  // If we're "connected" (authed) but no decoded frame yet, periodically rebind
  // the stream — covers first-approval where the track was empty at attach time.
  // Skipped on the wc path (frames don't ride the <video> element there).
  useEffect(() => {
    if (!connected || hasFrame || wcActive) return;
    let n = 0;
    const id = window.setInterval(() => {
      const stream = pendingStreamRef.current;
      const v = videoRef.current;
      if (!stream || !v) return;
      n++;
      v.srcObject = null;
      v.srcObject = stream;
      v.play?.().catch(() => {});
      if (n >= 8) window.clearInterval(id);
    }, 1500);
    return () => window.clearInterval(id);
  }, [connected, hasFrame, wcActive]);

  // Track browser Fullscreen API state (web / Quest Browser).
  useEffect(() => {
    const onFs = () => {
      const doc = document as Document & { webkitFullscreenElement?: Element | null };
      setBrowserFs(!!(document.fullscreenElement || doc.webkitFullscreenElement));
    };
    document.addEventListener("fullscreenchange", onFs);
    document.addEventListener("webkitfullscreenchange", onFs);
    return () => {
      document.removeEventListener("fullscreenchange", onFs);
      document.removeEventListener("webkitfullscreenchange", onFs);
    };
  }, []);

  const toggleBrowserFullscreen = () => {
    const root = document.documentElement as HTMLElement & {
      webkitRequestFullscreen?: () => void;
    };
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => void;
    };
    const active = document.fullscreenElement || doc.webkitFullscreenElement;
    if (!active) {
      if (root.requestFullscreen) void root.requestFullscreen().catch(() => {});
      else root.webkitRequestFullscreen?.();
    } else if (document.exitFullscreen) {
      void document.exitFullscreen().catch(() => {});
    } else {
      doc.webkitExitFullscreen?.();
    }
  };
  // APK WebView: browser Fullscreen API + multi-tab pop-outs aren't useful — hide both.
  const isApk =
    typeof window !== "undefined" &&
    Boolean(
      (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ ||
        (window as unknown as { __TAURI__?: unknown }).__TAURI__,
    );
  const browserFsSupported =
    !isApk &&
    typeof document !== "undefined" &&
    !!(
      document.documentElement.requestFullscreen ||
      (document.documentElement as HTMLElement & { webkitRequestFullscreen?: () => void }).webkitRequestFullscreen
    );

  // Controller mode: while on (and connected), probe the PC for the virtual-gamepad
  // driver and stream the attached physical controller. Re-runs on reconnect so the
  // pad re-probes; cleanup stops polling and releases the virtual pad to neutral.
  useEffect(() => {
    if (!controllerOn || !connected || inputLocked || notesOpen || gameMode) return;
    setPadAvailable(null);
    link.send({ type: "gamepadprobe" }); // host answers via onEvent → setPadAvailable
    const stop = startGamepadBridge((msg) => link.send(msg), {
      onStatus: (c, name) => {
        setPadConnected(c);
        setPadName(name);
      },
    });
    return () => {
      stop();
      setPadConnected(false);
      link.send({ type: "gamepadstop" });
    };
  }, [controllerOn, connected, inputLocked, notesOpen, gameMode, link]);

  const clearKbdTimers = () => {
    if (kbdBlurTimer.current != null) {
      window.clearTimeout(kbdBlurTimer.current);
      kbdBlurTimer.current = null;
    }
    if (focusFalseTimer.current != null) {
      window.clearTimeout(focusFalseTimer.current);
      focusFalseTimer.current = null;
    }
  };

  // Capture Surface Keyboard / IME into our ghost field. Must run inside a user
  // gesture on Quest — a late WebRTC "focus" event alone cannot re-raise it.
  const captureKeyboard = () => {
    if(inputLockedRef.current)return;
    const el = kbdRef.current;
    if (!el) return;
    if (document.activeElement === el) return; // already latched — don't refocus/flicker
    el.value = "";
    el.focus({ preventScroll: true });
  };

  // Host says PC caret is in / out of a text field.
  const handleFocusEvent = (textField: boolean) => {
    // A keyboard sliding over the thumbs mid-game is never wanted.
    if(inputLockedRef.current||gameModeRef.current)return;
    if (textField) {
      clearKbdTimers();
      questKbdArmedRef.current = false;
      questKbdLockedRef.current = true;
      pcTextFieldRef.current = true;
      autoKbdRef.current = true;
      setPcTextField(true);
      setTyping(true);
      if (document.activeElement !== kbdRef.current) {
        captureKeyboard();
      }
      return;
    }

    pcTextFieldRef.current = false;
    setPcTextField(false);
    // Quest: never auto-dismiss from host focus=false — the caret heuristic is
    // flaky and was killing Surface Keyboard after ~2s. Manual Keyboard toggle /
    // stopTyping is the only unlock (same as tapping the keyboard icon to open).
    if (isQuestBrowser()) return;

    if (focusFalseTimer.current != null) window.clearTimeout(focusFalseTimer.current);
    focusFalseTimer.current = window.setTimeout(() => {
      focusFalseTimer.current = null;
      if (pcTextFieldRef.current) return;
      questKbdLockedRef.current = false;
      questKbdArmedRef.current = false;
      autoKbdRef.current = false;
      setTyping(false);
      kbdRef.current?.blur();
    }, 600);
  };

  // Video natural size drives the gesture/cursor geometry (mirrors the canvas path).
  const onVideoSized = () => {
    const v = videoRef.current;
    if (!v || !v.videoWidth || !v.videoHeight) return;
    natRef.current = { w: v.videoWidth, h: v.videoHeight };
    setRes(`${v.videoWidth}×${v.videoHeight}`);
    const l = measure(viewportRef.current, v.videoWidth, v.videoHeight);
    if (l) layoutRef.current = l;
  };

  // True fps off the video pipeline via requestVideoFrameCallback (cloud path).
  // Count PRESENTED frames from the callback metadata, not callback invocations:
  // under main-thread load the browser skips rVFC callbacks even though the
  // compositor kept presenting frames, so counting invocations under-reported the
  // display fps (it looked like "decode 56 / display 32" when the screen was
  // actually showing nearly every decoded frame). `presentedFrames` is cumulative,
  // so the delta between callbacks credits the skipped ones too.
  useEffect(() => {
    const v = videoRef.current as (HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: (now: number, meta?: { presentedFrames?: number }) => void) => number;
      cancelVideoFrameCallback?: (h: number) => void;
    }) | null;
    // wc path: display fps is counted at the canvas draw instead — counting both
    // would double-book frameTimes.
    if (!v || !hasStream || wcActive || !v.requestVideoFrameCallback) return;
    let handle = 0;
    let lastPresented = 0;
    const onVF = (_ts: number, meta?: { presentedFrames?: number }) => {
      const now = performance.now();
      const t = frameTimes.current;
      const pf = meta?.presentedFrames;
      if (typeof pf === "number" && pf > 0) {
        // Cap the catch-up so a tab resume (counter jump) can't spike the reading.
        const n = lastPresented > 0 && pf > lastPresented ? Math.min(pf - lastPresented, 8) : 1;
        lastPresented = pf;
        for (let i = 0; i < n; i++) t.push(now);
      } else {
        t.push(now);
      }
      while (t.length && now - t[0] > 1000) t.shift();
      setHasFrame(true);
      const epoch=link.epochStream?.();if(epoch&&v.srcObject===epoch.stream)finishRtcPicture(epoch,v);
      else if(!epoch&&(nativeBackdropRef.current||transitionPicture.current?.visible)){setNativeRetained(false);transitionPicture.current?.finish(()=>videoRef.current===v&&!wcActiveRef.current,()=>{clearNativeTransition();link.presentedLegacyRtc?.();});}
      handle = v.requestVideoFrameCallback!(onVF);
    };
    handle = v.requestVideoFrameCallback(onVF);
    return () => v.cancelVideoFrameCallback?.(handle);
  }, [hasStream, wcActive,epochStream?.peerId]);

  // Load the monitor list once connected (for the display switcher). The data
  // channel can lag the "connected" signal, so retry until it answers — otherwise
  // the quick display-switch button would silently never appear.
  useEffect(() => {
    if (!connected) return;
    let alive = true;
    let tries = 0;
    const load = async () => {
      if (!alive) return;
      try {
        const m = await apiGet<RemoteMonitor[]>("/api/monitors");
        if (alive && m && m.length) {
          setMonitors(m);
          // Sync the switcher to the display the host is ACTUALLY capturing — the
          // selection persists on the host across connections, so assuming index 0
          // showed the wrong screen number until the user switched once.
          const selected=m.find(x=>x.selected)??m[0];setMonitorIdx(selected.index);
          if(popoutMonitor==null&&!supportsRemote(link.remoteHandshake?.()??null,'view-epoch-input-v1')){
            const saved=m.find(d=>d.id===readView().selectedDisplayId);
            if(saved?.id&&saved.index!==selected.index&&send({type:'monitor',index:saved.index})){
              setMonitorIdx(saved.index);selectedDisplayRef.current=saved.id;setSelectedDisplay(saved.id);
            }
          }
          return;
        }
      } catch {
        /* channel not ready yet */
      }
      if (alive && tries++ < 10) window.setTimeout(load, 800);
    };
    load();
    return () => {
      alive = false;
    };
  }, [connected]);

  // Poll decode-side WebRTC video stats (bitrate/fps/jitter/loss). Runs
  // whenever connected — the top-bar latency pill reads `wcStats`/`net` too, so
  // gating this on the stats panel froze the pill's number the moment the panel
  // closed (it showed whatever the last open-panel poll had seen). The panel
  // gets the fast cadence; the pill only needs a relaxed tick.
  useEffect(() => {
    if (!connected) return;
    let alive = true;
    let tick = 0;
    const id = window.setInterval(async () => {
      // Backgrounded: nothing is on screen to read these, and `netStats()` is a
      // full getStats() sweep every tick. Skipping it is most of the idle drain.
      if (document.hidden) return;
      const sweep = tick++;
      // Direct-video path telemetry (independent of the RTP stats below).
      setWcStats(link.wcStats?.() ?? null);
      const aStats = link.audioStats?.() ?? null;
      setAudioStats(aStats);
      if (aStats && aStats.underruns > audioUnderrunRef.current) {
        const d = aStats.underruns - audioUnderrunRef.current;
        if (d > 0) {
          hitchNote("audio-underrun", `audio underrun +${d} (total ${aStats.underruns}, buf ${aStats.bufMs}ms)`, {
            delta: d,
            underruns: aStats.underruns,
            bufMs: aStats.bufMs,
            mode: aStats.mode,
          });
        }
        audioUnderrunRef.current = aStats.underruns;
      }
      // On DIRECT the RTC video track is idle; its getStats() sweep only feeds the
      // RTT (input-latency pill) and ICE path — every 3s is plenty unless the
      // stats panel is open. That sweep is real main-thread work on a low-end phone.
      if (wcActiveRef.current && !showStats && sweep % 3 !== 0) return;
      const s = await link.netStats().catch(() => null);
      if (!alive || !s) return;
      const prev = netRef.current;
      let kbps = 0;
      let bufMs = 0;
      let decMs = 0;
      if (prev && s.at > prev.at) {
        kbps = Math.round(((s.bytesReceived - prev.bytes) * 8) / (s.at - prev.at));
        // Windowed per-frame averages from the cumulative RTP counters: how long a
        // frame waited in the jitter buffer, and how long the decoder took. Together
        // with RTT these make the glass-to-glass latency estimate for the HUD.
        const dJb = s.jitterBufferEmittedCount - prev.jbCount;
        if (dJb > 0) bufMs = ((s.jitterBufferDelay - prev.jbDelay) / dJb) * 1000;
        const dDec = s.framesDecoded - prev.decoded;
        if (dDec > 0) decMs = ((s.totalDecodeTime - prev.decT) / dDec) * 1000;
      }
      netRef.current = {
        bytes: s.bytesReceived,
        at: s.at,
        jbDelay: s.jitterBufferDelay,
        jbCount: s.jitterBufferEmittedCount,
        decT: s.totalDecodeTime,
        decoded: s.framesDecoded,
      };
      setNet({
        fps: Math.round(s.framesPerSecond || 0),
        kbps,
        w: s.frameWidth,
        h: s.frameHeight,
        jitterMs: Math.round((s.jitter || 0) * 1000),
        lostPkts: s.packetsLost,
        dropped: s.framesDropped,
        freezes: s.freezeCount,
        rttMs: s.rttMs,
        bufMs: Math.round(bufMs),
        decMs: Math.round(decMs * 10) / 10,
        jbTargetMs: s.jitterTargetMs ?? 0,
        jbMinMs: s.jitterBufferMinimumMs ?? 0,
        packetsReceived: s.packetsReceived ?? 0,
        nackCount: s.nackCount ?? 0,
        pliCount: s.pliCount ?? 0,
        firCount: s.firCount ?? 0,
        keyFramesDecoded: s.keyFramesDecoded ?? 0,
        framesRendered: s.framesRendered ?? 0,
        framesDecoded: s.framesDecoded ?? 0,
        path: s.path ?? "",
      });
    }, showStats ? 500 : 1000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [link, showStats, connected]);

  const selectMonitor = (i: number) => {
    if (popoutMonitor != null) return; // pop-out tabs are locked to one display
    const display=remoteHandshake?.layout.displays.find(d=>d.index===i)??monitors.find(d=>d.index===i);
    if(display?.id&&supportsRemote(remoteHandshake,'all-screens-v1')){
      if(displayedViewRef.current?.view.mode==='all'){selectDisplayId(display.id);return;}
      requestCaptureMode('single',display.id);return;
    }
    if(!send({type:'monitor',index:i}))return;
    setMonitorIdx(i);resetView();
    if(display?.id){selectedDisplayRef.current=display.id;setSelectedDisplay(display.id);saveView({version:1,mode:'single',selectedDisplayId:display.id,zoom:1,panX:0,panY:0});}
  };
  const cycleMonitor=()=>{
    const position=monitors.findIndex(d=>d.index===monitorIdx),next=monitors[(position+1)%monitors.length];if(next)selectMonitor(next.index);
  };
  const splitScreenLabel=appliedView?.view.mode==='all'?'Focus selected display':allViewportRef.current?'Return to all screens':'All screens';
  const toggleSplitScreen=()=>{
    if(appliedView?.view.mode==='all'){requestCaptureMode('single');return;}
    const previous=allViewportRef.current?.selected;
    requestCaptureMode('all',previous&&monitors.some(d=>d.id===previous)?previous:selectedDisplayRef.current);
  };

  const openMonitorPopout = (i: number) => {
    if (popoutMonitor != null) return;
    send({ type: "auxHost", monitor: i });
    const u = new URL(window.location.href);
    u.searchParams.set("popout", "1");
    u.searchParams.set("monitor", String(i));
    window.open(u.toString(), `gt-mon-${i}`);
  };

  // Push quality to the desktop whenever it changes AND on every (re)connect.
  // Sends before the control channel opens are dropped silently, so retry a
  // couple of times shortly after — the message is idempotent on the host.
  useEffect(() => {
    if (!connected) return;
    link.setQuality(activeQuality);
    const t1 = window.setTimeout(() => link.setQuality(activeQuality), 1200);
    const t2 = window.setTimeout(() => link.setQuality(activeQuality), 4000);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [link, activeQuality, connected]);

  // Only surface "Reconnecting…" after the link has been down for a moment.
  useEffect(() => {
    if (connected) {
      setShowReconnect(false);
      return;
    }
    const t = window.setTimeout(() => setShowReconnect(true), 1200);
    return () => window.clearTimeout(t);
  }, [connected]);

  // Sample fps once a second for the stats overlay. Native MediaCodec paints a
  // SurfaceView under the WebView — there is no canvas/rVFC to fill frameTimes,
  // so credit the decode-side wc fps (that IS the displayed picture).
  // UI-thread health for the HUD: this screen's renders/s and long tasks (10s).
  const [uiRenders, setUiRenders] = useState(0);
  const [mainThread, setMainThread] = useState({ count: 0, totalMs: 0, maxMs: 0 });
  useEffect(() => startMainThreadMonitor(), []);
  useEffect(() => {
    let lastRenders = renderCount.current;
    const id = window.setInterval(() => {
      if (document.hidden) return;
      const now = renderCount.current;
      // Subtract this sampler's own re-render (it sets state below).
      setUiRenders(Math.max(0, now - lastRenders - 1));
      lastRenders = now;
      const mt = mainThreadStats();
      setMainThread((prev) =>
        prev.count === mt.count && prev.totalMs === mt.totalMs && prev.maxMs === mt.maxMs ? prev : mt,
      );
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.hidden) return; // no picture to count while backgrounded
      if (wcNativeRef.current) {
        const w = link.wcStats?.() ?? null;
        setFps(w?.fps ?? 0);
      } else {
        setFps(frameTimes.current.length);
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [link]);

  // Keep layout measurement fresh on resize / orientation / chrome / fullscreen /
  // keyboard pin. Remeasure + reclamp pan so a shrunk viewport can't leave a
  // stale translate shoving the stream off-screen.
  useEffect(() => {
    const refreshLayout = () => {
      const l = measure(viewportRef.current, natRef.current.w, natRef.current.h);
      if (l) {
        layoutRef.current = l;
        // Re-run the follow first: as the keyboard opens this slides the view up
        // so the cursor stays above it, and as it closes the shrinking overlap
        // lets the clamp below settle the stream back to its resting offset.
        const prev = { ...panRef.current };
        followCursor(l);
        const next = clampPan(l, zoomRef.current, panRef.current.x, panRef.current.y, imeOverlap(viewportRef.current));
        if (next.x !== prev.x || next.y !== prev.y) {
          panRef.current = next;
          setPan({ ...next });
        }
        if (zoomRef.current <= 1.001 && zoomRef.current !== 1) {
          zoomRef.current = 1;
          setZoom(1);
        }
        committedView.current = { zoom: zoomRef.current, x: panRef.current.x, y: panRef.current.y };
      }
      // Re-anchor the cursor overlay against the live media box.
      placeCursorEl();
    };
    const schedule = () => {
      requestAnimationFrame(() => {
        refreshLayout();
        requestAnimationFrame(refreshLayout);
      });
    };
    const pulse = () => {
      schedule();
      for (const ms of [50, 120, 250, 450, 800]) window.setTimeout(schedule, ms);
    };
    pulse();
    window.addEventListener("resize", pulse);
    window.addEventListener("orientationchange", pulse);
    document.addEventListener("fullscreenchange", pulse);
    document.addEventListener("webkitfullscreenchange", pulse);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", pulse);
    vv?.addEventListener("scroll", pulse);
    let ro: ResizeObserver | undefined;
    if (viewportRef.current && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(schedule);
      ro.observe(viewportRef.current);
      const media = videoRef.current || canvasRef.current;
      if (media) ro.observe(media);
    }
    return () => {
      window.removeEventListener("resize", pulse);
      window.removeEventListener("orientationchange", pulse);
      document.removeEventListener("fullscreenchange", pulse);
      document.removeEventListener("webkitfullscreenchange", pulse);
      vv?.removeEventListener("resize", pulse);
      vv?.removeEventListener("scroll", pulse);
      ro?.disconnect();
    };
  }, [immersive, topCollapsed, dockCollapsed, panel, browserFs, typing, hasStream, kbInset, vvPin]);

  // Cancel any in-flight edge-pan / view-commit frame if the screen unmounts mid-drag.
  useEffect(() => () => {
    if (edgeRaf.current != null) cancelAnimationFrame(edgeRaf.current);
    if (viewRaf.current != null) cancelAnimationFrame(viewRaf.current);
  }, []);

  // While this screen is mounted, the video is actively watched — arms the cloud
  // link's decode-stall self-heal (a wedged phone decoder after a resolution bump
  // is detected and the stream rebuilt automatically instead of freezing forever).
  useEffect(() => {
    link.noteVideoSink?.(true);
    return () => link.noteVideoSink?.(false);
  }, [link]);

  // ----- pointer-move sending: immediate, with a short-interval coalescer -----
  // Browser pointermove events are already vsync-aligned (~one per display frame),
  // so the old "queue every move for the NEXT requestAnimationFrame" added a full
  // extra frame (8–16ms) of input latency on top. Send immediately instead; the
  // rAF only acts as a trailing flush for rare same-frame bursts (coalesced
  // touch samples), rate-limited so the lossy move channel never floods.
  const MOVE_MIN_MS = 4;
  const rafId = useRef<number | null>(null);
  const pendingMove = useRef<{ x: number; y: number } | null>(null);
  const lastMoveSentAt = useRef(0);
  const flushMove = () => {
    const m = pendingMove.current;
    if (m) {
      pendingMove.current = null;
      lastMoveSentAt.current = performance.now();
      send({ type: "move", x: m.x, y: m.y });
    }
  };
  const rafFlushMove = () => {
    rafId.current = null;
    flushMove();
  };
  const queueMove = (x: number, y: number) => {
    pendingMove.current = { x, y };
    if (performance.now() - lastMoveSentAt.current >= MOVE_MIN_MS) flushMove();
    else if (rafId.current == null) rafId.current = requestAnimationFrame(rafFlushMove);
  };

  // ----- transform commit helpers -----
  // Refs are the source of truth on the hot gesture path; React state exists only
  // to render. Coalesce state commits to ONE per animation frame — phone touch
  // input fires at 90–120 Hz and a setState (= full ControlScreen re-render) per
  // pointer event starved the main thread, which is exactly when the video
  // compositor needs it. The refs are always current, so the coalesced commit
  // renders the same final view.
  const viewRaf = useRef<number | null>(null);
  const commitView = () => {
    if (viewRaf.current != null) return;
    viewRaf.current = requestAnimationFrame(() => {
      viewRaf.current = null;
      const z = zoomRef.current;
      const p = panRef.current;
      const c = committedView.current;
      persistCurrentView();
      if (z !== c.zoom || p.x !== c.x || p.y !== c.y) {
        // The view itself moved: render (transform) + re-place the native surface.
        committedView.current = { zoom: z, x: p.x, y: p.y };
        setZoom(z);
        setPan({ x: p.x, y: p.y });
        syncNativeSurface();
        // The post-render layout effect places the cursor against the NEW transform.
        return;
      }
      // Cursor-only move (the common case while driving the trackpad): no React
      // render and no native-surface IPC at all — just move the cursor's node.
      placeCursorEl();
    });
  };

  // PiP: the floating mini window must show the WHOLE screen — a zoomed/panned
  // crop makes it useless. Entering PiP stashes the current view and resets to
  // fit; leaving restores exactly what the user had. Runs here (after commitView
  // exists) rather than next to the pipView state.
  const pipSavedView = useRef<ViewCamera|null>(null);
  const paintPipFrame=()=>{
    const target=pipCanvasRef.current,current=displayedViewRef.current;if(!target||!current||transitionPicture.current?.busy)return;
    const source=wcActiveRef.current?canvasRef.current:videoRef.current;if(!source)return;
    const width=source instanceof HTMLVideoElement?source.videoWidth:source.width,height=source instanceof HTMLVideoElement?source.videoHeight:source.height;
    if(source instanceof HTMLVideoElement&&source.readyState<2)return;
    const crop=pipCrop(current.view,selectedDisplayRef.current,width,height);if(!crop)return;const scale=Math.min(1,512/Math.max(crop.width,crop.height)),w=Math.max(1,Math.round(crop.width*scale)),h=Math.max(1,Math.round(crop.height*scale));
    if(target.width!==w||target.height!==h){target.width=w;target.height=h;}
    try{target.getContext('2d',{alpha:false})?.drawImage(source,crop.x,crop.y,crop.width,crop.height,0,0,w,h);(pipStreamRef.current?.getVideoTracks()[0] as MediaStreamTrack&{requestFrame?:()=>void})?.requestFrame?.();}catch{}
  };
  useEffect(()=>{if(!pipOn)return;let raf=0,last=0;const draw=(now:number)=>{if(now-last>=1000/PIP_MAX_FPS){last=now;paintPipFrame();}raf=requestAnimationFrame(draw);};raf=requestAnimationFrame(draw);return()=>cancelAnimationFrame(raf);},[pipOn]);
  useEffect(() => {
    const active=pipView||pipOn,current=displayedViewRef.current;if(!current)return;
    if (active&&!pipSavedView.current) {
      const saved:ViewCamera={mode:current.view.mode,selected:selectedDisplayRef.current,zoom:zoomRef.current,pan:{...panRef.current}};pipSavedView.current=saved;rememberViewport(current);
      if(current.view.mode==='all'&&link.requestView){pendingViewportRef.current={mode:'single',selected:saved.selected,zoom:1,pan:{x:0,y:0}};link.requestView('single',saved.selected,Math.min(streamQ.maxW,PIP_MAX_W));}
      zoomRef.current = 1;
      panRef.current = { x: 0, y: 0 };
      if(current.view.mode==='all'){const vp=viewportRef.current?.getBoundingClientRect();if(vp){const fit=pipFit(current.view,saved.selected,vp.width,vp.height);zoomRef.current=fit.zoom;panRef.current=fit.pan;}}
    } else if (!active&&pipSavedView.current) {
      const saved=pipSavedView.current;pendingViewportRef.current={...saved,pan:{...saved.pan}};
      const available=link.remoteHandshake?.()?.layout.displays??[];const selected=available.some(d=>d.id===saved.selected)?saved.selected:current.view.selectedDisplayId;
      if(link.requestView&&(current.view.mode!==saved.mode||current.view.selectedDisplayId!==selected||link.viewChanging?.()))link.requestView(saved.mode,selected,streamQ.maxW);
      else{zoomRef.current=saved.zoom;panRef.current={...saved.pan};selectedDisplayRef.current=selected;setSelectedDisplay(selected);pendingViewportRef.current=null;}
      pipSavedView.current = null;
    } else {
      return;
    }
    commitView();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pipView,pipOn,appliedView]);
  const previouslyPip=useRef(pipView||pipOn);
  useEffect(()=>{
    const active=pipView||pipOn;
    if(previouslyPip.current&&!active)restoreViewRef.current?.();
    previouslyPip.current=active;
  },[pipView,pipOn]);
  useEffect(()=>{
    const identity=displayedViewRef.current,display=identity?.view.displays.find(d=>d.id===selectedDisplayRef.current);if(!display)return;
    setNativePipAspect(display.width,display.height);
  },[appliedView,selectedDisplay]);

  /** Keep the MediaCodec SurfaceView aligned with the letterboxed video box. */
  const syncNativeSurface = (reveal=false) => {
    if (!wcNativeRef.current) {
      if(nativeBackdropRef.current)return;
      setPunchIfChanged(null);
      void setNativeDecoderBounds({ x: 0, y: 0, w: 0, h: 0, visible: false });
      return;
    }
    const vp = viewportRef.current;
    const nat = natRef.current;
    if (!vp) return;
    const vr = vp.getBoundingClientRect();
    const holdPunch=!reveal&&displayedViewRef.current&&nativeViewRef.current&&!sameCapture(displayedViewRef.current,nativeViewRef.current);
    // No natural size yet. Show the surface across the whole viewport rather
    // than returning: on the native path the size can only come FROM a decoded
    // frame, and no frame can decode until the SurfaceView is visible (a GONE
    // SurfaceView never gets a Surface, so MediaCodec is never configured).
    // Waiting for `nat` here was a deadlock — no bounds → no Surface → no codec
    // → no frames → no `nat`. The aspect corrects itself on the next sync, once
    // the codec reports a size (capstats seeds `nat` and re-syncs).
    if (!nat.w || !nat.h) {
      if(!holdPunch)setPunchIfChanged({ x: 0, y: 0, w: vr.width, h: vr.height });
      void setNativeDecoderBounds({ x: vr.left, y: vr.top, w: vr.width, h: vr.height, visible: true,viewEpoch:nativeViewRef.current?.view.epoch });
      return;
    }
    const l = measure(vp, nat.w, nat.h);
    if (!l) return;
    const z = zoomRef.current;
    const p = panRef.current;
    const w = l.dispW * z;
    const h = l.dispH * z;
    const x = vr.left + l.offX + (l.dispW - w) / 2 + p.x;
    const y = vr.top + l.offY + (l.dispH - h) / 2 + p.y;
    if(!holdPunch)setPunchIfChanged({ x: x - vr.left, y: y - vr.top, w, h });
    void setNativeDecoderBounds({ x, y, w, h, visible: true,viewEpoch:nativeViewRef.current?.view.epoch });
  };

  /** Always re-read the viewport box before mapping — never trust a stale Layout. */
  const liveLayout = (): Layout | null => {
    const l = measure(viewportRef.current, natRef.current.w, natRef.current.h);
    if (l) layoutRef.current = l;
    return l;
  };

  /** The painted screen surface (video track or LAN canvas) — source of truth for hit-testing. */
  const mediaEl = (): HTMLElement | null => {
    const c = canvasRef.current;
    // Direct-video path renders on the canvas — the video element may still hold
    // a stale (frozen) track frame, so the canvas must win while wc is live.
    if (wcActiveRef.current && c && c.width > 0) return c;
    const v = videoRef.current;
    if (v && v.srcObject && v.videoWidth > 0) return v;
    if (c && c.width > 0) return c;
    return v ?? c;
  };

  /** Position the remote-cursor node from the refs (no React render). */
  const placeCursorEl = () => {
    const el = cursorElRef.current;
    if (!el) return;
    const s = normToViewport(viewportRef.current, mediaEl(), cursorRef.current.x, cursorRef.current.y);
    if (!s) return;
    el.style.left = `${s.x}px`;
    el.style.top = `${s.y}px`;
  };

  /** Keyboard overlap of the screen viewport, in px (0 when the IME resizes the page). */
  const viewportIme = () => imeOverlap(viewportRef.current);

  /**
   * Pan-follow: keep the remote cursor comfortably inside the *visible* band.
   * The bottom bound is the top of the soft keyboard when one is up, so the
   * cursor is never left underneath it; with no keyboard this is the old
   * zoomed-in edge follow, unchanged.
   */
  const followCursor = (l: Layout | null) => {
    const media = mediaEl();
    const kb = viewportIme();
    if (!l || !media || (zoomRef.current <= 1.01 && kb <= 0)) return;
    const s = normToViewport(viewportRef.current, media, cursorRef.current.x, cursorRef.current.y);
    if (!s) return;
    const bottom = Math.max(FOLLOW_MARGIN, l.ch - kb);
    let px = panRef.current.x;
    let py = panRef.current.y;
    if (s.x < FOLLOW_MARGIN) px += FOLLOW_MARGIN - s.x;
    else if (s.x > l.cw - FOLLOW_MARGIN) px -= s.x - (l.cw - FOLLOW_MARGIN);
    if (s.y < FOLLOW_MARGIN) py += FOLLOW_MARGIN - s.y;
    else if (s.y > bottom - FOLLOW_MARGIN) py -= s.y - (bottom - FOLLOW_MARGIN);
    panRef.current = clampPan(l, zoomRef.current, px, py, kb);
  };

  const setCursorPos = (nx: number, ny: number) => {
    cursorRef.current = { x: clamp(nx, 0, 1), y: clamp(ny, 0, 1) };
    followCursor(liveLayout());
    commitView();
    queueMove(cursorRef.current.x, cursorRef.current.y);
  };

  /** Mirror cursor movement made physically on the PC. This updates the local
   * overlay and zoom crop but deliberately sends nothing back to the host. */
  const followHostCursor = (nx: number, ny: number) => {
    if (pts.current.size > 0) return; // local touch owns the cursor mid-gesture
    cursorRef.current = { x: clamp(nx, 0, 1), y: clamp(ny, 0, 1) };
    if(!inputLockedRef.current)followCursor(liveLayout());
    commitView();
  };

  const applyZoom = (nextZoom: number, focalX: number, focalY: number) => {
    const l = liveLayout();
    if (!l) return;
    const z0 = zoomRef.current;
    const z1 = clamp(nextZoom, MIN_ZOOM, MAX_ZOOM);
    // Keep the focal point fixed under the fingers while scaling.
    const fpx = l.cw / 2 + (focalX - l.cw / 2 - panRef.current.x) / z0;
    const fpy = l.ch / 2 + (focalY - l.ch / 2 - panRef.current.y) / z0;
    const px = focalX - l.cw / 2 - (fpx - l.cw / 2) * z1;
    const py = focalY - l.ch / 2 - (fpy - l.ch / 2) * z1;
    zoomRef.current = z1;
    panRef.current = clampPan(l, z1, px, py, viewportIme());
    commitView();
  };

  const resetView = () => {
    zoomRef.current = 1;
    // Not a bare {0,0}: with the keyboard up the neutral pan is shifted up so the
    // stream sits in the visible band rather than half-buried under the IME.
    const l = liveLayout();
    panRef.current = l ? clampPan(l, 1, 0, 0, viewportIme()) : { x: 0, y: 0 };
    commitView();
  };

  // ----- gesture state -----
  type P = { x: number; y: number; sx: number; sy: number };
  const pts = useRef<Map<number, P>>(new Map());
  const gesture = useRef<"none" | "cursor" | "touchdrag" | "two" | "dragging" | "view">("none");
  const twoMode = useRef<"undecided" | "pinch" | "scroll">("undecided");
  const twoStart = useRef({ dist: 0, midX: 0, midY: 0, zoom: 1 });
  const prevMid = useRef<{ x: number; y: number } | null>(null);
  const scrollAcc = useRef({ x: 0, y: 0 });
  const downT = useRef(0);
  const maxMove = useRef(0);
  // Two-finger taps need their OWN timing/movement window: `downT`/`maxMove` are
  // set at the FIRST pointer-down and never updated when finger two lands, so a
  // slow two-finger tap (fingers rarely land within 50ms of each other) failed the
  // single-finger TAP_MS test. These track the moment finger two landed and how
  // much the two-finger centroid moved since then — independent of finger one.
  const twoDownT = useRef(0);
  const twoMaxMove = useRef(0);
  const downCount = useRef(0);
  const touchPressed = useRef(false);
  const longTimer = useRef<number | null>(null);

  // ----- edge auto-pan (trackpad): holding a finger at a screen edge keeps nudging
  // the remote cursor in that direction, so you can reach anywhere on a big PC
  // display from a small phone without lifting/repositioning. Runs while a single
  // finger drives the cursor (moving or dragging); speed scales with edge depth.
  const edgeRaf = useRef<number | null>(null);
  const fingerPos = useRef({ x: 0, y: 0 });
  const edgeTick = () => {
    const r = viewportRef.current?.getBoundingClientRect();
    // Keep looping for the whole single-finger trackpad gesture...
    const gestureAlive = pts.current.size === 1 && (gesture.current === "cursor" || gesture.current === "dragging");
    if (!r || mode !== "trackpad" || !gestureAlive) {
      edgeRaf.current = null;
      return;
    }
    // ...but only pan once it's clearly a drag (or drag-lock) — never during a
    // stationary tap or long-press that merely happens to land near an edge.
    const panning = gesture.current === "dragging" || maxMove.current > TAP_SLOP;
    if (panning) {
      // With the soft keyboard up the finger can never reach the element's own
      // bottom — the keyboard is in the way — so the edge zone must sit at the
      // top of the keyboard instead, or the bottom edge simply stops working.
      const h = Math.max(EDGE_MARGIN * 2, r.height - imeOverlap(viewportRef.current));
      const fx = fingerPos.current.x - r.left;
      const fy = fingerPos.current.y - r.top;
      let vx = 0;
      let vy = 0;
      if (fx < EDGE_MARGIN) vx = -(EDGE_MARGIN - fx) / EDGE_MARGIN;
      else if (fx > r.width - EDGE_MARGIN) vx = (fx - (r.width - EDGE_MARGIN)) / EDGE_MARGIN;
      if (fy < EDGE_MARGIN) vy = -(EDGE_MARGIN - fy) / EDGE_MARGIN;
      else if (fy > h - EDGE_MARGIN) vy = Math.min(1, (fy - (h - EDGE_MARGIN)) / EDGE_MARGIN);
      if (vx !== 0 || vy !== 0) {
        // Ease-in on depth so the edge feels gentle near the boundary, fast at the rim.
        setCursorPos(cursorRef.current.x + vx * Math.abs(vx) * EDGE_SPEED, cursorRef.current.y + vy * Math.abs(vy) * EDGE_SPEED);
      }
    }
    edgeRaf.current = requestAnimationFrame(edgeTick);
  };
  const startEdgePan = () => {
    if (edgeRaf.current == null && mode === "trackpad") edgeRaf.current = requestAnimationFrame(edgeTick);
  };
  const stopEdgePan = () => {
    if (edgeRaf.current != null) {
      cancelAnimationFrame(edgeRaf.current);
      edgeRaf.current = null;
    }
  };

  const clearLong = () => {
    if (longTimer.current != null) {
      window.clearTimeout(longTimer.current);
      longTimer.current = null;
    }
  };
  const rect = () => viewportRef.current!.getBoundingClientRect();

  /** Absolute cursor from a viewport client point (laser / mouse / surface touchpad). */
  const moveAbsFromClient = (clientX: number, clientY: number) => {
    const n = clientToNorm(mediaEl(), clientX, clientY);
    if (!n) return;
    setCursorPos(n.x, n.y);
  };

  /** Mouse / pen / Quest surface touchpad — OS already moves an absolute cursor. */
  const isMouseLike = (e: React.PointerEvent) => e.pointerType === "mouse" || e.pointerType === "pen";

  const panViewportBy=(dx:number,dy:number)=>{
    const l=liveLayout();if(!l)return;
    panRef.current=clampPan(l,zoomRef.current,panRef.current.x+dx,panRef.current.y+dy,viewportIme());commitView();
  };
  const beginLockedView=(e:React.PointerEvent)=>{
    e.preventDefault();if(isMouseLike(e)&&e.button!==0)return;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    pts.current.set(e.pointerId,{x:e.clientX,y:e.clientY,sx:e.clientX,sy:e.clientY});gesture.current='view';
    if(pts.current.size>=2){const[a,b]=[...pts.current.values()];prevMid.current={x:(a.x+b.x)/2,y:(a.y+b.y)/2};twoStart.current={dist:Math.hypot(a.x-b.x,a.y-b.y),midX:prevMid.current.x,midY:prevMid.current.y,zoom:zoomRef.current};}
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if(inputLockedRef.current){beginLockedView(e);return;}
    if (targetRightClick.onPointerDown(e)) return;
    // Mouse-like right / middle click (Quest surface touchpad two-finger = right).
    if (isMouseLike(e)) {
      moveAbsFromClient(e.clientX, e.clientY);
      if (e.button === 2) {
        e.preventDefault();
        send({ type: "click", button: "right" });
        return;
      }
      if (e.button === 1) {
        e.preventDefault();
        send({ type: "click", button: "middle" });
        return;
      }
      if (e.button !== 0) return;
    }

    // While the soft keyboard is up (our ghost input holds focus), a tap on the
    // video/trackpad would otherwise blur that input — collapsing the keyboard
    // and triggering a VisualViewport resize round-trip that flickers the whole
    // screen and shoves the viewport (the reported "tap anywhere while typing
    // resizes once" bug). Cancelling the default keeps the ghost input focused
    // so the keyboard stays put; pointer capture + the gesture below still run.
    // (Mouse-like devices are excluded — they don't drive the soft keyboard.)
    if (!isMouseLike(e) && document.activeElement === kbdRef.current) {
      e.preventDefault();
    }

    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    const now = performance.now();
    pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY });
    fingerPos.current = { x: e.clientX, y: e.clientY };

    if (pts.current.size === 1) {
      downT.current = now;
      maxMove.current = 0;
      downCount.current = 1;
      touchPressed.current = false;
      // Mouse-like devices are always absolute (surface touchpad / desktop mouse).
      const abs = isMouseLike(e) || mode === "touch";
      gesture.current = abs ? "touchdrag" : "cursor";
      if (!abs && mode === "trackpad") startEdgePan();

      if (abs) {
        moveAbsFromClient(e.clientX, e.clientY);
        if (isMouseLike(e)) {
          // Immediate press — OS already decided this is a click/drag start.
          send({ type: "down", button: "left" });
          touchPressed.current = true;
          gesture.current = "dragging";
        }
      } else if (dragLock) {
        send({ type: "down", button: "left" });
        gesture.current = "dragging";
      }

      // Stationary hold → left-button down; two-finger tap → right click.
      clearLong();
      if (!isMouseLike(e) && gesture.current !== "dragging") {
        longTimer.current = window.setTimeout(() => {
          if (pts.current.size === 1 && maxMove.current < TAP_SLOP) {
            gesture.current = "dragging";
            touchPressed.current = true;
            send({ type: "down", button: "left" });
            setDragging(true);
            navigator.vibrate?.(18);
          }
        }, LONGPRESS_MS);
      }
    } else if (pts.current.size === 2) {
      clearLong();
      // A second finger changes the gesture to right-click/scroll/pinch. If it
      // arrived after a long-hold, release that left button first.
      if (touchPressed.current) {
        send({ type: "up", button: "left" });
        touchPressed.current = false;
        setDragging(false);
      }
      stopEdgePan(); // two-finger gesture (pinch/scroll) — no cursor edge-pan
      downCount.current = 2;
      gesture.current = "two";
      twoMode.current = "undecided";
      scrollAcc.current = { x: 0, y: 0 };
      const [a, b] = [...pts.current.values()];
      prevMid.current = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      twoStart.current = { dist: Math.hypot(a.x - b.x, a.y - b.y), midX: prevMid.current.x, midY: prevMid.current.y, zoom: zoomRef.current };
      // Start the two-finger tap clock from THIS moment (finger two's landing),
      // not from finger one's earlier pointer-down. Resets on every second-finger
      // landing so a re-tap after a pinch gets a fresh window.
      twoDownT.current = now;
      twoMaxMove.current = 0;
      // Re-baseline BOTH fingers' travel origins to where they are now and clear
      // maxMove, so the per-finger travel guard for the two-finger tap measures
      // movement only from the moment both fingers are down. Without this, finger
      // one's earlier cursor travel (or a slow scroll) is already banked in
      // maxMove and would either wrongly veto a genuine tap or, worse, a small
      // scroll segment under the centroid threshold could still read as a tap.
      for (const pt of pts.current.values()) {
        pt.sx = pt.x;
        pt.sy = pt.y;
      }
      maxMove.current = 0;
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if(inputLockedRef.current){
      const p=pts.current.get(e.pointerId);if(!p)return;
      const dx=e.clientX-p.x,dy=e.clientY-p.y;p.x=e.clientX;p.y=e.clientY;
      if(pts.current.size===1){panViewportBy(dx,dy);return;}
      const[a,b]=[...pts.current.values()],midX=(a.x+b.x)/2,midY=(a.y+b.y)/2,r=rect();
      applyZoom(twoStart.current.zoom*Math.hypot(a.x-b.x,a.y-b.y)/(twoStart.current.dist||1),midX-r.left,midY-r.top);
      panViewportBy(midX-(prevMid.current?.x??midX),midY-(prevMid.current?.y??midY));prevMid.current={x:midX,y:midY};return;
    }
    if (targetRightClick.onPointerMove(e)) return;
    const p = pts.current.get(e.pointerId);
    // Hover: Quest surface touchpad / mouse / laser-without-trigger send
    // pointermove with buttons===0 and no prior pointerdown. Phone fingers
    // never hit this path (they always down first).
    if (!p) {
      if (e.buttons === 0) moveAbsFromClient(e.clientX, e.clientY);
      return;
    }
    const prevX = p.x;
    const prevY = p.y;
    p.x = e.clientX;
    p.y = e.clientY;
    fingerPos.current = { x: e.clientX, y: e.clientY }; // feed the edge-pan loop
    const travel = Math.hypot(e.clientX - p.sx, e.clientY - p.sy);
    if (travel > maxMove.current) maxMove.current = travel;

    if (gesture.current === "two" && pts.current.size >= 2) {
      const [a, b] = [...pts.current.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const midX = (a.x + b.x) / 2;
      const midY = (a.y + b.y) / 2;
      if (twoMode.current === "undecided") {
        const dd = Math.abs(dist - twoStart.current.dist);
        const dm = Math.hypot(midX - twoStart.current.midX, midY - twoStart.current.midY);
        if (dd > 14 && dd >= dm) twoMode.current = "pinch";
        else if (dm > 14) twoMode.current = "scroll";
        // Accumulate centroid travel for the two-finger tap test (below). Only
        // matters while mode is still undecided — once it becomes pinch/scroll,
        // it's not a tap regardless of how little it moved.
        if (dm > twoMaxMove.current) twoMaxMove.current = dm;
      }
      if (twoMode.current === "pinch") {
        const r = rect();
        applyZoom(twoStart.current.zoom * (dist / (twoStart.current.dist || 1)), midX - r.left, midY - r.top);
      } else if (twoMode.current === "scroll") {
        scrollAcc.current.y += midY - (prevMid.current?.y ?? midY);
        scrollAcc.current.x += midX - (prevMid.current?.x ?? midX);
        const step = scrollStepPx();
        while (Math.abs(scrollAcc.current.y) >= step) {
          const dir = scrollAcc.current.y > 0 ? 1 : -1;
          send({ type: "scroll", dy: -dir }); // natural: content follows fingers
          scrollAcc.current.y -= dir * step;
        }
        while (Math.abs(scrollAcc.current.x) >= step) {
          const dir = scrollAcc.current.x > 0 ? 1 : -1;
          send({ type: "scroll", dx: -dir, dy: 0 });
          scrollAcc.current.x -= dir * step;
        }
      }
      prevMid.current = { x: midX, y: midY };
      return;
    }

    if (pts.current.size !== 1) return;
    if (travel > TAP_SLOP) clearLong();

    // Absolute path: touch mode, or mouse/pen/surface touchpad (OS cursor is absolute).
    if (isMouseLike(e) || mode === "touch") {
      moveAbsFromClient(e.clientX, e.clientY);
      return;
    }

    // Trackpad: relative cursor movement (phone finger).
    const l = liveLayout();
    if (!l) return;
    const speed = sensitivity / (l.dispW * zoomRef.current);
    setCursorPos(cursorRef.current.x + (e.clientX - prevX) * speed, cursorRef.current.y + (e.clientY - prevY) * speed);
  };

  const wheelAcc = useRef({ x: 0, y: 0 });
  const onWheel = (e: WheelEvent) => {
    // Quest surface touchpad two-finger scroll + mouse wheel.
    e.preventDefault();
    if(inputLockedRef.current){
      const scale=e.deltaMode===1?16:e.deltaMode===2?400:1;
      if(e.ctrlKey){const r=rect();applyZoom(zoomRef.current*Math.exp(-e.deltaY*scale*.002),e.clientX-r.left,e.clientY-r.top);}
      else panViewportBy(-e.deltaX*scale,-e.deltaY*scale);
      return;
    }
    // One notch per EVENT is far too fast on Quest, where holding the thumbstick
    // emits a continuous wheel stream. Bank the raw delta and spend it in whole
    // notches instead, so both the Quest damping and the speed slider bite.
    const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    const unit = (isQuestBrowser() ? QUEST_WHEEL_UNIT : WHEEL_UNIT) / scrollSpeedRef.current;
    wheelAcc.current.y += e.deltaY * scale;
    wheelAcc.current.x += e.deltaX * scale;
    const dy = Math.trunc(wheelAcc.current.y / unit);
    const dx = Math.trunc(wheelAcc.current.x / unit);
    if (!dx && !dy) return;
    wheelAcc.current.y -= dy * unit;
    wheelAcc.current.x -= dx * unit;
    send({ type: "scroll", dx, dy });
  };

  // Non-passive wheel — React's onWheel is passive and can't preventDefault, so
  // the browser would scroll the page instead of forwarding to the PC.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [link]);

  const onPointerUp = (e: React.PointerEvent) => {
    if(inputLockedRef.current){pts.current.delete(e.pointerId);try{(e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);}catch{}if(pts.current.size<2)prevMid.current=null;if(!pts.current.size)gesture.current='none';return;}
    if (targetRightClick.onPointerUp(e)) return;
    if (!pts.current.has(e.pointerId)) return;
    pts.current.delete(e.pointerId);
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
    } catch {
      /* ignore */
    }
    clearLong();
    const now = performance.now();

    if (pts.current.size === 0) {
      const g = gesture.current;
      const wasTap = maxMove.current < TAP_SLOP && now - downT.current < TAP_MS;
      // Two-finger tap test: independent window measured from when finger TWO
      // landed (not finger one), with more slack for timing + jitter. The old
      // test used the single-finger `wasTap`, which a slow two-finger tap (fingers
      // landing ~150ms apart) routinely failed on TAP_MS alone.
      // A two-finger tap must be SHORT and near-stationary: the centroid barely
      // moved (twoMaxMove), NEITHER finger drifted (maxMove — re-baselined when
      // finger two landed), and both fingers lifted within the short window. A
      // scroll fails all three — it takes longer and the fingers travel — so a
      // slow two-finger scroll can no longer masquerade as a right-click.
      const twoWasTap =
        twoMaxMove.current < TWO_FINGER_TAP_SLOP &&
        maxMove.current < TWO_FINGER_TAP_SLOP &&
        now - twoDownT.current < TWO_FINGER_TAP_MS;
      // Two-finger right-click fires when BOTH fingers are lifted (downCount === 2),
      // the gesture never became pinch/scroll, and the centroid didn't wander.
      // This MUST NOT depend on `gesture.current === "two"`: the first finger to
      // lift drops us into the `size === 1` branch which resets gesture to
      // "cursor"/"touchdrag" — so by the time the last finger lifts, gesture is no
      // longer "two". The downCount check (a high-water mark only reset when all
      // fingers are up) is what reliably catches a two-finger tap regardless of
      // lift order. This applies to BOTH touch and trackpad modes.
      const twoFingerTap = downCount.current === 2 && twoWasTap && twoMode.current === "undecided";
      const primaryClick =
        e.button === 0 &&
        !twoFingerTap &&
        (wasTap || g === "dragging" || g === "touchdrag" || g === "cursor");

      // Two-finger tap → right click takes precedence (otherwise a trackpad-mode
      // user who lifted finger 1 first would see gesture reset to "cursor" and
      // the bare single-finger `wasTap` would fire a LEFT click instead).
      if (twoFingerTap) {
        // Safety: if a long-press / dragLock had armed a left-button-down before
        // finger two landed, release it so we don't leave the PC holding LMB.
        if (touchPressed.current) send({ type: "up", button: "left" });
        sendRightClick();
      } else if (mode === "touch") {
        if (touchPressed.current) send({ type: "up", button: "left" });
        else if (wasTap && downCount.current === 1) send({ type: "click", button: "left" });
      } else if (g === "dragging") {
        send({ type: "up", button: "left" });
      } else if (g === "cursor" && wasTap && downCount.current === 1) {
        send({ type: "click", button: "left" });
      }

      // Quest: latch keyboard on click the same way the Keyboard icon does — stay
      // focused until the user explicitly dismisses (no host/timeout auto-blur).
      if (isQuestBrowser() && primaryClick) {
        lastPointerGestureAt.current = now;
        clearKbdTimers();
        questKbdArmedRef.current = false;
        questKbdLockedRef.current = true;
        setTyping(true);
        captureKeyboard();
      }

      gesture.current = "none";
      twoMode.current = "undecided";
      prevMid.current = null;
      touchPressed.current = false;
      setDragging(false);
      downCount.current = 0;
      stopEdgePan(); // finger lifted — stop nudging the cursor
    } else if (pts.current.size === 1) {
      // Dropped to one finger — reset its origin so the pointer doesn't jump.
      const [rem] = [...pts.current.values()];
      rem.sx = rem.x;
      rem.sy = rem.y;
      fingerPos.current = { x: rem.x, y: rem.y };
      gesture.current = mode === "touch" ? "touchdrag" : "cursor";
      twoMode.current = "undecided";
      prevMid.current = null;
      if (mode === "trackpad") startEdgePan(); // back to single-finger cursor control
    }
  };

  // ----- keyboard -----
  /**
   * Events that must land on the PC in exactly this order, batched into ONE
   * wire message. On the host every message becomes its own async
   * `remote_inject` invoke, and separate invokes carry no ordering guarantee —
   * Ctrl+C sent as three messages sometimes applied as ctrl↓ ctrl↑ c, typing a
   * bare "c" after Ctrl was already released. One message can't be reordered
   * against itself (the injector applies a `seq` atomically, in order).
   */
  const sendOrdered = (events: ControlMsg[]) => {
    if (events.length === 0) return false;
    return send(events.length === 1 ? events[0] : { type: "seq", events });
  };
  const releaseMods = () => {
    if (mods.size === 0) return;
    sendOrdered([...mods].map((m) => ({ type: "keyup", name: m })));
    setMods(new Set());
  };
  const toggleMod = (m: Mod) => {
    if(inputLockedRef.current)return;
    setMods((prev) => {
      const next = new Set(prev);
      if (next.has(m)) {
        next.delete(m);
        send({ type: "keyup", name: m });
      } else {
        next.add(m);
        send({ type: "keydown", name: m });
      }
      return next;
    });
  };
  /** Fire a named key wrapped in any sticky modifiers, then release them —
   *  the key and the releases ride one ordered message. */
  const tapKey = (name: string) => {
    const evs: ControlMsg[] = [{ type: "key", name }];
    mods.forEach((m) => evs.push({ type: "keyup", name: m }));
    if(!sendOrdered(evs))return false;
    if (mods.size > 0) setMods(new Set());
    return true;
  };

  // Android soft keyboards report keyCode 229 / "Unidentified" on keydown, so we
  // can't read typed characters from key events. Instead the hidden field
  // accumulates and we diff its value on every `input` -- reliably capturing
  // typing, autocomplete, emoji and backspace across every IME. `keydown` is used
  // only for navigation keys (and to swallow Enter so it never reaches the PC).
  const prevVal = useRef("");
  const composing = useRef(false);

  const resetField = () => {
    const el = kbdRef.current;
    if (!el) return;
    el.value = "";
    prevVal.current = "";
    setComposeText("");
  };

  /** Send whatever changed in the field since the last input (direct mode). */
  const flushDiff = () => {
    const el = kbdRef.current;
    if (!el) return;
    const val = el.value;
    const prev = prevVal.current;
    if (val === prev) return;
    const events=foregroundEdit(prev,val,mods);if(!sendOrdered(events))return;
    if(events.some(event=>event.type==='keyup')&&mods.size>0)setMods(new Set());
    prevVal.current = val;
    // Keep the field from growing unbounded; reset the base without emitting keys.
    if (val.length > 240) resetField();
  };

  const onKbdInput = () => {
    if(inputLockedRef.current){resetField();return;}
    // Mirror the field into the compose bar on every input — including during
    // IME composition, so the preview always shows what's really been typed.
    setComposeText(kbdRef.current?.value ?? "");
    if (kbMode === "buffered") return; // sent on Enter
    if (composing.current) return; // wait for compositionend (CJK/IME)
    flushDiff();
  };

  // Buffered mode: flush the whole composed line to the PC -- never a PC Enter.
  const sendBuffer = () => {
    const el = kbdRef.current;
    const val = el?.value ?? "";
    if (val) {
      const evs: ControlMsg[] = [{ type: "text", value: val }];
      mods.forEach((m) => evs.push({ type: "keyup", name: m }));
      if(!sendOrdered(evs))return;
      if (mods.size > 0) setMods(new Set());
    }
    resetField();
  };

  // Pressing the soft-keyboard return key. Buffered mode flushes the composed line as
  // text; direct mode fires a real PC Enter so the return key behaves like a physical
  // one (chat, search, terminal). Reached from two paths that can both fire for one
  // press — `keydown` (Android/hardware) and `beforeinput`/insertLineBreak (the only
  // signal the Quest system keyboard emits) — so a short window dedupes them.
  const lastEnterAt = useRef(0);
  const sendPcEnter = () => {
    const now = performance.now();
    if (now - lastEnterAt.current < 80) return;
    lastEnterAt.current = now;
    if (kbMode === "buffered") sendBuffer();
    else tapKey("enter");
  };
  // Backspace on an EMPTY field: the value can't shrink so the input-diff can't turn
  // it into a PC backspace — forward it directly (direct mode only; buffered mode
  // edits its local buffer). Deduped like Enter across keydown + beforeinput.
  const lastBkspAt = useRef(0);
  const sendEmptyBackspace = () => {
    if (kbMode !== "direct") return;
    if ((kbdRef.current?.value ?? "") !== "") return; // non-empty → let flushDiff handle it
    const now = performance.now();
    if (now - lastBkspAt.current < 40) return;
    lastBkspAt.current = now;
    send({ type: "key", name: "backspace" });
  };

  // `beforeinput` is emitted by soft keyboards even when `keydown` isn't — notably
  // the Quest system keyboard, whose only observable signal is the input value / these
  // events. It's the one place the Quest keyboard's own Enter and Backspace surface.
  // A ref keeps the latest closures without re-binding the native listener each render.
  const beforeInputRef = useRef<(e: InputEvent) => void>(() => {});
  beforeInputRef.current = (e: InputEvent) => {
    if(inputLockedRef.current){e.preventDefault();return;}
    if (e.inputType === "insertLineBreak" || e.inputType === "insertParagraph") {
      e.preventDefault();
      sendPcEnter();
    } else if (e.inputType === "deleteContentBackward" && (kbdRef.current?.value ?? "") === "") {
      sendEmptyBackspace();
    }
  };
  useEffect(() => {
    const el = kbdRef.current;
    if (!el) return;
    const h = (e: Event) => beforeInputRef.current(e as InputEvent);
    el.addEventListener("beforeinput", h);
    return () => el.removeEventListener("beforeinput", h);
  }, []);

  const onKbdKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if(inputLockedRef.current){e.preventDefault();return;}
    if (e.key === "Enter") {
      e.preventDefault();
      sendPcEnter();
      return;
    }
    if (e.key === "Backspace") {
      // Non-empty: let flushDiff turn the shrinking value into backspaces. Empty:
      // forward directly (repeat comes from the IME's own key-repeat).
      if (kbMode === "direct" && (kbdRef.current?.value ?? "") === "") {
        e.preventDefault();
        sendEmptyBackspace();
      }
      return;
    }
    // Hardware-keyboard navigation (soft keyboards rarely emit these).
    const nav: Record<string, string> = {
      Tab: "tab",
      Escape: "escape",
      ArrowUp: "up",
      ArrowDown: "down",
      ArrowLeft: "left",
      ArrowRight: "right",
      Home: "home",
      End: "end",
      PageUp: "pageup",
      PageDown: "pagedown",
    };
    const name = nav[e.key];
    if (name) {
      e.preventDefault();
      tapKey(name);
    }
  };
  // Reset the field whenever the mode changes so diffs start clean.
  useEffect(() => {
    resetField();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kbMode]);

  /** Run a chord as an explicit hold→press→release sequence (independent of
   *  sticky) — one ordered wire message, so the release can never overtake the key. */
  const chord = (modKeys: Mod[], key?: string) => {
    const evs: ControlMsg[] = modKeys.map((m) => ({ type: "keydown", name: m }));
    if (key) evs.push({ type: "key", name: key });
    [...modKeys].reverse().forEach((m) => evs.push({ type: "keyup", name: m }));
    sendOrdered(evs);
    navigator.vibrate?.(8);
  };

  const screenshot = () => {
    const v = videoRef.current;
    if (hasStream && v && v.videoWidth) {
      const tmp = document.createElement("canvas");
      tmp.width = v.videoWidth;
      tmp.height = v.videoHeight;
      tmp.getContext("2d")?.drawImage(v, 0, 0);
      const a = document.createElement("a");
      a.href = tmp.toDataURL("image/jpeg", 0.92);
      a.download = `remote-${Date.now()}.jpg`;
      a.click();
      return;
    }
    const c = canvasRef.current;
    if (!c || !c.width) return;
    const a = document.createElement("a");
    a.href = c.toDataURL("image/jpeg", 0.92);
    a.download = `remote-${Date.now()}.jpg`;
    a.click();
  };
  // Open/close a bottom panel. Tapping an already-open panel collapses it.
  const openPanel = (id: Panel) => {
    setDockCollapsed(false); // opening any panel implies the dock is visible
    setPanel((p) => (p === id ? null : id));
  };
  // Reveal the floating compose bar + raise the soft keyboard (works whether the
  // dock is open, collapsed, or immersive — the field is always mounted).
  // Clear before focus so Quest's overwrite-on-open can't look like "delete all".
  const startTyping = () => {
    if(inputLockedRef.current)return;
    clearKbdTimers();
    questKbdLockedRef.current = true;
    questKbdArmedRef.current = false;
    setTyping(true);
    resetField();
    window.setTimeout(() => {if(!inputLockedRef.current)kbdRef.current?.focus({ preventScroll: true });}, 30);
  };
  const stopTyping = () => {
    clearKbdTimers();
    questKbdLockedRef.current = false;
    questKbdArmedRef.current = false;
    autoKbdRef.current = false;
    pcTextFieldRef.current = false;
    setPcTextField(false);
    kbdRef.current?.blur();
    setTyping(false);
  };

  const releaseSimpleHolds=()=>{
    // Real transports track every accepted hold (including nested shortcuts).
    // Keep the UI compatible with simpler links used by embedded clients.
    if(!link.setInputLocked){const events:ControlMsg[]=[...[...heldKeysRef.current,...mods].map(name=>({type:'keyup' as const,name})),...[...heldMouseRef.current].map(button=>({type:'up' as const,button}))];if(touchPressed.current||dragLock)events.push({type:'up',button:'left'});if(events.length)link.send({type:'seq',events});}
  };
  const clearLocalInput=()=>{
    targetRightClick.cancel();clearLong();stopEdgePan();pendingMove.current=null;
    if(rafId.current!==null){cancelAnimationFrame(rafId.current);rafId.current=null;}
    for(const id of pts.current.keys())try{viewportRef.current?.releasePointerCapture?.(id);}catch{}
    pts.current.clear();gesture.current='none';twoMode.current='undecided';prevMid.current=null;touchPressed.current=false;downCount.current=0;wheelAcc.current={x:0,y:0};scrollAcc.current={x:0,y:0};
    heldKeysRef.current=new Set();heldMouseRef.current=new Set();setHeldKeys(new Set());setHeldMouse(new Set());setMods(new Set());setDragLock(false);setDragging(false);setCursorFx(null);
    stopTyping();resetField();composing.current=false;
  };
  const toggleInputLock=()=>{
    const locked=!inputLocked;if(locked)releaseSimpleHolds();
    const blocked=locked||notesOpen;inputLockedRef.current=blocked;link.setInputLocked?.(blocked);saveInputLocked(locked);setInputLocked(locked);
    if(locked){setPanel(null);setPinMode(false);}clearLocalInput();
  };
  const openGameMode=()=>{
    // Opening it means "control the PC", so a viewing-only lock ends here.
    if(inputLocked)toggleInputLock();else{releaseSimpleHolds();releaseAllHeld();clearLocalInput();}
    setPanel(null);setPinMode(false);setTuneOpen(false);setAppearanceOpen(false);setZoomOpen(false);resetView();
    setGameMode(true);
    if(browserFsSupported&&!document.fullscreenElement){
      toggleBrowserFullscreen();
      const orientation=screen.orientation as (ScreenOrientation&{lock?:(o:string)=>Promise<void>})|undefined;
      window.setTimeout(()=>{void orientation?.lock?.("landscape").catch(()=>{});},300);
    }
  };
  const closeGameMode=()=>{
    setGameMode(false);
    try{(screen.orientation as ScreenOrientation|undefined)?.unlock?.();}catch{/* not lockable here */}
  };
  const openBrowserNotes=()=>{
    releaseSimpleHolds();inputLockedRef.current=true;link.setInputLocked?.(true);
    clearLocalInput();setNotesOpen(true);
  };
  const closeBrowserNotes=()=>{
    inputLockedRef.current=inputLocked;link.setInputLocked?.(inputLocked);setNotesOpen(false);
  };

  /** Apply zoom from the viewport center (slider / chip). */
  const setZoomCentered = (z: number) => {
    const el = viewportRef.current;
    const l = layoutRef.current ?? liveLayout();
    if (!el || !l) {
      zoomRef.current = clamp(z, MIN_ZOOM, MAX_ZOOM);
      if (zoomRef.current <= 1.01) panRef.current = { x: 0, y: 0 };
      commitView();
      return;
    }
    const r = el.getBoundingClientRect();
    applyZoom(z, r.width / 2, r.height / 2);
  };

  /** Zoom chip: expand vertical slider; double-purpose reset via 1× on the slider. */
  const onZoomButton = () => setZoomOpen((o) => !o);

  // Close the zoom popover when tapping elsewhere.
  useEffect(() => {
    if (!zoomOpen) return;
    const close = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (t?.closest?.("[data-zoom-chip]")) return;
      setZoomOpen(false);
    };
    document.addEventListener("pointerdown", close, true);
    return () => document.removeEventListener("pointerdown", close, true);
  }, [zoomOpen]);

  // --- pinnable key / shortcut registry --------------------------------------
  // Data-driven so the dock panels, the pin toggles, and the floating quick-button
  // rail all share one source of truth (keyed by stable `id` for persistence).
  const specialKeys: KeyDef[] = [
    { id: "esc", keys: ["Esc"], wire: "escape", run: () => tapKey("escape") },
    { id: "tab", keys: ["Tab"], wire: "tab", run: () => tapKey("tab") },
    { id: "enter", keys: ["↵"], label: "Enter", wire: "enter", run: () => tapKey("enter") },
    { id: "backspace", keys: ["⌫"], label: "Bksp", wire: "backspace", run: () => tapKey("backspace") },
    { id: "delete", keys: ["Del"], wire: "delete", run: () => tapKey("delete") },
    { id: "home", keys: ["Home"], wire: "home", run: () => tapKey("home") },
    { id: "end", keys: ["End"], wire: "end", run: () => tapKey("end") },
    { id: "pageup", keys: ["PgUp"], wire: "pageup", run: () => tapKey("pageup") },
    { id: "pagedown", keys: ["PgDn"], wire: "pagedown", run: () => tapKey("pagedown") },
    { id: "insert", keys: ["Ins"], wire: "insert", run: () => tapKey("insert") },
    { id: "printscreen", keys: ["PrtSc"], run: () => tapKey("printscreen") },
    { id: "capslock", keys: ["Caps"], run: () => tapKey("capslock") },
    { id: "numlock", keys: ["Num"], run: () => tapKey("numlock") },
    { id: "scrolllock", keys: ["ScrLk"], run: () => tapKey("scrolllock") },
    { id: "pause", keys: ["Pause"], run: () => tapKey("pause") },
    { id: "ctrl", keys: ["Ctrl"], run: () => toggleMod("ctrl"), mod: "ctrl" },
    { id: "alt", keys: ["Alt"], run: () => toggleMod("alt"), mod: "alt" },
    { id: "shift", keys: ["Shift"], run: () => toggleMod("shift"), mod: "shift" },
    { id: "win", keys: ["Win"], run: () => toggleMod("win"), mod: "win" },
    { id: "arrow-left", keys: ["←"], label: "Left", wire: "left", run: () => tapKey("left") },
    { id: "arrow-up", keys: ["↑"], label: "Up", wire: "up", run: () => tapKey("up") },
    { id: "arrow-down", keys: ["↓"], label: "Down", wire: "down", run: () => tapKey("down") },
    { id: "arrow-right", keys: ["→"], label: "Right", wire: "right", run: () => tapKey("right") },
    ...Array.from({ length: 12 }, (_, i) => i + 1).map((n) => ({
      id: `f${n}`,
      keys: [`F${n}`],
      wire: `f${n}`,
      run: () => tapKey(`f${n}`),
    })),
    { id: "voldown", keys: ["Vol−"], label: "Vol down", run: () => tapKey("volumedown") },
    { id: "volup", keys: ["Vol+"], label: "Vol up", run: () => tapKey("volumeup") },
    { id: "mute", keys: ["Mute"], run: () => tapKey("volumemute") },
    { id: "prevtrack", keys: ["⏮"], label: "Prev", run: () => tapKey("prevtrack") },
    { id: "playpause", keys: ["⏯"], label: "Play", run: () => tapKey("playpause") },
    { id: "nexttrack", keys: ["⏭"], label: "Next", run: () => tapKey("nexttrack") },
  ];
  const shortcutKeys: KeyDef[] = [
    { id: "alt-tab", keys: ["Alt", "Tab"], label: "Switch", run: () => chord(["alt"], "tab") },
    { id: "win", keys: ["Win"], label: "Start", run: () => chord(["win"]) },
    { id: "show-desktop", keys: ["Win", "D"], label: "Desktop", run: () => chord(["win"], "d") },
    { id: "task-mgr", keys: ["Ctrl", "Shift", "Esc"], label: "Task Mgr", run: () => chord(["ctrl", "shift"], "escape") },
    { id: "alt-f4", keys: ["Alt", "F4"], label: "Close", run: () => chord(["alt"], "f4") },
    { id: "explorer", keys: ["Win", "E"], label: "Files", run: () => chord(["win"], "e") },
    { id: "copy", keys: ["Ctrl", "C"], label: "Copy", run: () => chord(["ctrl"], "c") },
    { id: "paste", keys: ["Ctrl", "V"], label: "Paste", run: () => chord(["ctrl"], "v") },
    { id: "cut", keys: ["Ctrl", "X"], label: "Cut", run: () => chord(["ctrl"], "x") },
    { id: "undo", keys: ["Ctrl", "Z"], label: "Undo", run: () => chord(["ctrl"], "z") },
    { id: "redo", keys: ["Ctrl", "Y"], label: "Redo", run: () => chord(["ctrl"], "y") },
    { id: "save", keys: ["Ctrl", "S"], label: "Save", run: () => chord(["ctrl"], "s") },
    { id: "select-all", keys: ["Ctrl", "A"], label: "All", run: () => chord(["ctrl"], "a") },
    { id: "ctrl-alt-del", keys: ["Ctrl", "Alt", "Del"], label: "Secure", run: () => chord(["ctrl", "alt"], "delete") },
  ];
  const customShortcutDefs: KeyDef[] = customShortcuts.map((c) => ({
    id: c.id,
    keys: [...c.mods.map((m) => MOD_LABEL[m]), keyCapLabel(c.key)],
    label: c.label,
    run: () => chord(c.mods, c.key),
  }));
  const gameKeyDefs: KeyDef[] = GAME_KEY_WIRES.map((wire) => {
    if (wire === "shift" || wire === "ctrl") {
      const mod = wire as Mod;
      return {
        id: wire,
        keys: [MOD_LABEL[mod]],
        label: MOD_LABEL[mod],
        run: () => toggleMod(mod),
        mod,
      };
    }
    return {
      id: wire,
      keys: [keyCapLabel(wire)],
      label: wire === "space" ? "Space" : undefined,
      wire,
      run: () => tapKey(wire),
    };
  });
  const extraKeyDefs: KeyDef[] = chrome.extraKeys
    .filter((w) => !(GAME_KEY_WIRES as readonly string[]).includes(w))
    .map((wire) => ({
      id: wire,
      keys: [keyCapLabel(wire)],
      wire,
      run: () => tapKey(wire),
    }));
  const lmbHoldDef: KeyDef = {
    id: "lmb-hold",
    keys: ["LMB"],
    label: "Hold",
    holdMouse: "left",
    run: () => {},
  };
  // Pinned ids resolve against a combined registry (shortcut ids are prefixed to
  // avoid colliding with same-named special keys, e.g. "win").
  const registry = useMemo(() => {
    const m = new Map<string, KeyDef & { active?: boolean }>();
    for (const k of specialKeys) m.set(`k:${k.id}`, k);
    for (const g of gameKeyDefs) m.set(`k:${g.id}`, g);
    for (const g of extraKeyDefs) m.set(`k:${g.id}`, g);
    for (const s of shortcutKeys) m.set(`s:${s.id}`, s);
    for (const s of customShortcutDefs) m.set(`s:${s.id}`, s);
    m.set(LMB_HOLD_ID, lmbHoldDef);
    return m;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mods, customShortcuts, chrome.extraKeys]);
  const pinnedDefs = pinned
    .map((id) => {
      const def = registry.get(id);
      return def ? { pid: id, def } : null;
    })
    .filter((x): x is { pid: string; def: KeyDef } => x !== null);
  // Mobile browsers only allow audio to start from a user gesture, so PC sound is
  // muted until the user taps this — then we unmute the *separate* audio element
  // (video stays muted forever so Chromium never A/V-syncs the screen track).
  const toggleSound = () => {
    const a = audioRef.current;
    const next = !soundOn;
    if (a) {
      a.muted = !next;
      if (next) a.play?.().catch(() => {});
    }
    link.setAudioMuted?.(!next || isImmersiveActive());
    setSoundOn(next);
  };

  const pcKeysNotice =
    physicalKeys.notice && typeof document !== "undefined"
      ? createPortal(
          <div
            role="status"
            className="pointer-events-none fixed left-1/2 top-14 z-[80] -translate-x-1/2 rounded-full bg-black/75 px-3 py-1.5 text-xs font-600 text-white shadow-lg backdrop-blur"
          >
            {physicalKeys.notice}
          </div>,
          document.body,
        )
      : null;
  const questBrowser = isQuestBrowser();
  // Pin to the visual viewport while the soft keyboard is up (Android WebView pan
  // mode). Quest Surface Keyboard never shrinks the remote viewport.
  const pinKb = !questBrowser && vvPin != null;
  const bottomReserve = questBrowser || pinKb ? 0 : kbInset;
  const cursorScreen = useMemo(() => {
    return normToViewport(viewportRef.current, mediaEl(), cursorRef.current.x, cursorRef.current.y);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoom, pan, hasStream, wcActive, immersive, topCollapsed, dockCollapsed, browserFs, kbInset, vvPin]);
  // After every commit the media box may have moved (zoom/pan/chrome/keyboard):
  // re-place the cursor against the committed DOM, before paint.
  useLayoutEffect(() => {
    placeCursorEl();
  });
  // Trackpad / Quest: hide the OS pointer and draw RemoteCursor (shape mirrors host).
  // Desktop web mouse/pen: live CSS cursor instead (no double-cursor).
  const showRemoteCursor = mode === "trackpad" || questBrowser;
  const viewportCssCursor = inputLocked ? 'grab' : showRemoteCursor
    ? "none"
    : cssCursorFor(dragging ? "grab" : cursorKind);
  const inputLockButton=<button type="button" onClick={toggleInputLock} aria-label={inputLocked?'Unlock remote input':'Lock remote input'} aria-pressed={inputLocked} title={inputLocked?'Input locked — drag to pan, pinch to zoom. Tap to unlock.':'Lock remote input for viewing, panning and zooming'} className={`grid h-8 w-8 shrink-0 place-items-center rounded-lg border active:scale-95 ${inputLocked?'border-amber/40 bg-amber/20 text-amber':'border-transparent bg-white/[0.04] text-ink-soft'}`}>
    {inputLocked?<LockKeyhole className="h-4 w-4"/>:<UnlockKeyhole className="h-4 w-4"/>}
  </button>;
  const notesButton=!isTauri()&&<button type="button" onClick={openBrowserNotes} aria-label="Open notes" title="Notes — copy desktop clipboard items" className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-white/[0.04] text-ink-soft active:scale-95"><NotebookPen className="h-4 w-4"/></button>;

  return (
    <div
      className="relative flex h-full w-full flex-col overflow-hidden select-none bg-black"
      style={{
        overscrollBehavior: "none",
        touchAction: "none",
        paddingBottom: bottomReserve || undefined,
        ...(pinKb && vvPin
          ? {
              position: "fixed",
              top: vvPin.top,
              left: vvPin.left,
              width: vvPin.width,
              height: vvPin.height,
              zIndex: 40,
            }
          : null),
      }}
    >
      {pcKeysNotice}
      {/* ==== top toolbar — flex sibling (shrinks video); collapsible like the bottom dock ==== */}
      {!immersive && !topCollapsed && !chromeHidden && (
        <div
          data-remote-topbar
          className="relative z-40 flex shrink-0 items-center justify-between gap-2 border-b border-white/10 bg-base px-2 py-1.5"
          style={{ paddingTop: "max(0.35rem, env(safe-area-inset-top))" }}
        >
          <div className="relative flex shrink-0 items-center gap-1.5 rounded-xl bg-[#12141c] px-1.5 py-1">
            {onNavigate && (
              <button
                onClick={() => setNavOpen((o) => !o)}
                className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-ink-soft active:bg-white/[0.08]"
                title="Go to…"
              >
                <Menu className="h-4 w-4" />
              </button>
            )}
            {onNavigate && navOpen && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setNavOpen(false)} />
                <div className="absolute left-0 top-[calc(100%+6px)] z-50 flex flex-col gap-0.5 rounded-2xl glass border border-white/[0.08] p-1.5 shadow-float">
                  {/* The bottom tab strip is hidden on this screen, so this menu is
                      the only way off it — it has to keep listing every tab the
                      current setup mode still allows. Notes is pinned to the top +
                      accented as the fast jump-to for the synced-notes/clipboard. */}
                  <button
                    onClick={() => {
                      setNavOpen(false);
                      if(!isTauri())openBrowserNotes();else onNavigate("clipboard");
                    }}
                    className="flex items-center gap-2 rounded-xl bg-accent-3/15 px-3 py-2 text-left text-sm font-700 text-accent-3 active:bg-accent-3/25"
                  >
                    <NotebookPen className="h-4 w-4" /> Notes
                  </button>
                  <div className="my-0.5 h-px bg-white/[0.06]" />
                  {([
                    { id: "stats", label: "Home", icon: BarChart3 },
                    { id: "library", label: "Library", icon: LibraryIcon },
                    { id: "timeline", label: "Timeline", icon: ClockIcon },
                    { id: "collection", label: "Collection", icon: TrophyIcon },
                    { id: "music", label: "Music", icon: Headphones },
                    { id: "system", label: "System", icon: CpuIcon },
                    { id: "settings", label: "Settings", icon: SettingsIcon },
                  ] as const)
                    .filter((t) => tabAllowed(t.id, remoteOnly))
                    .map((t) => (
                      <button
                        key={t.id}
                        onClick={() => {
                          setNavOpen(false);
                          onNavigate(t.id);
                        }}
                        className="flex items-center gap-2 rounded-xl px-3 py-2 text-left text-sm font-700 text-ink-soft active:bg-white/[0.08]"
                      >
                        <t.icon className="h-4 w-4" /> {t.label}
                      </button>
                    ))}
                </div>
              </>
            )}
            {connected ? (
              <span className="flex shrink-0 items-center gap-1.5 text-xs font-700 text-green" title="Live">
                <span className="h-2 w-2 shrink-0 rounded-full bg-green" style={{ boxShadow: "0 0 8px #34d399" }} />
                <span className="sr-only sm:not-sr-only">Live</span>
              </span>
            ) : (
              <span className="flex shrink-0 items-center gap-1.5 text-xs font-700 text-ink-dim" title={progress ? statusLabel(progress) : "Connecting"}>
                <Loader2 className="h-3 w-3 animate-spin" />
                <span className="sr-only sm:not-sr-only sm:max-w-36 sm:truncate">{progress ? statusLabel(progress) : "Connecting"}</span>
              </span>
            )}
            {connected && <FpsLatencyPill fps={fps} wcStats={wcStats} net={net} variant="compact" />}
            {pcTextField && !inputLocked && (
              <button
                onClick={() => kbdRef.current?.focus()}
                className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-accent-3 active:bg-white/[0.08]"
                title="A PC text field is focused — tap to type"
                aria-label="Type in the focused PC text field"
              >
                <Keyboard className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div role="group" aria-label="Remote display controls" className="flex min-w-0 items-center gap-1 overflow-x-auto [&>*]:shrink-0" style={{ scrollbarWidth: "none" }}>
            <button
              type="button"
              onClick={openGameMode}
              className="flex h-8 items-center gap-1.5 rounded-lg bg-accent-3/20 px-2 text-xs font-700 text-accent-3 active:scale-95"
              title="Game mode: joystick, look and Xbox buttons over the picture"
              aria-label="Open game mode"
            >
              <Gamepad2 className="h-4 w-4" /> Game
            </button>
            {inputLockButton}
            {notesButton}
            {popoutMonitor != null ? (
              <span className="flex h-8 items-center gap-1 rounded-lg bg-accent-3/15 px-2 text-xs font-700 text-accent-3" title={`Display ${popoutMonitor + 1}`} aria-label={`Display ${popoutMonitor + 1}`}>
                <Monitor className="h-3.5 w-3.5" /> {popoutMonitor + 1}
              </span>
            ) : (
              monitors.length > 1 && (
                <>
                  <button
                    onClick={cycleMonitor}
                    className="flex h-8 items-center gap-1 rounded-lg bg-white/[0.04] px-1.5 text-[10px] font-700 text-ink-soft active:scale-95"
                    title={`Switch display — ${remoteHandshake?.layout.displays.find(d=>d.id===selectedDisplay)?.name??monitors.find(d=>d.index===monitorIdx)?.name??`Display ${monitorIdx+1}`}`}
                    aria-label={`Switch display (${monitorIdx+1} of ${monitors.length})`}
                  >
                    <Monitor className="h-3.5 w-3.5" /> {monitorIdx + 1}/{monitors.length}
                  </button>
                  {supportsRemote(remoteHandshake,'all-screens-v1')&&appliedView&&(
                    <button type="button" onClick={toggleSplitScreen} title={splitScreenLabel} aria-label={splitScreenLabel} aria-pressed={appliedView.view.mode==='all'} className={`grid h-8 w-8 place-items-center rounded-lg active:scale-95 ${appliedView.view.mode==='all'?'bg-accent-3/20 text-accent-3':'bg-white/[0.04] text-ink-soft'}`}>
                      {appliedView.view.mode==='all'?<Scan className="h-4 w-4" />:allViewportRef.current?<Undo2 className="h-4 w-4" />:<PanelsTopLeft className="h-4 w-4" />}
                    </button>
                  )}
                  {!isApk &&
                    monitors
                      .filter((m) => m.index !== monitorIdx)
                      .map((m) => (
                        <button
                          key={m.index}
                          onClick={() => openMonitorPopout(m.index)}
                          className="flex items-center gap-1 rounded-lg bg-white/[0.04] px-2 py-1.5 text-xs font-700 text-ink-soft active:scale-95"
                          title={`Open ${m.name || `Display ${m.index + 1}`} in a new tab (side-by-side)`}
                        >
                          <AppWindow className="h-3.5 w-3.5" /> {m.index + 1}
                        </button>
                      ))}
                </>
              )
            )}
            <ZoomChip
              zoom={zoom}
              open={zoomOpen}
              onToggle={onZoomButton}
              onZoom={setZoomCentered}
              onReset={() => {
                resetView();
                setZoomOpen(false);
              }}
            />
            {hasAudio && (
              <button
                onClick={toggleSound}
                className={`grid h-8 w-8 place-items-center rounded-lg active:scale-95 ${
                  soundOn ? "bg-accent-3/20 text-accent-3" : "bg-white/[0.04] text-ink-soft"
                }`}
                title={soundOn ? "Mute PC sound" : "Play PC sound"}
              >
                {soundOn ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
              </button>
            )}
            <button
              onClick={screenshot}
              className="grid h-8 w-8 place-items-center rounded-lg bg-white/[0.04] text-ink-soft active:scale-95"
              title="Save frame"
            >
              <Camera className="h-4 w-4" />
            </button>
            {vrSupported && onEnterVr && (
              <>
                {onVrModeChange && (
                  <div className="flex overflow-hidden rounded-lg bg-white/[0.04]">
                    <button
                      onClick={() => onVrModeChange("pointer")}
                      className={`grid h-8 w-8 place-items-center active:scale-95 ${
                        vrMode === "pointer" ? "bg-accent-3/25 text-accent-3" : "text-ink-soft"
                      }`}
                      title="VR pointer mode"
                    >
                      <MousePointer2 className="h-4 w-4" />
                    </button>
                    <button
                      onClick={() => onVrModeChange("gamepad")}
                      className={`grid h-8 w-8 place-items-center active:scale-95 ${
                        vrMode === "gamepad" ? "bg-accent-3/25 text-accent-3" : "text-ink-soft"
                      }`}
                      title="VR gamepad mode"
                    >
                      <Gamepad2 className="h-4 w-4" />
                    </button>
                  </div>
                )}
                <button
                  onClick={onEnterVr}
                  className="flex items-center gap-1.5 rounded-lg bg-accent-3/15 px-2 py-1.5 text-xs font-700 text-accent-3 active:scale-95"
                  title="Enter immersive VR"
                >
                  <Headset className="h-3.5 w-3.5" /> VR
                </button>
              </>
            )}
            {showPcKeys && (
              <button
                onClick={physicalKeys.toggle}
                className={`grid h-8 w-8 place-items-center rounded-lg active:scale-95 ${
                  physicalKeys.on ? "bg-accent-3/20 text-accent-3" : "bg-white/[0.04] text-ink-soft"
                }`}
                title={`${physicalKeys.on ? "Keyboard goes to the PC" : "Keyboard stays on this device"} (${TOGGLE_CHORD_LABEL})`}
                aria-label={physicalKeys.on ? "Keep keyboard on this device" : "Send keyboard to the PC"}
                aria-pressed={physicalKeys.on}
              >
                {physicalKeys.on ? <Keyboard className="h-4 w-4" /> : <KeyboardOff className="h-4 w-4" />}
              </button>
            )}
            {showPcKeys && finePointer && physicalKeys.lockSupported && browserFsSupported && (
              <button
                onClick={() => (physicalKeys.fullControl ? physicalKeys.exitFullControl() : void physicalKeys.enterFullControl())}
                className={`flex h-8 items-center gap-1.5 rounded-lg px-2 text-xs font-700 active:scale-95 ${
                  physicalKeys.fullControl ? "bg-accent-3/20 text-accent-3" : "bg-white/[0.04] text-ink-soft"
                }`}
                title={
                  physicalKeys.fullControl
                    ? "Leave full control (or hold Esc)"
                    : "Fullscreen, and send Win, Alt+Tab, Ctrl+W and Esc to the PC too"
                }
              >
                <Command className="h-3.5 w-3.5" /> {physicalKeys.fullControl ? "Exit full control" : "Full control"}
              </button>
            )}
            {browserFsSupported ? (
              <button
                onClick={toggleBrowserFullscreen}
                className={`grid h-8 w-8 place-items-center rounded-lg active:scale-95 ${
                  browserFs ? "bg-accent-3/20 text-accent-3" : "bg-white/[0.04] text-ink-soft"
                }`}
                title={browserFs ? "Exit browser fullscreen" : "Browser fullscreen"}
              >
                {browserFs ? <Shrink className="h-4 w-4" /> : <Expand className="h-4 w-4" />}
              </button>
            ) : (
              <button
                onClick={() => setImmersive(true)}
                className="grid h-8 w-8 place-items-center rounded-lg bg-white/[0.04] text-ink-soft active:scale-95"
                title="Hide all chrome"
              >
                <Maximize2 className="h-4 w-4" />
              </button>
            )}
            <button
              onClick={() => setTopCollapsed(true)}
              className="grid h-8 w-8 place-items-center rounded-lg bg-white/[0.04] text-ink-soft active:scale-95"
              title="Hide toolbar"
            >
              <ChevronUp className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {/* ==== viewport — video only; chrome above/below shrinks this, never overlays it ==== */}
      <div className="relative min-h-0 flex-1">
      {inputLocked&&!pipView&&<div role="status" className="pointer-events-none absolute bottom-2 left-2 z-40 flex items-center gap-1.5 rounded-full border border-amber/25 bg-black/85 px-2 py-1 text-[10px] font-700 text-amber"><LockKeyhole className="h-3 w-3"/>Input locked</div>}
      {viewChanging&&!pipView&&<div role="status" className="pointer-events-none absolute left-1/2 top-2 z-[46] -translate-x-1/2 rounded-full bg-black/80 px-3 py-1 text-xs text-white">Changing view…</div>}
      {decoderMsg && !pipView && (
        <div
          className={`absolute left-2 right-2 top-2 z-[45] rounded-lg border border-amber/40 px-3 py-2 text-[11px] text-amber shadow-float ${
            // Solid over the hole punch — semi-opaque surfaces over the
            // transparent video box are the WebView smudge-accumulation risk.
            wcNative ? "bg-black" : "bg-black/85 backdrop-blur"
          }`}
        >
          <div className="flex items-start gap-2">
            <span className="min-w-0 flex-1 font-700">{decoderMsg.text}</span>
            <button
              type="button"
              title="Copy full error to clipboard"
              className="flex h-6 shrink-0 items-center gap-1 rounded bg-white/[0.08] px-2 text-[10px] font-800 text-white/80 hover:bg-white/[0.15]"
              onClick={() => {
                // Everything a bug report needs in one paste: headline, full
                // diagnostic, and the environment it happened in.
                const payload = [
                  decoderMsg.text,
                  decoderMsg.detail,
                  "",
                  hitchFormat(),
                  "",
                  `ua: ${navigator.userAgent}`,
                  `at: ${new Date().toISOString()}`,
                ]
                  .filter(Boolean)
                  .join("\n");
                void copyToClipboard(payload).then((ok) => {
                  setDecoderCopied(ok);
                  window.setTimeout(() => setDecoderCopied(false), 1500);
                });
              }}
            >
              {decoderCopied ? <CheckIcon className="h-3 w-3 text-green" /> : <CopyIcon className="h-3 w-3" />}
              {decoderCopied ? "Copied" : "Copy"}
            </button>
            <button
              type="button"
              title="Dismiss"
              className="grid h-6 w-6 shrink-0 place-items-center rounded bg-white/[0.08] text-white/60 hover:bg-white/[0.15]"
              onClick={() => setDecoderMsg(null)}
            >
              <X className="h-3 w-3" />
            </button>
          </div>
          {decoderMsg.detail && (
            <pre className="mt-1.5 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded bg-white/[0.04] px-2 py-1.5 font-mono text-[9px] leading-snug text-amber/80">
              {decoderMsg.detail}
            </pre>
          )}
        </div>
      )}
      {/* ---- screen viewport ---- */}
      <div
        ref={viewportRef}
        data-testid="remote-viewport"
        className="absolute inset-0 flex items-center justify-center overflow-hidden touch-none"
        style={{ cursor: viewportCssCursor }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onContextMenu={(e) => e.preventDefault()}
      >
        {/* Opaque letterbox backdrop while native MediaCodec paints. The hole
            punch makes the WHOLE compositing chain transparent; these bars put
            opaque pixels back everywhere EXCEPT the video box, so chrome
            outside it never sits on an unbacked transparent region (the old
            "Live / fps smudge"). Bars, not clip-path: evenodd polygon support
            is spotty across OEM WebViews. First children → everything else in
            the viewport (cursor, toasts, placeholders) still draws above. */}
        {nativeBackdrop &&
          punch &&
          (
            [
              { left: 0, right: 0, top: 0, height: Math.max(0, punch.y) },
              { left: 0, right: 0, top: punch.y + punch.h, bottom: 0 },
              { left: 0, top: punch.y, width: Math.max(0, punch.x), height: punch.h },
              { left: punch.x + punch.w, right: 0, top: punch.y, height: punch.h },
            ] as const
          ).map((s, i) => (
            <div key={i} aria-hidden className="pointer-events-none absolute bg-black" style={s} />
          ))}
        <video
          key={epochStream?.peerId??'legacy'}
          ref={videoRef}
          autoPlay
          muted
          playsInline
          hidden={!hasStream || wcActive}
          onLoadedMetadata={onVideoSized}
          onResize={onVideoSized}
          onPlaying={() => setHasFrame(true)}
          onLoadedData={() => {
            const v = videoRef.current;
            if (v && v.videoWidth > 0) setHasFrame(true);
          }}
          className="max-h-full max-w-full select-none object-contain will-change-transform"
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            transformOrigin: "center center",
            cursor: "inherit",
          }}
        />
        {/* Desktop audio — MUST stay off the video MediaStream (A/V sync). */}
        <audio ref={audioRef} autoPlay playsInline className="hidden" />
        {/* PiP carrier for the DIRECT path: the OS can only shrink a <video>, and
            DIRECT paints a canvas, so this holds canvas.captureStream(). Kept out
            of layout (not `hidden` — a hidden element won't play) and only wired up
            on the first PiP tap. */}
        {pipSupported && (
          <video
            ref={pipVideoRef}
            muted
            playsInline
            className="pointer-events-none absolute h-px w-px opacity-0"
            aria-hidden
          />
        )}
        <canvas
          ref={canvasRef}
          hidden={hasStream && !wcActive}
          // will-change-transform promotes a compositor layer; combined with an
          // opacity:0 canvas that still had opaque pixels it punched a black
          // rectangle over the MediaCodec SurfaceView. Drop the hint while
          // native decode owns the picture (hit-test lives on the viewport).
          className={
            wcNative
              ? "max-h-full max-w-full select-none object-contain"
              : "max-h-full max-w-full select-none object-contain will-change-transform"
          }
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            transformOrigin: "center center",
            cursor: "inherit",
            // visibility:hidden removes the element from compositing entirely —
            // opacity:0 alone still left a layer over the hole punch on some
            // WebViews. Pointer events stay on the viewport parent.
            ...(wcNative||!canvasReady
              ? { visibility: "hidden" as const, pointerEvents: "none" as const }
              : { opacity: 1 }),
          }}
        />
        <canvas ref={transitionCanvasRef} hidden aria-hidden className="pointer-events-none absolute inset-0 h-full w-full" />
        {showRemoteCursor && connected && cursorScreen && !chromeHidden && (
          <RemoteCursor elRef={cursorElRef} x={cursorScreen.x} y={cursorScreen.y} kind={cursorKind} dragging={dragging} fx={cursorFx} />
        )}
        {/* App-icon placeholder for the ~1s gap before the first frame arrives. */}
        <AnimatePresence>
          {connected && !hasFrame && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="pointer-events-none absolute inset-0 grid place-items-center bg-black"
            >
              <motion.div
                className="flex items-center rounded-full bg-white/[0.06] px-3 py-1.5"
                animate={{ opacity: [0.65, 1, 0.65] }}
                transition={{ duration: 1.8, repeat: Infinity, ease: "easeInOut" }}
              >
                <span className="flex items-center gap-2 text-xs font-700 text-ink-dim">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Waking your screen…
                </span>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>
        {showReconnect && !pipView && (
          <div className="pointer-events-none absolute inset-0 grid place-items-center">
            <div className="pointer-events-auto">
              {progress ? (
                <ConnectionProgress
                  snapshot={progress}
                  compact
                  showSteps
                  onResetDefaults={() => {
                    link.resetAndRebuild?.();
                    setTune({ ...STREAM_TUNE_DEFAULTS });
                  }}
                />
              ) : (
                <div className="flex items-center gap-2 rounded-full bg-black/60 px-4 py-2 text-sm text-white backdrop-blur">
                  <Loader2 className="h-4 w-4 animate-spin" /> Reconnecting…
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* ---- collapsed top / immersive restore chips (same pattern as bottom Controls) ---- */}
      {(immersive || topCollapsed) && !chromeHidden && (
        <div
          className="pointer-events-none absolute left-2 right-2 z-40 flex items-center justify-between gap-1.5"
          // Edge-flush on purpose: the stream itself paints under the notch, so the
          // floating pills sit at the true top edge (no safe-area offset).
          style={{ top: "0.375rem" }}
        >
          <div className="pointer-events-auto flex items-center gap-1.5">
            {connected && <FpsLatencyPill fps={fps} wcStats={wcStats} net={net} variant="floating" />}
          </div>
          <div className="pointer-events-auto flex items-center gap-1.5">
            {inputLockButton}
            {notesButton}
            <ZoomChip
              zoom={zoom}
              open={zoomOpen}
              onToggle={onZoomButton}
              onZoom={setZoomCentered}
              onReset={() => {
                resetView();
                setZoomOpen(false);
              }}
              compact
            />
            {/* No keyboard chip here: immersive/collapsed-dock states already show
                the bottom-left keyboard FAB, and the visible dock has its own
                Keyboard tab — a second toggle up top was a confusing duplicate. */}
            {browserFsSupported && (
              <motion.button
                whileTap={{ scale: 0.9 }}
                onClick={toggleBrowserFullscreen}
                className={`grid h-9 w-9 place-items-center rounded-full border backdrop-blur ${
                  browserFs ? "border-accent-3/50 bg-accent-3/30 text-white" : "border-white/15 bg-black/45 text-white/90"
                }`}
                title={browserFs ? "Exit browser fullscreen" : "Browser fullscreen"}
              >
                {browserFs ? <Shrink className="h-4 w-4" /> : <Expand className="h-4 w-4" />}
              </motion.button>
            )}
            {immersive ? (
              <motion.button
                whileTap={{ scale: 0.92 }}
                onClick={() => setImmersive(false)}
                className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-700 text-white/90 ${wcNative ? "bg-[#0b0d14]" : "bg-black/45 backdrop-blur"}`}
                title="Show controls"
              >
                <Minimize2 className="h-4 w-4" /> Controls
              </motion.button>
            ) : (
              <motion.button
                whileTap={{ scale: 0.92 }}
                onClick={() => setTopCollapsed(false)}
                className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-700 text-white/90 ${wcNative ? "bg-[#0b0d14]" : "bg-black/45 backdrop-blur"}`}
                title="Show toolbar"
              >
                <ChevronDown className="h-4 w-4" /> Toolbar
              </motion.button>
            )}
          </div>
        </div>
      )}

      {/* ---- performance / debug HUD — top strip (below the toolbar), height-capped,
           collapsible to a one-row compact form ---- */}
      {showStats && !immersive && !topCollapsed && !chromeHidden && (
        <StatVerboseCtx.Provider value={statsVerbose}>
        <div
          className={`absolute left-2 right-2 z-30 mx-auto max-w-[110rem] rounded-xl border border-white/[0.1] p-2 text-[9px] leading-snug text-ink-soft shadow-float ${
            // Solid over the hole punch (see the letterbox backdrop note).
            wcNative ? "bg-black" : "bg-black/75 backdrop-blur-md"
          } ${statsCompact ? "" : "max-h-[40vh] overflow-y-auto"}`}
          style={{
            // Just under the top toolbar (py-1.5 + h-7 row + border ≈ 2.8rem,
            // plus whatever the notch adds). Anchored top so the HUD stops
            // fighting the dock/keyboard for the bottom edge.
            top: "calc(max(0.35rem, env(safe-area-inset-top)) + 2.9rem)",
            ...(statsCompact ? null : { scrollbarWidth: "thin" as const }),
          }}
        >
          {/* Header sticks to the top of the scrollable HUD so the close /
              collapse controls stay reachable however far the panel is
              scrolled. Negative margins pull it over the container padding so
              scrolled content can't peek above it. */}
          <div
            className={`flex flex-wrap items-center justify-between gap-1.5 ${
              statsCompact
                ? ""
                : `sticky -top-2 z-10 -mx-2 -mt-2 mb-1 rounded-t-xl px-2 pb-1 pt-2 ${
                    wcNative ? "bg-black" : "bg-black/75 backdrop-blur-md"
                  }`
            }`}
          >
            <span className="flex flex-wrap items-center gap-1 text-[10px] font-800 text-white">
              <Gauge className="h-3 w-3 text-accent-3" /> Stream stats
              <span className={`rounded px-1 py-0.5 text-[8px] font-800 ${wcStats ? "bg-green/20 text-green" : "bg-white/[0.08] text-ink-soft"}`}>
                {wcStats ? (wcStats.transport === "rtp" ? "DIRECT·RTP" : "DIRECT") : hasStream ? "RTC" : "LAN"}
              </span>
              {/* The PC is encoding H.264 itself (NVENC) instead of shipping JPEGs for
                  the webview to re-encode — worth surfacing, it's the difference
                  between ~1ms and ~35ms of host encode. */}
              {hostStats?.wc?.native ? (
                <span className="rounded bg-accent-3/20 px-1 py-0.5 text-[8px] font-800 text-accent-3">NVENC</span>
              ) : null}
              {hostStats?.wc?.native && wcStats?.codec?.startsWith("avc1.64") ? (
                <span className="rounded bg-accent-3/20 px-1 py-0.5 text-[8px] font-800 text-accent-3">High</span>
              ) : null}
              {hostStats?.wc?.native && wcStats?.codec && isHevcCodec(wcStats.codec) ? (
                <span className="rounded bg-accent-3/20 px-1 py-0.5 text-[8px] font-800 text-accent-3">HEVC</span>
              ) : null}
              {wcStats?.native ? (
                <span className="rounded bg-accent/25 px-1 py-0.5 text-[8px] font-800 text-accent">MediaCodec</span>
              ) : null}
              {audioStats ? (
                <span
                  className={`rounded px-1 py-0.5 text-[8px] font-800 ${
                    audioStats.mode === "pcm" ? "bg-green/20 text-green" : "bg-white/[0.08] text-ink-soft"
                  }`}
                >
                  {audioStats.mode === "pcm" ? (audioStats.studio ? "AUD·STUDIO" : "AUD·DIRECT") : "AUD·RTC"}
                </span>
              ) : null}
              {/* Live recovery indicator — pulses while the host has an outstanding
                  recovery IDR but is still forwarding P-frames (transient artifacting).
                  Shown only when actively recovering so a clean stream stays clean. */}
              {(wcStats?.recovering || hostStats?.wc?.recovering) && (
                <motion.span
                  animate={{ opacity: [1, 0.4, 1] }}
                  transition={{ duration: 1, repeat: Infinity, ease: "easeInOut" }}
                  className="rounded bg-amber/25 px-1 py-0.5 text-[8px] font-800 text-amber"
                  title="Stream had a transient artifact; a clean keyframe is on the way"
                >
                  RECOVERING
                </motion.span>
              )}
            </span>
            <span className="flex items-center gap-1">
              {/* Compact mode folds the essentials into the header row so the
                  strip is one line tall: fps, bitrate, then the lag pill. */}
              {statsCompact && (
                <span className="rounded bg-white/[0.08] px-1 py-0.5 font-800 tabular-nums text-white">{fps} fps</span>
              )}
              {statsCompact &&
                (() => {
                  const kbps = wcStats ? wcStats.kbps : net?.kbps ?? 0;
                  if (!kbps) return null;
                  return (
                    <span className="rounded bg-white/[0.08] px-1 py-0.5 font-800 tabular-nums text-ink-soft">
                      {kbps >= 1000 ? `${(kbps / 1000).toFixed(1)}M` : `${kbps}k`}
                    </span>
                  );
                })()}
              {(() => {
                // Glass-to-glass estimate: wc path measures it for real (clock-synced
                // capture→decode); the RTC path approximates rtt/2 + buffer + decode.
                const lag = wcStats ? wcStats.e2eMs : net ? Math.round(net.rttMs / 2 + net.bufMs + net.decMs) : null;
                if (lag == null) return null;
                return (
                  <span
                    className={`rounded px-1 py-0.5 font-800 tabular-nums ${
                      lag <= 50 ? "bg-green/20 text-green" : lag <= 100 ? "bg-amber/20 text-amber" : "bg-red/20 text-red"
                    }`}
                  >
                    ~{Math.max(1, lag)}ms
                  </span>
                );
              })()}
              {/* Full phone-side diagnostics to the clipboard — the only evidence
                  channel for bugs that never raise an error toast. */}
              <button
                type="button"
                onClick={() => void copyDiagnostics()}
                title="Copy diagnostics (device, decoder, stream state, host stream log)"
                className={`grid h-4 w-4 shrink-0 place-items-center rounded ${
                  diagCopied ? "bg-green/25 text-green" : "bg-white/[0.08] text-ink-dim"
                }`}
              >
                {diagCopied ? <CheckIcon className="h-2.5 w-2.5" /> : <CopyIcon className="h-2.5 w-2.5" />}
              </button>
              {/* Host encode/send flight recorder alone — pauses, drops, IDR reasons. */}
              <button
                type="button"
                onClick={() => {
                  void (async () => {
                    let log = "";
                    try {
                      const r = await apiGet<{ log?: string }>("/api/remote/streamlog", 4000);
                      log = r?.log ?? "(empty)";
                    } catch {
                      log = "(host stream log unavailable — LAN mode or old host build)";
                    }
                    const ok = await copyToClipboard(
                      [`GameTracker stream log @ ${new Date().toISOString()}`, "", log, "", hitchFormat()].join("\n"),
                    );
                    setStreamLogCopied(ok);
                    window.setTimeout(() => setStreamLogCopied(false), 1500);
                  })();
                }}
                title="Copy host stream log (pauses, drops, IDR reasons, bitrate moves)"
                className={`flex h-4 shrink-0 items-center gap-0.5 rounded px-1 text-[8px] font-800 ${
                  streamLogCopied ? "bg-green/25 text-green" : "bg-white/[0.08] text-ink-dim"
                }`}
              >
                {streamLogCopied ? <CheckIcon className="h-2.5 w-2.5" /> : <CopyIcon className="h-2.5 w-2.5" />}
                {streamLogCopied ? "OK" : "Log"}
              </button>
              {/* Expand every cell to a full label + what it means. Off by default so
                  the dense grid stays the at-a-glance view it was designed to be. */}
              {!statsCompact && (
                <button
                  type="button"
                  onClick={() => setStatsVerbose((s) => !s)}
                  title={statsVerbose ? "Compact stats" : "Explain each stat"}
                  className={`grid h-4 w-4 shrink-0 place-items-center rounded ${
                    statsVerbose ? "bg-accent-3/20 text-accent-3" : "bg-white/[0.08] text-ink-dim"
                  }`}
                >
                  <Info className="h-2.5 w-2.5" />
                </button>
              )}
              {/* Collapse to the one-row compact strip / expand back to the grids. */}
              <button
                type="button"
                onClick={toggleStatsCompact}
                title={statsCompact ? "Expand stats" : "Collapse to compact"}
                className="grid h-4 w-4 shrink-0 place-items-center rounded bg-white/[0.08] text-ink-dim"
              >
                {statsCompact ? <ChevronDown className="h-2.5 w-2.5" /> : <ChevronUp className="h-2.5 w-2.5" />}
              </button>
              {/* Close button — the panel is full-width so a corner tap to dismiss
                  isn't obvious. Explicit X keeps the escape hatch visible. */}
              <button
                type="button"
                onClick={() => setShowStats(false)}
                title="Close stats"
                className="grid h-4 w-4 shrink-0 place-items-center rounded bg-white/[0.08] text-ink-dim hover:bg-red/30 hover:text-white"
              >
                <X className="h-2.5 w-2.5" />
              </button>
            </span>
          </div>
          {!statsCompact && <>
          {/* Artifact / recovery summary row — always visible so the user can see
              when the stream had to recover (and that it did). Prominent because
              "is the stream healthy?" is the question the HUD exists to answer. */}
          {(() => {
            const artifacts = hostStats?.wc?.artifacts ?? wcStats?.artifacts ?? 0;
            const recovered = hostStats?.wc?.recovered ?? wcStats?.recovered ?? 0;
            const guestErr = wcStats?.guestErrors ?? 0;
            const skipped = hostStats?.wc?.skipped ?? 0;
            const paused = hostStats?.wc?.paused ?? 0;
            if (!artifacts && !recovered && !guestErr && !skipped && !paused) return null;
            const recovering = wcStats?.recovering || hostStats?.wc?.recovering;
            return (
              <div className="mb-1 flex flex-wrap items-center gap-1 rounded-md bg-white/[0.04] px-1.5 py-0.5 text-[9px]">
                <span className={`font-800 ${recovering ? "text-amber" : "text-ink-dim"}`}>
                  {recovering ? "Artifacting — recovering" : "Recovered"}
                </span>
                <span className="text-ink-faint">·</span>
                <span className="tabular-nums text-ink-soft">
                  events <span className="font-700 text-white">{artifacts}</span>
                </span>
                <span className="text-ink-faint">·</span>
                <span className="tabular-nums text-green">
                  cleaned <span className="font-700">{recovered}</span>
                </span>
                {guestErr > 0 && (
                  <>
                    <span className="text-ink-faint">·</span>
                    <span className="tabular-nums text-amber">
                      phone err <span className="font-700">{guestErr}</span>
                    </span>
                  </>
                )}
                {skipped > 0 && (
                  <>
                    <span className="text-ink-faint">·</span>
                    <span className="tabular-nums text-ink-soft">
                      dropped <span className="font-700">{skipped}</span>
                    </span>
                  </>
                )}
                {paused > 0 && (
                  <>
                    <span className="text-ink-faint">·</span>
                    <span
                      className="tabular-nums text-ink-soft"
                      title="Encoder pauses under backpressure (reference-safe — no artifact)"
                    >
                      paused <span className="font-700">{paused}</span>
                      {hostStats?.wc?.pausedNow ? <span className="text-amber"> ●</span> : null}
                    </span>
                  </>
                )}
                {/* Why did it artifact? The host's stream journal is the answer —
                    every pause, drop, IDR (with reason) and bitrate move. */}
                <button
                  type="button"
                  title="Copy host stream log (pauses, drops, IDR reasons, bitrate moves)"
                  onClick={() => {
                    void (async () => {
                      let log = "";
                      try {
                        const r = await apiGet<{ log?: string }>("/api/remote/streamlog", 4000);
                        log = r?.log ?? "";
                      } catch {
                        log = "(host stream log unavailable — LAN mode or old host build)";
                      }
                      const ok = await copyToClipboard(
                        [`GameTracker stream log @ ${new Date().toISOString()}`, "", log, "", hitchFormat()].join("\n"),
                      );
                      setStreamLogCopied(ok);
                      window.setTimeout(() => setStreamLogCopied(false), 1500);
                    })();
                  }}
                  className={`ml-auto flex h-4 shrink-0 items-center gap-1 rounded px-1.5 text-[8px] font-800 ${
                    streamLogCopied ? "bg-green/25 text-green" : "bg-white/[0.08] text-ink-dim"
                  }`}
                >
                  {streamLogCopied ? <CheckIcon className="h-2.5 w-2.5" /> : <CopyIcon className="h-2.5 w-2.5" />}
                  {streamLogCopied ? "Copied" : "Host log"}
                </button>
              </div>
            );
          })()}
          {wcStats ? (
            /* Direct WebCodecs path — per-stage latency is measured, not inferred.
             * Wide grid (4 cols on roomy screens) keeps the strip short. */
            <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 sm:grid-cols-3 lg:grid-cols-4">
              <StatCell k="Display" v={`${fps} fps`} />
              <StatCell k="Decode" v={`${wcStats.fps} fps`} />
              <StatCell k="Res out" v={res || "—"} />
              <StatCell k="Bitrate ↓" v={wcStats.kbps >= 1000 ? `${(wcStats.kbps / 1000).toFixed(1)}M` : `${wcStats.kbps}k`} />
              <StatCell k="E2E" v={`${wcStats.e2eMs} ms`} hi={wcStats.e2eMs > 80} />
              <StatCell k="Net+enc" v={`${wcStats.netMs} ms`} />
              <StatCell k="Decode ms" v={`${wcStats.decodeMs.toFixed(1)}`} />
              <StatCell k="Dec queue" v={`${wcStats.queue}`} hi={wcStats.queue > 3} />
              <StatCell k="Frame KB" v={`${wcStats.avgFrameKB}`} />
              <StatCell k="Codec" v={wcStats.codec.replace(/^avc1\./, "H264/")} />
              <StatCell k="Frames" v={`${wcStats.frames}`} />
              <StatCell k="Keyframes" v={`${wcStats.keyFrames}`} />
              <StatCell k="Data ↓" v={`${(wcStats.bytes / 1048576).toFixed(1)} MB`} />
              <StatCell k="Clock ±" v={`${wcStats.clockRttMs} ms`} />
              <StatCell k="Buffer" v="0 ms" />
              <StatCell k="JB tgt/min" v="bypassed" />
              <StatCell k="Path" v={net?.path || "—"} hi={!!net?.path && net.path.startsWith("relay")} />
              <StatCell
                k="Long tasks"
                v={mainThread.count ? `${mainThread.count} · ${mainThread.maxMs}ms` : "0"}
                hi={mainThread.maxMs > 100}
              />
              <StatCell k="UI renders" v={`${uiRenders}/s`} hi={uiRenders > 20} />
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 sm:grid-cols-3 lg:grid-cols-4">
              <StatCell k="Display" v={`${fps} fps`} />
              <StatCell k="Decode" v={net ? `${net.fps} fps` : "—"} />
              <StatCell k="Res out" v={net && net.w ? `${net.w}×${net.h}` : res || "—"} />
              <StatCell
                k="Bitrate ↓"
                v={net ? (net.kbps >= 1000 ? `${(net.kbps / 1000).toFixed(1)}M` : `${net.kbps}k`) : "—"}
              />
              <StatCell k="RTT" v={net ? `${net.rttMs} ms` : "—"} />
              <StatCell k="Buffer" v={net ? `${net.bufMs} ms` : "—"} hi={!!net && net.bufMs > 60} />
              <StatCell k="JB tgt/min" v={net ? `${net.jbTargetMs}·${net.jbMinMs}` : "—"} />
              <StatCell k="Decode ms" v={net ? `${net.decMs.toFixed(1)}` : "—"} />
              <StatCell k="Jitter" v={net ? `${net.jitterMs} ms` : "—"} />
              <StatCell k="Loss" v={net ? `${net.lostPkts} pkt` : "—"} />
              <StatCell k="Drop / frz" v={net ? `${net.dropped} · ${net.freezes}` : "—"} hi={!!net && net.freezes > 10} />
              <StatCell k="NACK/PLI" v={net ? `${net.nackCount} · ${net.pliCount}` : "—"} />
              <StatCell k="FIR / IDR↓" v={net ? `${net.firCount} · ${net.keyFramesDecoded}` : "—"} />
              <StatCell k="Pkts ↓" v={net ? `${net.packetsReceived}` : "—"} />
              <StatCell k="Decoded" v={net ? `${net.framesDecoded}` : "—"} />
              <StatCell k="Rendered" v={net ? `${net.framesRendered || "—"}` : "—"} />
              <StatCell k="Path" v={net?.path || "—"} hi={!!net?.path && net.path.startsWith("relay")} />
              <StatCell
                k="Long tasks"
                v={mainThread.count ? `${mainThread.count} · ${mainThread.maxMs}ms` : "0"}
                hi={mainThread.maxMs > 100}
              />
              <StatCell k="UI renders" v={`${uiRenders}/s`} hi={uiRenders > 20} />
            </div>
          )}
          {hostStats && (
            <>
              <div className="my-1 border-t border-white/[0.08]" />
              <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 sm:grid-cols-3 lg:grid-cols-4">
                <StatCell k="Host prod" v={`${hostStats.producedFps ?? "–"}/${hostStats.fps}`} />
                <StatCell k="Send fps" v={hostStats.rtc ? `${hostStats.rtc.sendFps}` : "—"} />
                <StatCell k="Cap/scl" v={`${hostStats.captureMs.toFixed(0)}·${hostStats.scaleMs.toFixed(0)}`} />
                <StatCell k="JPEG ms" v={`${hostStats.encodeMs.toFixed(1)}`} />
                <StatCell k="Host Σ" v={`${(hostStats.captureMs + hostStats.scaleMs + hostStats.encodeMs).toFixed(0)} ms`} />
                <StatCell k="JPEG KB" v={`${(hostStats.frameBytes / 1024).toFixed(0)}`} hi={hostStats.frameBytes > 200_000} />
                <StatCell k="Native" v={`${hostStats.nativeW}×${hostStats.nativeH}`} />
                <StatCell k="Out" v={`${hostStats.outW}×${hostStats.outH}`} />
                <StatCell
                  k="Send ↑"
                  v={
                    hostStats.rtc
                      ? hostStats.rtc.sendKbps >= 1000
                        ? `${(hostStats.rtc.sendKbps / 1000).toFixed(1)}M`
                        : `${hostStats.rtc.sendKbps}k`
                      : "—"
                  }
                />
                <StatCell k="Enc max" v={hostStats.rtc ? `${hostStats.rtc.encMaxKbps}k` : "—"} />
                <StatCell k="Codec" v={hostStats.rtc?.codec || "—"} />
                <StatCell k="QP avg" v={hostStats.rtc ? `${hostStats.rtc.qp}` : "—"} />
                <StatCell k="IDR ↑" v={hostStats.rtc ? `${hostStats.rtc.keyFrames}` : "—"} />
                <StatCell k="NACK↑/PLI↑" v={hostStats.rtc ? `${hostStats.rtc.nack}·${hostStats.rtc.pli}` : "—"} />
                <StatCell k="JPEG q" v={hostStats.rtc ? `${hostStats.rtc.jpegQ}` : "—"} />
                <StatCell k="Mode" v={hostStats.rtc?.content || "—"} />
                {hostStats.wc?.on && (
                  <>
                    {/* NVENC on the duplication texture is ~1-2ms at 1080p; the old
                        canvas→WebCodecs path was ~35ms. Flag against the path in use
                        so a healthy NVENC number isn't judged by JPEG-path standards. */}
                    <StatCell
                      k="H264 enc"
                      v={`${hostStats.wc.encMs ?? 0} ms`}
                      hi={(hostStats.wc.encMs ?? 0) > (hostStats.wc.native ? 5 : 15)}
                    />
                    <StatCell k="Enc cap" v={`${hostStats.wc.kbpsMax ?? 0}k`} />
                    <StatCell k="Dropped" v={`${hostStats.wc.skipped ?? 0}`} hi={(hostStats.wc.skipped ?? 0) > 5} />
                    <StatCell
                      k="Paused"
                      v={`${hostStats.wc.paused ?? 0}${hostStats.wc.pausedNow ? "●" : ""}`}
                      hi={!!hostStats.wc.pausedNow}
                    />
                    {(hostStats.pauseSkips ?? 0) > 0 && (
                      <StatCell
                        k="Pre-skip"
                        v={`${hostStats.pauseSkips}`}
                        hi={(hostStats.pauseSkips ?? 0) > 60}
                      />
                    )}
                    <StatCell k="Ch buf" v={`${hostStats.wc.bufKB ?? 0} KB`} hi={(hostStats.wc.bufKB ?? 0) > 128} />
                    <StatCell k="Delivery" v={hostStats.fastDelivery ? "FAST" : (hostStats.deliveryTimeouts ?? 0) > 0 ? "Classic (fallback)" : "Classic"} />
                    {hostStats.fastDelivery && <StatCell k="IPC frames" v={`${hostStats.deliveryPending ?? 0}/2`} />}
                    {hostStats.wc.deliveryMs != null && <StatCell k="Host handoff" v={`${hostStats.wc.deliveryMs} ms`} />}
                    {(hostStats.deliverySkips ?? 0) > 0 && <StatCell k="IPC skips" v={`${hostStats.deliverySkips}`} />}
                    {(hostStats.wc.adaptKbps ?? 0) > 0 && (
                      <StatCell
                        k="Adapt ↑"
                        v={`${hostStats.wc.adaptKbps}k→${hostStats.wc.targetKbps ?? "?"}k`}
                        hi={(hostStats.wc.adaptKbps ?? 0) < (hostStats.wc.targetKbps ?? 0) * 0.7}
                      />
                    )}
                    {/* Which controller is setting the bitrate, and the two
                        numbers it is deciding from. `Queue` is the delay the
                        stream is ADDING to the link (one-way delay minus its own
                        rolling minimum) — that, not the send-queue depth, is
                        what "the pipe is full" actually looks like. */}
                    {hostStats.wc.abr && <StatCell k="ABR" v={hostStats.wc.abr} />}
                    {hostStats.wc.abr === "v2" && (
                      <>
                        <StatCell
                          k="Queue"
                          v={`${hostStats.wc.abrQueueMs ?? 0} ms`}
                          hi={(hostStats.wc.abrQueueMs ?? 0) > 110}
                        />
                        {hostStats.wc.abrBw && (
                          <StatCell
                            k="Gradient"
                            v={`${hostStats.wc.abrBw} ${hostStats.wc.abrTrend ?? 0}/${hostStats.wc.abrThr ?? 0}`}
                            hi={hostStats.wc.abrBw === "overuse"}
                          />
                        )}
                        <StatCell k="Recv" v={`${hostStats.wc.abrRecvKbps ?? 0}k`} />
                        {(hostStats.wc.abrCeilKbps ?? 0) > 0 && (
                          <StatCell k="Ceil" v={`${hostStats.wc.abrCeilKbps}k`} />
                        )}
                      </>
                    )}
                    {/* The two caps that can hold the target under the Tune value:
                        link loss (reliable SCTP can't carry more) and the phone's
                        decoder's declared ceiling. */}
                    {(hostStats.wc.lossPct ?? -1) >= 0 && (
                      <StatCell k="Path loss" v={`${hostStats.wc.lossPct}%`} hi={(hostStats.wc.lossPct ?? 0) >= 0.1} />
                    )}
                    {(hostStats.wc.lossCeilKbps ?? 0) > 0 && (
                      <StatCell k="SCTP cap" v={`${hostStats.wc.lossCeilKbps}k`} hi />
                    )}
                    {(hostStats.wc.decCapKbps ?? 0) > 0 && (
                      <StatCell k="Dec cap" v={`${hostStats.wc.decCapKbps}k`} />
                    )}
                    {hostStats.wc.rfi && (
                      <StatCell
                        k="RFI"
                        v={`${hostStats.wc.rfiRecovered ?? 0}/${hostStats.wc.rfiRequests ?? 0}${
                          (hostStats.wc.rfiFallbacks ?? 0) > 0 ? ` · ${hostStats.wc.rfiFallbacks} IDR` : ""
                        }`}
                      />
                    )}
                    {hostStats.wc.carrierReady && (
                      <StatCell
                        k="Transport"
                        v={`${hostStats.wc.transport === "rtp" ? "RTP" : "Data"} · ${hostStats.wc.carrierFrames ?? 0} fr`}
                      />
                    )}
                    {(hostStats.wc.rtpCapKbps ?? 0) > 0 && <StatCell k="RTP cap" v={`${hostStats.wc.rtpCapKbps}k`} />}
                    {(hostStats.wc.carrierLossPct ?? -1) >= 0 && hostStats.wc.transport === "rtp" && (
                      <StatCell k="RTP loss" v={`${hostStats.wc.carrierLossPct}%`} hi={(hostStats.wc.carrierLossPct ?? 0) > 1} />
                    )}
                    {(hostStats.wc.encOvershoot ?? 1) > 1.01 && (
                      <StatCell k="Overshoot" v={`×${hostStats.wc.encOvershoot}`} />
                    )}
                    {/* Per-session artifact/recovery counters. Pulses red while a
                        recovery is in flight so a healthy stream stays green. */}
                    <StatCell
                      k="Artifacts"
                      v={`${hostStats.wc.artifacts ?? 0}`}
                      hi={(hostStats.wc.artifacts ?? 0) > 0 && !!hostStats.wc.recovering}
                    />
                    <StatCell k="Recovered" v={`${hostStats.wc.recovered ?? 0}`} />
                    <StatCell k="Guest err" v={`${wcStats?.guestErrors ?? 0}`} hi={(wcStats?.guestErrors ?? 0) > 4} />
                  </>
                )}
              </div>
            </>
          )}
          {/* Audio path — DIRECT PCM vs classic RTC Opus. */}
          {(audioStats || hostStats?.audio) && (
            <>
              <div className="my-1 border-t border-white/[0.08]" />
              <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 sm:grid-cols-3 lg:grid-cols-4">
                <StatCell k="Audio" v={(audioStats?.mode ?? hostStats?.audio?.mode ?? "rtc").toUpperCase()} />
                <StatCell
                  k="A-buf"
                  v={audioStats?.mode === "pcm" ? `${audioStats.bufMs} ms` : "NetEQ"}
                  hi={(audioStats?.bufMs ?? 0) > 80}
                />
                <StatCell k="A-tgt" v={audioStats?.mode === "pcm" ? `${audioStats.targetMs} ms` : "—"} />
                <StatCell
                  k="A ↓"
                  v={
                    audioStats?.mode === "pcm"
                      ? audioStats.kbps >= 1000
                        ? `${(audioStats.kbps / 1000).toFixed(1)}M`
                        : `${audioStats.kbps}k`
                      : "Opus"
                  }
                />
                <StatCell k="A-underrun" v={`${audioStats?.underruns ?? 0}`} hi={(audioStats?.underruns ?? 0) > 5} />
                {/* A backlog here is THE cause of robotic DIRECT sound: audio
                    arrives in bursts, the worklet trims each burst then starves.
                    Opus keeps it near zero; flag early (32KB ≈ 2s of Opus). */}
                <StatCell
                  k="A-ch"
                  v={`${hostStats?.audio?.chBufKB ?? 0} KB`}
                  hi={(hostStats?.audio?.chBufKB ?? 0) > 32}
                />
                {audioStats?.mode === "pcm" && (
                  <>
                    <StatCell
                      k="A-codec"
                      v={(audioStats.codec ?? hostStats?.audio?.codec ?? "f32") === "opus" ? "Opus" : "PCM f32"}
                      hi={(audioStats.codec ?? hostStats?.audio?.codec ?? "f32") !== "opus"}
                    />
                    <StatCell k="A-loss" v={`${audioStats.lost ?? 0}`} hi={(audioStats.lost ?? 0) > 50} />
                    <StatCell
                      k="A-drop"
                      v={`${hostStats?.audio?.dropped ?? 0}`}
                      hi={(hostStats?.audio?.dropped ?? 0) > 0}
                    />
                    {audioStats.studio && (
                      // Losses that never became a gap. A healthy count here with
                      // A-loss near zero is exactly what the extra bytes bought.
                      <StatCell k="A-fixed" v={`${audioStats.repaired ?? 0}`} />
                    )}
                  </>
                )}
              </div>
            </>
          )}
          <div className="mt-1 rounded-md bg-white/[0.05] px-1.5 py-0.5 text-[9px] font-700 text-accent-3">
            {bottleneckHint(hostStats, net, fps, wcStats)}
          </div>

          {/* Hitch journal — lives here (not a pop-over toast) so it can be
              consulted deliberately instead of covering the video. */}
          <HitchSection />

          {/* Stream tuning lives in its own sheet (TuneSheet): tabs by function, big
              controls, dependencies wired, one scroll area. */}
          <div className="mt-1.5 border-t border-white/[0.08] pt-1.5">
            <button
              type="button"
              onClick={() => setTuneOpen(true)}
              className="flex h-10 w-full items-center justify-between gap-2 rounded-lg bg-white/[0.06] px-3 text-xs font-800 text-white active:bg-white/[0.12]"
            >
              <span className="flex items-center gap-2">
                <SlidersHorizontal className="h-4 w-4 text-accent-3" /> Tune stream
                {streamTuneIsCustom(tune) && (
                  <span className="rounded bg-amber/20 px-1.5 py-0.5 text-[10px] text-amber">custom</span>
                )}
              </span>
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
          </>}
        </div>
        </StatVerboseCtx.Provider>
      )}

      <TuneSheet
        open={tuneOpen && !pipView}
        tune={tune}
        patch={patchTune}
        onReset={resetTuneToDefaults}
        onClose={() => setTuneOpen(false)}
        hints={tuneHints}
        onHints={setTuneHints}
        env={{ nativePossible: nativeDecoderPossible() }}
      />
      {gameMode && !pipView && (
        <GameMode
          link={link}
          connected={connected}
          padAvailable={padAvailable}
          hasAudio={hasAudio}
          soundOn={soundOn}
          onToggleSound={toggleSound}
          onExit={closeGameMode}
        />
      )}
      <DesktopAppearanceSheet open={appearanceOpen&&!pipView&&!immersive} onClose={()=>setAppearanceOpen(false)} link={link}/>
      {notesOpen&&!pipView&&<Suspense fallback={<div role="status" className="fixed inset-0 z-[100] grid place-items-center bg-black/80 text-sm text-white">Opening Notes…<button type="button" onClick={closeBrowserNotes}>Close notes</button></div>}><BrowserNotesPanel onClose={closeBrowserNotes}/></Suspense>}

      {/* ---- free-place pinned quick buttons (drag in Pin mode; positions + styles saved) ---- */}
      {pinnedDefs.length > 0 && !chromeHidden && !inputLocked && (
        <div
          ref={pinLayerRef}
          className={`pointer-events-none absolute inset-0 z-30 ${pinMode ? "overflow-visible" : "overflow-hidden"}`}
        >
          {pinnedDefs.map(({ pid, def }, i) => {
            const pos = pinLayout[pid] ?? { x: 90, y: Math.min(82, 16 + i * 9) };
            const style = resolvePinStyle(chrome, pid);
            const active =
              (def.mod ? mods.has(def.mod) : false) ||
              (!!def.wire && heldKeys.has(def.wire)) ||
              (!!def.holdMouse && heldMouse.has(def.holdMouse));
            return (
              <PinnedButton
                key={pid}
                def={def}
                pinMode={pinMode}
                style={style}
                xPct={pos.x}
                yPct={pos.y}
                layerRef={pinLayerRef}
                reducedMotion={!!reducedMotion}
                active={active}
                onRun={() => {
                  navigator.vibrate?.(8);
                  def.run();
                }}
                onHoldDown={() => {
                  if (def.wire) pressHold(def.wire);
                  if (def.holdMouse) pressMouseHold(def.holdMouse);
                }}
                onHoldUp={() => {
                  if (def.wire) releaseHold(def.wire);
                  if (def.holdMouse) releaseMouseHold(def.holdMouse);
                }}
                onUnpin={() => togglePin(pid)}
                onEdit={() => {
                  const style = resolvePinStyle(chrome, pid);
                  setPinEdit({
                    id: pid,
                    initial: style,
                    title: style.customLabel || def.label || def.keys.join(" + "),
                  });
                }}
                onMove={(x, y) => setPinLayoutPos(pid, x, y)}
              />
            );
          })}
        </div>
      )}

      {/* ---- free-place scroll strip (one-handed scrolling; drag/resize in Pin mode) ---- */}
      {scrollPad.on && !chromeHidden && !inputLocked && (
        <div
          ref={scrollPadLayerRef}
          // Pin mode has to show the close/resize handles, which sit outside the
          // strip's own box — same overflow trade the pin layer makes.
          className={`pointer-events-none absolute inset-0 z-30 ${pinMode ? "overflow-visible" : "overflow-hidden"}`}
        >
          <ScrollStrip
            prefs={scrollPad}
            pinMode={pinMode}
            layerRef={scrollPadLayerRef}
            stepPx={scrollStepPx}
            onScroll={(dx, dy) => {
              send({ type: "scroll", dx, dy });
              flashCursor("scroll", dy || dx);
            }}
            onMove={(x, y) => patchScrollPad({ x, y })}
            onResize={(w, h) => patchScrollPad({ w, h })}
            onClose={() => patchScrollPad({ on: false })}
          />
        </div>
      )}

      <AnimatePresence>
        {pinEdit && (
          <PinEditorSheet
            key={pinEdit.id}
            pinId={pinEdit.id}
            title={pinEdit.title}
            initial={pinEdit.initial}
            onSave={(st) => {
              const id = pinEdit.id;
              updateChrome((prev) => patchPinStyle(prev, id, st));
            }}
            onReset={() => {
              const id = pinEdit.id;
              updateChrome((prev) => {
                const styles = { ...prev.styles };
                delete styles[id];
                return { ...prev, styles };
              });
            }}
            onUnpin={() => {
              togglePin(pinEdit.id);
              setPinEdit(null);
            }}
            onClose={() => setPinEdit(null)}
          />
        )}
      </AnimatePresence>

      {/* ---- "tap to type" — phone fallback when auto-focus needs a gesture ---- */}
      {!typing && pcTextField && !questBrowser && !chromeHidden && !inputLocked && (
        <motion.button
          initial={{ y: 20, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          whileTap={{ scale: 0.94 }}
          onClick={startTyping}
          className="absolute bottom-3 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full bg-accent-3 px-4 py-2 text-xs font-800 text-white shadow-glow"
        >
          <Keyboard className="h-4 w-4" /> Tap to type on PC
        </motion.button>
      )}

      {/* ---- collapsed-dock helpers: stay visible while typing (Controls must not vanish) ---- */}
      {(immersive || dockCollapsed) && !chromeHidden && (
        <div
          className="pointer-events-none absolute bottom-2 left-2 right-2 z-40 flex items-center justify-between"
          style={{ marginBottom: "env(safe-area-inset-bottom)" }}
        >
          <motion.button
            initial={{ scale: 0, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            whileTap={{ scale: 0.9 }}
            onClick={() => (typing ? stopTyping() : startTyping())}
            disabled={inputLocked}
            className={`pointer-events-auto grid h-11 w-11 place-items-center rounded-full border shadow-float backdrop-blur ${
              typing ? "border-accent-3/50 bg-accent-3/30 text-white" : "border-white/15 bg-black/45 text-white/90"
            }`}
            title={typing ? "Stop typing" : "Keyboard"}
          >
            <Keyboard className="h-5 w-5" />
          </motion.button>
          {questBrowser && (
            <RightClickButton
              fab
              armed={targetRightClick.armed}
              disabled={!connected || inputLocked}
              reducedMotion={!!reducedMotion}
              onClick={targetRightClick.toggle}
            />
          )}
          <motion.button
            whileTap={{ scale: 0.92 }}
            onClick={() => {
              if (immersive) setImmersive(false);
              else setDockCollapsed(false);
            }}
            className={`pointer-events-auto ml-auto flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-700 text-white/90 ${wcNative ? "bg-[#0b0d14]" : "bg-black/45 backdrop-blur"}`}
            title="Show controls"
          >
            <ChevronUp className="h-4 w-4" /> Controls
          </motion.button>
        </div>
      )}

      {/* ---- Quest right click armed: says what the next tap does, never takes it ---- */}
      <AnimatePresence>
        {questBrowser && targetRightClick.armed && !chromeHidden && (
          <motion.div
            key="right-click-hint"
            role="status"
            initial={{ y: 14, opacity: 0, scale: 0.92 }}
            animate={{ y: 0, opacity: 1, scale: 1 }}
            exit={{ y: 10, opacity: 0, scale: 0.96 }}
            transition={{ type: "spring", stiffness: 420, damping: 30 }}
            className={`pointer-events-none absolute inset-x-0 z-40 flex justify-center ${
              immersive || dockCollapsed ? "bottom-16" : "bottom-3"
            }`}
          >
            <span className="flex items-center gap-2 rounded-full border border-pink/40 bg-base/90 px-3.5 py-1.5 text-xs font-700 text-white shadow-float backdrop-blur">
              <MouseRight className="h-3.5 w-3.5 text-pink" />
              Tap a target on the PC
            </span>
          </motion.div>
        )}
      </AnimatePresence>
      </div>{/* ==== end viewport area ==== */}

      {/* Ghost input — ABSOLUTE inside this screen (not fixed to the layout
          viewport). A fixed bottom-anchored field sits under the soft keyboard,
          so Android pans the visual viewport and the stream slides off the top;
          dragging near the bottom then worsens the offset. Keeping the caret
          inside the pinned/shrunk screen stops that. */}
      <input
        ref={kbdRef}
        disabled={inputLocked || notesOpen}
        onInput={onKbdInput}
        onKeyDown={onKbdKeyDown}
        onCompositionStart={() => (composing.current = true)}
        onCompositionEnd={() => {
          composing.current = false;
          onKbdInput();
        }}
        onFocus={() => {
          if(inputLockedRef.current){kbdRef.current?.blur();return;}
          // Reset diff base on each focus session (Quest overwrite-on-open).
          // Speculative click-capture must not flip phone chrome.
          resetField();
          if (pcTextFieldRef.current || questKbdLockedRef.current) setTyping(true);
          if (!isQuestBrowser()) {
            setTyping(true);
            // The dock (and any open panel) stays as-is — panels and the soft
            // keyboard are allowed to coexist; dock buttons no longer steal focus.
          }
          // Belt-and-braces: undo any IME scroll the moment focus lands.
          window.scrollTo(0, 0);
        }}
        onBlur={() => {
          // Quest: reclaim focus while latched (Surface Keyboard can transiently
          // blur the field). Never reclaim after an explicit stopTyping (lock cleared).
          if (questKbdLockedRef.current) {
            window.setTimeout(() => {
              if (questKbdLockedRef.current && document.activeElement !== kbdRef.current) {
                kbdRef.current?.focus({ preventScroll: true });
              }
            }, 0);
            return;
          }
          setTyping(false);
        }}
        className="pointer-events-none absolute z-[60] h-7 w-7 border-0 p-0 outline-none"
        style={{
          opacity: 0.01,
          caretColor: "transparent",
          // Sit in the compose band (or just above the dock) — always inside the
          // visible Control shell, never under the soft keyboard.
          left: 12,
          bottom: typing && !questBrowser ? 10 : 12,
        }}
        aria-hidden={!typing}
        inputMode="text"
        enterKeyHint={kbMode === "buffered" ? "send" : "enter"}
        autoCapitalize="none"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
      />

      {/* Phone-only compose row — flex sibling (shrinks video), never overlays stream */}
      {typing && !questBrowser && (
        <div
          className="shrink-0 border-t border-white/10 bg-base/95 px-2 py-1.5 backdrop-blur"
          style={{ paddingBottom: "max(0.35rem, env(safe-area-inset-bottom))" }}
        >
          <div className="flex items-center gap-1.5">
            {/* preventDefault on pointerdown: keep the ghost input focused so the
                soft keyboard stays up across mode switches and Send taps. */}
            <div className="flex shrink-0 rounded-lg bg-white/[0.05] p-0.5">
              <button onPointerDown={(e) => e.preventDefault()} onClick={() => setKbMode("direct")} title="Direct" className={`grid h-8 w-8 place-items-center rounded-md transition ${kbMode === "direct" ? "bg-accent-3 text-white" : "text-ink-dim"}`}><Keyboard className="h-4 w-4" /></button>
              <button onPointerDown={(e) => e.preventDefault()} onClick={() => setKbMode("buffered")} title="Buffered" className={`grid h-8 w-8 place-items-center rounded-md transition ${kbMode === "buffered" ? "bg-accent-3 text-white" : "text-ink-dim"}`}><Send className="h-4 w-4" /></button>
            </div>
            {/* Live preview of the typed text; show the TAIL when it overflows
                (the recent characters matter, not the start of the line). */}
            <div className="min-w-0 flex-1 truncate px-2 text-xs" style={{ direction: composeText ? "rtl" : undefined }}>
              {composeText ? (
                <span className="font-600 text-white" style={{ unicodeBidi: "plaintext" }}>
                  {composeText}
                </span>
              ) : (
                <span className="text-ink-dim">{kbMode === "buffered" ? "Type on the keyboard, then Send" : "Typing to PC…"}</span>
              )}
            </div>
            {kbMode === "buffered" && (
              <button onPointerDown={(e) => e.preventDefault()} onClick={sendBuffer} className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-accent-3 text-white active:scale-95" title="Send"><Send className="h-4 w-4" /></button>
            )}
            <button onClick={stopTyping} className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-ink-dim active:bg-white/[0.08]" title="Close"><X className="h-4 w-4" /></button>
          </div>
        </div>
      )}

      {/* ==== bottom control bar ==== */}
      {!immersive && !dockCollapsed && !chromeHidden && (
        <motion.div
          initial={{ y: 32, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          transition={{ type: "spring", stiffness: 380, damping: 32 }}
          className={`shrink-0 border-t border-white/10 ${
            // Solid while the hole punch is open: the screen root behind the
            // dock is transparent then, and a 95%-alpha surface over an
            // unbacked region is exactly the WebView smudge-accumulation bug.
            wcNative ? "bg-base" : "bg-base/95 backdrop-blur"
          }`}
          style={{
            paddingBottom: "env(safe-area-inset-bottom)",
            // Curved-edge phones bend the leftmost/rightmost controls (Mouse tab,
            // Disconnect) away from the viewer. Android reports 0 inset for a
            // curve — it only reports cutouts — so a bare env() fixes nothing;
            // the max() floor is what actually does the work here. 1.25rem clears
            // typical Galaxy/Pixel side curves; 0.75rem was still clipping.
            paddingLeft: "max(1.25rem, env(safe-area-inset-left))",
            paddingRight: "max(1.25rem, env(safe-area-inset-right))",
          }}
        >
          {/* expanded control panels — each a single horizontally-scrollable row of icons */}
          {panel === "mouse" && (
            <div className="flex items-end gap-1 border-b border-white/5">
              <div className="shrink-0 self-center py-2 pl-2">
                <ToolbarScaleChip
                  scale={toolbarScaleOf(chrome, "mouse")}
                  open={scaleChipOpen === "mouse"}
                  onToggle={() => setScaleChipOpen((o) => (o === "mouse" ? null : "mouse"))}
                  onScale={(v) => setToolbarScale("mouse", v)}
                  onReset={() => setToolbarScale("mouse", 1)}
                />
              </div>
              <div
                className="flex min-w-0 flex-1 items-end gap-1.5 overflow-x-auto py-1 pr-2"
                style={{ zoom: toolbarScaleOf(chrome, "mouse") }}
              >
              <PinModeToggle active={pinMode} onClick={() => setPinMode((v) => !v)} />
              <Sep />
              <IcoBtn
                label={mode === "trackpad" ? "Pad" : "Touch"}
                active
                title={mode === "trackpad" ? "Trackpad mode" : "Direct-touch mode"}
                onClick={() => setMode((m) => (m === "trackpad" ? "touch" : "trackpad"))}
              >
                {mode === "trackpad" ? <Pointer className="h-4 w-4" /> : <Hand className="h-4 w-4" />}
              </IcoBtn>
              <Sep />
              <IcoBtn label="Left" title="Left click" onClick={() => send({ type: "click", button: "left" })}>
                <MousePointer2 className="h-4 w-4" />
              </IcoBtn>
              <IcoBtn label="Right" title="Right click" onClick={() => send({ type: "click", button: "right" })}>
                <MousePointerClick className="h-4 w-4" />
              </IcoBtn>
              <IcoBtn label="Mid" title="Middle click" onClick={() => send({ type: "click", button: "middle" })}>
                <Command className="h-4 w-4" />
              </IcoBtn>
              <HoldIcoBtn
                label="Hold"
                active={heldMouse.has("left") || pinMode}
                title={
                  pinMode
                    ? pinned.includes(LMB_HOLD_ID)
                      ? "Unpin select-hold"
                      : "Pin select-hold"
                    : "Hold left mouse to drag-select"
                }
                pinned={pinned.includes(LMB_HOLD_ID)}
                pinMode={pinMode}
                onPinToggle={() => togglePin(LMB_HOLD_ID)}
                onHoldDown={() => pressMouseHold("left")}
                onHoldUp={() => releaseMouseHold("left")}
              >
                <Grab className="h-4 w-4" />
              </HoldIcoBtn>
              {mode === "trackpad" && (
                <IcoBtn
                  label="Drag"
                  active={dragLock}
                  title={dragLock ? "Drag lock: ON" : "Drag lock (sticky)"}
                  onClick={() => {
                    if(inputLockedRef.current)return;
                    if (dragLock) {
                      send({ type: "up", button: "left" });
                      setDragLock(false);
                    } else setDragLock(true);
                  }}
                >
                  <Hand className="h-4 w-4" />
                </IcoBtn>
              )}
              <IcoBtn label="Up" title="Scroll up" onClick={() => send({ type: "scroll", dy: -3 })}>
                <ChevronUp className="h-4 w-4" />
              </IcoBtn>
              <IcoBtn label="Down" title="Scroll down" onClick={() => send({ type: "scroll", dy: 3 })}>
                <ChevronDown className="h-4 w-4" />
              </IcoBtn>
              <IcoBtn
                label="Strip"
                active={scrollPad.on}
                title={
                  scrollPad.on
                    ? "Hide the floating scroll strip"
                    : "Floating scroll strip — drag one finger in it to scroll (Pin mode moves/resizes it)"
                }
                onClick={() => patchScrollPad({ on: !scrollPad.on })}
              >
                <ChevronsUpDown className="h-4 w-4" />
              </IcoBtn>
              {scrollPad.on && (
                <IcoBtn
                  label={scrollPad.horizontal ? "Horz" : "Vert"}
                  title={scrollPad.horizontal ? "Strip scrolls sideways" : "Strip scrolls up/down"}
                  onClick={() => patchScrollPad({ horizontal: !scrollPad.horizontal })}
                >
                  {scrollPad.horizontal ? (
                    <ChevronsLeftRight className="h-4 w-4" />
                  ) : (
                    <ChevronsUpDown className="h-4 w-4" />
                  )}
                </IcoBtn>
              )}
              <Sep />
              <QSlider
                icon={<Gauge className="h-3.5 w-3.5" />}
                label="Speed"
                min={0.6}
                max={3.5}
                step={0.1}
                value={sensitivity}
                fmt={(v) => `${v.toFixed(1)}×`}
                onChange={setSensitivity}
              />
              <QSlider
                icon={<ChevronsUpDown className="h-3.5 w-3.5" />}
                label="Scroll"
                min={SCROLL_SPEED_MIN}
                max={SCROLL_SPEED_MAX}
                step={0.1}
                value={scrollSpeed}
                fmt={(v) => `${v.toFixed(1)}×`}
                onChange={(v) => updateChrome((prev) => ({ ...prev, scrollSpeed: v }))}
              />
              </div>
            </div>
          )}

          {panel === "keys" && (
            <div className="relative border-b border-white/5">
              {/* Float above the row so "N held" never shoves keys sideways. */}
              {heldKeys.size + heldMouse.size > 0 && (
                <div className="pointer-events-auto absolute bottom-full left-2 z-20 mb-1">
                  <ReleaseHeldButton count={heldKeys.size + heldMouse.size} onClick={releaseAllHeld} />
                </div>
              )}
              <div className="flex items-center gap-1">
                <div className="shrink-0 self-center py-2 pl-2">
                  <ToolbarScaleChip
                  scale={toolbarScaleOf(chrome, "keys")}
                  open={scaleChipOpen === "keys"}
                  onToggle={() => setScaleChipOpen((o) => (o === "keys" ? null : "keys"))}
                  onScale={(v) => setToolbarScale("keys", v)}
                  onReset={() => setToolbarScale("keys", 1)}
                />
                </div>
                <div
                  className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-1.5 pr-2"
                  style={{ zoom: toolbarScaleOf(chrome, "keys") }}
                >
                <PinModeToggle active={pinMode} onClick={() => setPinMode((v) => !v)} />
                <Sep />
                {specialKeys.map((k) => (
                  <KeyCapButton
                    key={k.id}
                    def={k}
                    pinMode={pinMode}
                    pinned={pinned.includes(`k:${k.id}`)}
                    active={k.mod ? mods.has(k.mod) : false}
                    held={!!k.wire && heldKeys.has(k.wire)}
                    onFire={k.run}
                    onHoldDown={() => k.wire && pressHold(k.wire)}
                    onHoldUp={() => k.wire && releaseHold(k.wire)}
                    onTogglePin={() => togglePin(`k:${k.id}`)}
                  />
                ))}
                </div>
              </div>
            </div>
          )}

          {panel === "shortcuts" && (
            <div className="flex items-center gap-1 border-b border-white/5">
              <div className="shrink-0 self-center py-2 pl-2">
                <ToolbarScaleChip
                  scale={toolbarScaleOf(chrome, "shortcuts")}
                  open={scaleChipOpen === "shortcuts"}
                  onToggle={() => setScaleChipOpen((o) => (o === "shortcuts" ? null : "shortcuts"))}
                  onScale={(v) => setToolbarScale("shortcuts", v)}
                  onReset={() => setToolbarScale("shortcuts", 1)}
                />
              </div>
              <div
                className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-1.5 pr-2"
                style={{ zoom: toolbarScaleOf(chrome, "shortcuts") }}
              >
              <PinModeToggle active={pinMode} onClick={() => setPinMode((v) => !v)} />
              <Sep />
              {shortcutKeys.map((s) => (
                <KeyCapButton
                  key={s.id}
                  def={s}
                  pinMode={pinMode}
                  pinned={pinned.includes(`s:${s.id}`)}
                  onFire={s.run}
                  onTogglePin={() => togglePin(`s:${s.id}`)}
                />
              ))}
              {customShortcutDefs.map((s) => (
                <KeyCapButton
                  key={s.id}
                  def={s}
                  pinMode={pinMode}
                  pinned={pinned.includes(`s:${s.id}`)}
                  onFire={s.run}
                  onTogglePin={() => togglePin(`s:${s.id}`)}
                  deletable
                  onDelete={() => deleteCustomShortcut(s.id)}
                />
              ))}
              {addingShortcut ? (
                <div className="flex shrink-0 items-center gap-1.5 rounded-xl border border-white/[0.1] bg-white/[0.04] px-2 py-1">
                  <input
                    value={draftLabel}
                    onChange={(e) => setDraftLabel(e.target.value)}
                    placeholder="Label"
                    className="w-16 rounded-md border border-white/[0.08] bg-black/30 px-1.5 py-1 text-[10px] font-700 text-white outline-none placeholder:text-ink-faint focus:border-accent-3"
                  />
                  {ALL_MODS.map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() =>
                        setDraftMods((prev) => {
                          const next = new Set(prev);
                          if (next.has(m)) next.delete(m);
                          else next.add(m);
                          return next;
                        })
                      }
                      className={`rounded-md px-1.5 py-1 text-[9px] font-800 uppercase ${
                        draftMods.has(m) ? "bg-accent-3 text-white" : "bg-white/[0.06] text-ink-dim"
                      }`}
                    >
                      {MOD_LABEL[m]}
                    </button>
                  ))}
                  <select
                    value={draftKey}
                    onChange={(e) => setDraftKey(e.target.value)}
                    className="max-w-[4.5rem] rounded-md border border-white/[0.08] bg-black/30 px-1 py-1 text-[10px] font-700 text-white outline-none"
                  >
                    {SHORTCUT_KEY_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={saveCustomShortcut}
                    className="rounded-md bg-accent-3 px-2 py-1 text-[10px] font-800 text-white active:scale-95"
                  >
                    Add
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAddingShortcut(false);
                      resetDraft();
                    }}
                    className="grid h-7 w-7 place-items-center rounded-md text-ink-dim active:bg-white/[0.08]"
                    title="Cancel"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ) : (
                <motion.button
                  whileTap={{ scale: 0.9 }}
                  onClick={() => setAddingShortcut(true)}
                  className="relative flex h-9 w-9 shrink-0 flex-col items-center justify-center rounded-xl border border-dashed border-white/20 text-ink-dim active:bg-white/[0.06]"
                  title="Add custom shortcut"
                >
                  <Plus className="h-4 w-4" />
                </motion.button>
              )}
              </div>
            </div>
          )}

          {panel === "quality" && (
            <div className="flex items-center gap-1 border-b border-white/5">
              <div className="shrink-0 self-center py-2 pl-2">
                <ToolbarScaleChip
                  scale={toolbarScaleOf(chrome, "quality")}
                  open={scaleChipOpen === "quality"}
                  onToggle={() => setScaleChipOpen((o) => (o === "quality" ? null : "quality"))}
                  onScale={(v) => setToolbarScale("quality", v)}
                  onReset={() => setToolbarScale("quality", 1)}
                />
              </div>
              <div
                className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-1 pr-2"
                style={{ zoom: toolbarScaleOf(chrome, "quality") }}
              >
              <div className="flex shrink-0 rounded-lg bg-white/[0.05] p-0.5">
                {CONTENT_MODES.map((m) => (
                  <button key={m.id} onClick={() => setContentMode(m.id)} title={`${m.label} — ${m.hint}`} className={`grid h-8 w-8 place-items-center rounded-md ${contentMode === m.id ? "bg-accent-3 text-white" : "text-ink-dim"}`}>
                    <m.icon className="h-4 w-4" />
                  </button>
                ))}
              </div>
              <Sep />
              <QSlider icon={<Monitor className="h-3.5 w-3.5" />} label="Res" min={480} max={3840} step={80} value={streamQ.maxW} fmt={(v) => `${v}`} onChange={(v) => setStreamQ((p) => ({ ...p, maxW: v }))} />
              <QSlider icon={<Sparkles className="h-3.5 w-3.5" />} label="Sharp" min={20} max={95} step={1} value={streamQ.quality} fmt={(v) => `${v}`} onChange={(v) => setStreamQ((p) => ({ ...p, quality: v }))} />
              <QSlider icon={<Film className="h-3.5 w-3.5" />} label="FPS" min={10} max={60} step={2} value={streamQ.fps} fmt={(v) => `${v}`} onChange={(v) => setStreamQ((p) => ({ ...p, fps: v }))} />
              <QSlider icon={<Wifi className="h-3.5 w-3.5" />} label="Mbps" min={1000} max={40000} step={500} value={streamQ.bitrate} fmt={(v) => (v / 1000).toFixed(1)} onChange={(v) => setStreamQ((p) => ({ ...p, bitrate: v }))} />
              {/* Video pacing only — input latency is untouched by this slider. */}
              <QSlider
                icon={<Waves className="h-3.5 w-3.5" />}
                label="Feel"
                min={0}
                max={100}
                step={5}
                value={tune.pace}
                fmt={(v) => (v === 0 ? "Resp" : v === 100 ? "Smth" : `${v}`)}
                onChange={(v) => patchTune({ pace: v })}
              />
              <QSlider
                icon={<RotateCcw className="h-3.5 w-3.5" />}
                label="Rotate"
                min={0}
                max={27}
                step={1}
                value={rotationDetent(rotationHoldMs)}
                fmt={(v) => v === 0 ? "Off" : `${(rotationFromDetent(v) / 1000).toFixed(1)}s`}
                onChange={(v) => setRotationHoldMs(rotationFromDetent(v))}
              />
              {rotationHoldMs === 0 && <span className="max-w-48 text-[11px] text-ink-dim">Off keeps the current orientation while controlling the PC.</span>}
              {rotationError && <span role="status" className="max-w-48 text-[11px] text-amber-300">{rotationError}</span>}
              <Sep />
              <IcoBtn active={showStats} title="Performance stats" onClick={() => setShowStats((s) => !s)}><Gauge className="h-4 w-4" /></IcoBtn>
              <IcoBtn active={appearanceOpen} title="Desktop appearance" onClick={()=>setAppearanceOpen(true)}><Palette className="h-4 w-4"/></IcoBtn>
              {/* Browser-only: the APK gets native auto-PiP from the Android shell. */}
              {pipSupported && (
                <IcoBtn
                  active={pipOn}
                  title={pipOn ? "Exit floating window" : "Floating window (picture-in-picture)"}
                  onClick={() => void togglePip()}
                >
                  <PictureInPicture2 className="h-4 w-4" />
                </IcoBtn>
              )}
              </div>
            </div>
          )}

          {panel === "game" && (
            <div className="relative border-b border-white/5">
              {heldKeys.size + heldMouse.size > 0 && (
                <div className="pointer-events-auto absolute bottom-full left-2 z-20 mb-1">
                  <ReleaseHeldButton count={heldKeys.size + heldMouse.size} onClick={releaseAllHeld} />
                </div>
              )}
              <div className="flex items-center gap-1">
                <div className="shrink-0 self-center py-2 pl-2">
                  <ToolbarScaleChip
                  scale={toolbarScaleOf(chrome, "game")}
                  open={scaleChipOpen === "game"}
                  onToggle={() => setScaleChipOpen((o) => (o === "game" ? null : "game"))}
                  onScale={(v) => setToolbarScale("game", v)}
                  onReset={() => setToolbarScale("game", 1)}
                />
                </div>
                <div
                  className="flex min-w-0 flex-1 origin-left items-center gap-1.5 overflow-x-auto py-1.5 pr-2"
                  style={{ zoom: toolbarScaleOf(chrome, "game") }}
                >
                <button
                  type="button"
                  onClick={openGameMode}
                  className="flex h-9 shrink-0 items-center gap-1.5 rounded-lg bg-accent-3 px-3 text-xs font-700 text-white"
                  title="Joystick, look and Xbox buttons over the picture"
                >
                  <Gamepad2 className="h-4 w-4" /> Game mode
                </button>
                <PinModeToggle active={pinMode} onClick={() => setPinMode((v) => !v)} />
                <button
                  type="button"
                  onClick={() => {
                    const cluster = ["k:w", "k:a", "k:s", "k:d", "k:space"];
                    updateChrome((prev) => {
                      const next = { ...prev, pinned: [...prev.pinned], layout: { ...prev.layout } };
                      const baseX = 72;
                      const baseY = 62;
                      const offsets: Record<string, { x: number; y: number }> = {
                        "k:w": { x: baseX, y: baseY },
                        "k:a": { x: baseX - 10, y: baseY + 10 },
                        "k:s": { x: baseX, y: baseY + 10 },
                        "k:d": { x: baseX + 10, y: baseY + 10 },
                        "k:space": { x: baseX, y: baseY + 22 },
                      };
                      for (const id of cluster) {
                        if (!next.pinned.includes(id) && next.pinned.length < 24) next.pinned.push(id);
                        next.layout[id] = offsets[id] ?? { x: 80, y: 70 };
                      }
                      if (!next.pinned.includes(LMB_HOLD_ID) && next.pinned.length < 24) {
                        next.pinned.push(LMB_HOLD_ID);
                        next.layout[LMB_HOLD_ID] = { x: 14, y: 78 };
                        // Only seed Select-hold style if the user hasn't customized it yet.
                        if (!next.styles[LMB_HOLD_ID]) {
                          next.styles = {
                            ...next.styles,
                            [LMB_HOLD_ID]: {
                              ...PIN_STYLE_DEFAULTS,
                              scale: 1.25,
                              w: 1.5,
                              shape: "pill",
                              chrome: "solid",
                              anim: "glow",
                              labelMode: "label",
                              customLabel: "Select",
                              theme: {
                                bg: "rgba(124,92,255,0.4)",
                                border: "#7c5cff",
                                accent: "#7c5cff",
                                fg: "#fff",
                              },
                            },
                          };
                        }
                      }
                      return next;
                    });
                    setPinMode(true);
                    navigator.vibrate?.(12);
                  }}
                  className="flex h-9 shrink-0 items-center gap-1 rounded-lg border border-accent-3/40 bg-accent-3/15 px-2 text-[10px] font-800 text-accent-3"
                >
                  WASD+
                </button>
                <Sep />
                {[...gameKeyDefs, ...extraKeyDefs].map((k) => (
                  <KeyCapButton
                    key={k.id}
                    def={k}
                    pinMode={pinMode}
                    pinned={pinned.includes(`k:${k.id}`)}
                    active={k.mod ? mods.has(k.mod) : false}
                    held={!!k.wire && heldKeys.has(k.wire)}
                    onFire={k.run}
                    onHoldDown={() => k.wire && pressHold(k.wire)}
                    onHoldUp={() => k.wire && releaseHold(k.wire)}
                    onTogglePin={() => togglePin(`k:${k.id}`)}
                  />
                ))}
                <button
                  type="button"
                  title="Add a letter/digit key"
                  onClick={() => {
                    const k = window.prompt("Add key (a-z or 0-9):", "g");
                    if (!k) return;
                    const wire = k.trim().toLowerCase();
                    if (!/^[a-z0-9]$/.test(wire)) return;
                    updateChrome((prev) => {
                      if (prev.extraKeys.includes(wire) || (GAME_KEY_WIRES as readonly string[]).includes(wire)) {
                        return prev;
                      }
                      return { ...prev, extraKeys: [...prev.extraKeys, wire].slice(0, 48) };
                    });
                  }}
                  className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-dashed border-white/20 text-ink-dim"
                >
                  <Plus className="h-4 w-4" />
                </button>
                </div>
              </div>
            </div>
          )}

          {panel === "gamepad" && (
            <div className="flex gap-1 border-b border-white/5">
              <div className="shrink-0 self-start py-2.5 pl-2">
                <ToolbarScaleChip
                  scale={toolbarScaleOf(chrome, "gamepad")}
                  open={scaleChipOpen === "gamepad"}
                  onToggle={() => setScaleChipOpen((o) => (o === "gamepad" ? null : "gamepad"))}
                  onScale={(v) => setToolbarScale("gamepad", v)}
                  onReset={() => setToolbarScale("gamepad", 1)}
                />
              </div>
              <div
                className="flex min-w-0 flex-1 flex-col gap-1.5 py-1.5 pr-3"
                style={{ zoom: toolbarScaleOf(chrome, "gamepad") }}
              >
              <div className="flex flex-wrap items-center gap-2">
                <button
                  onClick={() => setControllerOn((v) => !v)}
                  className={`flex items-center gap-2 rounded-lg px-3 py-1.5 text-[12px] font-700 ${controllerOn ? "bg-accent-3 text-white" : "bg-white/[0.06] text-ink-soft"}`}
                >
                  <Gamepad2 className="h-4 w-4" />
                  {controllerOn ? "Controller ON" : "Turn on controller"}
                </button>
                {controllerOn && (
                  <span className={`flex items-center gap-1.5 text-[11px] font-600 ${padConnected ? "text-green" : "text-ink-dim"}`}>
                    <span className={`h-1.5 w-1.5 rounded-full ${padConnected ? "bg-green" : "bg-ink-faint"}`} />
                    {padConnected ? "Pad connected" : "Press a button on your controller"}
                  </span>
                )}
              </div>
              {controllerOn && padConnected && padName && (
                <p className="truncate text-[10px] text-ink-faint">{padName}</p>
              )}
              {controllerOn && padAvailable === false ? (
                <p className="text-[11px] leading-snug text-red">
                  Your PC needs the free <span className="font-700">ViGEmBus</span> driver to accept a controller. Install it from <span className="font-700">vigembus.com</span>, then reconnect.
                </p>
              ) : (
                <p className="text-[10px] leading-snug text-ink-dim">
                  Plug or pair a controller to your phone, then play the game shown here — your controller drives the PC as an Xbox pad. Keep the game focused on the PC.
                </p>
              )}
              </div>
            </div>
          )}

          {/* always-visible icon tab strip — kept compact so the row still clears
              the curve after the container's edge padding eats into the width. */}
          <div data-testid="dock-tabs" className="flex items-center gap-0.5 py-0.5">
            <Tab active={panel === "mouse"} onClick={() => openPanel("mouse")} title="Mouse"><MousePointer2 className="h-4 w-4" /></Tab>
            {questBrowser && (
              <RightClickButton
                armed={targetRightClick.armed}
                disabled={!connected || inputLocked}
                reducedMotion={!!reducedMotion}
                onClick={targetRightClick.toggle}
              />
            )}
            <Tab active={panel === "keys"} onClick={() => openPanel("keys")} title="Special keys"><Command className="h-4 w-4" /></Tab>
            <Tab active={panel === "game"} onClick={() => openPanel("game")} title="Game keys"><Crosshair className="h-4 w-4" /></Tab>
            <Tab active={panel === "shortcuts"} onClick={() => openPanel("shortcuts")} title="Shortcuts"><Grip className="h-4 w-4" /></Tab>
            <Tab active={typing} onClick={() => (typing ? stopTyping() : startTyping())} title="Keyboard"><Keyboard className="h-4 w-4" /></Tab>
            <Tab active={panel === "gamepad" || controllerOn} onClick={() => openPanel("gamepad")} title="Controller"><Gamepad2 className="h-4 w-4" /></Tab>
            <Tab active={panel === "quality"} onClick={() => openPanel("quality")} title="Quality"><Gauge className="h-4 w-4" /></Tab>
            <button
              onClick={() => {
                setPanel(null);
                setDockCollapsed(true);
              }}
              title="Hide controls (full-screen viewport)"
              className="ml-auto grid h-8 w-8 shrink-0 place-items-center rounded-lg text-ink-soft active:bg-white/[0.08]"
            >
              <ChevronDown className="h-4 w-4" />
            </button>
            {onDisconnect && (
              <button onClick={onDisconnect} title="Disconnect" className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-red/20 bg-red/5 text-red active:scale-95">
                <LogOut className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </motion.div>
      )}
    </div>
  );
}

// ---------- remote cursor ----------
/** Icons for each mirrored desktop cursor shape. `center` = the icon's hotspot is
 *  its centre (I-beam, resize, move) vs. the top-left tip (arrow/hand). */
const CURSOR_ICONS: Record<string, { Icon: typeof MousePointer2; center?: boolean }> = {
  arrow: { Icon: MousePointer2 },
  hand: { Icon: Pointer },
  grab: { Icon: Grab, center: true },
  text: { Icon: TextCursor, center: true },
  busy: { Icon: Loader2, center: true },
  move: { Icon: Move, center: true },
  "resize-ns": { Icon: MoveVertical, center: true },
  "resize-we": { Icon: MoveHorizontal, center: true },
  "resize-nwse": { Icon: MoveDiagonal, center: true },
  "resize-nesw": { Icon: MoveDiagonal2, center: true },
  cross: { Icon: Crosshair, center: true },
  no: { Icon: Ban, center: true },
};

/** The on-screen remote cursor: mirrors the live desktop cursor shape, springs on
 *  every state change, shrinks while dragging, and ripples on click/scroll. */
function RemoteCursor({
  elRef,
  x,
  y,
  kind,
  dragging,
  fx,
}: {
  /** Positioned imperatively between renders (see placeCursorEl). */
  elRef?: React.Ref<HTMLDivElement>;
  x: number;
  y: number;
  kind: string;
  dragging: boolean;
  fx: { id: number; kind: "left" | "right" | "scroll"; dir?: number } | null;
}) {
  const effective = dragging ? "grab" : kind;
  const hidden = kind === "hidden" && !dragging;
  const entry = CURSOR_ICONS[effective] ?? CURSOR_ICONS.arrow;
  const Icon = entry.Icon;
  // Hotspot alignment: (x,y) is the true pointer point. `center` cursors (I-beam,
  // resize, move, crosshair) have their hotspot at the icon's centre, so shift the
  // icon by -50%,-50% to sit its middle on the point — this is what makes the text
  // caret land exactly where you tap. Arrow/hand point from a tip near the top-left.
  // The offset MUST live on a static wrapper, NOT the motion element: Framer Motion
  // owns `transform` for its scale/opacity animation and would otherwise clobber an
  // inline transform, leaving every center cursor mis-anchored by half its size.
  const offset = entry.center ? "translate(-50%,-50%)" : "translate(-2px,-2px)";
  return (
    <div ref={elRef} className="pointer-events-none absolute z-10" style={{ left: x, top: y }}>
      {!hidden && (
        <div style={{ transform: offset }}>
          <motion.div
            key={effective}
            initial={{ scale: 0.5, opacity: 0 }}
            animate={{ scale: dragging ? 0.85 : 1, opacity: 1 }}
            transition={{ type: "spring", stiffness: 650, damping: 22 }}
          >
            <Icon
              className={`h-6 w-6 text-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.9)] ${effective === "busy" ? "animate-spin" : ""}`}
              fill={effective === "arrow" || effective === "hand" ? "rgba(0,0,0,0.35)" : "none"}
              strokeWidth={2.25}
            />
          </motion.div>
        </div>
      )}
      <AnimatePresence>{fx && <CursorFx key={fx.id} kind={fx.kind} dir={fx.dir} />}</AnimatePresence>
    </div>
  );
}

/** A one-shot ripple/pulse at the cursor for a click / right-click / scroll. */
function CursorFx({ kind, dir }: { kind: "left" | "right" | "scroll"; dir?: number }) {
  if (kind === "scroll") {
    const up = (dir ?? 0) < 0;
    const Chevron = up ? ChevronUp : ChevronDown;
    return (
      <motion.div
        className="absolute left-0 top-0"
        style={{ transform: "translate(-50%,-50%)" }}
        initial={{ opacity: 0.95, y: 0, scale: 0.8 }}
        animate={{ opacity: 0, y: up ? -18 : 18, scale: 1.15 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.45, ease: "easeOut" }}
      >
        <Chevron className="h-5 w-5 text-accent-3 drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]" strokeWidth={3} />
      </motion.div>
    );
  }
  const color = kind === "right" ? "#f472b6" : "#ffffff";
  return (
    <>
      <motion.span
        className="absolute left-0 top-0 rounded-full border-2"
        style={{ width: 12, height: 12, transform: "translate(-50%,-50%)", borderColor: color }}
        initial={{ opacity: 0.85, scale: 0.35 }}
        animate={{ opacity: 0, scale: 3.4 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.44, ease: "easeOut" }}
      />
      {kind === "right" && (
        <motion.span
          className="absolute left-0 top-0 rounded-full"
          style={{ width: 6, height: 6, transform: "translate(-50%,-50%)", background: color }}
          initial={{ opacity: 0.9, scale: 1 }}
          animate={{ opacity: 0, scale: 0.4 }}
          transition={{ duration: 0.3 }}
        />
      )}
    </>
  );
}

// ---------- small UI pieces ----------
/**
 * Expanded mode for the stats HUD. A context (rather than a prop on all ~40 call
 * sites) so the terse grid stays untouched and cells opt into the long form.
 */
const StatVerboseCtx = createContext(false);

/**
 * Plain-language glossary for the HUD. The abbreviations are unreadable without
 * the source — and several of them mean very different things depending on which
 * path is live, which is exactly when you're squinting at them.
 */
const STAT_INFO: Record<string, { long: string; info: string }> = {
  // ---- shared / decode side
  Display: { long: "Display rate", info: "Frames actually painted on this phone each second. A static PC screen legitimately sits near 0." },
  Decode: { long: "Decode rate", info: "Frames this phone's decoder finished each second. Well under Display means the decoder is the bottleneck." },
  "Res out": { long: "Resolution received", info: "Size of the frames arriving. Below the PC's 'Out' means the encoder scaled down to fit the bitrate." },
  "Bitrate ↓": { long: "Download bitrate", info: "Video data arriving per second, measured over the last second." },
  Buffer: { long: "Playout buffer", info: "Delay frames wait in the jitter buffer before being shown. The big lag term on RTC; always 0 on DIRECT, which skips it." },
  "JB tgt/min": { long: "Jitter buffer target / floor", info: "What we ask for vs the minimum the browser insists on. When the floor is far above the target, the browser is overriding you — that's the wall DIRECT exists to get around." },
  "Decode ms": { long: "Decode time", info: "How long one frame takes to decode here, including queueing. Above ~20ms suggests a software decoder." },
  Codec: { long: "Video codec", info: "H.264 profile in use. 640034 = High, 4d0034 = Main, 42e034 = Baseline." },
  // ---- DIRECT-only
  E2E: { long: "End-to-end lag (measured)", info: "PC screen capture → decoded here, using the clock sync from the heartbeat. This is a REAL measurement, not the RTC path's estimate — the two aren't comparable." },
  "Net+enc": { long: "Network + encode", info: "Capture → arrival: the PC's encode plus flight time, excluding decode. E2E minus this is roughly your decode cost." },
  "Dec queue": { long: "Decoder queue", info: "Frames waiting inside the decoder right now. Persistently above ~3 means decoding is falling behind arrival." },
  "Frame KB": { long: "Average frame size", info: "Mean encoded frame size over the last second." },
  Frames: { long: "Frames decoded", info: "Running total this session." },
  Keyframes: { long: "Keyframes decoded", info: "Full self-contained frames. DIRECT sends these rarely on purpose — long gaps here are correct, not a fault." },
  "Data ↓": { long: "Total downloaded", info: "Video bytes received this session." },
  "Clock ±": { long: "Clock sync quality", info: "Round-trip of the best sync sample. The E2E figure is only as trustworthy as this is small." },
  Path: {
    long: "Network path",
    info: "How this phone reaches the PC. host = direct on the same network (best); srflx/prflx = through a router's NAT; relay = via a TURN server on the internet (adds a lot of latency — red). udp beats tcp.",
  },
  "Long tasks": {
    long: "Phone main-thread stalls (10s)",
    info: "Count and worst length of >50ms stalls on this phone's WebView main thread. That thread also receives every video/audio packet and sends input, so a stall shows up as a hitch, a crackle and laggy input together.",
  },
  "UI renders": {
    long: "Control screen renders per second",
    info: "How often this screen re-renders. Moving the cursor no longer re-renders it; a high number while idle means something is churning the UI thread.",
  },
  // ---- RTC-only
  RTT: { long: "Round-trip time", info: "Network round trip to the PC. Roughly half of it lands in one-way video lag." },
  Jitter: { long: "Arrival jitter", info: "How irregularly packets arrive. High jitter is what forces the buffer — and the lag — up." },
  Loss: { long: "Packets lost", info: "Packets that never arrived. Sustained loss forces retransmits and keyframe requests." },
  "Drop / frz": { long: "Dropped / freezes", info: "Frames binned as too late, and freeze events. Freezes climb from the browser's ~1s keyframe hitch even on a healthy link — don't chase them." },
  "NACK/PLI": { long: "Retransmit / keyframe asks (sent)", info: "How often this phone had to ask the PC to resend data or send a fresh keyframe." },
  "FIR / IDR↓": { long: "Full-frame asks / keyframes in", info: "Full-refresh requests sent, and keyframes received." },
  "Pkts ↓": { long: "Packets received", info: "Running total this session." },
  Decoded: { long: "Frames decoded", info: "Running total. Stuck at 0 while bytes flow means the decoder is wedged." },
  Rendered: { long: "Frames rendered", info: "Frames the browser reports actually painting, when it reports it at all." },
  // ---- host side
  "Host prod": { long: "PC frames produced / target", info: "Frames the PC actually captured vs the FPS you asked for. The PC only captures on change, so an idle desktop reads near 0 — that's normal." },
  "Send fps": { long: "PC send rate", info: "Frames the PC pushed into the WebRTC track. Always 0 on DIRECT, which bypasses that track — healthy, not broken." },
  "Cap/scl": { long: "Capture / scale time", info: "PC milliseconds spent grabbing the screen and resizing it." },
  "JPEG ms": { long: "PC JPEG encode time", info: "Time to compress the intermediate JPEG. Both paths pay this before H.264 even starts." },
  "Host Σ": { long: "PC pipeline total", info: "Capture + scale + JPEG per frame. The PC's whole cost before anything is sent." },
  "JPEG KB": { long: "Intermediate JPEG size", info: "Size of that intermediate frame. Large ones burn PC CPU and IPC for detail H.264 then discards." },
  Native: { long: "PC screen resolution", info: "The monitor's real size before any downscale." },
  Out: { long: "PC output resolution", info: "Size the PC encodes at, after your Res slider." },
  "Send ↑": { long: "PC upload bitrate", info: "What the PC is actually sending on the WebRTC track. 0 on DIRECT by design." },
  "Enc max": { long: "RTC encoder ceiling", info: "Cap applied to the WebRTC sender: your bitrate × headroom." },
  "Enc cap": { long: "DIRECT encoder ceiling", info: "Bitrate ceiling for the WebCodecs encoder on the DIRECT path." },
  "QP avg": { long: "Quantiser (compression)", info: "How hard the encoder is compressing. Higher = blurrier; a climbing QP means bitrate is the constraint." },
  "IDR ↑": { long: "Keyframes sent", info: "Keyframes the PC emitted this session." },
  "NACK↑/PLI↑": { long: "Retransmit / keyframe asks (received)", info: "How often the PC was asked to resend or refresh — the mirror of the phone's counter." },
  "JPEG q": { long: "Intermediate JPEG quality", info: "Quality of the pre-H.264 JPEG, after the Tune panel's cap is applied." },
  Mode: { long: "Content mode", info: "Text favours crisp edges, Video favours smooth motion, Auto sits between." },
  "H264 enc": {
    long: "PC H.264 encode time",
    info: "Time to encode one frame on the DIRECT path. With the NVENC badge showing, the PC encodes the screen texture directly and this should be ~1-2ms at 1080p; without it the PC is going through JPEG + the browser's encoder, which costs ~35ms.",
  },
  Dropped: {
    long: "Hard-dropped frames (PC)",
    info: "Encoded frames the PC discarded because the video channel was ~4× over budget (seconds of backlog). Each one breaks the H.264 reference chain until a recovery IDR. Should stay near zero — normal backpressure pauses the encoder instead of dropping.",
  },
  Paused: {
    long: "Encoder pause events",
    info: "Times the PC stopped feeding NVENC because the phone couldn't drain the channel. Pausing BEFORE encode keeps the reference chain intact (no artifacting). A ● means it's paused right now. Climbing on a static desktop usually means Wi-Fi radio power-save bursts, not lack of bandwidth.",
  },
  "Pre-skip": {
    long: "Captures skipped pre-encode",
    info: "Individual capture ticks Rust discarded while the encoder was paused. Harmless — these never entered NVENC, so they can't corrupt the bitstream. High with Paused climbing = radio stalls; high with Dropped climbing = something else is wrong.",
  },
  Delivery: { long: "Native delivery path", info: "FAST is the optional bounded NVENC handoff. Classic is the original path; fallback means native acknowledgements timed out. Toggle fast off/on to retry." },
  "IPC frames": { long: "Frames awaiting the host WebView", info: "FAST permits at most two encoded frames in transit to the PC WebView, preventing a busy UI from accumulating old frames." },
  "IPC skips": { long: "Capture ticks skipped before NVENC", info: "FAST skipped work before encoding because its two-frame delivery window was full. The H.264 reference chain is preserved." },
  "Host handoff": { long: "Encode submission to host WebView", info: "Includes NVENC and the native-to-browser handoff. FAST includes this cost in E2E; classic timestamps on WebView arrival, so the E2E numbers have different starting points." },
  Skipped: { long: "Frames skipped (PC)", info: "Legacy label — see Dropped. Frames the PC discarded rather than send into a dead channel." },
  "Ch buf": { long: "Channel backlog", info: "Data queued and unsent on the video channel. A backlog can only ever become lag." },
  "Adapt ↑": {
    long: "Adaptive bitrate",
    info: "Live encode bitrate the PC shed down to when your phone's network couldn't drain the channel, easing back toward the Tune target when it clears. Stops a Wi-Fi dip from turning into a 14fps slideshow of skipped frames.",
  },
  Artifacts: {
    long: "Artifact events",
    info: "Times the PC armed a recovery IDR after a true reference-chain break (hard drop, partial send, guest decode error) — not routine keyframes and not encoder pauses. Should stay near zero with the pre-encode pause path; a climb means something still broke the bitstream.",
  },
  Recovered: {
    long: "Clean recoveries",
    info: "How many of the artifact events were closed out by a clean IDR arriving. Should track Artifacts over time — a widening gap means the recovery IDRs themselves are being lost (the link is shedding keyframes too).",
  },
  "Guest err": {
    long: "Phone decode errors",
    info: "Times the phone's decoder reported an error and asked the PC for a keyframe. A climbing count on the WebCodecs path usually means the H.264 stream hit a reference the decoder couldn't reconcile; on the native path it's the bridge's own fault count.",
  },
  ABR: {
    long: "Bitrate controller",
    info: "v2 = driven by what this phone reports receiving and how much delay the link is adding. v2-idle = selected but no reports yet. v1 = the older send-queue controller (Smart bitrate off, or an older phone build).",
  },
  Queue: {
    long: "Standing link delay",
    info: "How much delay this stream is adding to the network path (one-way delay minus its own recent minimum). Over ~110 ms the PC lowers the bitrate; under ~45 ms it climbs.",
  },
  Gradient: {
    long: "Delay gradient",
    info: "Whether the delay in front of each frame is growing (overuse), steady (normal) or shrinking (underuse), from how far apart frames arrive versus how far apart the PC sent them — GCC's trendline. Shown as state and trend/threshold. With Early congestion detection on, overuse plus a real standing queue (30 ms) lowers the bitrate well before the 110 ms Queue rule would.",
  },
  Recv: { long: "Received rate", info: "Video data this phone reported actually receiving, as the PC saw it. The PC sets the new rate from this when the link overloads." },
  Ceil: { long: "Remembered ceiling", info: "The last rate that overloaded the link. The PC climbs carefully near it, and forgets it after about 6 clean seconds." },
  "Path loss": {
    long: "Network packet loss",
    info: "Raw network loss this phone measured on the sound channel over the last 5 s, before any repair. Even 0.1 % limits how fast the reliable video channel can go, so the PC caps the bitrate (see SCTP cap). Needs Studio sound.",
  },
  "SCTP cap": {
    long: "Loss ceiling",
    info: "60 % of what a reliable data channel can carry at this loss and round-trip time (≈ 0.85·MSS·8 / (RTT·√loss)). Asking for more than that only builds delay. It lifts by itself once the loss clears.",
  },
  RFI: {
    long: "Reference-frame invalidation",
    info: "When the PC has to drop a frame because the link backed up, it tells the encoder to stop predicting from it and carries on from the last frame this device got — no keyframe, no blur, no freeze. Shown as healed / asked; 'IDR' counts the ones that had to fall back to a keyframe (too many frames lost at once).",
  },
  Transport: {
    long: "DIRECT transport",
    info: "Data = the SCTP data channel (fastest on a clean link). RTP = the RTP carrier: the same frames ride a tiny VP8 video track, so lost packets are resent without the long stalls a data channel suffers. Auto switches to RTP on packet loss and back after 20 clean seconds. 'fr' counts frames the carrier has delivered.",
  },
  "RTP cap": {
    long: "RTP bitrate cap",
    info: "While on the RTP carrier the PC stays under WebRTC's own bandwidth estimate (GCC) so its pacer never builds a queue — that queue would be latency.",
  },
  "RTP loss": {
    long: "RTP packet loss",
    info: "Loss the phone reports for the carrier (RTCP). RTP resends lost packets, so a little loss costs a few ms instead of a stall. Only shown while the carrier is in use.",
  },
  Overshoot: {
    long: "Encoder overshoot",
    info: "How much more NVENC really produces than it is asked for on busy content (it over-delivers low targets: 3 Mb/s asked came out as 4.5). The PC divides its request by this so what reaches the phone matches the bitrate controller. Hidden while it is ×1.",
  },
  "Dec cap": {
    long: "Decoder bitrate limit",
    info: "This phone's hardware decoder declares a maximum bitrate; the PC stays 10 % under it. Only the Android app reports it.",
  },
  Audio: { long: "Audio path", info: "PCM = DIRECT data-channel sound with a ~65ms adaptive target. RTC = classic WebRTC Opus + NetEQ (~150–250ms behind video)." },
  "A-codec": {
    long: "DIRECT audio wire format",
    info: "Opus (~128kbps) is what you want. PCM f32 is the uncompressed fallback at ~3.1Mbps — enough to back the channel up and make the sound robotic. The host now resamples odd capture rates (e.g. 44.1k) to 48k so Opus stays on; f32 only means this device can't decode Opus or the encoder faulted mid-session.",
  },
  "A-loss": {
    long: "Opus packets lost",
    info: "Audio uses time-bounded retransmission: short Wi-Fi losses can recover, but an old packet expires instead of stalling live sound indefinitely. Remaining gaps are bridged smoothly on the phone. A rising count means the link is saturated.",
  },
  "A-drop": {
    long: "Audio chunks dropped by the PC",
    info: "The PC keeps the audio queue bounded: raw fallback is capped tightly and compressed Opus gets a small congestion cushion. Stale sound is never allowed to grow without limit. Anything above zero means the link could not carry audio at that moment.",
  },
  "A-buf": { long: "Audio playout buffer", info: "How much sound is sitting on the phone before it plays. DIRECT only — RTC uses the browser's NetEQ instead." },
  "A-ch": {
    long: "Audio queued on the PC",
    info: "Bytes waiting to leave the PC's audio channel. Should sit near zero: audio is realtime, so a backlog here means you're hearing the past. This is the number that exposed the robotic-sound bug — it had reached 1.9MB (about five seconds) of raw PCM.",
  },
  "A-tgt": { long: "Audio buffer target", info: "What the DIRECT worklet steers toward. Grows briefly after an underrun, then eases back." },
  "A ↓": { long: "Audio download rate", info: "PCM bytes arriving per second on DIRECT. Opus on the RTC path isn't counted here." },
  "A-underrun": {
    long: "Audio underruns",
    info: "Times the DIRECT buffer held the last sample (ran dry). A climbing count means the link is starving sound — raise Res/Mbps less aggressively, or flip PC sound OFF for classic RTC.",
  },
};

function StatCell({ k, v, hi }: { k: string; v: string; hi?: boolean }) {
  const verbose = useContext(StatVerboseCtx);
  const meta = STAT_INFO[k];
  if (verbose && meta) {
    return (
      <div className="col-span-2 min-w-0 max-w-full border-b border-white/[0.04] pb-1 last:border-0">
        <div className="flex items-baseline justify-between gap-2">
          <span className="min-w-0 font-700 text-ink-dim">{meta.long}</span>
          <span className={`shrink-0 font-800 tabular-nums ${hi ? "text-amber" : "text-white"}`}>{v}</span>
        </div>
        <p className="mt-px min-w-0 whitespace-normal break-words text-[8px] leading-snug text-ink-faint">{meta.info}</p>
      </div>
    );
  }
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-1">
      <span className="shrink-0 text-ink-faint">{k}</span>
      <span className={`truncate font-700 tabular-nums ${hi ? "text-amber" : "text-white"}`}>{v}</span>
    </div>
  );
}

/**
 * Recent hitch-journal entries, rendered inside the Stream stats HUD (the old
 * pop-over toast covered the video and re-fired on every hitch). Polls the
 * ring buffer once a second while visible — far cheaper than re-rendering the
 * whole Control screen per hitch, and this is diagnostic UI anyway.
 */
function HitchSection() {
  const [, bump] = useState(0);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const id = window.setInterval(() => bump((t) => (t + 1) & 1023), 1000);
    return () => window.clearInterval(id);
  }, []);
  const all = hitchSnapshot();
  const recent = all.slice(-6).reverse();
  return (
    <>
      <div className="my-1 border-t border-white/[0.08]" />
      <div className="flex items-center justify-between gap-1.5">
        <span className="flex items-center gap-1 text-[10px] font-800 text-white">
          <Waves className="h-3 w-3 text-amber" /> Hitches
          <span className="rounded bg-white/[0.08] px-1 py-0.5 text-[8px] font-800 text-ink-soft">{all.length}</span>
        </span>
        {all.length > 0 && (
          <button
            type="button"
            title="Copy full hitch log"
            onClick={() => {
              void copyToClipboard(
                [`GameTracker hitch @ ${new Date().toISOString()}`, "", hitchFormat()].join("\n"),
              ).then((ok) => {
                setCopied(ok);
                window.setTimeout(() => setCopied(false), 1500);
              });
            }}
            className={`flex h-4 items-center gap-1 rounded px-1.5 text-[8px] font-800 ${
              copied ? "bg-green/25 text-green" : "bg-white/[0.08] text-ink-dim"
            }`}
          >
            {copied ? <CheckIcon className="h-2.5 w-2.5" /> : <CopyIcon className="h-2.5 w-2.5" />}
            {copied ? "Copied" : "Copy"}
          </button>
        )}
      </div>
      {recent.length === 0 ? (
        <p className="mt-0.5 text-[9px] text-ink-faint">No hitches recorded this session.</p>
      ) : (
        <div className="mt-0.5 space-y-px font-mono text-[9px] leading-snug text-amber/90">
          {recent.map((e, i) => (
            <div key={`${e.t}-${i}`} className="flex min-w-0 gap-1">
              <span className="shrink-0 tabular-nums text-ink-dim">+{(e.t / 1000).toFixed(1)}s</span>
              <span className="min-w-0 flex-1 truncate">
                [{e.kind}] {e.detail}
              </span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** A plain-language guess at where latency / fps is being lost. */
function bottleneckHint(host: HostStats | null, net: NetStats | null, displayFps?: number, wc?: WcStats | null): string {
  // Direct WebCodecs path: E2E is measured (clock-synced), so read it literally.
  if (wc) {
    const hostMs = host ? host.captureMs + host.scaleMs + host.encodeMs : 0;
    if (wc.queue > 3) return `Decoder backlog ${wc.queue} — phone decode too slow; lower res/fps.`;
    if ((host?.wc?.bufKB ?? 0) > 128) return "Channel backlog — network can't drain the bitrate; lower it.";
    if (wc.e2eMs > 100) return `E2E ${wc.e2eMs}ms: net+enc ${wc.netMs} · dec ${wc.decodeMs}ms — check link.`;
    // Native MediaCodec never fills the canvas/rVFC display-fps counter — a 0
    // there is instrumentation, not a busy UI thread. Skip the false alarm.
    if (!wc.native && displayFps != null && wc.fps > 0 && displayFps < wc.fps * 0.7) {
      return "Display behind decode — phone UI thread busy.";
    }
    return wc.native
      ? `MediaCodec Surface (hole punch): ~${Math.max(1, wc.e2eMs)}ms + host ${hostMs.toFixed(0)}ms.`
      : `Direct path: no jitter buffer (~${Math.max(1, wc.e2eMs)}ms + host ${hostMs.toFixed(0)}ms).`;
  }
  if (!host && !net) return "Gathering stats…";
  const phoneLag = net ? Math.round(net.rttMs / 2 + net.bufMs + net.decMs) : 0;
  const hostMs = host ? host.captureMs + host.scaleMs + host.encodeMs : 0;
  if (net && net.bufMs > 80) {
    if (net.jbMinMs > net.jbTargetMs + 40) {
      return `UA min ${net.jbMinMs}ms ≫ target ${net.jbTargetMs} — A/V sync or arrival jitter.`;
    }
    return `Buffer ${net.bufMs}ms (target ${net.jbTargetMs}) — main lag. Want ≤40.`;
  }
  if (net && phoneLag > 60 && net.bufMs > 45) {
    return `Phone lag ~${phoneLag}ms — shrink buffer/target.`;
  }
  if (host && host.frameBytes > 220_000) {
    return `JPEG ${(host.frameBytes / 1024).toFixed(0)}KB — heavy IPC; q capped for RTC.`;
  }
  const target = host?.fps ?? 30;
  const produced = host?.producedFps;
  if (host && produced != null && produced < target * 0.75 && hostMs > 12) {
    const worst =
      host.encodeMs >= host.scaleMs && host.encodeMs >= host.captureMs
        ? "encode"
        : host.scaleMs >= host.captureMs
          ? "downscale"
          : "capture";
    return `Host CPU (${worst} ${hostMs.toFixed(0)}ms). Lower res/fps.`;
  }
  if (host && net && produced != null && produced > 0 && net.fps < produced * 0.7) {
    return "Net/decoder behind host produce. Lower bitrate.";
  }
  if (net && displayFps != null && net.fps > 0 && displayFps < net.fps * 0.7) {
    return "Display behind decode — phone UI thread busy.";
  }
  if (net && phoneLag <= 50) return `Pipeline lean (~${phoneLag}ms phone lag).`;
  return "Pipeline healthy.";
}

/** A thin vertical divider between icon groups in a panel row. */
function Sep() {
  return <span className="mx-0.5 h-6 w-px shrink-0 bg-white/10" />;
}

/**
 * Glass-to-glass video latency for the top-bar pill. DIRECT/wc measures it
 * (clock-synced capture→decode); RTC approximates rtt/2 + jitter buffer + decode.
 */
function topBarLag(
  wcStats: WcStats | null,
  net: NetStats | null,
): number | null {
  if (wcStats) return wcStats.e2eMs;
  if (net) return Math.round(net.rttMs / 2 + net.bufMs + net.decMs);
  return null;
}

/**
 * One-way input latency proxy: half the best data-channel clock RTT (same ICE
 * path as control/move), else half the ICE candidate-pair RTT. Not click-to-
 * cursor echo, but the transport half that dominates remote-input lag.
 */
function topBarInputLag(
  wcStats: WcStats | null,
  net: NetStats | null,
): number | null {
  if (wcStats && wcStats.clockRttMs > 0) return Math.max(1, Math.round(wcStats.clockRttMs / 2));
  if (net && net.rttMs > 0) return Math.max(1, Math.round(net.rttMs / 2));
  return null;
}

/** Latency colour by the same thresholds the dense-stats lag pill uses. */
function lagColor(lag: number): string {
  if (lag <= 50) return "text-green";
  if (lag <= 100) return "text-amber";
  return "text-red";
}

/** Compact "vid · in" latency row under the fps line. */
function LatencyPair({ vid, input }: { vid: number | null; input: number | null }) {
  if (vid == null && input == null) return null;
  return (
    <span className="mt-0.5 flex items-center gap-1 text-[8px] leading-none tabular-nums">
      {vid != null && (
        <span className={lagColor(Math.max(1, vid))} title="Video glass-to-glass">
          ~{Math.max(1, vid)}ms
        </span>
      )}
      {vid != null && input != null && <span className="text-ink-faint/70">·</span>}
      {input != null && (
        <span className={`${lagColor(input)} opacity-90`} title="Input (one-way transport)">
          ~{input}ms
        </span>
      )}
    </span>
  );
}

/**
 * Top-bar FPS + latency pill. Stacks fps over a small horizontal pair of
 * video latency and input latency. `variant="compact"` is the inline toolbar
 * chip; `variant="floating"` is the immersive / collapsed-top pill.
 */
function FpsLatencyPill({
  fps,
  wcStats,
  net,
  variant,
}: {
  fps: number;
  wcStats: WcStats | null;
  net: NetStats | null;
  variant: "compact" | "floating";
}) {
  const lag = topBarLag(wcStats, net);
  const input = topBarInputLag(wcStats, net);
  if (variant === "floating") {
    return (
      <span className="flex items-center gap-1.5 whitespace-nowrap rounded-full bg-[#12141c] px-2.5 py-1 text-[10px] font-700 text-green">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-green" style={{ boxShadow: "0 0 6px #34d399" }} />
        <span className="flex flex-col items-start leading-none">
          <span className="whitespace-nowrap tabular-nums">{fps} fps</span>
          <LatencyPair vid={lag} input={input} />
        </span>
      </span>
    );
  }
  return (
    <span className="flex shrink-0 items-center gap-1.5 border-l border-white/10 pl-2 text-[10px] font-700 text-ink-faint">
      <Wifi className="h-3 w-3 shrink-0" />
      <span className="flex flex-col items-start leading-none">
        <span className="whitespace-nowrap tabular-nums">{fps} fps</span>
        <LatencyPair vid={lag} input={input} />
      </span>
    </span>
  );
}

/** Compact 25%–1000% toolbar scale cycle — sits outside the zoomed row so it stays small. */
/**
 * Bottom-toolbar scale control: a narrow chip that expands into a vertical slider,
 * mirroring the top bar's {@link ZoomChip}. The icon is gone and the label carries
 * the width on its own — this sits inside every dock panel's scrollable row, so
 * horizontal space is the scarce one.
 *
 * The popover is portaled to `document.body` and opens UPWARD. The dock is a
 * Framer `motion.div` (transform containing block) and its rows are
 * `overflow-x-auto`, so an in-tree `position:fixed` lands off-screen / clipped —
 * that was why the slider never appeared in the browser companion.
 */
function ToolbarScaleChip({
  scale,
  open,
  onToggle,
  onScale,
  onReset,
}: {
  scale: number;
  open: boolean;
  onToggle: () => void;
  onScale: (v: number) => void;
  onReset: () => void;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ bottom: number; left: number } | null>(null);
  const pct = Math.round(scale * 100);
  const label = pct < 1000 ? `${pct}%` : "10×";
  const custom = Math.abs(scale - 1) > 0.02;

  useEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const place = () => {
      const el = rootRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      setPos({
        bottom: Math.max(8, window.innerHeight - r.top + 6),
        left: Math.min(Math.max(8, r.left - 8), Math.max(8, window.innerWidth - 60)),
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  return (
    <div data-scale-chip ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        title={`Toolbar scale ${label} (25%–1000%)`}
        onPointerDown={(e) => e.preventDefault()}
        onClick={() => {
          navigator.vibrate?.(5);
          onToggle();
        }}
        className={`grid h-6 w-8 shrink-0 place-items-center rounded-md border text-[9px] font-800 tabular-nums leading-none active:scale-95 ${
          custom || open
            ? "border-accent-3/40 bg-accent-3/15 text-accent-3"
            : "border-white/[0.08] bg-white/[0.04] text-ink-dim"
        }`}
      >
        {label}
      </button>
      {typeof document !== "undefined" &&
        createPortal(
          <AnimatePresence>
            {open && pos && (
              <motion.div
                initial={{ opacity: 0, y: 6, scale: 0.92 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 6, scale: 0.92 }}
                transition={{ type: "spring", stiffness: 480, damping: 28 }}
                data-scale-chip
                className="fixed z-[100] flex flex-col items-center gap-1.5 rounded-2xl border border-white/15 bg-black/90 px-2.5 py-2 shadow-float backdrop-blur-md"
                style={{ bottom: pos.bottom, left: pos.left }}
              >
                <span className="text-[9px] font-800 tabular-nums text-white">{label}</span>
                {/* Rotated horizontal range — writing-mode:vertical is unreliable on
                    Android/WebView (same reason as ZoomChip). */}
                <div className="relative flex h-32 w-10 items-center justify-center">
                  <input
                    type="range"
                    min={TOOLBAR_SCALE_MIN}
                    max={TOOLBAR_SCALE_MAX}
                    step={0.05}
                    value={scale}
                    onPointerDown={(e) => e.stopPropagation()}
                    onChange={(e) => onScale(parseFloat(e.target.value))}
                    onInput={(e) => onScale(parseFloat((e.target as HTMLInputElement).value))}
                    className="h-2 w-28 cursor-pointer accent-accent-3"
                    style={{ transform: "rotate(-90deg)" }}
                    aria-label="Toolbar scale"
                  />
                </div>
                <button
                  type="button"
                  onPointerDown={(e) => e.preventDefault()}
                  onClick={onReset}
                  className="rounded-md bg-white/[0.08] px-2 py-0.5 text-[9px] font-800 text-ink-soft active:bg-white/[0.14]"
                >
                  Reset
                </button>
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </div>
  );
}

/** Top-bar zoom control: chip expands into a vertical slider, collapses on outside tap.
 *  Popover is `fixed` (not absolute) so `overflow-x-auto` on the toolbar can't clip it. */
function ZoomChip({
  zoom,
  open,
  onToggle,
  onZoom,
  onReset,
  compact = false,
}: {
  zoom: number;
  open: boolean;
  onToggle: () => void;
  onZoom: (z: number) => void;
  onReset: () => void;
  compact?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const zoomed = zoom > 1.01 || zoom < 0.99;
  const zoomLabel = zoom >= 10 ? `${Math.round(zoom)}×` : `${zoom.toFixed(1)}×`;

  useEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const place = () => {
      const el = rootRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      setPos({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  return (
    <div data-zoom-chip ref={rootRef} className="relative">
      <button
        type="button"
        onClick={onToggle}
        className={`flex items-center gap-1 active:scale-95 ${
          compact
            ? "rounded-full bg-black/45 px-2.5 py-1.5 text-xs font-700 text-white/90 backdrop-blur"
            : `rounded-lg px-2 py-1.5 text-xs font-700 ${zoomed || open ? "bg-accent-3/20 text-white" : "bg-white/[0.04] text-ink-soft"}`
        }`}
        title="Zoom (25%–1000%)"
      >
        <RotateCcw className="h-3.5 w-3.5" /> {zoomLabel}
        <ChevronDown className={`h-3 w-3 opacity-70 transition ${open ? "rotate-180" : ""}`} />
      </button>
      <AnimatePresence>
        {open && pos && (
          <motion.div
            initial={{ opacity: 0, y: -6, scale: 0.92 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -6, scale: 0.92 }}
            transition={{ type: "spring", stiffness: 480, damping: 28 }}
            data-zoom-chip
            className="fixed z-[100] flex flex-col items-center gap-1.5 rounded-2xl border border-white/15 bg-black/90 px-2.5 py-2 shadow-float backdrop-blur-md"
            style={{ top: pos.top, right: pos.right }}
          >
            <span className="text-[9px] font-800 tabular-nums text-white">{zoomLabel}</span>
            {/* Rotated horizontal range — writing-mode vertical is unreliable on Android/WebView. */}
            <div className="relative flex h-32 w-10 items-center justify-center">
              <input
                type="range"
                min={MIN_ZOOM}
                max={MAX_ZOOM}
                step={0.05}
                value={zoom}
                onChange={(e) => onZoom(parseFloat(e.target.value))}
                onInput={(e) => onZoom(parseFloat((e.target as HTMLInputElement).value))}
                className="h-2 w-28 cursor-pointer accent-accent-3"
                style={{ transform: "rotate(-90deg)" }}
                aria-label="Zoom level"
              />
            </div>
            <button
              type="button"
              onClick={onReset}
              className="rounded-md bg-white/[0.08] px-2 py-0.5 text-[9px] font-800 text-ink-soft active:bg-white/[0.14]"
            >
              Reset
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/** Square icon button used across the panels — optional tiny caption under the icon. */
function IcoBtn({
  onClick,
  active,
  title,
  label,
  children,
}: {
  onClick: () => void;
  active?: boolean;
  title?: string;
  label?: string;
  children: React.ReactNode;
}) {
  return (
    <motion.button
      whileTap={{ scale: 0.86 }}
      transition={{ type: "spring", stiffness: 600, damping: 20 }}
      onPointerDown={(e) => e.preventDefault()}
      onClick={() => {
        navigator.vibrate?.(5);
        onClick();
      }}
      title={title}
      className="flex shrink-0 flex-col items-center gap-0.5"
    >
      <span
        className={`grid h-9 w-9 place-items-center rounded-lg border ${
          active
            ? "border-accent-3 bg-accent-3/15 text-white"
            : "border-white/[0.06] bg-white/[0.03] text-ink-soft active:bg-white/[0.08]"
        }`}
      >
        {children}
      </span>
      {label && <span className="max-w-[2.75rem] truncate text-[8px] font-700 leading-none text-ink-dim">{label}</span>}
    </motion.button>
  );
}

/** Momentary hold icon (LMB select) — pin-mode tap toggles pin; otherwise press-and-hold. */
function HoldIcoBtn({
  label,
  title,
  active,
  pinMode,
  pinned,
  onPinToggle,
  onHoldDown,
  onHoldUp,
  children,
}: {
  label: string;
  title?: string;
  active?: boolean;
  pinMode: boolean;
  pinned: boolean;
  onPinToggle: () => void;
  onHoldDown: () => void;
  onHoldUp: () => void;
  children: React.ReactNode;
}) {
  const holding = useRef(false);
  return (
    <motion.button
      whileTap={{ scale: 0.86, y: 2 }}
      transition={{ type: "spring", stiffness: 600, damping: 20 }}
      title={title}
      className="relative flex shrink-0 flex-col items-center gap-0.5"
      onPointerDown={(e) => {
        e.preventDefault();
        if (pinMode) return;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        holding.current = true;
        onHoldDown();
      }}
      onPointerUp={(e) => {
        if (holding.current) {
          holding.current = false;
          try {
            e.currentTarget.releasePointerCapture?.(e.pointerId);
          } catch {
            /* ignore */
          }
          onHoldUp();
          return;
        }
      }}
      onPointerCancel={() => {
        if (!holding.current) return;
        holding.current = false;
        onHoldUp();
      }}
      onClick={() => {
        if (pinMode) onPinToggle();
      }}
    >
      <span
        className={`grid h-9 w-9 place-items-center rounded-lg border ${
          active
            ? "border-accent-3 bg-accent-3/25 text-white shadow-glow"
            : "border-white/[0.06] bg-white/[0.03] text-ink-soft"
        }`}
      >
        {children}
      </span>
      <span className="max-w-[2.75rem] truncate text-[8px] font-700 leading-none text-ink-dim">{label}</span>
      {pinMode && (
        <span
          className={`absolute -right-0.5 -top-0.5 grid h-3.5 w-3.5 place-items-center rounded-full border ${
            pinned ? "border-accent-3 bg-accent-3 text-white" : "border-white/25 bg-black/70 text-ink-dim"
          }`}
        >
          <Pin className="h-2 w-2" />
        </span>
      )}
    </motion.button>
  );
}
/** A single physical-looking keycap with the label centred (task: keycap style). */
function Keycap({ children, active, small }: { children: React.ReactNode; active?: boolean; small?: boolean }) {
  return (
    <span
      className={`inline-grid ${small ? "h-6 min-w-[1.4rem] text-[10px]" : "h-7 min-w-[1.75rem] text-[11px]"} place-items-center rounded-[7px] px-1.5 font-800 leading-none tracking-tight ${
        active
          ? "border border-accent-1/70 bg-gradient-to-b from-accent-1/85 to-accent-1/50 text-white shadow-[0_2px_0_rgba(0,0,0,0.45),0_0_10px_var(--accent-1),inset_0_1px_0_rgba(255,255,255,0.35)]"
          : "border border-white/15 bg-gradient-to-b from-white/[0.17] to-white/[0.04] text-white shadow-[0_2px_0_rgba(0,0,0,0.5),0_3px_5px_rgba(0,0,0,0.35),inset_0_1px_0_rgba(255,255,255,0.22)]"
      }`}
    >
      {children}
    </span>
  );
}
/** A key or key-combo: multiple keys are joined by a small "+" (task: combos). */
function KeyCombo({ keys, active, small }: { keys: string[]; active?: boolean; small?: boolean }) {
  return (
    <span className="flex items-center gap-0.5">
      {keys.map((k, i) => (
        <span key={i} className="flex items-center gap-0.5">
          {i > 0 && <span className="px-px text-[10px] font-800 text-ink-dim">+</span>}
          <Keycap active={active} small={small}>{k}</Keycap>
        </span>
      ))}
    </span>
  );
}
/** A dock button rendering a keycap combo with a caption + pin overlay. In pin
 *  mode a tap toggles the pin instead of firing the key. Holdable keys (single
 *  wire) use press-and-hold: keydown while the finger is down, keyup on release.
 *  Custom shortcuts also get a trash badge in pin mode so they can be deleted. */
function KeyCapButton({
  def,
  pinMode,
  pinned,
  active,
  held,
  onFire,
  onHoldDown,
  onHoldUp,
  onTogglePin,
  deletable,
  onDelete,
}: {
  def: KeyDef;
  pinMode: boolean;
  pinned: boolean;
  active?: boolean;
  /** This cap is currently held down (finger still on it). */
  held?: boolean;
  onFire: () => void;
  onHoldDown?: () => void;
  onHoldUp?: () => void;
  onTogglePin: () => void;
  deletable?: boolean;
  onDelete?: () => void;
}) {
  // A cap can be held if it maps to a single wire key (not a sticky modifier — those
  // already latch via the mods set — and not a multi-key chord).
  const holdable = !!def.wire && !def.mod;
  const holding = useRef(false);
  return (
    <motion.button
      whileTap={pinMode ? { scale: 0.92 } : { scale: 0.86, y: 2 }}
      transition={{ type: "spring", stiffness: 600, damping: 20 }}
      onPointerDown={(e) => {
        e.preventDefault(); // don't steal focus from the ghost input (keyboard stays up)
        if (pinMode || !holdable) return;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        holding.current = true;
        onHoldDown?.();
      }}
      onPointerUp={(e) => {
        if (!holding.current) return;
        holding.current = false;
        try {
          e.currentTarget.releasePointerCapture?.(e.pointerId);
        } catch {
          /* ignore */
        }
        onHoldUp?.();
      }}
      onPointerCancel={() => {
        if (!holding.current) return;
        holding.current = false;
        onHoldUp?.();
      }}
      onClick={() => {
        if (pinMode) {
          onTogglePin();
          return;
        }
        // Holdable keys are driven by pointer down/up — ignore the click.
        if (holdable) return;
        navigator.vibrate?.(6);
        onFire();
      }}
      className="relative flex shrink-0 flex-col items-center gap-0.5 rounded-xl px-1 py-0.5"
    >
      <KeyCombo keys={def.keys} active={active || held} />
      {def.label && <span className="text-[8.5px] font-700 leading-none text-ink-dim">{def.label}</span>}
      {pinMode && deletable && onDelete && (
        <span
          role="button"
          title="Delete custom shortcut"
          onClick={(e) => {
            e.stopPropagation();
            onDelete();
          }}
          className="absolute -left-1.5 -top-1.5 grid h-4 w-4 place-items-center rounded-full border border-red/40 bg-black/70 text-red"
        >
          <Trash2 className="h-2.5 w-2.5" />
        </span>
      )}
      {pinMode && (
        <span
          className={`absolute -right-1.5 -top-1.5 grid h-4 w-4 place-items-center rounded-full border ${
            pinned ? "border-accent-3 bg-accent-3 text-white" : "border-white/25 bg-black/70 text-ink-dim"
          }`}
        >
          <Pin className="h-2.5 w-2.5" />
        </span>
      )}
    </motion.button>
  );
}
/** The pin-mode enable toggle shown at the start of the keys/shortcuts panels. */
function PinModeToggle({ active, onClick }: { active: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      title={active ? "Done — drag floating pins to place them" : "Pin keys, then drag floating pins anywhere"}
      className={`flex h-9 shrink-0 items-center gap-1 rounded-lg border px-2 text-[10px] font-800 uppercase tracking-wide transition active:scale-95 ${
        active ? "border-accent-3 bg-accent-3/20 text-accent-3" : "border-white/[0.08] bg-white/[0.03] text-ink-dim"
      }`}
    >
      {active ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
      {active ? "Done" : "Pin"}
    </button>
  );
}
/** Emergency release if a holdable key got stuck (rare pointer-cancel misses). */
function ReleaseHeldButton({ count, onClick }: { count: number; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      title="Release all held keys"
      className="flex h-8 shrink-0 items-center gap-1 rounded-lg border border-accent-1/40 bg-black/75 px-2 text-[10px] font-800 uppercase tracking-wide text-accent-1 shadow-float backdrop-blur transition active:scale-95"
    >
      <X className="h-3.5 w-3.5" />
      {count} held
    </button>
  );
}
/**
 * Free-placed scroll strip — a trackpad zone that turns one finger's travel into
 * wheel notches, for people who can't hold a two-finger gesture. Notches go to
 * whatever is under the PC cursor: the strip deliberately never sends a `move`,
 * so aim once and then scroll as long as you like.
 *
 * In Pin mode it becomes furniture: drag the body to place it, drag the corner
 * to resize, tap the X to put it away.
 */
function ScrollStrip({
  prefs,
  pinMode,
  layerRef,
  stepPx,
  onScroll,
  onMove,
  onResize,
  onClose,
}: {
  prefs: ScrollPadPrefs;
  pinMode: boolean;
  layerRef: React.RefObject<HTMLDivElement | null>;
  stepPx: () => number;
  onScroll: (dx: number, dy: number) => void;
  onMove: (xPct: number, yPct: number) => void;
  onResize: (wPct: number, hPct: number) => void;
  onClose: () => void;
}) {
  const [active, setActive] = useState(false);
  const gesture = useRef<{
    pointerId: number;
    kind: "scroll" | "move" | "resize";
    lastX: number;
    lastY: number;
    startX: number;
    startY: number;
    origW: number;
    origH: number;
    acc: number;
  } | null>(null);

  const layerBox = () => {
    const r = layerRef.current?.getBoundingClientRect();
    return r && r.width >= 1 && r.height >= 1 ? r : null;
  };

  const begin = (e: React.PointerEvent, kind: "scroll" | "move" | "resize") => {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    gesture.current = {
      pointerId: e.pointerId,
      kind,
      lastX: e.clientX,
      lastY: e.clientY,
      startX: e.clientX,
      startY: e.clientY,
      origW: prefs.w,
      origH: prefs.h,
      acc: 0,
    };
    if (kind === "scroll") setActive(true);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const g = gesture.current;
    if (!g || g.pointerId !== e.pointerId) return;
    e.preventDefault();
    e.stopPropagation();
    if (g.kind === "move") {
      const r = layerBox();
      if (r) {
        onMove(
          clamp(((e.clientX - r.left) / r.width) * 100, 4, 96),
          clamp(((e.clientY - r.top) / r.height) * 100, 6, 94),
        );
      }
    } else if (g.kind === "resize") {
      const r = layerBox();
      if (r) {
        // The strip is centre-anchored, so the edge only travels half as far as
        // the finger — the ×2 is what makes the corner track under the fingertip.
        onResize(
          clamp(g.origW + ((e.clientX - g.startX) / r.width) * 200, 6, 60),
          clamp(g.origH + ((e.clientY - g.startY) / r.height) * 200, 8, 90),
        );
      }
    } else {
      const travel = prefs.horizontal ? e.clientX - g.lastX : e.clientY - g.lastY;
      g.lastX = e.clientX;
      g.lastY = e.clientY;
      g.acc += travel;
      const step = stepPx();
      while (Math.abs(g.acc) >= step) {
        const dir = g.acc > 0 ? 1 : -1;
        // Natural, matching the two-finger gesture: content follows the finger.
        if (prefs.horizontal) onScroll(-dir, 0);
        else onScroll(0, -dir);
        g.acc -= dir * step;
        navigator.vibrate?.(3);
      }
    }
  };

  const end = (e: React.PointerEvent) => {
    if (gesture.current?.pointerId !== e.pointerId) return;
    gesture.current = null;
    setActive(false);
  };

  const Arrow = prefs.horizontal ? ChevronsLeftRight : ChevronsUpDown;

  return (
    <div
      className={`pointer-events-auto absolute -translate-x-1/2 -translate-y-1/2 select-none rounded-2xl border backdrop-blur-md transition-colors ${
        active
          ? "border-accent-3/80 bg-accent-3/25"
          : pinMode
            ? "border-accent-3/60 bg-black/50 ring-1 ring-accent-3/60"
            : "border-white/15 bg-black/40"
      }`}
      style={{
        left: `${prefs.x}%`,
        top: `${prefs.y}%`,
        width: `${prefs.w}%`,
        height: `${prefs.h}%`,
        opacity: active ? Math.min(1, prefs.opacity + 0.25) : prefs.opacity,
        touchAction: "none",
        zIndex: pinMode ? 40 : 30,
      }}
      title={pinMode ? "Drag to place · corner resizes · X hides" : "Drag here to scroll"}
      onPointerDown={(e) => begin(e, pinMode ? "move" : "scroll")}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
    >
      {/* Grip: a column of arrows so the affordance reads at a glance. */}
      <div
        className={`flex h-full w-full items-center justify-center gap-2 text-ink-dim ${
          prefs.horizontal ? "flex-row" : "flex-col"
        }`}
      >
        <Arrow className="h-4 w-4 opacity-70" />
        <div
          className={`rounded-full bg-white/20 ${prefs.horizontal ? "h-0.5 w-6" : "h-6 w-0.5"}`}
        />
        <Arrow className="h-4 w-4 opacity-70" />
      </div>

      {pinMode && (
        <>
          <button
            type="button"
            aria-label="Hide scroll strip"
            className="absolute -right-2 -top-2 grid h-6 w-6 place-items-center rounded-full border border-white/25 bg-black/80 text-ink"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
          >
            <X className="h-3 w-3" />
          </button>
          <div
            role="presentation"
            aria-label="Resize scroll strip"
            className="absolute -bottom-2 -right-2 h-6 w-6 cursor-se-resize rounded-full border border-accent-3/70 bg-black/80"
            style={{ touchAction: "none" }}
            onPointerDown={(e) => begin(e, "resize")}
            onPointerMove={onPointerMove}
            onPointerUp={end}
            onPointerCancel={end}
          />
        </>
      )}
    </div>
  );
}

/**
 * Free-floating pinned quick button. In Pin mode: drag to place, tap to unpin,
 * gear / long-press opens the style editor. Outside Pin mode: tap/hold fires.
 */
function PinnedButton({
  def,
  pinMode,
  style,
  reducedMotion,
  active,
  xPct,
  yPct,
  layerRef,
  onRun,
  onHoldDown,
  onHoldUp,
  onUnpin,
  onEdit,
  onMove,
}: {
  def: KeyDef;
  pinMode: boolean;
  style: PinStyle;
  reducedMotion: boolean;
  active?: boolean;
  xPct: number;
  yPct: number;
  layerRef: React.RefObject<HTMLDivElement | null>;
  onRun: () => void;
  onHoldDown?: () => void;
  onHoldUp?: () => void;
  onUnpin: () => void;
  onEdit: () => void;
  onMove: (xPct: number, yPct: number) => void;
}) {
  const holdable = (!!def.wire && !def.mod) || !!def.holdMouse;
  const holding = useRef(false);
  const drag = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
    longTimer: number | null;
  } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [rippling, setRippling] = useState(false);
  const motionCfg = pressMotion(style.anim, reducedMotion);
  const baseW = 44 * style.w * style.scale;
  const baseH = 36 * style.h * style.scale;

  const toPct = (clientX: number, clientY: number) => {
    const layer = layerRef.current;
    if (!layer) return { x: xPct, y: yPct };
    const r = layer.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return { x: xPct, y: yPct };
    return {
      x: clamp(((clientX - r.left) / r.width) * 100, 4, 96),
      y: clamp(((clientY - r.top) / r.height) * 100, 6, 94),
    };
  };

  const clearLong = () => {
    const d = drag.current;
    if (d?.longTimer != null) {
      window.clearTimeout(d.longTimer);
      d.longTimer = null;
    }
  };

  const showKeys = style.labelMode === "keys" || style.labelMode === "keys+label";
  const showLabel =
    style.labelMode === "label" ||
    style.labelMode === "keys+label" ||
    style.labelMode === "icon";
  const labelText = style.customLabel || def.label || (style.labelMode === "icon" ? def.keys[0] : undefined);

  const themeStyle: React.CSSProperties = {
    left: `${xPct}%`,
    top: `${yPct}%`,
    touchAction: "none",
    width: baseW,
    minHeight: baseH,
    opacity: active ? Math.min(1, style.opacity + 0.15) : style.opacity,
    background: style.theme.bg,
    borderColor: style.theme.border,
    color: style.theme.fg,
    boxShadow:
      active && (style.anim === "glow" || style.theme.accent)
        ? `0 0 18px ${style.theme.accent || "rgba(124,92,255,0.55)"}`
        : undefined,
  };

  return (
    <motion.button
      initial={{ opacity: 0, scale: 0.8 }}
      animate={{
        opacity: active ? 1 : style.opacity,
        scale: dragging ? 1.08 : 1,
      }}
      exit={{ opacity: 0, scale: 0.8 }}
      whileTap={pinMode ? undefined : motionCfg.whileTap}
      transition={pinMode ? { type: "spring", stiffness: 500, damping: 30 } : motionCfg.transition}
      style={themeStyle}
      className={`pointer-events-auto absolute flex -translate-x-1/2 -translate-y-1/2 flex-col items-center justify-center gap-0.5 border px-1.5 py-1 backdrop-blur ${
        pinMode ? "overflow-visible" : "overflow-hidden"
      } ${shapeClass(style.shape)} ${chromeClass(style.chrome, !!active)} ${
        pinMode ? "ring-1 ring-accent-3/60" : ""
      } ${dragging ? "z-50 shadow-glow" : pinMode ? "z-40" : "z-30"}`}
      title={
        pinMode
          ? `Drag to place · tap unpin · long-press edit ${def.keys.join(" + ")}`
          : holdable
            ? `${def.keys.join(" + ")} — press and hold`
            : `${def.keys.join(" + ")}${def.label ? ` (${def.label})` : ""}`
      }
      onPointerDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        if (style.anim === "ripple" && !reducedMotion) {
          setRippling(true);
          window.setTimeout(() => setRippling(false), 420);
        }
        if (pinMode) {
          drag.current = {
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            origX: xPct,
            origY: yPct,
            moved: false,
            longTimer: window.setTimeout(() => {
              const d = drag.current;
              if (!d || d.moved) return;
              d.moved = true; // swallow unpin on release
              navigator.vibrate?.(14);
              onEdit();
            }, 520),
          };
          return;
        }
        if (!holdable) return;
        holding.current = true;
        onHoldDown?.();
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d || d.pointerId !== e.pointerId) return;
        const dx = e.clientX - d.startX;
        const dy = e.clientY - d.startY;
        if (!d.moved && Math.hypot(dx, dy) < 8) return;
        if (!d.moved) {
          d.moved = true;
          clearLong();
          setDragging(true);
          navigator.vibrate?.(8);
        }
        const p = toPct(e.clientX, e.clientY);
        onMove(p.x, p.y);
      }}
      onPointerUp={(e) => {
        const d = drag.current;
        if (d && d.pointerId === e.pointerId) {
          clearLong();
          drag.current = null;
          setDragging(false);
          try {
            e.currentTarget.releasePointerCapture?.(e.pointerId);
          } catch {
            /* ignore */
          }
          if (!d.moved) onUnpin();
          return;
        }
        if (holding.current) {
          holding.current = false;
          try {
            e.currentTarget.releasePointerCapture?.(e.pointerId);
          } catch {
            /* ignore */
          }
          onHoldUp?.();
          return;
        }
        if (!holdable && !pinMode) onRun();
      }}
      onPointerCancel={() => {
        clearLong();
        drag.current = null;
        setDragging(false);
        if (!holding.current) return;
        holding.current = false;
        onHoldUp?.();
      }}
    >
      {rippling && (
        <motion.span
          aria-hidden
          className="pointer-events-none absolute inset-0 rounded-[inherit] bg-white/25"
          initial={{ scale: 0.4, opacity: 0.55 }}
          animate={{ scale: 1.6, opacity: 0 }}
          transition={{ duration: 0.4 }}
        />
      )}
      {/* Content zooms WITH the box. The box (baseW/baseH) already multiplies by
          style.scale, but the keycaps/labels inside are fixed-px type — so
          "scale" used to inflate an empty panel around an unchanged button face.
          transform-scale the content layer by the same factor; its pre-scale
          width is 1/scale of the box so truncation still clips at the visual
          edge. Corner badges (unpin/edit) stay outside — they're chrome, not
          button face, and must stay tappable at their normal size. */}
      <span
        className="pointer-events-none flex min-w-0 flex-col items-center justify-center gap-0.5"
        style={{
          width: `${100 / Math.max(0.1, style.scale)}%`,
          transform: `scale(${style.scale})`,
          transformOrigin: "center",
        }}
      >
        {showKeys && !(style.labelMode === "label" && labelText) && (
          <KeyCombo keys={def.keys} active={active} small />
        )}
        {showLabel && labelText && style.labelMode !== "keys" && (
          <span
            className={`max-w-full truncate px-0.5 font-800 leading-tight ${
              showKeys && style.labelMode === "keys+label" ? "text-[8px] text-ink-dim" : "text-[10px]"
            }`}
            style={{ color: style.theme.fg }}
          >
            {labelText}
          </span>
        )}
      </span>
      {pinMode && (
        <>
          <span className="pointer-events-none absolute -right-1.5 -top-1.5 z-[60] grid h-4 w-4 place-items-center rounded-full bg-accent-3 text-white shadow-float">
            <PinOff className="h-2.5 w-2.5" />
          </span>
          <span
            role="button"
            title="Edit look"
            className="absolute -bottom-1.5 -left-1.5 z-[60] grid h-5 w-5 place-items-center rounded-full border border-white/25 bg-black/90 text-ink-soft shadow-float"
            onPointerDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onEdit();
            }}
          >
            <SlidersHorizontal className="h-3 w-3" />
          </span>
        </>
      )}
    </motion.button>
  );
}
/** A tab in the always-visible bottom strip (icon only). */
function Tab({ onClick, active, title, children }: { onClick: () => void; active: boolean; title: string; children: React.ReactNode }) {
  return (
    <motion.button
      whileTap={{ scale: 0.9 }}
      // Don't take focus on tap: while the soft keyboard is up (ghost input
      // focused), a focus-stealing tap blurred the field, collapsed the keyboard,
      // and the resulting reflow often swallowed the tap entirely — panels felt
      // un-openable while typing. Cancelling pointerdown's default keeps the
      // ghost input focused (keyboard stays up); click still fires.
      onPointerDown={(e) => e.preventDefault()}
      onClick={onClick}
      title={title}
      className={`relative grid h-8 min-w-0 flex-1 place-items-center rounded-lg transition ${active ? "text-white" : "text-ink-dim active:bg-white/[0.06]"}`}
    >
      {active && (
        <motion.span
          layoutId="dockTabActive"
          className="absolute inset-0 rounded-lg bg-accent-3 shadow-glow"
          transition={{ type: "spring", stiffness: 500, damping: 34 }}
        />
      )}
      <span className="relative z-10">{children}</span>
    </motion.button>
  );
}
/**
 * Quest's one-shot right click: a dock tab, or a round button while the dock is
 * hidden. It arms the next tap on the PC screen rather than opening a panel, so it
 * draws its own pink highlight instead of pulling the shared dockTabActive pill
 * away from the open panel's tab.
 */
function RightClickButton({
  fab,
  armed,
  disabled,
  reducedMotion,
  onClick,
}: {
  fab?: boolean;
  armed: boolean;
  disabled: boolean;
  reducedMotion: boolean;
  onClick: () => void;
}) {
  const round = fab ? "rounded-full" : "rounded-lg";
  return (
    <motion.button
      type="button"
      {...(fab ? { initial: { scale: 0, opacity: 0 }, animate: { scale: 1, opacity: 1 } } : null)}
      whileTap={{ scale: 0.9 }}
      // Same reason as Tab: never take focus from the ghost input.
      onPointerDown={(e) => e.preventDefault()}
      onClick={onClick}
      disabled={disabled}
      aria-label="Right click"
      aria-pressed={armed}
      title={armed ? "Cancel right click" : "Right click: select, then tap a target on the PC screen"}
      className={`relative grid place-items-center transition-colors disabled:opacity-40 ${round} ${
        fab
          ? `pointer-events-auto ml-2 h-11 w-11 border shadow-float backdrop-blur ${armed ? "border-pink/60 text-white" : "border-white/15 bg-black/45 text-white/90"}`
          : `h-8 min-w-0 flex-1 ${armed ? "text-white" : "text-ink-dim active:bg-white/[0.06]"}`
      }`}
    >
      <AnimatePresence>
        {armed && (
          <motion.span
            key="fill"
            aria-hidden
            className={`absolute inset-0 bg-pink shadow-[0_0_18px_rgba(244,114,182,0.55)] ${round}`}
            initial={{ scale: 0.55, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={{ scale: 0.55, opacity: 0 }}
            transition={{ type: "spring", stiffness: 520, damping: 30 }}
          />
        )}
      </AnimatePresence>
      {armed && !reducedMotion && (
        <motion.span
          aria-hidden
          className={`pointer-events-none absolute inset-0 border-2 border-pink ${round}`}
          initial={{ scale: 1, opacity: 0.7 }}
          animate={{ scale: 1.4, opacity: 0 }}
          transition={{ duration: 1.25, repeat: Infinity, ease: "easeOut" }}
        />
      )}
      <motion.span
        className="relative z-10 block"
        animate={{ scale: armed ? 1.14 : 1 }}
        transition={{ type: "spring", stiffness: 600, damping: 18 }}
      >
        <MouseRight className={fab ? "h-5 w-5" : "h-4 w-4"} />
      </motion.span>
    </motion.button>
  );
}
/** Compact labelled slider for the single-row quality panel. */
function QSlider({ icon, label, min, max, step, value, fmt, onChange }: { icon: React.ReactNode; label: string; min: number; max: number; step: number; value: number; fmt: (v: number) => string; onChange: (v: number) => void }) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ bottom: number; left: number } | null>(null);
  useEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const place = () => {
      const r = rootRef.current?.getBoundingClientRect();
      if (!r) return;
      setPos({
        bottom: Math.max(8, window.innerHeight - r.top + 6),
        left: Math.min(Math.max(8, r.left - 8), Math.max(8, window.innerWidth - 60)),
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);
  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        onPointerDown={(e) => e.preventDefault()}
        onClick={() => setOpen((v) => !v)}
        title={`${label}: ${fmt(value)}`}
        className={`flex h-8 min-w-10 flex-col items-center justify-center rounded-lg px-1 text-[8px] font-700 leading-none ${open ? "bg-accent-3 text-white" : "bg-white/[0.04] text-ink-dim"}`}
      >
        {icon}
        <span className="mt-0.5 max-w-11 truncate">{label}</span>
      </button>
      {typeof document !== "undefined" && createPortal(
        <AnimatePresence>
          {open && pos && (
            <motion.div
              initial={{ opacity: 0, y: 6, scale: 0.92 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 6, scale: 0.92 }}
              className="fixed z-[100] flex flex-col items-center gap-1.5 rounded-2xl border border-white/15 bg-black/90 px-2.5 py-2 shadow-float backdrop-blur-md"
              style={{ bottom: pos.bottom, left: pos.left }}
            >
              <span className="text-[9px] font-800 text-ink-dim">{label}</span>
              <span className="text-[10px] font-800 tabular-nums text-white">{fmt(value)}</span>
              <div className="relative flex h-28 w-10 items-center justify-center">
                <input
                  type="range"
                  min={min}
                  max={max}
                  step={step}
                  value={value}
                  onPointerDown={(e) => e.stopPropagation()}
                  onChange={(e) => onChange(Number(e.target.value))}
                  onInput={(e) => onChange(Number((e.target as HTMLInputElement).value))}
                  className="h-2 w-24 cursor-pointer accent-accent-3"
                  style={{ transform: "rotate(-90deg)" }}
                  aria-label={label}
                />
              </div>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body,
      )}
    </div>
  );
}
