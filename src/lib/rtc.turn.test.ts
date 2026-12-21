import { afterEach, describe, expect, it, vi } from "vitest";

import { defaultIceServers, parseTurnServers, prefetchTurn, resetTurnCache, turnEndpoint } from "./rtc";

const CF = {
  iceServers: [
    { urls: ["stun:stun.cloudflare.com:3478"] },
    {
      urls: ["turn:turn.cloudflare.com:3478?transport=udp", "turns:turn.cloudflare.com:443?transport=tcp"],
      username: "user",
      credential: "pass",
    },
  ],
  ttl: 86400,
};

afterEach(() => {
  resetTurnCache();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("turnEndpoint", () => {
  it("maps the signaling socket URL to /turn over http(s)", () => {
    expect(turnEndpoint("wss://discovery.chilloutgamestudio.com/ws")).toBe("https://discovery.chilloutgamestudio.com/turn");
    expect(turnEndpoint("ws://127.0.0.1:8080/ws?room=x")).toBe("http://127.0.0.1:8080/turn");
    expect(turnEndpoint("not a url")).toBeNull();
  });
});

describe("parseTurnServers", () => {
  it("keeps only TURN urls that come with credentials", () => {
    expect(parseTurnServers(CF)).toEqual([
      {
        urls: ["turn:turn.cloudflare.com:3478?transport=udp", "turns:turn.cloudflare.com:443?transport=tcp"],
        username: "user",
        credential: "pass",
      },
    ]);
    expect(parseTurnServers({ iceServers: [{ urls: "turn:x:3478" }] })).toEqual([]);
    expect(parseTurnServers({})).toEqual([]);
    expect(parseTurnServers(null)).toEqual([]);
  });
});

describe("prefetchTurn", () => {
  it("adds fetched relays to the ICE list and reuses the cache", async () => {
    const fetchMock = vi.fn(async (_url: string) => new Response(JSON.stringify(CF), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(defaultIceServers().some((s) => String(s.urls).includes("turn:"))).toBe(false);
    await prefetchTurn("wss://example.test/ws");
    const relays = defaultIceServers().filter((s) => s.username === "user");
    expect(relays).toHaveLength(1);
    await prefetchTurn("wss://example.test/ws");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("https://example.test/turn");
  });

  it("falls back to STUN only when /turn is unconfigured or down", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ iceServers: [], ttl: 0 }))));
    await prefetchTurn("wss://example.test/ws");
    expect(defaultIceServers().every((s) => String(s.urls).startsWith("stun:"))).toBe(true);

    resetTurnCache();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    await prefetchTurn("wss://example.test/ws");
    expect(defaultIceServers().every((s) => String(s.urls).startsWith("stun:"))).toBe(true);
  });

  it("never holds a connection longer than the wait cap", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    let done = false;
    void prefetchTurn("wss://example.test/ws").then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(2600);
    expect(done).toBe(true);
  });
});
