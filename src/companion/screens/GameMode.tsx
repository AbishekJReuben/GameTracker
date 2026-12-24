/**
 * Game mode: the full-screen thumb controls over the live picture. Everything
 * about WHAT is sent lives in `gameMode.ts`; this file is touch handling, the
 * layouts on screen, and the two sheets (feel, edit).
 *
 * The stick, the look drag and the readout are painted straight to the DOM: a
 * thumb moves at the display's rate and React must not render at that rate.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp, Car, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronsDown, ChevronsUp, ChevronUp, CircleDotDashed,
  CircleParking, Crosshair, Hand, LogOut, Megaphone, Monitor, Move, OctagonX, Pause, Radio, RefreshCw, Scan, Shield,
  SlidersHorizontal, Smartphone, Undo2, Video, Volume2, VolumeX, type LucideIcon,
} from "lucide-react";
import type { RemoteLink } from "../links";
import {
  BASE_LAYOUTS, cloneLayouts, GAME_LAYOUTS, GameEngine, KEYS, PAD, readGameConfig, saveGameConfig, usesPad,
  type GameButton, type GameConfig, type GameLayoutId,
} from "../gameMode";
import "./gameMode.css";

const ICONS: Record<string, LucideIcon> = {
  crosshair: Crosshair, scan: Scan, "arrow-up": ArrowUp, shield: Shield, refresh: RefreshCw, "chevrons-down": ChevronsDown,
  car: Car, wheel: CircleDotDashed, hand: Hand, phone: Smartphone, "chevrons-up": ChevronsUp, stop: OctagonX,
  parking: CircleParking, horn: Megaphone, "log-out": LogOut, radio: Radio, video: Video, check: Check, undo: Undo2,
  "chevron-left": ChevronLeft, "chevron-right": ChevronRight, "chevron-up": ChevronUp, "chevron-down": ChevronDown, pause: Pause,
};

function Icon({ name }: { name: string }) {
  const I = ICONS[name];
  return I ? <I aria-hidden /> : null;
}

const BADGE: Record<string, string> = { "D-pad up": "▲", "D-pad down": "▼", "D-pad left": "◀", "D-pad right": "▶", "LS + RS": "LS+RS" };

const RING = 60;
/** Where the joystick rests, in layout units from the bottom left. */
const REST = { x: 122, y: 112 };
const TAP_MS = 220;
const TAP_SLOP = 10;

type Pointer =
  | { kind: "stick" }
  | { kind: "button"; button: GameButton; x: number; y: number }
  | { kind: "look"; x: number; y: number; at: number; travel: number }
  | { kind: "move"; id: string; dx: number; dy: number; moved: boolean };

export interface GameModeProps {
  link: RemoteLink;
  connected: boolean;
  /** Whether the PC can create a virtual Xbox pad; null = not answered yet. */
  padAvailable: boolean | null;
  hasAudio: boolean;
  soundOn: boolean;
  onToggleSound(): void;
  onExit(): void;
}

export function GameMode({ link, connected, padAvailable, hasAudio, soundOn, onToggleSound, onExit }: GameModeProps) {
  const [cfg, setCfgState] = useState<GameConfig>(readGameConfig);
  const cfgRef = useRef(cfg);
  const setCfg = (next: GameConfig) => {
    cfgRef.current = next;
    setCfgState(next);
    saveGameConfig(next);
  };
  const patch = (p: Partial<GameConfig>) => setCfg({ ...cfgRef.current, ...p });

  const [size, setSize] = useState({ w: 844, h: 390 });
  const u = Math.max(0.3, Math.min(size.h / 390, size.w / 640));
  const [sheet, setSheet] = useState<"feel" | "edit" | null>(null);
  const editing = sheet === "edit";
  const [pick, setPick] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [down, setDown] = useState<ReadonlySet<string>>(new Set());
  const [undo, setUndo] = useState<Record<GameLayoutId, GameButton[]>[]>([]);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const ringRef = useRef<HTMLDivElement | null>(null);
  const nubRef = useRef<HTMLSpanElement | null>(null);
  const sentRef = useRef<HTMLDivElement | null>(null);
  const pointers = useRef(new Map<number, Pointer>());
  const stick = useRef<{ x: number; y: number; run: boolean } | null>(null);

  const linkRef = useRef(link);
  linkRef.current = link;
  const engine = useMemo(() => new GameEngine((m) => linkRef.current.send(m)), []);
  const pad = usesPad(cfg);
  const buttons = cfg.layouts[cfg.layout];

  // ---- geometry (CSS px inside the stage) ----
  const cx = (b: GameButton) => (b.left ? b.x * u : size.w - b.x * u);
  const cy = (b: GameButton) => size.h - b.y * u;
  const hit = (x: number, y: number): GameButton | null => {
    let best: GameButton | null = null;
    let d = 1;
    for (const b of buttons) {
      const q = Math.hypot(x - cx(b), y - cy(b)) / (b.r * u * 1.12);
      if (q < d) {
        d = q;
        best = b;
      }
    }
    return best;
  };
  const at = (e: { clientX: number; clientY: number }): [number, number] => {
    const r = stageRef.current!.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };

  useLayoutEffect(() => {
    const el = stageRef.current!;
    const measure = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 0 && h > 0) setSize((p) => (p.w === w && p.h === h ? p : { w, h }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const paintStick = (x: number, y: number, run: boolean) => {
    const ring = ringRef.current;
    if (!ring || !nubRef.current) return;
    const o = stick.current ?? { x: REST.x * u, y: size.h - REST.y * u };
    ring.style.left = `${o.x}px`;
    ring.style.top = `${o.y}px`;
    ring.classList.toggle("run", run);
    nubRef.current.style.left = `${50 + x * 42}%`;
    nubRef.current.style.top = `${50 - y * 42}%`;
  };
  useLayoutEffect(() => {
    if (!stick.current) paintStick(0, 0, false);
  });

  const letGo = () => {
    pointers.current.clear();
    stick.current = null;
    engine.releaseAll();
    setDown(new Set());
    setDragging(false);
    paintStick(0, 0, false);
  };

  // ---- lifecycle ----
  useEffect(() => {
    engine.setPad(pad);
    // Keyboard + mouse: put the cursor on the screen being watched once, so clicks
    // go to the game, then drop that position; from here on it's movement only.
    if (!pad && connected) {
      link.send({ type: "move", x: 0.5, y: 0.5 });
      link.send({ type: "moverel", dx: 0, dy: 0 });
    }
  }, [pad, connected, engine, link]);
  useEffect(() => {
    // The PC releases a session's keys and pad when the link drops.
    if (!connected) {
      letGo();
      engine.forget();
      return;
    }
    link.send({ type: "gamepadprobe" });
    let raf = 0;
    const frame = () => {
      engine.tick();
      const el = sentRef.current;
      if (el) {
        const text = `Sending: ${engine.describe()}`;
        if (el.textContent !== text) el.textContent = text;
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, engine, link]);
  useEffect(() => {
    const away = () => letGo();
    const hidden = () => document.hidden && letGo();
    window.addEventListener("blur", away);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("blur", away);
      document.removeEventListener("visibilitychange", hidden);
      engine.stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine]);

  // ---- touch ----
  const buzz = (ms: number) => navigator.vibrate?.(ms);
  const mark = (id: string, on: boolean) =>
    setDown((prev) => {
      if (prev.has(id) === on) return prev;
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  /** Ids held right now, readable inside handlers without waiting for a render. */
  const heldRef = useRef(new Set<string>());
  heldRef.current = new Set(down);
  const press = (b: GameButton) => {
    heldRef.current.add(b.id);
    engine.press(b.id, b);
    mark(b.id, true);
  };
  const release = (b: GameButton) => {
    heldRef.current.delete(b.id);
    engine.release(b.id);
    mark(b.id, false);
  };
  const steer = (x: number, y: number) => {
    const o = stick.current!;
    let dx = (x - o.x) / (RING * u);
    let dy = (o.y - y) / (RING * u);
    const m = Math.hypot(dx, dy);
    const run = cfg.layout === "foot" && m > 1.35;
    if (run && !o.run) buzz(12);
    o.run = run;
    if (m > 1) {
      dx /= m;
      dy /= m;
    }
    engine.setStick(dx, dy, run);
    paintStick(dx, dy, run);
  };
  const setLayout = (id: GameLayoutId) => {
    letGo();
    setPick(null);
    patch({ layout: id });
  };

  const onDown = (e: React.PointerEvent) => {
    if ((e.target as Element).closest("button,.gm-sheet,.gm-note")) return;
    e.preventDefault();
    try {
      stageRef.current!.setPointerCapture(e.pointerId);
    } catch {
      /* pointer already gone */
    }
    const [x, y] = at(e);
    const b = hit(x, y);
    if (editing) {
      setPick(b?.id ?? null);
      if (b) {
        pointers.current.set(e.pointerId, { kind: "move", id: b.id, dx: cx(b) - x, dy: cy(b) - y, moved: false });
      }
      return;
    }
    if (sheet) {
      setSheet(null);
      return;
    }
    if (b) {
      buzz(8);
      pointers.current.set(e.pointerId, { kind: "button", button: b, x, y });
      if (b.role === "aim" && cfg.aimLock && heldRef.current.has(b.id)) release(b);
      else press(b);
      return;
    }
    if (x < size.w * 0.42 && y > size.h * 0.2 && !stick.current) {
      const reach = RING * u;
      stick.current = cfg.floating
        ? { x: Math.max(x, reach * 0.9), y: Math.min(y, size.h - reach * 0.8), run: false }
        : { x: REST.x * u, y: size.h - REST.y * u, run: false };
      pointers.current.set(e.pointerId, { kind: "stick" });
      steer(x, y);
      return;
    }
    pointers.current.set(e.pointerId, { kind: "look", x, y, at: e.timeStamp, travel: 0 });
  };

  const onMove = (e: React.PointerEvent) => {
    const p = pointers.current.get(e.pointerId);
    if (!p) return;
    const [x, y] = at(e);
    if (p.kind === "stick") return steer(x, y);
    if (p.kind === "move") {
      const b0 = buttons.find((b) => b.id === p.id);
      if (!b0) return;
      if (!p.moved) {
        // A tap only selects; a finger always wobbles a little.
        if (Math.hypot(x + p.dx - cx(b0), y + p.dy - cy(b0)) < 5 * u) return;
        p.moved = true;
        remember();
        setDragging(true);
      }
      const bx = x + p.dx;
      const by = y + p.dy;
      const left = bx < size.w / 2;
      return editButton(p.id, (b) => {
        const nx = Math.min(size.w / u - b.r, Math.max(b.r, (left ? bx : size.w - bx) / u));
        const ny = Math.min(size.h / u - 60 - b.r, Math.max(b.r, (size.h - by) / u));
        const { left: _drop, ...rest } = b;
        return { ...rest, x: Math.round(nx), y: Math.round(ny), ...(left ? { left: true } : null) };
      });
    }
    const dx = x - p.x;
    const dy = y - p.y;
    p.x = x;
    p.y = y;
    if (p.kind === "look") p.travel += Math.hypot(dx, dy);
    const aiming = buttons.some((b) => b.role === "aim" && heldRef.current.has(b.id));
    const k = (aiming ? cfg.aimLook : cfg.look) / 100 / u;
    engine.look(dx * k, dy * k);
  };

  const onUp = (e: React.PointerEvent) => {
    const p = pointers.current.get(e.pointerId);
    if (!p) return;
    pointers.current.delete(e.pointerId);
    if (p.kind === "stick") {
      stick.current = null;
      engine.setStick(0, 0, false);
      paintStick(0, 0, false);
    } else if (p.kind === "button") {
      const b = p.button;
      if (b.role === "aim" && cfg.aimLock) return;
      release(b);
      // Getting in or out swaps the buttons under your thumbs too.
      if (e.type === "pointerup" && (b.id === "car" || b.id === "out")) {
        window.setTimeout(() => setLayout(b.id === "car" ? "car" : "foot"), 80);
      }
    } else if (p.kind === "look") {
      // Menus with a mouse: drag moves the cursor, a tap clicks it.
      if (!pad && cfg.layout === "menu" && e.type === "pointerup" && p.travel < TAP_SLOP && e.timeStamp - p.at < TAP_MS) {
        engine.press("tap", { pad: "A", key: "Left mouse" });
        engine.release("tap");
      }
    } else setDragging(false);
  };

  // ---- editing ----
  const remember = () => {
    // Snapshot now: the updater runs later, after the change it has to undo.
    const before = cloneLayouts(cfgRef.current.layouts);
    setUndo((prev) => [...prev.slice(-39), before]);
  };
  const setButtons = (next: GameButton[]) =>
    patch({ layouts: { ...cfgRef.current.layouts, [cfgRef.current.layout]: next } });
  const editButton = (id: string, change: (b: GameButton) => GameButton) =>
    setButtons(cfgRef.current.layouts[cfgRef.current.layout].map((b) => (b.id === id ? change(b) : b)));
  const picked = buttons.find((b) => b.id === pick) ?? null;
  const nameOf = (b: GameButton) => b.label || (b.role === "fire" ? "Fire" : b.pad);
  const openEdit = () => {
    letGo();
    setPick(null);
    setSheet(editing ? null : "edit");
  };
  const addButton = () => {
    remember();
    const id = `own-${Date.now()}`;
    setButtons([...buttons, { id, label: pad ? "RS" : "G", icon: "", x: Math.round(size.w / u / 2), y: 150, r: 26, pad: "RS", key: "G" }]);
    setPick(id);
  };

  const Seg = <T extends string>({ label, value, options, onPick }: { label: string; value: T; options: [T, string][]; onPick: (v: T) => void }) => (
    <div className="gm-row">
      <span>{label}</span>
      <span className="gm-seg" role="group" aria-label={label}>
        {options.map(([v, t]) => (
          <button key={v} type="button" aria-pressed={v === value} onClick={() => { letGo(); onPick(v); }}>
            {t}
          </button>
        ))}
      </span>
    </div>
  );
  const slider = (label: string, value: number, min: number, max: number, set: (v: number) => void) => (
    <label className="gm-row">
      {label}
      <input type="range" min={min} max={max} value={value} onChange={(e) => set(+e.target.value)} />
    </label>
  );

  return (
    <div
      className="gm"
      data-testid="game-mode"
      role="application"
      aria-label="Game controls"
      style={{ "--u": `${u}px`, "--op": cfg.opacity / 100 } as React.CSSProperties}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div ref={stageRef} className={`gm-stage${editing ? " editing" : ""}`}>
        <div ref={ringRef} className="gm-ring" aria-hidden>
          <span ref={nubRef} />
          <em>Sprint</em>
        </div>
        {buttons.map((b) => (
          <div
            key={b.id}
            data-testid={`gm-${b.id}`}
            data-pad={pad ? b.pad : undefined}
            className={`gm-btn${b.left ? " left" : ""}${b.r > 34 ? " big" : ""}${b.icon ? "" : " plain"}${b.role === "fire" ? " fire" : ""}${down.has(b.id) ? " down" : ""}${editing && pick === b.id ? " pick" : ""}`}
            style={{
              [b.left ? "left" : "right"]: b.x * u,
              bottom: b.y * u,
              width: b.r * 2 * u,
              height: b.r * 2 * u,
            }}
          >
            <Icon name={b.icon} />
            {b.label && <b>{b.label}</b>}
            {pad && b.icon && cfg.layout !== "xbox" && <i>{BADGE[b.pad] ?? b.pad}</i>}
          </div>
        ))}

        <div className="gm-bar" style={{ left: 16 * u }}>
          <button type="button" onClick={onExit} aria-label="Back to desktop controls">
            <Monitor aria-hidden /> Desktop
          </button>
        </div>
        <div className="gm-bar gm-mid" role="group" aria-label="Layout">
          {GAME_LAYOUTS.map((l) => (
            <button key={l.id} type="button" aria-pressed={cfg.layout === l.id} onClick={() => setLayout(l.id)}>
              {l.label}
            </button>
          ))}
        </div>
        <div className="gm-bar" style={{ right: 16 * u }}>
          {hasAudio && (
            <button type="button" onClick={onToggleSound} aria-label={soundOn ? "Mute PC sound" : "Play PC sound"} aria-pressed={soundOn}>
              {soundOn ? <Volume2 aria-hidden /> : <VolumeX aria-hidden />}
            </button>
          )}
          <button type="button" onClick={() => { letGo(); setSheet(sheet === "feel" ? null : "feel"); }} aria-label="Feel settings" aria-pressed={sheet === "feel"}>
            <SlidersHorizontal aria-hidden />
          </button>
          <button type="button" onClick={openEdit} aria-label="Edit layout" aria-pressed={editing}>
            <Move aria-hidden />
          </button>
        </div>

        {!connected ? (
          <div className="gm-note" role="status">Reconnecting to your PC…</div>
        ) : pad && padAvailable === false && !sheet ? (
          <div className="gm-note" role="status">
            This PC can&apos;t make an Xbox pad: it needs the free ViGEmBus driver (vigembus.com).
            <button type="button" onClick={() => patch({ out: "kbm", layout: cfg.layout === "xbox" ? "foot" : cfg.layout })}>
              Use keyboard + mouse
            </button>
          </div>
        ) : size.h > size.w && !sheet ? (
          <div className="gm-note" role="status">Turn your phone sideways for full-size controls.</div>
        ) : null}

        {cfg.showSent && !sheet && <div ref={sentRef} className="gm-sent">Sending: nothing</div>}

        {sheet === "feel" && (
          <div className="gm-sheet" role="dialog" aria-label="Feel settings">
            {Seg({ label: "Send as", value: cfg.out, options: [["pad", "Xbox pad"], ["kbm", "Keyboard + mouse"]], onPick: (out) => patch({ out }) })}
            {slider("Look speed", cfg.look, 20, 300, (look) => patch({ look }))}
            {slider("Look speed while aiming", cfg.aimLook, 10, 200, (aimLook) => patch({ aimLook }))}
            {slider("Button opacity", cfg.opacity, 20, 100, (opacity) => patch({ opacity }))}
            {Seg({ label: "Joystick", value: cfg.floating ? "float" : "fixed", options: [["float", "Follows thumb"], ["fixed", "Fixed"]], onPick: (v) => patch({ floating: v === "float" }) })}
            {Seg({ label: "Aim button", value: cfg.aimLock ? "lock" : "hold", options: [["hold", "Hold"], ["lock", "Tap to lock"]], onPick: (v) => patch({ aimLock: v === "lock" }) })}
            {Seg({ label: "Show what's sent", value: cfg.showSent ? "on" : "off", options: [["off", "Off"], ["on", "On"]], onPick: (v) => patch({ showSent: v === "on" }) })}
            <button type="button" className="done" onClick={() => setSheet(null)}>Done</button>
          </div>
        )}
        {editing && (
          <div className={`gm-sheet${dragging ? " away" : ""}`} role="dialog" aria-label="Edit layout">
            <div className="gm-row">
              <span>{picked ? nameOf(picked) : "Drag any button to move it. Tap one to change it."}</span>
              {!picked && <button type="button" onClick={addButton}>Add button</button>}
            </div>
            {picked && (
              <>
                <label className="gm-row">
                  Sends
                  <select
                    value={pad ? picked.pad : picked.key}
                    onChange={(e) => {
                      const value = e.target.value;
                      remember();
                      editButton(picked.id, (b) => ({
                        ...b,
                        [pad ? "pad" : "key"]: value,
                        // A button with no icon is named after what it sends.
                        ...(b.icon ? null : { label: value }),
                      }));
                    }}
                  >
                    {Object.keys(pad ? PAD : KEYS).map((v) => <option key={v}>{v}</option>)}
                  </select>
                </label>
                <label className="gm-row">
                  Size
                  <input
                    type="range"
                    min={20}
                    max={60}
                    value={picked.r}
                    onPointerDown={remember}
                    onChange={(e) => { const r = +e.target.value; editButton(picked.id, (b) => ({ ...b, r })); }}
                  />
                </label>
              </>
            )}
            <div className="gm-row">
              <button
                type="button"
                disabled={!undo.length}
                onClick={() => {
                  const last = undo[undo.length - 1];
                  if (!last) return;
                  setUndo(undo.slice(0, -1));
                  setPick(null);
                  patch({ layouts: last });
                }}
              >
                Undo
              </button>
              <button type="button" disabled={!picked} onClick={() => { remember(); setButtons(buttons.filter((b) => b.id !== pick)); setPick(null); }}>
                Remove
              </button>
              <button type="button" onClick={() => { remember(); setButtons(cloneLayouts(BASE_LAYOUTS)[cfg.layout]); setPick(null); }}>
                Reset
              </button>
              <button type="button" className="done" onClick={() => { setPick(null); setSheet(null); }}>Done</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
