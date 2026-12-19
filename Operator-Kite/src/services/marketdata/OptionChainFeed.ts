/**
 * Live option-chain state shared by every index strategy service: latest chain snapshot (built from the WebSocket quotes),
 * tick-driven LTP updates, quote freshness and the ref-counted feed subscriptions of the candidate contracts.
 */

import { kiteDirectService } from '../kiteDirectService';
import { marketData } from './MarketDataService';
import type { MarketDataService } from './MarketDataService';
import type { KiteSubscription } from '../kite/KiteFeedSocket';
import { Freshness } from './types';

export interface OptionChainRow {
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

export type OptionChainRows = Record<number, OptionChainRow>;

interface ChainFetchResult {
  spotPrice?: number;
  oc: OptionChainRows;
}

export interface OptionChainFeedConfig {
  /** Subscription owner id on the feed, e.g. 'nifty-options'. */
  owner: string;
  underlying: string;
  optionSegment: 'NSE_FNO' | 'BSE_FNO';
  /** Spot used to pick candidate contracts to stream when no live spot is known yet. */
  fallbackSpot: number;
  /** Also streams every contract within `strikes` steps of spot so candidate ranking compares live prices. */
  streamWindow?: { step: number; strikes: number };
  resolveExpiryYmd: () => string;
  selectCandidates: (spot: number) => {
    ceCandidates: Array<{ securityId?: string | number }>;
    peCandidates: Array<{ securityId?: string | number }>;
  };
}

export interface OptionChainFeedDeps {
  fetchChain?: (expiryYmd: string, underlying: string) => Promise<ChainFetchResult | null>;
  market?: Pick<MarketDataService, 'acquire' | 'release' | 'isConnected'> & Partial<Pick<MarketDataService, 'getQuote'>>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export const CHAIN_FRESH_MAX_AGE_MS = 5000;
export const CHAIN_AGING_MAX_AGE_MS = 15000;
/** A failed sync is tried once more after this pause, so one dropped request does not age the chain by a whole poll. */
export const CHAIN_SYNC_RETRY_DELAY_MS = 1000;

export class OptionChainFeed {
  chain: OptionChainRows | null = null;
  lastSpot: number | null = null;
  lastSyncTime = 0;

  private streamed = new Map<string, KiteSubscription>();
  private pinned = new Map<string, KiteSubscription>();
  private inflight: Promise<boolean> | null = null;
  private readonly fetchChain: NonNullable<OptionChainFeedDeps['fetchChain']>;
  private readonly market: NonNullable<OptionChainFeedDeps['market']>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly config: OptionChainFeedConfig, deps: OptionChainFeedDeps = {}) {
    this.fetchChain = deps.fetchChain ?? ((expiry, underlying) => kiteDirectService.fetchOptionChain(expiry, underlying));
    this.market = deps.market ?? marketData;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  /** Concurrent callers share one in-flight sync. Other underlyings are fetched but never stored here. */
  sync(ticker: string = this.config.underlying): Promise<boolean> {
    if (ticker.toUpperCase() !== this.config.underlying) {
      return this.fetchOnly(ticker);
    }
    if (!this.inflight) {
      this.inflight = this.doSync().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  getLiveOptionPrice(strike: number, type: 'CE' | 'PE'): number {
    const row = this.chain?.[strike];
    if (!row) return 0;
    const price = type === 'CE' ? row.ceLtp : row.peLtp;
    return price > 0 ? price : 0;
  }

  /** Exchange day high of a contract from its quote packets; 0 until one has arrived. */
  getDayHigh(strike: number, type: 'CE' | 'PE'): number {
    const row = this.chain?.[strike];
    const secId = type === 'CE' ? row?.ceSecId : row?.peSecId;
    if (!secId) return 0;
    return this.market.getQuote?.(this.config.optionSegment, secId)?.dayHigh ?? 0;
  }

  getQuoteFreshness(): Freshness {
    if (!this.market.isConnected()) return 'DISCONNECTED';
    const lastQuoteAt = this.latestQuoteTime();
    if (!lastQuoteAt) return 'STALE';
    const age = this.now() - lastQuoteAt;
    if (age < CHAIN_FRESH_MAX_AGE_MS) return 'FRESH';
    if (age < CHAIN_AGING_MAX_AGE_MS) return 'AGING';
    return 'STALE';
  }

  /** The newest of the last chain snapshot and the last streamed tick: a live socket keeps the quotes fresh between polls. */
  private latestQuoteTime(): number {
    let latest = this.lastSyncTime;
    if (!this.chain) return latest;
    for (const row of Object.values(this.chain)) {
      if (row.ceUpdatedTime !== undefined && row.ceUpdatedTime > latest) latest = row.ceUpdatedTime;
      if (row.peUpdatedTime !== undefined && row.peUpdatedTime > latest) latest = row.peUpdatedTime;
    }
    return latest;
  }

  updateFromTick(securityId: string, ltp: number, bid?: number, ask?: number): void {
    if (!this.chain || ltp <= 0) return;
    const now = this.now();
    for (const row of Object.values(this.chain)) {
      if (row.ceSecId && row.ceSecId === securityId) {
        row.ceLtp = ltp;
        if (bid !== undefined && bid > 0) row.ceBid = bid;
        if (ask !== undefined && ask > 0) row.ceAsk = ask;
        row.ceUpdatedTime = now;
        break;
      }
      if (row.peSecId && row.peSecId === securityId) {
        row.peLtp = ltp;
        if (bid !== undefined && bid > 0) row.peBid = bid;
        if (ask !== undefined && ask > 0) row.peAsk = ask;
        row.peUpdatedTime = now;
        break;
      }
    }
  }

  /** Clears the chain and releases every contract this feed was streaming (day rollover). */
  reset(): void {
    this.chain = null;
    this.lastSyncTime = 0;
    this.releaseStreamed([...this.streamed.keys()]);
    if (this.pinned.size > 0) {
      this.market.release(`${this.config.owner}-locked`, [...this.pinned.values()]);
      this.pinned.clear();
    }
  }

  /** Keeps locked contracts streaming for the session even if ranking or spot moves them out of the stream window. */
  pin(legs: Array<{ strike: number; type: 'CE' | 'PE' }>): void {
    if (!this.chain) return;
    const fresh: KiteSubscription[] = [];
    for (const { strike, type } of legs) {
      const row = this.chain[strike];
      const id = type === 'CE' ? row?.ceSecId : row?.peSecId;
      if (!id) continue;
      const sub: KiteSubscription = { exchangeSegment: this.config.optionSegment, securityId: String(id), mode: 'full' };
      const key = `${sub.exchangeSegment}:${sub.securityId}`;
      if (this.pinned.has(key)) continue;
      this.pinned.set(key, sub);
      fresh.push(sub);
    }
    if (fresh.length > 0) this.market.acquire(`${this.config.owner}-locked`, fresh);
  }

  private async fetchOnly(ticker: string): Promise<boolean> {
    try {
      const res = await this.fetchChain(this.config.resolveExpiryYmd(), ticker);
      return Boolean(res && res.oc && Object.keys(res.oc).length > 0);
    } catch {
      return false;
    }
  }

  private async doSync(): Promise<boolean> {
    if (await this.syncOnce()) return true;
    await this.sleep(CHAIN_SYNC_RETRY_DELAY_MS);
    if (await this.syncOnce()) return true;
    console.warn(
      `[OptionChainFeed] ${this.config.underlying} chain sync failed twice; last snapshot is ${Math.round(
        (this.now() - this.lastSyncTime) / 1000
      )}s old`
    );
    return false;
  }

  private async syncOnce(): Promise<boolean> {
    try {
      const startedAt = this.now();
      const res = await this.fetchChain(this.config.resolveExpiryYmd(), this.config.underlying);
      if (!res || !res.oc || Object.keys(res.oc).length === 0) return false;

      const now = this.now();
      const previous = this.chain;
      for (const [strikeKey, row] of Object.entries(res.oc)) {
        row.ceUpdatedTime = now;
        row.peUpdatedTime = now;
        // A tick that landed while the request was in flight is newer than the snapshot.
        const old = previous?.[Number(strikeKey)];
        if (old) {
          if (old.ceUpdatedTime !== undefined && old.ceUpdatedTime >= startedAt && old.ceLtp > 0) {
            row.ceLtp = old.ceLtp;
            row.ceUpdatedTime = old.ceUpdatedTime;
          }
          if (old.peUpdatedTime !== undefined && old.peUpdatedTime >= startedAt && old.peLtp > 0) {
            row.peLtp = old.peLtp;
            row.peUpdatedTime = old.peUpdatedTime;
          }
        }
      }
      this.chain = res.oc;
      if (res.spotPrice && res.spotPrice > 0) this.lastSpot = res.spotPrice;
      this.lastSyncTime = now;

      try {
        this.streamCandidates();
      } catch {
        // Streaming is best-effort; the snapshot is already stored.
      }
      return true;
    } catch {
      return false;
    }
  }

  // Streams only the current candidates; contracts that dropped out are released.
  private streamCandidates(): void {
    const { ceCandidates, peCandidates } = this.config.selectCandidates(this.lastSpot || this.config.fallbackSpot);
    const wanted = new Map<string, KiteSubscription>();
    const add = (securityId?: string | number) => {
      if (!securityId) return;
      const sub: KiteSubscription = { exchangeSegment: this.config.optionSegment, securityId: String(securityId), mode: 'full' };
      wanted.set(`${sub.exchangeSegment}:${sub.securityId}`, sub);
    };
    for (const c of [...ceCandidates, ...peCandidates]) add(c.securityId);

    const win = this.config.streamWindow;
    if (win && this.chain) {
      const spot = this.lastSpot || this.config.fallbackSpot;
      const reach = win.strikes * win.step;
      for (const [strikeKey, row] of Object.entries(this.chain)) {
        if (Math.abs(Number(strikeKey) - spot) > reach) continue;
        add(row.ceSecId);
        add(row.peSecId);
      }
    }

    const toAdd = [...wanted].filter(([key]) => !this.streamed.has(key));
    const toDrop = [...this.streamed.keys()].filter((key) => !wanted.has(key));

    if (toAdd.length > 0) {
      this.market.acquire(this.config.owner, toAdd.map(([, sub]) => sub));
      toAdd.forEach(([key, sub]) => this.streamed.set(key, sub));
    }
    this.releaseStreamed(toDrop);
  }

  private releaseStreamed(keys: string[]): void {
    const subs = keys.map((key) => this.streamed.get(key)).filter((s): s is KiteSubscription => Boolean(s));
    keys.forEach((key) => this.streamed.delete(key));
    if (subs.length > 0) this.market.release(this.config.owner, subs);
  }
}
