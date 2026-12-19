// =====================================================================
// QStrategy — Direct Mobile-to-Zerodha Kite service
// Market data comes from the Kite WebSocket only: Kite's REST quote endpoints are not served to a web-session token,
// so every "snapshot" here subscribes the instruments, waits for the first tick (Kite pushes one right after a
// subscription, even when the market is closed) and reads the merged quote from the market-data layer.
// Candles come from the historical API, paced to Kite's limit of about 3 requests per second.
// =====================================================================

import { Linking } from 'react-native';
import * as Haptics from 'expo-haptics';
import { SENSEX_NIFTY_MASTER_CATALOG } from '../constants/stockUniverse';
import { indexSecurityId, normalizeUnderlying, stockSecurityId } from '../constants/kiteUniverse';
import { resolvePrevClose, safeChangePct } from '../utils/marketDataUtils';
import { prevCloseBook, type PrevCloseSource } from './marketdata/PrevCloseBook';
import { marketData as defaultMarketData, type MarketDataService } from './marketdata/MarketDataService';
import { RequestPacer } from './marketdata/RequestPacer';
import { instrumentKey, type Quote } from './marketdata/types';
import { KITE_MAX_SUBSCRIPTIONS, appSegmentNameOf } from './kite/kiteConstants';
import { KiteApiError, isSessionComplete, kiteAuth } from './kite/KiteAuthService';
import { kiteVault } from './kite/KiteCredentialVault';
import { kiteRest, type KiteInterval } from './kite/KiteRestClient';
import { kiteInstruments, KITE_UNDERLYINGS, type ChainRow } from './kite/KiteInstrumentService';
import type { KiteSubscription } from './kite/KiteFeedSocket';

export interface KiteDirectQuote {
  securityId: string;
  symbol: string;
  ltp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  prevClose?: number;
  netChange?: number;
  changePercent?: number;
  volume: number;
  lastUpdated: string;
}

export interface KiteFeedTelemetry {
  status: 'ONLINE' | 'ERROR' | 'UNCONFIGURED';
  lastError: string | null;
  lastTickTime: string | null;
  userId: string | null;
  latencyMs?: number | null;
}

export interface IndexQuote {
  ltp: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface OptionChainLeg {
  ceLtp: number;
  peLtp: number;
  ceOi: number;
  peOi: number;
  ceIv?: number;
  peIv?: number;
  ceBid?: number;
  ceAsk?: number;
  peBid?: number;
  peAsk?: number;
  ceSecId?: string;
  peSecId?: string;
  ceUpdatedTime?: number;
  peUpdatedTime?: number;
}

export interface OptionChainSnapshot {
  spotPrice?: number;
  oc: Record<number, OptionChainLeg>;
}

export interface IntradayCandles {
  open?: number[];
  high?: number[];
  low?: number[];
  close?: number[];
  volume?: number[];
  /** Epoch seconds at which each candle starts. */
  start_Time?: number[];
  open_interest?: number[];
}

/** Contracts within this many strikes of spot are streamed in full mode (bid/ask and open interest). */
export const FULL_MODE_STRIKES = 15;
/** Subscription slots kept free for the radar, candle recorder and screens. */
const SUBSCRIPTION_RESERVE = 150;
/** Most contracts one chain subscribes, nearest to spot first. */
const MAX_CHAIN_CONTRACTS = 1200;
export const SNAPSHOT_TIMEOUT_MS = 4000;
const INSTRUMENT_RETRY_MS = 30_000;
const KITE_WEB_URL = 'https://kite.zerodha.com';

const INTERVALS: Record<string, KiteInterval> = {
  '1': 'minute',
  '3': '3minute',
  '5': '5minute',
  '10': '10minute',
  '15': '15minute',
  '30': '30minute',
  '60': '60minute',
  D: 'day',
  DAY: 'day',
};

/** "YYYY-MM-DD HH:mm:ss" in IST to epoch ms. */
function istToEpochMs(text: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(text ?? '');
  if (!m) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)) - 5.5 * 3600e3;
}

const keyOf = (token: number | string) => instrumentKey(appSegmentNameOf(Number(token)), token);

interface ChainState {
  owner: string;
  underlying: string;
  expiry: string;
  rows: ChainRow[];
  instrumentCount: number;
  subscribed: Set<number>;
  full: Set<number>;
  inflight: Promise<void> | null;
}

export interface KiteDirectDeps {
  market?: Pick<
    MarketDataService,
    'start' | 'acquire' | 'release' | 'onBatch' | 'getQuoteByKey' | 'isSubscribed' | 'isConnected' | 'subscriptionCount'
  >;
  instruments?: Pick<
    typeof kiteInstruments,
    'ensureLoaded' | 'isLoaded' | 'size' | 'getChain' | 'getExpiries' | 'indexToken' | 'getByToken' | 'toSubscription'
  >;
  rest?: Pick<typeof kiteRest, 'getHistorical'>;
  getSession?: () => Promise<Parameters<typeof isSessionComplete>[0]>;
  pacer?: RequestPacer;
  now?: () => number;
  snapshotTimeoutMs?: number;
}

export class KiteDirectService {
  private readonly market: NonNullable<KiteDirectDeps['market']>;
  private readonly instruments: NonNullable<KiteDirectDeps['instruments']>;
  private readonly rest: NonNullable<KiteDirectDeps['rest']>;
  private readonly getSession: NonNullable<KiteDirectDeps['getSession']>;
  private readonly pacer: RequestPacer;
  private readonly now: () => number;
  private readonly snapshotTimeoutMs: number;

  private configured = false;
  private initPromise: Promise<void> | null = null;
  private isInitialized = false;
  private authWatched = false;
  private lastInstrumentAttemptAt = 0;
  private snapshotSeq = 0;
  private chains = new Map<string, ChainState>();
  private lastIntradayFailure: string | null = null;
  private feedTelemetry: KiteFeedTelemetry = {
    status: 'UNCONFIGURED',
    lastError: null,
    lastTickTime: null,
    userId: null,
  };

  constructor(deps: KiteDirectDeps = {}) {
    this.market = deps.market ?? defaultMarketData;
    this.instruments = deps.instruments ?? kiteInstruments;
    this.rest = deps.rest ?? kiteRest;
    this.getSession = deps.getSession ?? (() => kiteVault.getSession());
    this.pacer = deps.pacer ?? historicalPacer;
    this.now = deps.now ?? Date.now;
    this.snapshotTimeoutMs = deps.snapshotTimeoutMs ?? SNAPSHOT_TIMEOUT_MS;
  }

  // ------------------------------------------------------------ previous close

  /** Resets the previous-close book at the start of each new trading day. */
  public resetPrevCloseIfNewDay(force = false): void {
    prevCloseBook.ensureDay(force);
  }

  public getPrevClose(ticker: string): number | undefined {
    return prevCloseBook.get(ticker)?.value;
  }

  /** Offers a previous close; a lower-ranked source never replaces a higher-ranked one. */
  public updatePrevClose(ticker: string, prevClose: number, currentLtp?: number, source: PrevCloseSource = 'HISTORY'): void {
    prevCloseBook.set(ticker, prevClose, source, currentLtp);
  }

  // ------------------------------------------------------------ configuration

  /** Reads the stored session (singleton promise). The instruments list is loaded on demand by the methods that need it. */
  public async initialize(): Promise<void> {
    if (this.isInitialized) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      try {
        await this.refreshConfiguration();
        this.watchAuth();
      } finally {
        this.isInitialized = true;
        this.initPromise = null;
      }
    })();
    return this.initPromise;
  }

  /** Re-reads the stored session; called when the user connects or disconnects Zerodha. */
  public async refreshConfiguration(): Promise<boolean> {
    try {
      const session = await this.getSession();
      this.configured = isSessionComplete(session);
      this.feedTelemetry.userId = session?.userId ?? null;
    } catch (err: any) {
      this.configured = false;
      this.feedTelemetry.userId = null;
      this.feedTelemetry.lastError = `Keystore read error: ${String(err?.message ?? err).slice(0, 100)}`;
    }
    if (!this.configured) {
      this.feedTelemetry.status = 'UNCONFIGURED';
    } else if (this.feedTelemetry.status === 'UNCONFIGURED') {
      this.feedTelemetry.status = 'ONLINE';
      this.feedTelemetry.lastError = null;
    }
    return this.configured;
  }

  private watchAuth(): void {
    if (this.authWatched) return;
    this.authWatched = true;
    try {
      kiteAuth.subscribe(() => {
        void this.refreshConfiguration();
      });
    } catch {
      // without the subscription the cache is refreshed by initialize() and refreshConfiguration() only
    }
  }

  public async isConfiguredAsync(): Promise<boolean> {
    await this.initialize();
    return this.configured;
  }

  /** Synchronous check of the cached session (call initialize first). */
  public isConfigured(): boolean {
    return this.configured;
  }

  public getTelemetry(): KiteFeedTelemetry {
    return { ...this.feedTelemetry };
  }

  /** Makes sure today's instruments list is loaded; false while it cannot be downloaded (retried at most every 30 s). */
  public async loadInstruments(): Promise<boolean> {
    return this.ensureInstruments();
  }

  private async ensureInstruments(): Promise<boolean> {
    if (this.instruments.isLoaded()) return true;
    if (this.now() - this.lastInstrumentAttemptAt < INSTRUMENT_RETRY_MS && this.lastInstrumentAttemptAt > 0) return false;
    this.lastInstrumentAttemptAt = this.now();
    return (await this.instruments.ensureLoaded().catch(() => false)) && this.instruments.isLoaded();
  }

  private markOnline(): void {
    this.feedTelemetry.status = 'ONLINE';
    this.feedTelemetry.lastError = null;
    this.feedTelemetry.lastTickTime = new Date(this.now()).toLocaleTimeString('en-IN');
  }

  private noteError(err: unknown): void {
    if (err instanceof KiteApiError && err.kind === 'TOKEN') {
      this.feedTelemetry.status = 'ERROR';
      this.feedTelemetry.lastError = 'Zerodha token expired. Update it in Settings.';
    }
  }

  // ---------------------------------------------------------------- snapshots

  /** Resolves once enough of `keys` have a tick newer than `since`, or after `timeoutMs`. */
  private waitForTicks(keys: string[], since: number, timeoutMs: number, minFraction = 1): Promise<void> {
    const need = Math.max(1, Math.ceil(keys.length * minFraction));
    const received = () => keys.filter((k) => (this.market.getQuoteByKey(k)?.recvTs ?? 0) >= since).length;
    if (keys.length === 0 || received() >= need) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let off: () => void = () => {};
      const timer = setTimeout(() => {
        off();
        resolve();
      }, timeoutMs);
      (timer as any)?.unref?.();
      off = this.market.onBatch(() => {
        if (received() >= need) {
          clearTimeout(timer);
          off();
          resolve();
        }
      });
    });
  }

  /**
   * Latest quote of each token. A token the feed already holds is read straight from the store; the others are
   * subscribed under a short-lived owner so Kite's immediate snapshot tick arrives, then released.
   */
  private async snapshotQuotes(tokens: number[]): Promise<Map<number, Quote>> {
    const out = new Map<number, Quote>();
    if (tokens.length === 0 || !this.configured) return out;
    this.market.start();
    // Without a live feed nothing can arrive, and a stored quote may be hours old: report no data rather than wait
    if (!this.market.isConnected()) return out;

    const unique = [...new Set(tokens)];
    const missing = unique.filter((t) => !(this.market.isSubscribed(t) && this.market.getQuoteByKey(keyOf(t))));
    if (missing.length > 0) {
      const owner = `kite-snapshot-${++this.snapshotSeq}`;
      const since = this.now();
      this.market.acquire(owner, missing.map((t) => this.instruments.toSubscription(t, 'quote')));
      try {
        await this.waitForTicks(missing.map(keyOf), since, this.snapshotTimeoutMs);
      } finally {
        this.market.release(owner, missing.map((t) => this.instruments.toSubscription(t, 'quote')));
      }
    }
    for (const t of unique) {
      const q = this.market.getQuoteByKey(keyOf(t));
      if (q && (q.ltp ?? 0) > 0) out.set(t, q);
    }
    if (out.size > 0) this.markOnline();
    return out;
  }

  // ------------------------------------------------------------------- stocks

  /**
   * Live quotes of the given tickers, read from the WebSocket (see the file header). Tickers the instruments list
   * does not know, or that have not ticked, are left out.
   */
  public async fetchDirectBatchQuotes(tickers: string[]): Promise<Record<string, KiteDirectQuote>> {
    await this.initialize();
    if (!this.configured || tickers.length === 0) return {};
    await this.ensureInstruments();

    const tokenToTicker = new Map<number, string>();
    for (const ticker of tickers) {
      const id = stockSecurityId(ticker);
      if (id) tokenToTicker.set(Number(id), ticker.toUpperCase());
    }
    const quotes: Record<string, KiteDirectQuote> = {};
    if (tokenToTicker.size === 0) return quotes;

    const snaps = await this.snapshotQuotes([...tokenToTicker.keys()]);
    this.resetPrevCloseIfNewDay();
    const nowTimeStr = new Date(this.now()).toLocaleTimeString('en-IN');

    snaps.forEach((q, token) => {
      const sym = tokenToTicker.get(token);
      if (!sym) return;
      const ltp = q.ltp ?? 0;
      const feedPrev = q.dayClose ?? 0;
      const catalogPrev = SENSEX_NIFTY_MASTER_CATALOG.find((s) => s.ticker.toUpperCase() === sym)?.prevClose ?? 0;
      const prevClose = resolvePrevClose(ltp, 0, { previous_close: feedPrev || undefined }, prevCloseBook.get(sym)?.value ?? 0, catalogPrev);
      // Only a value the exchange packet supplied is stored as such; cached fallbacks must not be promoted.
      if (prevClose > 0 && feedPrev > 0 && prevClose === feedPrev) prevCloseBook.set(sym, prevClose, 'EXCHANGE', ltp);

      quotes[sym] = {
        securityId: String(token),
        symbol: sym,
        ltp,
        open: q.dayOpen && q.dayOpen > 0 ? q.dayOpen : ltp,
        high: q.dayHigh && q.dayHigh > 0 ? q.dayHigh : ltp,
        low: q.dayLow && q.dayLow > 0 ? q.dayLow : ltp,
        close: prevClose > 0 ? prevClose : ltp,
        prevClose: prevClose > 0 ? prevClose : undefined,
        netChange: prevClose > 0 && ltp > 0 ? +(ltp - prevClose).toFixed(2) : 0,
        changePercent: safeChangePct(ltp, prevClose, 0),
        volume: q.volume ?? 0,
        lastUpdated: nowTimeStr,
      };
    });
    return quotes;
  }

  // ------------------------------------------------------------------ indexes

  private async indexQuoteOf(token: string | number | undefined): Promise<Quote | null> {
    await this.initialize();
    const t = Number(token);
    if (!this.configured || !Number.isInteger(t) || t <= 0) return null;
    const snaps = await this.snapshotQuotes([t]);
    return snaps.get(t) ?? null;
  }

  /** Live index quote; `scripId` is the index instrument token. `close` is the previous session's close. */
  public async fetchIndexQuote(scripId: string | number, _seg: string = 'IDX_I'): Promise<IndexQuote | null> {
    const q = await this.indexQuoteOf(scripId);
    if (!q || !q.ltp) return null;
    const ltp = q.ltp;
    return {
      ltp,
      open: q.dayOpen && q.dayOpen > 0 ? q.dayOpen : ltp,
      high: q.dayHigh && q.dayHigh > 0 ? q.dayHigh : ltp,
      low: q.dayLow && q.dayLow > 0 ? q.dayLow : ltp,
      close: q.dayClose && q.dayClose > 0 ? q.dayClose : ltp,
    };
  }

  /**
   * Previous close, today's open and today's high of an index. Returns null when the feed supplied none of them,
   * so a missing value is never shown as the last price.
   */
  public async fetchIndexDayStats(
    scripId: string | number,
    _seg: string = 'IDX_I'
  ): Promise<{ prevClose: number; open: number; high: number } | null> {
    const q = await this.indexQuoteOf(scripId);
    if (!q) return null;
    const stats = { prevClose: q.dayClose ?? 0, open: q.dayOpen ?? 0, high: q.dayHigh ?? 0 };
    return stats.prevClose > 0 || stats.open > 0 || stats.high > 0 ? stats : null;
  }

  private async fetchUnderlyingQuote(underlying: string): Promise<IndexQuote | null> {
    await this.initialize();
    await this.ensureInstruments();
    const id = indexSecurityId(underlying);
    return id ? this.fetchIndexQuote(id, 'IDX_I') : null;
  }

  public fetchNiftyIndexQuote(): Promise<IndexQuote | null> {
    return this.fetchUnderlyingQuote('NIFTY');
  }

  public fetchBankNiftyIndexQuote(): Promise<IndexQuote | null> {
    return this.fetchUnderlyingQuote('BANKNIFTY');
  }

  public fetchFinNiftyIndexQuote(): Promise<IndexQuote | null> {
    return this.fetchUnderlyingQuote('FINNIFTY');
  }

  public fetchSensexIndexQuote(): Promise<IndexQuote | null> {
    return this.fetchUnderlyingQuote('SENSEX');
  }

  // ------------------------------------------------------------ option chains

  /** Upcoming option expiries (YYYY-MM-DD, soonest first) of an index underlying, or null when none are listed. */
  public async fetchExpiryList(underlyingTicker: string = 'NIFTY'): Promise<string[] | null> {
    await this.initialize();
    if (!this.configured) return null;
    const underlying = normalizeUnderlying(underlyingTicker);
    if (!underlying || !(await this.ensureInstruments())) return null;
    const list = this.instruments.getExpiries(underlying);
    return list.length > 0 ? list : null;
  }

  /** The listed expiry that matches the request: the same day, else the next one after it, else the nearest. */
  private pickExpiry(list: string[], wanted?: string): string {
    if (!wanted) return list[0];
    const day = wanted.slice(0, 10);
    return list.find((d) => d === day) ?? list.find((d) => d > day) ?? list[0];
  }

  private chainStateOf(underlying: string, expiry: string): ChainState {
    const key = `${underlying}|${expiry}`;
    const size = this.instruments.size();
    let state = this.chains.get(key);
    if (state && state.instrumentCount === size) return state;
    if (state) this.market.release(state.owner, this.subsOf(state.subscribed));
    // One live chain per underlying: an older expiry is released
    this.chains.forEach((other, k) => {
      if (other.underlying === underlying && k !== key) {
        this.market.release(other.owner, this.subsOf(other.subscribed));
        this.chains.delete(k);
      }
    });
    state = {
      owner: `kite-chain-${key}`,
      underlying,
      expiry,
      rows: this.instruments.getChain(underlying, expiry),
      instrumentCount: size,
      subscribed: new Set(),
      full: new Set(),
      inflight: null,
    };
    this.chains.set(key, state);
    return state;
  }

  private subsOf(tokens: Iterable<number>): KiteSubscription[] {
    return [...tokens].map((t) => this.instruments.toSubscription(t));
  }

  /**
   * Keeps every contract of the chain streaming: those within FULL_MODE_STRIKES of spot in full mode (bid/ask and
   * open interest), the rest in quote mode. Only what changed since the last call is sent. Returns true when new
   * subscriptions were made, so the caller can wait for their snapshot ticks.
   */
  private subscribeChain(state: ChainState, spot: number): { added: number[]; window: number[] } {
    const step = KITE_UNDERLYINGS[state.underlying]?.strikeStep ?? 50;
    const reach = FULL_MODE_STRIKES * step;
    const ordered = [...state.rows]
      .filter((r) => r.ce || r.pe)
      .sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot))
      .slice(0, MAX_CHAIN_CONTRACTS / 2);

    let room = KITE_MAX_SUBSCRIPTIONS - SUBSCRIPTION_RESERVE - this.market.subscriptionCount();
    const fresh: KiteSubscription[] = [];
    const upgrades: KiteSubscription[] = [];
    const added: number[] = [];
    const window: number[] = [];
    for (const row of ordered) {
      const inWindow = Math.abs(row.strike - spot) <= reach;
      for (const inst of [row.ce, row.pe]) {
        if (!inst) continue;
        if (inWindow) window.push(inst.token);
        if (!state.subscribed.has(inst.token)) {
          if (room <= 0) continue;
          room--;
          state.subscribed.add(inst.token);
          if (inWindow) state.full.add(inst.token);
          fresh.push(this.instruments.toSubscription(inst.token, inWindow ? 'full' : 'quote'));
          added.push(inst.token);
        } else if (inWindow && !state.full.has(inst.token)) {
          state.full.add(inst.token);
          upgrades.push(this.instruments.toSubscription(inst.token, 'full'));
        }
      }
    }
    if (fresh.length > 0 || upgrades.length > 0) this.market.acquire(state.owner, [...fresh, ...upgrades]);
    return { added, window };
  }

  /** Option contracts (token ids only) of an expiry, without subscribing anything. */
  public async fetchChainContracts(
    expiryDate: string | undefined,
    underlyingTicker: string = 'NIFTY'
  ): Promise<{ expiry: string; oc: Record<number, { ceSecId?: string; peSecId?: string }> } | null> {
    await this.initialize();
    const underlying = normalizeUnderlying(underlyingTicker);
    if (!this.configured || !underlying || !(await this.ensureInstruments())) return null;
    const list = this.instruments.getExpiries(underlying);
    if (list.length === 0) return null;
    const expiry = this.pickExpiry(list, expiryDate);
    const oc: Record<number, { ceSecId?: string; peSecId?: string }> = {};
    for (const row of this.chainStateOf(underlying, expiry).rows) {
      oc[Math.round(row.strike)] = {
        ...(row.ce ? { ceSecId: String(row.ce.token) } : {}),
        ...(row.pe ? { peSecId: String(row.pe.token) } : {}),
      };
    }
    return Object.keys(oc).length > 0 ? { expiry, oc } : null;
  }

  /**
   * The live option chain of an index underlying, built from the instruments list and the WebSocket snapshots.
   * The first call of an expiry subscribes the contracts and waits briefly for their snapshot ticks; later calls
   * only read the snapshots, so the periodic sync costs no network. Null while the feed is down: stale prices must
   * not be stamped as fresh.
   */
  public async fetchOptionChain(expiryDate?: string, underlyingTicker: string = 'NIFTY'): Promise<OptionChainSnapshot | null> {
    await this.initialize();
    const underlying = normalizeUnderlying(underlyingTicker);
    if (!this.configured || !underlying || !(await this.ensureInstruments())) return null;
    if (!this.market.isConnected()) return null;

    const list = this.instruments.getExpiries(underlying);
    if (list.length === 0) return null;
    const expiry = this.pickExpiry(list, expiryDate);
    const state = this.chainStateOf(underlying, expiry);
    if (state.rows.length === 0) return null;

    // The chain holds its index subscription, so the spot is read from the live stream and not re-subscribed each sync
    const indexId = indexSecurityId(underlying);
    if (indexId && !state.subscribed.has(Number(indexId))) {
      state.subscribed.add(Number(indexId));
      this.market.acquire(state.owner, [this.instruments.toSubscription(Number(indexId), 'quote')]);
    }
    const spotQuote = await this.indexQuoteOf(indexId);
    const spot = spotQuote?.ltp ?? 0;
    if (spot <= 0) return null;

    // Concurrent first calls share one subscription round
    if (!state.inflight) {
      const since = this.now();
      const { added, window } = this.subscribeChain(state, spot);
      if (added.length > 0) {
        const wanted = window.filter((t) => added.includes(t)).map(keyOf);
        state.inflight = this.waitForTicks(wanted.length > 0 ? wanted : added.map(keyOf), since, this.snapshotTimeoutMs, 0.8).finally(() => {
          state.inflight = null;
        });
      }
    }
    if (state.inflight) await state.inflight;

    const oc: Record<number, OptionChainLeg> = {};
    let priced = 0;
    for (const row of state.rows) {
      const ce = row.ce ? this.market.getQuoteByKey(keyOf(row.ce.token)) : undefined;
      const pe = row.pe ? this.market.getQuoteByKey(keyOf(row.pe.token)) : undefined;
      const ceLtp = ce?.ltp ?? 0;
      const peLtp = pe?.ltp ?? 0;
      if (ceLtp > 0 || peLtp > 0) priced++;
      oc[Math.round(row.strike)] = {
        ceLtp,
        peLtp,
        ceOi: ce?.oi ?? 0,
        peOi: pe?.oi ?? 0,
        ceBid: ce?.bid,
        ceAsk: ce?.ask,
        peBid: pe?.bid,
        peAsk: pe?.ask,
        ceSecId: row.ce ? String(row.ce.token) : undefined,
        peSecId: row.pe ? String(row.pe.token) : undefined,
        ceUpdatedTime: ce?.recvTs,
        peUpdatedTime: pe?.recvTs,
      };
    }
    if (priced === 0) return null;
    this.markOnline();
    return { spotPrice: spot, oc };
  }

  // -------------------------------------------------------------- historical

  /** Why the last candle request failed, or null when it worked; shown when a 09:20 lock cannot be taken. */
  public getLastIntradayFailure(): string | null {
    return this.lastIntradayFailure;
  }

  private describeFailure(err: unknown): string {
    if (err instanceof KiteApiError) {
      this.noteError(err);
      const detail = String(err.message ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
      if (err.kind === 'TOKEN') return `Zerodha token rejected${detail ? `: ${detail}` : ''}`;
      if (err.kind === 'RATE_LIMIT') return 'Zerodha rate limit (HTTP 429)';
      return `Zerodha ${err.status ? `HTTP ${err.status}` : err.kind}${detail ? `: ${detail}` : ''}`;
    }
    return `network error: ${String((err as any)?.message ?? err).slice(0, 100)}`;
  }

  private async fetchCandles(
    securityId: string | number,
    interval: KiteInterval,
    fromMs: number,
    toMs: number,
    withOi: boolean
  ): Promise<IntradayCandles | null> {
    await this.initialize();
    if (!this.configured) {
      this.lastIntradayFailure = 'Zerodha is not connected';
      return null;
    }
    const token = Number(securityId);
    if (!Number.isInteger(token) || token <= 0 || !Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
      this.lastIntradayFailure = 'invalid candle request';
      return null;
    }
    try {
      const candles = await this.pacer.schedule(() => this.rest.getHistorical(token, interval, fromMs, toMs, { oi: withOi }));
      this.lastIntradayFailure = null;
      return {
        open: candles.map((c) => c.open),
        high: candles.map((c) => c.high),
        low: candles.map((c) => c.low),
        close: candles.map((c) => c.close),
        volume: candles.map((c) => c.volume),
        start_Time: candles.map((c) => c.ts),
        open_interest: candles.map((c) => c.oi),
      };
    } catch (err) {
      this.lastIntradayFailure = this.describeFailure(err);
      return null;
    }
  }

  /**
   * Intraday candles of an instrument (`securityId` is the Kite instrument token). `fromDate` and `toDate` are
   * "YYYY-MM-DD HH:mm:ss" in IST; `interval` is the minutes per candle. The segment and instrument arguments are
   * accepted for compatibility; the token already identifies the instrument. Requests are paced to 3 per second.
   */
  public fetchHistoricalIntraday(
    securityId: string | number,
    fromDate: string,
    toDate: string,
    _exchangeSegment: string = 'NSE_FNO',
    _instrument: string = 'OPTIDX',
    interval: string = '1',
    withOi: boolean = false
  ): Promise<IntradayCandles | null> {
    const kiteInterval = INTERVALS[String(interval).toUpperCase()] ?? 'minute';
    return this.fetchCandles(securityId, kiteInterval, istToEpochMs(fromDate), istToEpochMs(toDate), withOi);
  }

  /** Daily candles between two dates (inclusive, "YYYY-MM-DD"); the candle of a day still in progress is included. */
  public fetchHistoricalDaily(securityId: string | number, fromDate: string, toDate: string): Promise<IntradayCandles | null> {
    return this.fetchCandles(securityId, 'day', istToEpochMs(`${fromDate} 00:00:00`), istToEpochMs(`${toDate} 23:59:59`), false);
  }

  // ------------------------------------------------------------------- launch

  /** Opens Zerodha Kite in the browser. The symbol, token and side are kept for callers; Kite has no order deep link. */
  public async launchKiteApp(_symbol: string, _securityId?: string, _action: 'BUY' | 'SELL' = 'BUY'): Promise<void> {
    try {
      await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    } catch {
      // haptics are a nicety
    }
    try {
      await Linking.openURL(KITE_WEB_URL);
    } catch {
      // nothing else to try; the browser is the only target
    }
  }
}

/** One pacer for every historical-candle request in the app. */
export const historicalPacer = new RequestPacer(3);

export const kiteDirectService = new KiteDirectService();
