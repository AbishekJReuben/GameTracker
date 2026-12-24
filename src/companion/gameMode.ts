/**
 * Game mode, without its UI: the button layouts, and the engine that turns thumbs
 * into what a game reads.
 *
 * Two outputs. "pad" drives the PC's virtual Xbox controller (best for GTA VI,
 * whose emulator expects one). "kbm" sends physical keys by position plus REAL
 * relative mouse movement: games ignore the absolute positions the desktop
 * controls send, which is why the camera never turned.
 *
 * The engine works by difference: it derives everything that should be held right
 * now and sends only what changed. A dropped message is simply still a difference
 * on the next tick, and nothing can be left pressed.
 */
import type { ControlMsg } from "./links";
import { XB } from "./gamepad";

export type GameOut = "pad" | "kbm";
export type GameLayoutId = "foot" | "car" | "xbox" | "menu";
export const GAME_LAYOUTS: { id: GameLayoutId; label: string }[] = [
  { id: "foot", label: "On foot" },
  { id: "car", label: "Driving" },
  { id: "xbox", label: "Xbox" },
  { id: "menu", label: "Menus" },
];

type PadTarget = { bits: number } | { trigger: "lt" | "rt" };
export const PAD: Record<string, PadTarget> = {
  A: { bits: XB.A },
  B: { bits: XB.B },
  X: { bits: XB.X },
  Y: { bits: XB.Y },
  LB: { bits: XB.LB },
  RB: { bits: XB.RB },
  LT: { trigger: "lt" },
  RT: { trigger: "rt" },
  LS: { bits: XB.LTHUMB },
  RS: { bits: XB.RTHUMB },
  "LS + RS": { bits: XB.LTHUMB | XB.RTHUMB },
  "D-pad up": { bits: XB.UP },
  "D-pad down": { bits: XB.DOWN },
  "D-pad left": { bits: XB.LEFT },
  "D-pad right": { bits: XB.RIGHT },
  Menu: { bits: XB.START },
  View: { bits: XB.BACK },
};

/** Key names → `KeyboardEvent.code`, or `mouse:<button>`. */
export const KEYS: Record<string, string> = {
  "Left mouse": "mouse:left",
  "Right mouse": "mouse:right",
  "Middle mouse": "mouse:middle",
  Space: "Space",
  Shift: "ShiftLeft",
  Ctrl: "ControlLeft",
  Alt: "AltLeft",
  Tab: "Tab",
  "Caps Lock": "CapsLock",
  Esc: "Escape",
  Enter: "Enter",
  Backspace: "Backspace",
  ...Object.fromEntries([..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((c) => [c, `Key${c}`])),
  ...Object.fromEntries([..."1234567890"].map((c) => [c, `Digit${c}`])),
  "Up arrow": "ArrowUp",
  "Down arrow": "ArrowDown",
  "Left arrow": "ArrowLeft",
  "Right arrow": "ArrowRight",
  F1: "F1",
  F10: "F10",
};

export interface GameButton {
  id: string;
  label: string;
  icon: string;
  /** Centre, in layout units (the screen is 390 tall): from the right edge, or
   *  from the left when `left` is set, so both thumbs keep their reach on any width. */
  x: number;
  left?: boolean;
  /** Centre from the bottom. */
  y: number;
  /** Radius. */
  r: number;
  pad: string;
  key: string;
  role?: "fire" | "aim";
}

type Extra = Partial<Pick<GameButton, "left" | "role">>;
const b = (id: string, label: string, icon: string, x: number, y: number, r: number, pad: string, key: string, extra?: Extra): GameButton => ({
  id, label, icon, x, y, r, pad, key, ...extra,
});
const L: Extra = { left: true };

/** Xbox mapping from the MiniXS help text: A sprint/handbrake, X jump, B reload,
 *  Y vehicle, LB weapon wheel, RB cover, LS crouch/horn, D-pad up phone. */
export const BASE_LAYOUTS: Record<GameLayoutId, GameButton[]> = {
  foot: [
    b("fire", "", "crosshair", 116, 122, 40, "RT", "Left mouse", { role: "fire" }),
    b("aim", "Aim", "scan", 106, 214, 31, "LT", "Right mouse", { role: "aim" }),
    b("jump", "Jump", "arrow-up", 50, 68, 27, "X", "Space"),
    b("cover", "Cover", "shield", 46, 142, 25, "RB", "Q"),
    b("reload", "Reload", "refresh", 180, 64, 25, "B", "R"),
    b("crouch", "Crouch", "chevrons-down", 118, 38, 25, "LS", "Ctrl"),
    b("car", "Get in", "car", 198, 142, 27, "Y", "F"),
    b("wheel", "Weapons", "wheel", 46, 214, 27, "LB", "Tab"),
    b("use", "Interact", "hand", 182, 210, 25, "D-pad right", "E"),
    b("phone", "Phone", "phone", 50, 250, 25, "D-pad up", "Up arrow", L),
    b("pause", "Pause", "pause", 112, 268, 23, "Menu", "Esc", L),
  ],
  car: [
    b("gas", "Gas", "chevrons-up", 68, 98, 42, "RT", "Left mouse"),
    b("brake", "Brake", "stop", 160, 76, 34, "LT", "Right mouse"),
    b("hand", "Handbrake", "parking", 160, 162, 31, "A", "Shift"),
    b("shoot", "Shoot", "crosshair", 70, 198, 31, "RB", "Q", { role: "fire" }),
    b("horn", "Horn", "horn", 230, 120, 25, "LS", "Ctrl"),
    b("out", "Get out", "log-out", 144, 236, 25, "Y", "F"),
    b("radio", "Radio", "radio", 216, 196, 25, "D-pad left", "Left arrow"),
    b("view", "Camera", "video", 50, 250, 25, "View", "V", L),
    b("pause", "Pause", "pause", 112, 268, 23, "Menu", "Esc", L),
  ],
  xbox: [
    b("a", "A", "", 104, 70, 28, "A", "Space"),
    b("b", "B", "", 55, 119, 28, "B", "R"),
    b("x", "X", "", 153, 119, 28, "X", "E"),
    b("y", "Y", "", 104, 168, 28, "Y", "F"),
    b("rt", "RT", "", 60, 262, 32, "RT", "Left mouse", { role: "fire" }),
    b("rb", "RB", "", 134, 250, 27, "RB", "Q"),
    b("rs", "RS", "", 200, 62, 24, "RS", "C"),
    b("lt", "LT", "", 60, 262, 32, "LT", "Right mouse", { left: true, role: "aim" }),
    b("lb", "LB", "", 134, 250, 27, "LB", "Tab", L),
    b("ls", "LS", "", 216, 40, 24, "LS", "Ctrl", L),
    b("up", "", "chevron-up", 300, 130, 23, "D-pad up", "Up arrow", L),
    b("down", "", "chevron-down", 300, 50, 23, "D-pad down", "Down arrow", L),
    b("left", "", "chevron-left", 260, 90, 23, "D-pad left", "Left arrow", L),
    b("right", "", "chevron-right", 340, 90, 23, "D-pad right", "Right arrow", L),
    b("view", "View", "", 396, 40, 23, "View", "V", L),
    b("menu", "Menu", "", 450, 40, 23, "Menu", "Esc", L),
  ],
  menu: [
    b("ok", "Select", "check", 60, 96, 36, "A", "Enter"),
    b("back", "Back", "undo", 148, 72, 30, "B", "Backspace"),
    b("tabL", "", "chevron-left", 150, 190, 28, "LB", "Q"),
    b("tabR", "", "chevron-right", 62, 190, 28, "RB", "E"),
    b("start", "Pause", "pause", 230, 60, 25, "Menu", "Esc"),
  ],
};

export interface GameConfig {
  layout: GameLayoutId;
  out: GameOut;
  /** Look speed, percent. */
  look: number;
  /** Look speed while an aim button is held, percent. */
  aimLook: number;
  opacity: number;
  /** The joystick appears where the thumb lands. */
  floating: boolean;
  aimLock: boolean;
  showSent: boolean;
  layouts: Record<GameLayoutId, GameButton[]>;
}

export const cloneLayouts = (l: Record<GameLayoutId, GameButton[]>) =>
  JSON.parse(JSON.stringify(l)) as Record<GameLayoutId, GameButton[]>;

export const defaultGameConfig = (): GameConfig => ({
  layout: "foot",
  out: "pad",
  look: 100,
  aimLook: 55,
  opacity: 80,
  floating: true,
  aimLock: false,
  showSent: false,
  layouts: cloneLayouts(BASE_LAYOUTS),
});

const STORE = "gt.remote.gameMode";
const num = (v: unknown, lo: number, hi: number, fallback: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;

function readButton(raw: unknown): GameButton | null {
  const o = raw as Partial<GameButton> | null;
  if (!o || typeof o !== "object" || typeof o.id !== "string" || typeof o.pad !== "string" || typeof o.key !== "string") return null;
  if (typeof PAD[o.pad] !== "object" || typeof KEYS[o.key] !== "string") return null;
  return {
    id: o.id,
    label: typeof o.label === "string" ? o.label.slice(0, 24) : "",
    icon: typeof o.icon === "string" ? o.icon : "",
    x: num(o.x, 0, 2000, 100),
    y: num(o.y, 0, 2000, 100),
    r: num(o.r, 18, 70, 26),
    pad: o.pad,
    key: o.key,
    ...(o.left === true ? { left: true } : null),
    ...(o.role === "fire" || o.role === "aim" ? { role: o.role } : null),
  };
}

export function readGameConfig(): GameConfig {
  const d = defaultGameConfig();
  try {
    const o = JSON.parse(localStorage.getItem(STORE) ?? "null") as Partial<GameConfig> | null;
    if (!o || typeof o !== "object") return d;
    for (const { id } of GAME_LAYOUTS) {
      const saved = o.layouts?.[id];
      if (Array.isArray(saved)) d.layouts[id] = saved.map(readButton).filter((v): v is GameButton => v !== null);
    }
    return {
      layout: GAME_LAYOUTS.some((l) => l.id === o.layout) ? o.layout! : d.layout,
      out: o.out === "kbm" ? "kbm" : "pad",
      look: num(o.look, 20, 300, d.look),
      aimLook: num(o.aimLook, 10, 200, d.aimLook),
      opacity: num(o.opacity, 20, 100, d.opacity),
      floating: o.floating !== false,
      aimLock: o.aimLock === true,
      showSent: o.showSent === true,
      layouts: d.layouts,
    };
  } catch {
    return d;
  }
}
export function saveGameConfig(c: GameConfig) {
  try {
    localStorage.setItem(STORE, JSON.stringify(c));
  } catch {
    /* storage full or blocked: the layout just isn't remembered */
  }
}

/** The plain Xbox layout is a controller whatever the output setting says. */
export const usesPad = (c: Pick<GameConfig, "out" | "layout">) => c.out === "pad" || c.layout === "xbox";

/**
 * Finger travel → right stick. A stick sets a turning SPEED, a finger covers a
 * DISTANCE, so distance is banked as "seconds of full stick" and paid out: a slow
 * drag gives a small deflection, a flick holds full stick until it is paid.
 */
export class LookStick {
  private x = 0;
  private y = 0;
  /** At most this much is owed, so the camera stops soon after the finger does. */
  static readonly MAX_OWED = 0.22;
  add(dx: number, dy: number) {
    this.x += dx;
    this.y += dy;
    const m = Math.hypot(this.x, this.y);
    if (m > LookStick.MAX_OWED) {
      this.x *= LookStick.MAX_OWED / m;
      this.y *= LookStick.MAX_OWED / m;
    }
  }
  clear() {
    this.x = this.y = 0;
  }
  /** Deflection for the next `dt` seconds, x right / y down, magnitude 0..1. */
  take(dt: number): [number, number] {
    const m = Math.hypot(this.x, this.y);
    if (m < 1e-5 || dt <= 0) {
      this.clear();
      return [0, 0];
    }
    const mag = Math.min(1, m / dt);
    const ux = this.x / m;
    const uy = this.y / m;
    const paid = Math.min(m, mag * dt);
    this.x -= ux * paid;
    this.y -= uy * paid;
    return [ux * mag, uy * mag];
  }
}

/** Games ignore roughly the first quarter of a stick; start past it so a small
 *  push already does something. */
export function pastDeadzone(x: number, y: number, dead: number): [number, number] {
  const m = Math.hypot(x, y);
  if (m < 0.02) return [0, 0];
  const out = dead + (1 - dead) * Math.min(1, m);
  return [(x / m) * out, (y / m) * out];
}

/** A press shorter than this can fall between two frames of the game. */
export const MIN_HOLD_MS = 60;
const HEARTBEAT_MS = 400;
/** One full stick-second turns the camera about as far as this many units of drag. */
const UNITS_PER_STICK_SECOND = 620;
const MOUSE_COUNTS_PER_UNIT = 2.4;
const r3 = (n: number) => Math.round(n * 1000) / 1000 || 0;

type Press = { pad: string; key: string; at: number; releaseAt: number | null };
type PadState = Omit<Extract<ControlMsg, { type: "gamepad" }>, "type">;

export class GameEngine {
  private pressed = new Map<string, Press>();
  private sentKeys = new Set<string>();
  private stick = { x: 0, y: 0, run: false };
  private lookStick = new LookStick();
  private right: [number, number] = [0, 0];
  private mouse = { x: 0, y: 0 };
  private lastPad = "";
  private lastPadAt = -Infinity;
  private lastTick = 0;
  private padLive = false;
  /** null until chosen: a keyboard + mouse session must never flash a pad at the
   *  game, which would switch its on-screen prompts. */
  private padMode: boolean | null = null;

  constructor(
    private send: (m: ControlMsg) => boolean,
    private now: () => number = () => performance.now(),
  ) {}

  /** Choose the output. Everything held is let go first. */
  setPad(pad: boolean) {
    if (pad === this.padMode) return;
    if (this.padMode !== null) this.releaseAll();
    if (!pad) this.unplug();
    this.padMode = pad;
    this.flush();
  }

  press(id: string, bind: { pad: string; key: string }) {
    this.pressed.set(id, { pad: bind.pad, key: bind.key, at: this.now(), releaseAt: null });
    this.flush();
  }
  release(id: string) {
    const p = this.pressed.get(id);
    if (!p) return;
    const due = p.at + MIN_HOLD_MS;
    if (this.now() >= due) this.pressed.delete(id);
    else p.releaseAt = due;
    this.flush();
  }
  /** x right, y up, both -1..1. */
  setStick(x: number, y: number, run: boolean) {
    const changed = run !== this.stick.run;
    this.stick = { x, y, run };
    if (changed) this.flush();
  }
  /** Finger travel in layout units, already scaled by look speed. y down. */
  look(dx: number, dy: number) {
    if (this.padMode) this.lookStick.add(dx / UNITS_PER_STICK_SECOND, dy / UNITS_PER_STICK_SECOND);
    else {
      this.mouse.x += dx * MOUSE_COUNTS_PER_UNIT;
      this.mouse.y += dy * MOUSE_COUNTS_PER_UNIT;
    }
  }
  /** Once per display frame. */
  tick() {
    const now = this.now();
    const dt = Math.min(0.05, Math.max(0.004, (now - this.lastTick) / 1000));
    this.lastTick = now;
    for (const [id, p] of this.pressed) if (p.releaseAt != null && now >= p.releaseAt) this.pressed.delete(id);
    this.right = this.padMode ? this.lookStick.take(dt) : [0, 0];
    this.flush();
    const dx = Math.trunc(this.mouse.x);
    const dy = Math.trunc(this.mouse.y);
    if ((dx || dy) && !this.padMode) {
      // Keep the fraction (slow aiming), but never replay a move that was refused.
      this.mouse.x -= dx;
      this.mouse.y -= dy;
      this.send({ type: "moverel", dx, dy });
    }
  }
  releaseAll() {
    this.pressed.clear();
    this.stick = { x: 0, y: 0, run: false };
    this.lookStick.clear();
    this.right = [0, 0];
    this.mouse = { x: 0, y: 0 };
    this.flush();
  }
  /** The PC let go of everything itself (link dropped): start from nothing held. */
  forget() {
    this.sentKeys.clear();
    this.lastPad = "";
    this.padLive = false;
    this.releaseAll();
  }
  stop() {
    this.releaseAll();
    this.unplug();
  }
  private unplug() {
    if (this.padLive) this.send({ type: "gamepadstop" });
    this.padLive = false;
    this.lastPad = "";
  }

  private wantedKeys(): Set<string> {
    const want = new Set<string>();
    if (this.padMode !== false) return want;
    const { x, y, run } = this.stick;
    if (y > 0.38) want.add("KeyW");
    if (y < -0.38) want.add("KeyS");
    if (x < -0.38) want.add("KeyA");
    if (x > 0.38) want.add("KeyD");
    if (run) want.add("ShiftLeft");
    for (const p of this.pressed.values()) if (KEYS[p.key]) want.add(KEYS[p.key]);
    return want;
  }
  private padState(): PadState {
    let buttons = this.stick.run ? XB.A : 0;
    let lt = 0;
    let rt = 0;
    for (const p of this.pressed.values()) {
      const t = PAD[p.pad];
      if (!t) continue;
      if ("bits" in t) buttons |= t.bits;
      else if (t.trigger === "lt") lt = 1;
      else rt = 1;
    }
    const [lx, ly] = pastDeadzone(this.stick.x, this.stick.y, 0.22);
    const [rx, ry] = pastDeadzone(this.right[0], -this.right[1], 0.2);
    return { buttons, lx: r3(lx), ly: r3(ly), rx: r3(rx), ry: r3(ry), lt, rt };
  }
  private flush() {
    const want = this.wantedKeys();
    for (const k of [...this.sentKeys]) if (!want.has(k) && this.sendKey(k, false)) this.sentKeys.delete(k);
    for (const k of want) if (!this.sentKeys.has(k) && this.sendKey(k, true)) this.sentKeys.add(k);
    if (!this.padMode) return;
    const state = this.padState();
    const sig = JSON.stringify(state);
    const now = this.now();
    // The PC centres a pad it hasn't heard from for 1.5 s, so a held one pings.
    if (sig === this.lastPad && now - this.lastPadAt < HEARTBEAT_MS) return;
    if (this.send({ type: "gamepad", ...state })) {
      this.lastPad = sig;
      this.lastPadAt = now;
      this.padLive = true;
    }
  }
  private sendKey(k: string, down: boolean): boolean {
    if (k.startsWith("mouse:")) return this.send({ type: down ? "down" : "up", button: k.slice(6) });
    return this.send({ type: down ? "pkeydown" : "pkeyup", code: k });
  }

  /** What is being sent, in words, for the on-screen readout. */
  describe(): string {
    if (this.padMode) {
      const s = this.padState();
      const out: string[] = [];
      if (s.lx || s.ly) out.push(`left stick ${s.lx.toFixed(1)}, ${s.ly.toFixed(1)}`);
      if (s.rx || s.ry) out.push(`right stick ${s.rx.toFixed(1)}, ${s.ry.toFixed(1)}`);
      if (this.stick.run) out.push("A");
      for (const p of this.pressed.values()) out.push(p.pad);
      return out.join(" + ") || "nothing";
    }
    const names = [...this.sentKeys].map((c) => Object.keys(KEYS).find((n) => KEYS[n] === c) ?? c);
    return names.join(" + ") || "nothing";
  }
}
