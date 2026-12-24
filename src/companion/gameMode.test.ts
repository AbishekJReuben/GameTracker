import { beforeEach, expect, it } from "vitest";
import { XB } from "./gamepad";
import { BASE_LAYOUTS, defaultGameConfig, GameEngine, KEYS, LookStick, PAD, readGameConfig, saveGameConfig, usesPad } from "./gameMode";
import type { ControlMsg } from "./links";

beforeEach(() => localStorage.clear());

function rig(pad: boolean) {
  let t = 1000;
  let open = true;
  const sent: ControlMsg[] = [];
  const e = new GameEngine((m) => (open ? (sent.push(m), true) : false), () => t);
  e.setPad(pad);
  const step = (ms = 16) => {
    t += ms;
    e.tick();
  };
  return { e, sent, step, wait: (ms: number) => (t += ms), cut: (v: boolean) => (open = !v), take: () => sent.splice(0) };
}
const pads = (m: ControlMsg[]) => m.filter((x): x is Extract<ControlMsg, { type: "gamepad" }> => x.type === "gamepad");

it("plugs in a centred pad, then sends fire, aim, sprint and both sticks together", () => {
  const r = rig(true);
  r.step();
  expect(r.take()).toEqual([{ type: "gamepad", buttons: 0, lx: 0, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0 }]);
  r.e.press("fire", { pad: "RT", key: "Left mouse" });
  r.e.press("aim", { pad: "LT", key: "Right mouse" });
  r.e.setStick(0, 1, true);
  r.e.look(40, -20);
  r.step();
  const last = pads(r.take()).slice(-1)[0];
  expect(last).toMatchObject({ buttons: XB.A, lx: 0, ly: 1, lt: 1, rt: 1 });
  expect(last.rx).toBeGreaterThan(0.2);
  expect(last.ry).toBeGreaterThan(0.2); // finger up = look up = positive on a pad
  r.e.stop();
  expect(r.take().slice(-2)).toEqual([{ type: "gamepad", buttons: 0, lx: 0, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0 }, { type: "gamepadstop" }]);
});
it("keeps a tap down long enough for a game to see it, on both outputs", () => {
  const pad = rig(true);
  pad.step();
  pad.take();
  pad.e.press("x", { pad: "X", key: "Space" });
  pad.wait(5);
  pad.e.release("x");
  expect(pads(pad.take()).map((m) => m.buttons)).toEqual([XB.X]);
  pad.step(30);
  expect(pad.take()).toEqual([]);
  pad.step(30);
  expect(pads(pad.take()).map((m) => m.buttons)).toEqual([0]);

  const kbm = rig(false);
  kbm.e.press("fire", { pad: "RT", key: "Left mouse" });
  kbm.wait(5);
  kbm.e.release("fire");
  expect(kbm.take()).toEqual([{ type: "down", button: "left" }]);
  kbm.step(60);
  expect(kbm.take()).toEqual([{ type: "up", button: "left" }]);
});
it("maps the joystick to WASD and looking to real relative movement without losing fractions", () => {
  const r = rig(false);
  r.e.setStick(-0.7, 0.7, true);
  r.step();
  expect(r.take()).toEqual(expect.arrayContaining([{ type: "pkeydown", code: "KeyW" }, { type: "pkeydown", code: "KeyA" }, { type: "pkeydown", code: "ShiftLeft" }]));
  r.e.setStick(1, 0, false);
  r.step();
  expect(r.take()).toEqual(expect.arrayContaining([{ type: "pkeyup", code: "KeyW" }, { type: "pkeyup", code: "KeyA" }, { type: "pkeyup", code: "ShiftLeft" }, { type: "pkeydown", code: "KeyD" }]));
  let total = 0;
  for (let i = 0; i < 100; i++) {
    r.e.look(0.1, 0);
    r.step();
    for (const m of r.take()) if (m.type === "moverel") total += m.dx;
  }
  expect(total).toBeGreaterThanOrEqual(23);
  expect(total).toBeLessThanOrEqual(24);
});
it("holds a key two buttons share until both let go", () => {
  const r = rig(false);
  r.e.press("hand", { pad: "A", key: "Shift" });
  r.e.setStick(0, 1, true);
  r.wait(100);
  r.take();
  r.e.release("hand");
  r.step();
  expect(r.take()).not.toContainEqual({ type: "pkeyup", code: "ShiftLeft" });
  r.e.setStick(0, 0, false);
  r.step();
  expect(r.take()).toContainEqual({ type: "pkeyup", code: "ShiftLeft" });
});
it("retries a release the link refused, and pings a held pad before the PC centres it", () => {
  const r = rig(false);
  r.e.press("w", { pad: "A", key: "Space" });
  r.wait(100);
  r.cut(true);
  r.e.release("w");
  r.cut(false);
  r.take();
  r.step();
  expect(r.take()).toEqual([{ type: "pkeyup", code: "Space" }]);

  const p = rig(true);
  p.e.press("gas", { pad: "RT", key: "Left mouse" });
  p.take();
  for (let i = 0; i < 100; i++) p.step();
  const n = pads(p.take());
  expect(n.length).toBeGreaterThanOrEqual(3);
  expect(n.every((m) => m.rt === 1)).toBe(true);
});
it("pays out finger travel as stick time: same distance, same turn, and it stops soon after", () => {
  const turn = (chunk: number, n: number) => {
    const s = new LookStick();
    let sum = 0;
    for (let i = 0; i < n + 60; i++) {
      if (i < n) s.add(chunk, 0);
      sum += s.take(1 / 60)[0] / 60;
    }
    return sum;
  };
  expect(turn(0.002, 50)).toBeCloseTo(0.1, 3);
  expect(turn(0.02, 5)).toBeCloseTo(0.1, 3);
  const s = new LookStick();
  s.add(5, 0);
  let frames = 0;
  while (s.take(1 / 60)[0] > 0) frames++;
  expect(frames).toBeLessThanOrEqual(15);
});
it("ships layouts whose buttons send something real, don't overlap, and fit a 16:9 phone", () => {
  for (const [id, list] of Object.entries(BASE_LAYOUTS)) {
    const W = 693;
    const at = list.map((b) => ({ ...b, cx: b.left ? b.x : W - b.x }));
    for (const b of at) {
      expect(PAD[b.pad], `${id}/${b.id}`).toBeTruthy();
      expect(KEYS[b.key], `${id}/${b.id}`).toBeTruthy();
      expect(b.cx - b.r, `${id}/${b.id} left`).toBeGreaterThanOrEqual(0);
      expect(b.cx + b.r, `${id}/${b.id} right`).toBeLessThanOrEqual(W);
      expect(b.y - b.r, `${id}/${b.id} bottom`).toBeGreaterThanOrEqual(0);
      expect(b.y + b.r, `${id}/${b.id} under the top bar`).toBeLessThanOrEqual(334);
      for (const o of at) if (o.id !== b.id) expect(Math.hypot(b.cx - o.cx, b.y - o.y), `${id}: ${b.id} and ${o.id}`).toBeGreaterThanOrEqual(b.r + o.r);
    }
  }
  expect(new Set(BASE_LAYOUTS.xbox.map((b) => b.pad))).toEqual(new Set(Object.keys(PAD).filter((p) => p !== "LS + RS")));
});
it("remembers the layout and survives a damaged save", () => {
  const c = defaultGameConfig();
  c.layout = "car";
  c.out = "kbm";
  c.layouts.car[0].x = 90;
  saveGameConfig(c);
  expect(readGameConfig()).toEqual(c);
  localStorage.setItem("gt.remote.gameMode", JSON.stringify({ layout: "nope", look: "fast", layouts: { foot: [{ id: "a", pad: "??", key: "Space" }, null], car: 3 } }));
  expect(readGameConfig()).toEqual({ ...defaultGameConfig(), layouts: { ...defaultGameConfig().layouts, foot: [] } });
  localStorage.setItem("gt.remote.gameMode", "{");
  expect(readGameConfig()).toEqual(defaultGameConfig());
  expect(usesPad({ out: "kbm", layout: "xbox" })).toBe(true);
});
