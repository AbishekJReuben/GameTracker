/**
 * Shared WebRTC helpers for GameTracker Remote's "connect from anywhere" mode.
 *
 * Both peers run in a webview and use the browser-native RTCPeerConnection, so
 * there's no native WebRTC dependency. They meet through the signaling server
 * (a room keyed by a short connection code) to exchange SDP + ICE, then talk
 * peer-to-peer over data channels:
 *   - "screen"  : host → guest, base64 JPEG frames
 *   - "control" : guest → host, input events (JSON)
 *   - "data"    : request/response for stats (JSON, id-correlated)
 *
 * The desktop app is the **host** (it has the screen + input); the phone is the
 * **guest**. The host creates the channels and the offer.
 */

export type Role = "host" | "guest";

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/**
 * TURN relay servers from the signaling server's `/turn` endpoint (Cloudflare
 * TURN, short-lived credentials). A relay is what makes a session work when no
 * direct path can form: a phone behind carrier-grade NAT or on a network that
 * blocks UDP (BSNL Wi-Fi was the reported case). The free public relay these
 * clients used to carry, openrelay.metered.ca, was shut down (its name now
 * resolves to 192.0.2.1 / 100::1), so those networks just failed.
 *
 * Cached per page until shortly before the credentials expire. Callers await
 * `prefetchTurn(signalUrl)` before building a peer; `defaultIceServers` stays
 * synchronous and adds whatever is cached.
 */
let turnCache: { servers: RTCIceServer[]; expiresAt: number } | null = null;
let turnInflight: Promise<void> | null = null;
/** Refetch when less than this much validity is left. */
const TURN_REFRESH_MS = 60 * 60 * 1000;
/** Never hold up a connection longer than this waiting for `/turn`. */
const TURN_FETCH_WAIT_MS = 2500;
/** After a failed or empty answer, ask again no sooner than this. */
const TURN_RETRY_MS = 60 * 1000;
let turnRetryAt = 0;

export function turnEndpoint(signalUrl: string): string | null {
  try {
    const u = new URL(signalUrl);
    u.protocol = u.protocol === "wss:" ? "https:" : u.protocol === "ws:" ? "http:" : u.protocol;
    u.pathname = "/turn";
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

/** Only well-formed TURN entries; STUN is already in the base list. */
export function parseTurnServers(body: unknown): RTCIceServer[] {
  const list = (body as { iceServers?: unknown })?.iceServers;
  if (!Array.isArray(list)) return [];
  const out: RTCIceServer[] = [];
  for (const s of list) {
    if (!s || typeof s !== "object") continue;
    const { urls, username, credential } = s as { urls?: unknown; username?: unknown; credential?: unknown };
    const all = (Array.isArray(urls) ? urls : [urls]).filter((u): u is string => typeof u === "string");
    const turn = all.filter((u) => /^turns?:/i.test(u));
    if (!turn.length || typeof username !== "string" || typeof credential !== "string") continue;
    out.push({ urls: turn, username, credential });
  }
  return out;
}

export function prefetchTurn(signalUrl: string): Promise<void> {
  const now = Date.now();
  if (turnCache && turnCache.expiresAt - now > TURN_REFRESH_MS) return Promise.resolve();
  if (now < turnRetryAt) return Promise.resolve();
  const url = turnEndpoint(signalUrl);
  if (!url || typeof fetch !== "function") return Promise.resolve();
  if (!turnInflight) {
    turnInflight = (async () => {
      const ctl = typeof AbortController === "function" ? new AbortController() : null;
      const timer = ctl ? setTimeout(() => ctl.abort(), 8000) : null;
      try {
        const res = await fetch(url, { cache: "no-store", signal: ctl?.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { ttl?: number };
        const servers = parseTurnServers(body);
        const ttlMs = Math.max(0, Number(body?.ttl) || 0) * 1000;
        if (servers.length && ttlMs > 0) turnCache = { servers, expiresAt: Date.now() + ttlMs };
        else turnRetryAt = Date.now() + TURN_RETRY_MS;
      } catch (e) {
        console.warn("[rtc] TURN servers unavailable:", e);
        turnRetryAt = Date.now() + TURN_RETRY_MS;
      } finally {
        if (timer) clearTimeout(timer);
        turnInflight = null;
      }
    })();
  }
  // Wait briefly: a slow answer still lands in the cache for the next attempt.
  return Promise.race([turnInflight, new Promise<void>((r) => setTimeout(r, TURN_FETCH_WAIT_MS))]);
}

/** Cached relay servers that are still valid (for diagnostics and tests). */
export function cachedTurnServers(): RTCIceServer[] {
  return turnCache && turnCache.expiresAt > Date.now() ? turnCache.servers : [];
}

/** Test hook. */
export function resetTurnCache(): void {
  turnCache = null;
  turnInflight = null;
  turnRetryAt = 0;
}

/**
 * Default ICE servers: several public STUN endpoints for reliable candidate
 * gathering, plus the TURN relay from `/turn` when one has been fetched, so the
 * link still forms when a direct P2P path can't (symmetric NAT / CGNAT /
 * restrictive firewalls). Extra servers (e.g. a private TURN) can be appended
 * by the caller.
 */
export function defaultIceServers(extra?: IceServer[]): RTCIceServer[] {
  const base: RTCIceServer[] = [
    // Cloudflare's STUN is fast and highly available; Google's are the usual
    // fallbacks. More reflexive servers = a better chance of a direct P2P path
    // (which is lower-latency and drops far less than a relayed one).
    { urls: "stun:stun.cloudflare.com:3478" },
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun2.l.google.com:19302" },
    { urls: "stun:stun3.l.google.com:19302" },
    { urls: "stun:stun4.l.google.com:19302" },
    // Relay, used only when no direct candidate pair works.
    ...cachedTurnServers(),
  ];
  return extra && extra.length ? [...base, ...(extra as RTCIceServer[])] : base;
}

export type SignalMsg =
  | { type: "peer-joined"; role?: string }
  | { type: "peer-left" }
  | { type: "room-full" }
  // The server evicted this socket because a newer same-role peer joined the
  // room. A live recipient must STAND DOWN (newest wins): auto-reconnecting
  // would evict the newcomer right back and the two peers would trade the room
  // in an endless connect→evict loop.
  | { type: "replaced" }
  // `sid` tags the offer's session so the guest can tell an ICE-restart
  // renegotiation of the *current* session (apply in place, keep auth+decoder)
  // apart from a brand-new session (full rebuild). Absent on legacy hosts.
  | { type: "offer"; sdp: string; sid?: string }
  | { type: "answer"; sdp: string; sid?: string }
  | { type: "candidate"; candidate: RTCIceCandidateInit; sid?: string }
  // A fresh guest signaling incarnation asks the host for an offer explicitly.
  // Unlike peer-joined, this is never echoed by the server when only the host
  // socket reconnects, so it distinguishes a new phone peer from a healthy
  // session that merely survived a signaling blip.
  | { type: "ready"; nonce: string }
  | { type: "ping" };

/** Thin wrapper over the signaling WebSocket for one room. */
export class Signaling {
  private ws: WebSocket | null = null;
  private handlers: ((m: SignalMsg) => void | Promise<void>)[] = [];
  private openResolvers: (() => void)[] = [];
  private closeHandlers: (() => void)[] = [];
  private pingTimer: number | null = null;
  /**
   * WebSocket invokes async message callbacks without awaiting them. SDP and ICE
   * messages are order-dependent, so serialize their handlers explicitly: a
   * candidate that follows an offer must never race setRemoteDescription(), and
   * an answer must finish before later candidates are applied.
   */
  private messageChain: Promise<void> = Promise.resolve();

  constructor(private url: string, private room: string, private role: Role) {}

  connect(): Promise<void> {
    const base = this.url.replace(/^http/i, "ws").replace(/\/+$/, "");
    const u = `${base}/ws?room=${encodeURIComponent(this.room)}&role=${this.role}`;
    this.ws = new WebSocket(u);
    this.ws.onmessage = (ev) => {
      try {
        const m = JSON.parse(typeof ev.data === "string" ? ev.data : "") as SignalMsg;
        this.messageChain = this.messageChain
          .then(async () => {
            for (const handler of [...this.handlers]) await handler(m);
          })
          .catch((error) => {
            // Keep the chain usable after one malformed/stale negotiation message.
            console.warn("[remote] signaling message failed:", error);
          });
      } catch {
        /* ignore non-JSON */
      }
    };
    this.ws.onclose = () => {
      this.stopPing();
      this.closeHandlers.forEach((h) => h());
    };
    return new Promise((resolve, reject) => {
      if (!this.ws) return reject(new Error("no socket"));
      this.ws.onopen = () => {
        // Keep the socket (and any proxy in between) from idling out: once the
        // WebRTC link is up nothing else flows here, and cloud proxies commonly
        // kill WebSockets after ~60s of silence — which used to cascade into a
        // full session rebuild. The relayed ping is ignored by the other peer.
        this.startPing();
        this.openResolvers.forEach((r) => r());
        resolve();
      };
      this.ws.onerror = () => reject(new Error("Couldn't reach the signaling server."));
    });
  }

  /** Raw WebSocket state for diagnostics ("open" / "connecting" / "closed" / "none"). */
  get state(): string {
    switch (this.ws?.readyState) {
      case WebSocket.CONNECTING:
        return "connecting";
      case WebSocket.OPEN:
        return "open";
      case WebSocket.CLOSING:
        return "closing";
      case WebSocket.CLOSED:
        return "closed";
      default:
        return "none";
    }
  }

  onMessage(h: (m: SignalMsg) => void | Promise<void>) {
    this.handlers.push(h);
  }

  /** Fires when the signaling socket closes (used to auto-reconnect). */
  onClose(h: () => void) {
    this.closeHandlers.push(h);
  }

  send(m: SignalMsg) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  private startPing() {
    this.stopPing();
    this.pingTimer = window.setInterval(() => this.send({ type: "ping" }), 20000);
  }

  private stopPing() {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  close() {
    this.stopPing();
    this.ws?.close();
    this.ws = null;
  }
}

/** Wire a peer connection's ICE candidates out through signaling. */
export function pipeIce(pc: RTCPeerConnection, sig: Signaling, sid?: string) {
  pc.onicecandidate = (e) => {
    if (e.candidate) sig.send({ type: "candidate", candidate: e.candidate.toJSON(), sid });
  };
}

/**
 * Give the ICE agent a short bounded window to place pooled/fast STUN candidates
 * into `localDescription`, then return that current SDP snapshot. Trickle ICE
 * continues normally after the deadline. Sending the original createOffer()/
 * createAnswer() object can omit candidates gathered during setLocalDescription.
 */
export async function gatheredLocalSdp(
  pc: RTCPeerConnection,
  maxWaitMs = 250,
): Promise<string> {
  if (pc.iceGatheringState !== "complete" && maxWaitMs > 0) {
    await new Promise<void>((resolve) => {
      let timer = 0;
      const finish = () => {
        pc.removeEventListener("icegatheringstatechange", onGathering);
        if (timer) window.clearTimeout(timer);
        resolve();
      };
      const onGathering = () => {
        if (pc.iceGatheringState === "complete") finish();
      };
      pc.addEventListener("icegatheringstatechange", onGathering);
      timer = window.setTimeout(finish, maxWaitMs);
      // Gathering may have completed between the first check and listener setup.
      onGathering();
    });
  }
  return pc.localDescription?.sdp ?? "";
}
