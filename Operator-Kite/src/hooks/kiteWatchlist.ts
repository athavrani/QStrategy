import { useCallback, useEffect, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { kiteFeedSocket } from '../services/kite/KiteFeedSocket';
import { kiteInstruments } from '../services/kite/KiteInstrumentService';
import { KITE_MODES, type KiteMode } from '../services/kite/kiteConstants';

export const WATCHLIST_KEY = 'kite_user_watchlist_v1';
/** Owner name the user's own instruments are subscribed under, apart from the strategies' subscriptions. */
export const WATCH_OWNER = 'user-watch';

/** What is persisted for each instrument the user picked. Contains no secrets. */
export interface WatchItem {
  token: number;
  symbol: string;
  mode: KiteMode;
}

const MAX_TOKEN = 4294967295; // instrument tokens are unsigned 32-bit on the wire

/** Validates a manually typed instrument token: digits only, a positive integer that fits 32 bits. */
export function parseTokenInput(text: string): { ok: true; token: number } | { ok: false; error: string } {
  const t = (text ?? '').trim();
  if (t === '') return { ok: false, error: 'Enter an instrument token.' };
  if (!/^\d+$/.test(t)) return { ok: false, error: 'An instrument token is a whole number, digits only.' };
  const token = Number(t);
  if (!Number.isSafeInteger(token) || token <= 0 || token > MAX_TOKEN) return { ok: false, error: 'The token must be a positive whole number.' };
  return { ok: true, token };
}

interface WatchlistDeps {
  storage?: Pick<typeof AsyncStorage, 'getItem' | 'setItem'>;
  feed?: Pick<typeof kiteFeedSocket, 'subscribeOwned' | 'unsubscribeOwned' | 'setMode'>;
  instruments?: Pick<typeof kiteInstruments, 'getByToken' | 'toSubscription'>;
}

type Listener = (items: WatchItem[]) => void;

const isMode = (m: unknown): m is KiteMode => (KITE_MODES as readonly unknown[]).includes(m);

/** The user's own instruments: persisted in AsyncStorage and subscribed on the live feed under one owner. */
export class KiteWatchlist {
  private items: WatchItem[] = [];
  private loaded = false;
  private readonly listeners = new Set<Listener>();
  private readonly storage: NonNullable<WatchlistDeps['storage']>;
  private readonly feed: NonNullable<WatchlistDeps['feed']>;
  private readonly instruments: NonNullable<WatchlistDeps['instruments']>;

  constructor(deps: WatchlistDeps = {}) {
    this.storage = deps.storage ?? AsyncStorage;
    this.feed = deps.feed ?? kiteFeedSocket;
    this.instruments = deps.instruments ?? kiteInstruments;
  }

  public list(): WatchItem[] {
    return this.items.map((i) => ({ ...i }));
  }

  public subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snapshot = this.list();
    this.listeners.forEach((l) => l(snapshot));
  }

  private async persist(): Promise<void> {
    try {
      await this.storage.setItem(WATCHLIST_KEY, JSON.stringify(this.items));
    } catch {
      // the list still works for this session
    }
  }

  /** Reads the saved list (once) and drops damaged entries. */
  public async load(): Promise<WatchItem[]> {
    if (this.loaded) return this.list();
    this.loaded = true;
    try {
      const raw = await this.storage.getItem(WATCHLIST_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      const seen = new Set<number>();
      this.items = (Array.isArray(parsed) ? parsed : []).flatMap((p: any) => {
        const token = Number(p?.token);
        if (!Number.isInteger(token) || token <= 0 || seen.has(token)) return [];
        seen.add(token);
        return [{ token, symbol: String(p?.symbol ?? `Token ${token}`), mode: isMode(p?.mode) ? p.mode : 'quote' } as WatchItem];
      });
    } catch {
      this.items = [];
    }
    this.emit();
    return this.list();
  }

  /** Subscribes the saved instruments on the live feed; call once at start-up and after the list was loaded. */
  public async restore(): Promise<void> {
    const items = await this.load();
    if (items.length > 0) this.feed.subscribeOwned(WATCH_OWNER, items.map((i) => this.instruments.toSubscription(i.token, i.mode)));
  }

  public async add(token: number, mode: KiteMode = 'quote', symbol?: string): Promise<WatchItem> {
    await this.load();
    const existing = this.items.find((i) => i.token === token);
    if (existing) {
      await this.setMode(token, mode);
      return { ...existing, mode };
    }
    const item: WatchItem = { token, symbol: symbol ?? this.instruments.getByToken(token)?.tradingSymbol ?? `Token ${token}`, mode };
    this.items = [...this.items, item];
    this.feed.subscribeOwned(WATCH_OWNER, [this.instruments.toSubscription(token, mode)]);
    await this.persist();
    this.emit();
    return { ...item };
  }

  public async remove(token: number): Promise<void> {
    await this.load();
    if (!this.items.some((i) => i.token === token)) return;
    this.items = this.items.filter((i) => i.token !== token);
    this.feed.unsubscribeOwned(WATCH_OWNER, [this.instruments.toSubscription(token)]);
    await this.persist();
    this.emit();
  }

  /** The mode applies to the instrument's one shared subscription on the feed. */
  public async setMode(token: number, mode: KiteMode): Promise<void> {
    await this.load();
    const item = this.items.find((i) => i.token === token);
    if (!item) return;
    item.mode = mode;
    this.feed.setMode(mode, [token]);
    await this.persist();
    this.emit();
  }
}

export const kiteWatchlist = new KiteWatchlist();

/** Watchlist items plus their latest LTP, kept up to date from the live feed while the component is mounted. */
export function useKiteWatchlist() {
  const [items, setItems] = useState<WatchItem[]>(() => kiteWatchlist.list());
  const [ltp, setLtp] = useState<Record<number, number>>({});

  useEffect(() => {
    const off = kiteWatchlist.subscribe(setItems);
    kiteWatchlist.load().then(setItems).catch(() => {});
    return off;
  }, []);

  useEffect(() => {
    const off = kiteFeedSocket.addTickListener((ticks) => {
      const wanted = new Set(kiteWatchlist.list().map((i) => i.token));
      const next: Record<number, number> = {};
      for (const tick of Object.values(ticks)) {
        if (wanted.has(tick.token) && Number.isFinite(tick.ltp)) next[tick.token] = tick.ltp;
      }
      if (Object.keys(next).length === 0) return;
      setLtp((prev) => (Object.entries(next).every(([k, v]) => prev[Number(k)] === v) ? prev : { ...prev, ...next }));
    });
    return off;
  }, []);

  const add = useCallback((token: number, mode?: KiteMode, symbol?: string) => kiteWatchlist.add(token, mode, symbol), []);
  const remove = useCallback((token: number) => kiteWatchlist.remove(token), []);
  const setMode = useCallback((token: number, mode: KiteMode) => kiteWatchlist.setMode(token, mode), []);
  return { items, ltp, add, remove, setMode };
}
