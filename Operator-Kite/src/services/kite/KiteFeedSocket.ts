/**
 * Kite live market-data WebSocket client.
 *
 * Mirrors the surface the app's market-data layer already uses (ref-counted owners, 250 ms micro-batches, telemetry,
 * watchdog, backoff reconnect) and adds Kite's per-instrument subscription modes (ltp / quote / full).
 *
 * Protocol (https://kite.trade/docs/connect/v3/websocket/):
 *   send    {"a":"subscribe","v":[tokens]}   {"a":"unsubscribe","v":[tokens]}   {"a":"mode","v":[mode,[tokens]]}
 *   receive binary frames (market data, 1-byte heartbeat) and text frames ({type: order | error | message}).
 * Up to 3000 instruments per connection.
 */

import { AppState, type AppStateStatus } from 'react-native';
import {
  buildModeMessage,
  buildSubscribeMessage,
  buildUnsubscribeMessage,
  decodeKiteFrame,
  parseKiteTextMessage,
  type KiteTickPacket,
} from './KiteBinaryCodec';
import { KITE_MAX_SUBSCRIPTIONS, type KiteMode } from './kiteConstants';
import { kiteVault, type KiteSession, type StreamerTelemetry } from './KiteCredentialVault';
import { buildWsUrl, isSessionComplete, kiteAuth } from './KiteAuthService';

const LEGACY_OWNER = '__legacy__';
const DEFAULT_MODE: KiteMode = 'quote';
const SUBSCRIBE_CHUNK = 500;

/** What callers hand to subscribe: the app's instrument shape, plus an optional Kite mode. */
export interface KiteSubscription {
  /** App segment name (IDX_I, NSE_EQ, NSE_FNO, BSE_FNO, ...); informational, the token carries the segment. */
  exchangeSegment: string;
  /** Kite instrument_token as a string. */
  securityId: string;
  mode?: KiteMode;
}

export type FeedTickListener = (ticks: Record<string, KiteTickPacket>) => void;
export type FeedTelemetryListener = (telemetry: StreamerTelemetry) => void;
export type OrderUpdateListener = (data: unknown) => void;

export interface WebSocketLike {
  readyState: number;
  binaryType?: string;
  onopen: ((e?: any) => void) | null;
  onmessage: ((e: { data: any }) => void) | null;
  onerror: ((e?: any) => void) | null;
  onclose: ((e?: any) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface KiteFeedDeps {
  createSocket?: (url: string) => WebSocketLike;
  getSession?: () => Promise<KiteSession | null>;
  isStreamerEnabled?: () => Promise<boolean>;
  /** Asked after a connection fails before opening: is the token itself the problem? */
  checkToken?: () => Promise<{ rejected: boolean; reason?: string }>;
  onTokenRejected?: (reason?: string) => void;
  telemetry?: Pick<typeof kiteVault, 'updateTelemetry' | 'getTelemetry'>;
  now?: () => number;
  maxReconnectAttempts?: number;
  /** Silence (no frame at all, heartbeats included) after which the socket is treated as dead. */
  stallMs?: number;
  observeAppState?: boolean;
}

const WS_OPEN = 1;
const WS_CONNECTING = 0;

type Status = StreamerTelemetry['status'];

interface Registered {
  token: number;
  sub: KiteSubscription;
  mode: KiteMode;
}

export class KiteFeedSocket {
  private socket: WebSocketLike | null = null;
  private isExplicitlyStopped = false;
  /** Set when retrying cannot help (token rejected); cleared by start(). */
  private reconnectHalted = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private opened = false;

  private readonly THROTTLE_MS = 250;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private pending = new Map<string, KiteTickPacket>();
  private packetsReceived = 0;
  private malformedFrames = 0;

  private registered = new Map<number, Registered>();
  private owners = new Map<number, Set<string>>();
  private lastFrameAt = 0;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private lastLivenessRepairAt = 0;

  private tickListeners = new Set<FeedTickListener>();
  private telemetryListeners = new Set<FeedTelemetryListener>();
  private orderListeners = new Set<OrderUpdateListener>();

  private readonly deps: Required<Omit<KiteFeedDeps, 'observeAppState'>>;

  constructor(deps: KiteFeedDeps = {}) {
    this.deps = {
      createSocket: deps.createSocket ?? ((url) => new WebSocket(url) as unknown as WebSocketLike),
      getSession: deps.getSession ?? (() => kiteVault.getSession()),
      isStreamerEnabled: deps.isStreamerEnabled ?? (() => kiteVault.isStreamerEnabled()),
      checkToken:
        deps.checkToken ??
        (async () => {
          const s = await kiteAuth.validate();
          return { rejected: s.status === 'EXPIRED' || s.status === 'INVALID', reason: s.message ?? undefined };
        }),
      onTokenRejected: deps.onTokenRejected ?? ((reason) => kiteAuth.reportTokenRejected(reason)),
      telemetry: deps.telemetry ?? kiteVault,
      now: deps.now ?? Date.now,
      maxReconnectAttempts: deps.maxReconnectAttempts ?? 10,
      stallMs: deps.stallMs ?? 20000,
    };
    if (deps.observeAppState !== false) {
      AppState.addEventListener('change', this.handleAppStateChange);
    }
  }

  private handleAppStateChange = (next: AppStateStatus) => {
    if (next === 'active') this.ensureAlive(this.deps.stallMs, 0);
  };

  // ---------------------------------------------------------------- connection

  public async start(): Promise<void> {
    this.isExplicitlyStopped = false;
    this.reconnectHalted = false;

    if (this.socket && (this.socket.readyState === WS_OPEN || this.socket.readyState === WS_CONNECTING)) return;

    if (!(await this.deps.isStreamerEnabled())) {
      this.updateStatus('DISCONNECTED', 'Streaming is switched off in Settings');
      return;
    }
    const session = await this.deps.getSession();
    if (!isSessionComplete(session)) {
      this.updateStatus('DISCONNECTED', 'No Zerodha token saved (or the user id is missing)');
      return;
    }
    // A second start() while the session was being read must not open a second socket
    if (this.socket && (this.socket.readyState === WS_OPEN || this.socket.readyState === WS_CONNECTING)) return;

    this.clearTimers();
    this.updateStatus('CONNECTING');
    this.opened = false;

    let ws: WebSocketLike;
    try {
      ws = this.deps.createSocket(buildWsUrl(session, this.deps.now()));
    } catch (err: any) {
      this.updateStatus('ERROR', `WebSocket could not be created: ${String(err?.message ?? err).slice(0, 120)}`);
      this.scheduleReconnect();
      return;
    }
    this.socket = ws;
    ws.binaryType = 'arraybuffer';

    ws.onopen = () => {
      if (this.socket !== ws) return;
      this.opened = true;
      this.reconnectAttempts = 0;
      this.lastFrameAt = this.deps.now();
      this.updateStatus('STREAMING', null);
      this.restoreSubscriptions();
      this.startWatchdog();
    };
    ws.onmessage = (event) => {
      if (this.socket !== ws) return;
      this.handleFrame(event.data);
    };
    ws.onerror = () => {
      if (this.socket !== ws) return;
      this.updateStatus('ERROR', 'WebSocket connection error');
    };
    ws.onclose = () => {
      if (this.socket !== ws) return;
      const neverOpened = !this.opened;
      this.socket = null;
      this.opened = false;
      if (this.isExplicitlyStopped) {
        this.updateStatus('DISCONNECTED', 'Disconnected by user');
      } else if (neverOpened) {
        void this.handleHandshakeFailure();
      } else {
        this.scheduleReconnect();
      }
    };
  }

  /**
   * The handshake never completed. A rejected token (HTTP 403 on the upgrade) and a network failure look the same
   * to a WebSocket client, so the token is checked over REST before deciding whether retrying can help.
   */
  private async handleHandshakeFailure(): Promise<void> {
    let verdict: { rejected: boolean; reason?: string } = { rejected: false };
    try {
      verdict = await this.deps.checkToken();
    } catch {
      // a failed check must not stop recovery
    }
    if (this.isExplicitlyStopped) return;
    if (verdict.rejected) {
      this.reconnectHalted = true;
      this.updateStatus('TOKEN_EXPIRED', verdict.reason ?? 'Zerodha rejected the token');
      this.deps.onTokenRejected(verdict.reason);
      return;
    }
    this.scheduleReconnect();
  }

  public stop(): void {
    this.isExplicitlyStopped = true;
    this.clearTimers();
    const ws = this.socket;
    this.socket = null;
    if (ws && ws.readyState === WS_OPEN) {
      try {
        ws.close(1000, 'Normal Closure');
      } catch {
        // already closing
      }
    }
    this.updateStatus('DISCONNECTED', 'Feed stopped');
  }

  /** Forces a fresh attempt after the user fixed the token or tapped Retry. */
  public async retry(): Promise<void> {
    this.reconnectAttempts = 0;
    this.reconnectHalted = false;
    const ws = this.socket;
    this.socket = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    await this.start();
  }

  public isConnected(): boolean {
    return this.socket !== null && this.socket.readyState === WS_OPEN;
  }

  /**
   * Called from the background loop, whose timers keep running while the screen's are throttled. Reopens a socket that
   * is closed, or that is open but silent for `maxSilenceMs`. Returns true when it started a reconnect.
   */
  public ensureAlive(maxSilenceMs = this.deps.stallMs, minRepairGapMs = 8000): boolean {
    if (this.isExplicitlyStopped || this.reconnectHalted) return false;
    if (this.registered.size === 0) return false;
    const now = this.deps.now();
    if (now - this.lastLivenessRepairAt < minRepairGapMs) return false;

    const socket = this.socket;
    if (socket && socket.readyState === WS_CONNECTING) return false;
    const open = socket !== null && socket.readyState === WS_OPEN;
    const silent = open && this.lastFrameAt > 0 && now - this.lastFrameAt > maxSilenceMs;
    if (open && !silent) return false;
    if (!open && this.reconnectTimer) return false; // a scheduled reconnect is already counting down

    this.lastLivenessRepairAt = now;
    this.reconnectAttempts = 0;
    if (socket) {
      this.socket = null;
      try {
        socket.close();
      } catch {
        // ignore
      }
    }
    void this.start();
    return true;
  }

  // ------------------------------------------------------------- subscriptions

  /** Ref-counted subscribe: the same instrument may be requested by many owners. */
  public subscribeOwned(owner: string, instruments: KiteSubscription[]): void {
    const fresh: Registered[] = [];
    const upgraded: Registered[] = [];
    let rejected = 0;
    for (const sub of instruments) {
      const token = Number(sub.securityId);
      if (!Number.isInteger(token) || token <= 0) {
        rejected++;
        continue;
      }
      let owners = this.owners.get(token);
      if (!owners) {
        if (this.registered.size >= KITE_MAX_SUBSCRIPTIONS) {
          rejected++;
          continue;
        }
        owners = new Set();
        this.owners.set(token, owners);
      }
      owners.add(owner);
      const existing = this.registered.get(token);
      if (existing) {
        // The most demanding mode requested by any owner wins; an already-subscribed instrument only needs a mode message
        if (sub.mode && rank(sub.mode) > rank(existing.mode)) {
          existing.mode = sub.mode;
          upgraded.push(existing);
        }
        continue;
      }
      const reg: Registered = { token, sub, mode: sub.mode ?? DEFAULT_MODE };
      this.registered.set(token, reg);
      fresh.push(reg);
    }
    if (rejected > 0) {
      this.updateStatus(this.currentStatus(), `${rejected} instrument(s) not subscribed (invalid token or the ${KITE_MAX_SUBSCRIPTIONS} limit)`);
    }
    this.sendSubscribe(fresh);
    if (upgraded.length > 0 && this.isConnected()) this.sendModes(upgraded);
  }

  public unsubscribeOwned(owner: string, instruments: KiteSubscription[]): void {
    const dropped: number[] = [];
    for (const sub of instruments) {
      const token = Number(sub.securityId);
      const owners = this.owners.get(token);
      if (!owners) continue;
      owners.delete(owner);
      if (owners.size === 0) {
        this.owners.delete(token);
        this.registered.delete(token);
        dropped.push(token);
      }
    }
    if (dropped.length > 0 && this.isConnected()) this.sendChunked(buildUnsubscribeMessage, dropped);
  }

  public releaseOwner(owner: string): void {
    const held: KiteSubscription[] = [];
    this.owners.forEach((owners, token) => {
      const reg = this.registered.get(token);
      if (reg && owners.has(owner)) held.push(reg.sub);
    });
    this.unsubscribeOwned(owner, held);
  }

  /** Sets the mode of already-subscribed instruments; tokens that are not subscribed are ignored. */
  public setMode(mode: KiteMode, tokens: number[]): void {
    const changed: number[] = [];
    for (const token of tokens) {
      const reg = this.registered.get(token);
      if (reg) {
        reg.mode = mode;
        changed.push(token);
      }
    }
    if (changed.length > 0 && this.isConnected()) this.send(buildModeMessage(mode, changed));
  }

  public getMode(token: number): KiteMode | undefined {
    return this.registered.get(token)?.mode;
  }

  public getSubscriptionCount(): number {
    return this.registered.size;
  }

  public getSubscribedTokens(): number[] {
    return [...this.registered.keys()];
  }

  private sendSubscribe(fresh: Registered[]): void {
    if (fresh.length === 0 || !this.isConnected()) return;
    this.sendChunked(buildSubscribeMessage, fresh.map((r) => r.token));
    this.sendModes(fresh);
  }

  private sendModes(regs: Registered[]): void {
    for (const mode of ['ltp', 'quote', 'full'] as KiteMode[]) {
      const group = regs.filter((r) => r.mode === mode).map((r) => r.token);
      for (let i = 0; i < group.length; i += SUBSCRIBE_CHUNK) {
        this.send(buildModeMessage(mode, group.slice(i, i + SUBSCRIBE_CHUNK)));
      }
    }
  }

  /** After a (re)connect every registered instrument is subscribed again, each in the mode it had. */
  private restoreSubscriptions(): void {
    this.sendSubscribe([...this.registered.values()]);
  }

  private sendChunked(build: (tokens: number[]) => string, tokens: number[]): void {
    for (let i = 0; i < tokens.length; i += SUBSCRIBE_CHUNK) this.send(build(tokens.slice(i, i + SUBSCRIBE_CHUNK)));
  }

  private send(message: string): void {
    if (!this.socket || this.socket.readyState !== WS_OPEN) return;
    try {
      this.socket.send(message);
    } catch {
      // the close handler will drive recovery
    }
  }

  // ---------------------------------------------------------------- listeners

  public addTickListener(listener: FeedTickListener): () => void {
    this.tickListeners.add(listener);
    return () => {
      this.tickListeners.delete(listener);
    };
  }

  public addTelemetryListener(listener: FeedTelemetryListener): () => void {
    this.telemetryListeners.add(listener);
    return () => {
      this.telemetryListeners.delete(listener);
    };
  }

  /** Order postbacks that Kite streams as text frames. */
  public addOrderListener(listener: OrderUpdateListener): () => void {
    this.orderListeners.add(listener);
    return () => {
      this.orderListeners.delete(listener);
    };
  }

  public getTelemetry(): StreamerTelemetry {
    return this.deps.telemetry.getTelemetry();
  }

  // ------------------------------------------------------------------ incoming

  private handleFrame(data: any): void {
    this.lastFrameAt = this.deps.now();

    if (typeof data === 'string') {
      this.handleText(data);
      return;
    }
    let buffer: ArrayBuffer | null = null;
    if (data instanceof ArrayBuffer) buffer = data;
    else if (ArrayBuffer.isView(data)) {
      buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    }
    if (!buffer) return;

    const result = decodeKiteFrame(buffer);
    if (result.heartbeat) return;
    if (result.malformed || result.skipped > 0) {
      this.malformedFrames++;
      if (this.malformedFrames === 1 || this.malformedFrames % 100 === 0) {
        console.warn(`[Kite] ${this.malformedFrames} damaged or unrecognised frame(s) skipped`);
      }
    }
    for (const tick of result.ticks) {
      this.packetsReceived++;
      const key = `${tick.exchangeSegment}:${tick.token}`;
      const existing = this.pending.get(key);
      // Packets of one instrument inside a flush window merge, so a short LTP packet never erases a fuller quote
      this.pending.set(key, existing ? ({ ...existing, ...tick } as KiteTickPacket) : tick);
    }
    if (result.ticks.length > 0) this.ensureFlushTimer();
  }

  private handleText(text: string): void {
    const msg = parseKiteTextMessage(text);
    if (!msg) return;
    if (msg.type === 'order') {
      this.orderListeners.forEach((l) => {
        try {
          l(msg.data);
        } catch {
          // one listener must not block the rest
        }
      });
    } else if (msg.type === 'error') {
      const reason = String(msg.data ?? 'Zerodha reported an error');
      if (/token|session|login|forbidden/i.test(reason)) {
        this.reconnectHalted = true;
        this.updateStatus('TOKEN_EXPIRED', reason.slice(0, 160));
        this.deps.onTokenRejected(reason.slice(0, 160));
      } else {
        this.updateStatus(this.currentStatus(), reason.slice(0, 160));
      }
    }
  }

  private ensureFlushTimer(): void {
    if (this.flushTimer) return;
    this.flushTimer = setInterval(() => {
      if (this.pending.size === 0) {
        if (this.flushTimer) clearInterval(this.flushTimer);
        this.flushTimer = null;
        return;
      }
      const batch: Record<string, KiteTickPacket> = {};
      this.pending.forEach((v, k) => {
        batch[k] = v;
      });
      this.pending.clear();
      this.deps.telemetry.updateTelemetry({
        lastTickTime: new Date(this.deps.now()).toLocaleTimeString('en-IN'),
        packetsReceived: this.packetsReceived,
      });
      this.tickListeners.forEach((l) => {
        try {
          l(batch);
        } catch {
          // one listener must not block the rest
        }
      });
    }, this.THROTTLE_MS);
    (this.flushTimer as any)?.unref?.();
  }

  // ----------------------------------------------------------------- recovery

  private scheduleReconnect(): void {
    if (this.isExplicitlyStopped || this.reconnectHalted) return;
    if (this.reconnectAttempts >= this.deps.maxReconnectAttempts) {
      this.updateStatus('ERROR', 'Could not reconnect after repeated attempts. Tap to retry.');
      return;
    }
    this.reconnectAttempts++;
    this.updateStatus('CONNECTING', `Reconnecting (attempt ${this.reconnectAttempts})`);
    const base = Math.min(1000 * Math.pow(1.5, this.reconnectAttempts), 12000);
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.start();
    }, delay);
    (this.reconnectTimer as any)?.unref?.();
  }

  private startWatchdog(): void {
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = setInterval(() => {
      if (this.isExplicitlyStopped) return;
      const ws = this.socket;
      if (ws && ws.readyState === WS_OPEN && this.lastFrameAt > 0 && this.deps.now() - this.lastFrameAt > this.deps.stallMs) {
        this.socket = null;
        try {
          ws.close();
        } catch {
          // ignore
        }
        this.updateStatus('DISCONNECTED', `Connection stalled (no data or heartbeat for ${Math.round(this.deps.stallMs / 1000)}s)`);
        this.scheduleReconnect();
      }
    }, 5000);
    (this.watchdog as any)?.unref?.();
  }

  private clearTimers(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.watchdog) clearInterval(this.watchdog);
    this.reconnectTimer = this.flushTimer = this.watchdog = null;
  }

  private currentStatus(): Status {
    return this.deps.telemetry.getTelemetry().status;
  }

  private updateStatus(status: Status, lastError: string | null = null): void {
    this.deps.telemetry.updateTelemetry({ status, lastError });
    const snapshot = this.deps.telemetry.getTelemetry();
    this.telemetryListeners.forEach((l) => {
      try {
        l(snapshot);
      } catch {
        // one listener must not block the rest
      }
    });
  }
}

function rank(mode: KiteMode): number {
  return mode === 'full' ? 3 : mode === 'quote' ? 2 : 1;
}

export const kiteFeedSocket = new KiteFeedSocket();

/** Diagnostic used by Settings: opens the socket once with the given session and reports the outcome. */
export async function testKiteFeedConnection(
  session: KiteSession,
  createSocket: (url: string) => WebSocketLike = (url) => new WebSocket(url) as unknown as WebSocketLike
): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  if (!isSessionComplete(session)) return { ok: false, latencyMs: 0, error: 'Token or user id missing' };
  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    const done = (r: { ok: boolean; latencyMs: number; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // ignore
      }
      resolve(r);
    };
    const ws = createSocket(buildWsUrl(session));
    const timer = setTimeout(() => done({ ok: false, latencyMs: 0, error: 'Connection timed out (8s)' }), 8000);
    ws.onopen = () => done({ ok: true, latencyMs: Date.now() - started });
    ws.onerror = () => done({ ok: false, latencyMs: 0, error: 'Handshake failed (token rejected or network down)' });
    ws.onclose = () => done({ ok: false, latencyMs: 0, error: 'Connection closed before it opened' });
  });
}
