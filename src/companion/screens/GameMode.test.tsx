import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ControlMsg, RemoteLink } from "../links";
import { defaultGameConfig, readGameConfig, saveGameConfig } from "../gameMode";
import { XB } from "../gamepad";
import { GameMode, type GameModeProps } from "./GameMode";

let sent: ControlMsg[] = [];
const link = { send: (m: ControlMsg) => (sent.push(m), true) } as unknown as RemoteLink;
const base: GameModeProps = { link, connected: true, padAvailable: true, hasAudio: true, soundOn: false, onToggleSound: vi.fn(), onExit: vi.fn() };
const frames = (ms = 90) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
/** 844 × 390, so one layout unit is one pixel. */
const touch = (type: string, id: number, x: number, y: number) => {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
  Object.defineProperties(e, { pointerId: { value: id }, pointerType: { value: "touch" } });
  fireEvent(screen.getByTestId("game-mode").firstElementChild!, e);
};
const pads = () => sent.filter((m): m is Extract<ControlMsg, { type: "gamepad" }> => m.type === "gamepad");
const lastPad = () => pads().slice(-1)[0];

beforeEach(() => {
  sent = [];
  localStorage.clear();
  vi.clearAllMocks();
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(844);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(390);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("moves, looks and fires at once, then centres and unplugs the pad on exit", async () => {
  const view = render(<GameMode {...base} />);
  await frames(40);
  expect(lastPad()).toMatchObject({ buttons: 0, lx: 0, ly: 0, rt: 0 });
  touch("pointerdown", 1, 120, 280);
  touch("pointermove", 1, 120, 170); // well past the ring: sprint
  touch("pointerdown", 2, 844 - 116, 390 - 122); // Fire
  touch("pointermove", 2, 844 - 86, 390 - 122); // keep dragging to aim
  await frames(20);
  expect(lastPad()).toMatchObject({ buttons: XB.A, ly: 1, rt: 1 });
  expect(pads().some((p) => p.rx > 0.2)).toBe(true);
  touch("pointerup", 1, 120, 170);
  touch("pointerup", 2, 844 - 86, 390 - 122);
  await frames();
  expect(lastPad()).toMatchObject({ buttons: 0, lx: 0, ly: 0, rx: 0, rt: 0 });
  fireEvent.click(screen.getByRole("button", { name: "Back to desktop controls" }));
  expect(base.onExit).toHaveBeenCalledOnce();
  view.unmount();
  expect(sent.slice(-1)[0]).toEqual({ type: "gamepadstop" });
});
it("offers a full Xbox layout that is a controller even in keyboard + mouse mode", async () => {
  saveGameConfig({ ...defaultGameConfig(), out: "kbm" });
  render(<GameMode {...base} />);
  await frames(30);
  expect(pads()).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Xbox" }));
  touch("pointerdown", 1, 844 - 104, 390 - 168); // Y
  await frames(20);
  expect(lastPad().buttons).toBe(XB.Y);
  for (const id of ["a", "b", "x", "lt", "rt", "lb", "rb", "ls", "rs", "up", "down", "left", "right", "view", "menu"]) expect(screen.getByTestId(`gm-${id}`)).toBeInTheDocument();
});
it("sends keys and relative mouse movement in keyboard + mouse mode, never a pad", async () => {
  saveGameConfig({ ...defaultGameConfig(), out: "kbm" });
  render(<GameMode {...base} />);
  touch("pointerdown", 1, 120, 280);
  touch("pointermove", 1, 120, 230);
  touch("pointerdown", 2, 500, 200);
  touch("pointermove", 2, 540, 190);
  await frames(40);
  expect(sent).toContainEqual({ type: "pkeydown", code: "KeyW" });
  const moved = sent.filter((m): m is Extract<ControlMsg, { type: "moverel" }> => m.type === "moverel").reduce((a, m) => [a[0] + m.dx, a[1] + m.dy], [0, 0]);
  expect(moved).toEqual([96, -24]);
  expect(pads()).toEqual([]);
});
it("lets go of everything when the app loses focus or the link drops", async () => {
  saveGameConfig({ ...defaultGameConfig(), out: "kbm" });
  const view = render(<GameMode {...base} />);
  touch("pointerdown", 1, 844 - 50, 390 - 68); // Jump
  await frames();
  sent = [];
  fireEvent.blur(window);
  await frames(30);
  expect(sent).toContainEqual({ type: "pkeyup", code: "Space" });
  touch("pointerdown", 2, 844 - 50, 390 - 68);
  await frames();
  view.rerender(<GameMode {...base} connected={false} />);
  expect(screen.getByRole("status")).toHaveTextContent("Reconnecting");
  sent = [];
  view.rerender(<GameMode {...base} connected />);
  await frames(30);
  expect(sent.some((m) => m.type === "pkeydown")).toBe(false);
});
it("switches between on foot and driving when you get in or out", async () => {
  render(<GameMode {...base} />);
  touch("pointerdown", 1, 844 - 198, 390 - 142);
  await frames();
  touch("pointerup", 1, 844 - 198, 390 - 142);
  await frames(120);
  expect(screen.getByRole("button", { name: "Driving" })).toHaveAttribute("aria-pressed", "true");
  expect(lastPad().buttons).toBe(0);
});
it("locks aim on a tap when asked to", async () => {
  saveGameConfig({ ...defaultGameConfig(), aimLock: true });
  render(<GameMode {...base} />);
  const tap = () => { touch("pointerdown", 1, 844 - 106, 390 - 214); touch("pointerup", 1, 844 - 106, 390 - 214); };
  tap();
  await frames();
  expect(lastPad().lt).toBe(1);
  tap();
  await frames();
  expect(lastPad().lt).toBe(0);
});
it("edits a layout: move, remap, resize, undo, remove, add, and remembers it", async () => {
  render(<GameMode {...base} />);
  fireEvent.click(screen.getByRole("button", { name: "Edit layout" }));
  sent = [];
  touch("pointerdown", 1, 844 - 50, 390 - 68);
  touch("pointermove", 1, 844 - 250, 390 - 168);
  touch("pointerup", 1, 844 - 250, 390 - 168);
  const jump = () => readGameConfig().layouts.foot.find((b) => b.id === "jump");
  expect(jump()).toMatchObject({ x: 250, y: 168 });
  fireEvent.change(screen.getByLabelText("Sends"), { target: { value: "LS + RS" } });
  expect(jump()!.pad).toBe("LS + RS");
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(jump()!.pad).toBe("X");
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(jump()).toMatchObject({ x: 50, y: 68 });
  touch("pointerdown", 2, 844 - 50, 390 - 68);
  touch("pointerup", 2, 844 - 50, 390 - 68);
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  expect(jump()).toBeUndefined();
  fireEvent.click(screen.getByRole("button", { name: "Add button" }));
  expect(readGameConfig().layouts.foot.slice(-1)[0]).toMatchObject({ pad: "RS", label: "RS" });
  await frames(30);
  expect(pads().every((p) => p.buttons === 0 && !p.rt)).toBe(true);
});
it("says what is missing when the PC can't make a pad, and offers the other output", () => {
  render(<GameMode {...base} padAvailable={false} />);
  expect(screen.getByRole("status")).toHaveTextContent("ViGEmBus");
  fireEvent.click(screen.getByRole("button", { name: "Use keyboard + mouse" }));
  expect(readGameConfig().out).toBe("kbm");
  expect(screen.queryByRole("status")).toBeNull();
});
