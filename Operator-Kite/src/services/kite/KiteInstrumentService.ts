/**
 * Zerodha instruments list: download, parse, token <-> symbol mapping, lookup and option-chain construction.
 *
 * The list (https://api.kite.trade/instruments, gzipped CSV) is public, about 130k rows and changes daily. Exchanges
 * reuse instrument tokens for different contracts after each expiry, so contracts are keyed by exchange + tradingsymbol
 * and the token is only valid for the day the list was downloaded (Kite docs, "Instruments").
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { appSegmentNameOf, KITE_FALLBACK_INDEX_TOKENS } from './kiteConstants';

export type KiteInstrumentType = 'EQ' | 'FUT' | 'CE' | 'PE' | string;

export interface KiteInstrument {
  token: number;
  exchangeToken: number;
  tradingSymbol: string;
  name: string;
  lastPrice: number;
  /** YYYY-MM-DD, derivatives only. */
  expiry: string | null;
  strike: number | null;
  tickSize: number;
  lotSize: number;
  type: KiteInstrumentType;
  /** Kite segment, e.g. NSE, NFO-OPT, INDICES. */
  segment: string;
  /** Exchange, e.g. NSE, BSE, NFO, BFO. */
  exchange: string;
}

/** Splits one CSV line, honouring double-quoted fields (the `name` column is quoted, e.g. "NIFTY"). */
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

const COLUMNS = [
  'instrument_token', 'exchange_token', 'tradingsymbol', 'name', 'last_price', 'expiry', 'strike',
  'tick_size', 'lot_size', 'instrument_type', 'segment', 'exchange',
] as const;

/** Exchanges the app handles; MCX, currency and mutual-fund rows are dropped while parsing. */
export const KITE_SUPPORTED_EXCHANGES = new Set(['NSE', 'BSE', 'NFO', 'BFO']);

export interface ParseOptions {
  keep?: (i: KiteInstrument) => boolean;
}

/** Parses the instruments CSV. Rows that are damaged (wrong column count, non-numeric token) are skipped. */
export function parseInstrumentsCsv(text: string, options: ParseOptions = {}): { instruments: KiteInstrument[]; skipped: number } {
  const lines = text.split(/\r?\n/);
  const header = splitCsvLine(lines[0] ?? '').map((h) => h.trim());
  const idx: Record<string, number> = {};
  COLUMNS.forEach((c) => {
    idx[c] = header.indexOf(c);
  });
  const instruments: KiteInstrument[] = [];
  let skipped = 0;
  if (COLUMNS.some((c) => idx[c] < 0)) return { instruments, skipped: Math.max(0, lines.length - 1) };

  for (let n = 1; n < lines.length; n++) {
    const line = lines[n];
    if (!line) continue;
    const f = splitCsvLine(line);
    const token = Number(f[idx.instrument_token]);
    if (f.length < header.length || !Number.isInteger(token) || token <= 0) {
      skipped++;
      continue;
    }
    const exchange = f[idx.exchange];
    if (!KITE_SUPPORTED_EXCHANGES.has(exchange)) continue;
    const strike = f[idx.strike] === '' ? null : Number(f[idx.strike]);
    const inst: KiteInstrument = {
      token,
      exchangeToken: Number(f[idx.exchange_token]) || 0,
      tradingSymbol: f[idx.tradingsymbol],
      name: f[idx.name] ?? '',
      lastPrice: Number(f[idx.last_price]) || 0,
      expiry: f[idx.expiry] || null,
      strike: strike !== null && Number.isFinite(strike) ? strike : null,
      tickSize: Number(f[idx.tick_size]) || 0.05,
      lotSize: Number(f[idx.lot_size]) || 1,
      type: f[idx.instrument_type],
      segment: f[idx.segment],
      exchange,
    };
    if (!options.keep || options.keep(inst)) instruments.push(inst);
  }
  return { instruments, skipped };
}

/** Underlyings with listed options, how Kite names them in the list, and the index that prices them. */
export interface UnderlyingSpec {
  name: string;
  exchange: 'NFO' | 'BFO';
  indexSymbol: string;
  indexExchange: 'NSE' | 'BSE';
  strikeStep: number;
}

export const KITE_UNDERLYINGS: Record<string, UnderlyingSpec> = {
  NIFTY: { name: 'NIFTY', exchange: 'NFO', indexSymbol: 'NIFTY 50', indexExchange: 'NSE', strikeStep: 50 },
  BANKNIFTY: { name: 'BANKNIFTY', exchange: 'NFO', indexSymbol: 'NIFTY BANK', indexExchange: 'NSE', strikeStep: 100 },
  FINNIFTY: { name: 'FINNIFTY', exchange: 'NFO', indexSymbol: 'NIFTY FIN SERVICE', indexExchange: 'NSE', strikeStep: 50 },
  SENSEX: { name: 'SENSEX', exchange: 'BFO', indexSymbol: 'SENSEX', indexExchange: 'BSE', strikeStep: 100 },
};

const SOURCE_URL = 'https://api.kite.trade/instruments';
// v2: the core set no longer holds every equity (it was ~5.7 MB, near AsyncStorage's whole-app budget on Android)
const CACHE_KEY = 'kite_instruments_core_v2';
const CORE_EXPIRIES = 3;

export interface ChainRow {
  strike: number;
  ce?: KiteInstrument;
  pe?: KiteInstrument;
}

type FetchLike = (url: string, init?: any) => Promise<any>;

export interface InstrumentServiceDeps {
  fetchImpl?: FetchLike;
  storage?: Pick<typeof AsyncStorage, 'getItem' | 'setItem'>;
  now?: () => number;
  equityUniverse?: readonly string[];
}

const istDate = (ms: number) => new Date(ms + 5.5 * 3600e3).toISOString().slice(0, 10);

export class KiteInstrumentService {
  private byToken = new Map<number, KiteInstrument>();
  private bySymbol = new Map<string, KiteInstrument>();
  private loadedDate: string | null = null;
  private fullLoaded = false;
  private inflight: Promise<boolean> | null = null;
  private readonly fetchImpl: FetchLike;
  private readonly storage: NonNullable<InstrumentServiceDeps['storage']>;
  private readonly now: () => number;
  /** Cash equities kept in the cached core set; set by the app's stock universe. */
  private equityUniverse = new Set<string>();

  constructor(deps: InstrumentServiceDeps = {}) {
    this.fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
    this.storage = deps.storage ?? AsyncStorage;
    this.now = deps.now ?? Date.now;
    if (deps.equityUniverse) this.setEquityUniverse(deps.equityUniverse);
  }

  /** Names the cash equities the app tracks (e.g. RELIANCE). A changed list invalidates today's cached core set. */
  public setEquityUniverse(tickers: readonly string[]): void {
    this.equityUniverse = new Set(tickers.map((t) => t.toUpperCase()));
  }

  private universeKey(): string {
    const sorted = [...this.equityUniverse].sort();
    let h = 0;
    for (const ch of sorted.join(',')) h = (h * 31 + ch.charCodeAt(0)) | 0;
    return `${sorted.length}:${h}`;
  }

  // ------------------------------------------------------------------ loading

  public isLoaded(): boolean {
    return this.loadedDate === istDate(this.now()) && this.byToken.size > 0;
  }

  public isFullListLoaded(): boolean {
    return this.isLoaded() && this.fullLoaded;
  }

  public size(): number {
    return this.byToken.size;
  }

  private index(list: KiteInstrument[], replace: boolean): void {
    if (replace) {
      this.byToken.clear();
      this.bySymbol.clear();
    }
    for (const i of list) {
      this.byToken.set(i.token, i);
      this.bySymbol.set(`${i.exchange}:${i.tradingSymbol}`, i);
    }
    this.loadedDate = istDate(this.now());
  }

  /**
   * Makes the working set available: today's cached core set if there is one, else a download. The core set is every
   * index, every NSE/BSE equity and the nearest expiries of the option underlyings; the full list is loaded on demand.
   */
  public ensureLoaded(): Promise<boolean> {
    if (this.isLoaded()) return Promise.resolve(true);
    if (!this.inflight) {
      this.inflight = this.loadCore().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  private async loadCore(): Promise<boolean> {
    const today = istDate(this.now());
    try {
      const cached = await this.storage.getItem(CACHE_KEY);
      if (cached) {
        const parsed = JSON.parse(cached) as { date: string; universe?: string; rows: any[][] };
        if (parsed?.date === today && parsed.universe === this.universeKey() && Array.isArray(parsed.rows) && parsed.rows.length > 0) {
          this.index(parsed.rows.map(fromRow), true);
          this.fullLoaded = false;
          return true;
        }
      }
    } catch {
      // a damaged cache is simply re-downloaded
    }
    return this.download(false);
  }

  /** Downloads the whole list (for symbol lookup beyond the core set). */
  public async loadFullList(): Promise<boolean> {
    if (this.isFullListLoaded()) return true;
    return this.download(true);
  }

  private async download(full: boolean): Promise<boolean> {
    let text: string;
    try {
      const res = await this.fetchImpl(SOURCE_URL, { headers: { 'X-Kite-Version': '3' } });
      if (!res.ok) return false;
      text = await res.text();
    } catch {
      return false;
    }
    const all = parseInstrumentsCsv(text).instruments;
    if (all.length === 0) return false;

    const core = selectCore(all, istDate(this.now()), this.equityUniverse);
    this.index(full ? all : core, true);
    this.fullLoaded = full;
    try {
      await this.storage.setItem(CACHE_KEY, JSON.stringify({ date: istDate(this.now()), universe: this.universeKey(), rows: core.map(toRow) }));
    } catch {
      // caching is an optimisation
    }
    return true;
  }

  // ------------------------------------------------------------------- lookup

  public getByToken(token: number): KiteInstrument | undefined {
    return this.byToken.get(token);
  }

  public getBySymbol(exchange: string, tradingSymbol: string): KiteInstrument | undefined {
    return this.bySymbol.get(`${exchange}:${tradingSymbol}`);
  }

  /** The `exchange:tradingsymbol` key Kite's REST API uses, for a token. */
  public symbolKeyOf(token: number): string | undefined {
    const i = this.byToken.get(token);
    return i ? `${i.exchange}:${i.tradingSymbol}` : undefined;
  }

  /** Token of an NSE equity such as RELIANCE; undefined when the list does not know it. */
  public equityToken(ticker: string): number | undefined {
    const i = this.bySymbol.get(`NSE:${ticker.toUpperCase()}`);
    return i && i.type === 'EQ' ? i.token : undefined;
  }

  /** Index instrument for an option underlying; falls back to the documented token before the list is loaded. */
  public indexToken(underlying: string): number | undefined {
    const spec = KITE_UNDERLYINGS[underlying.toUpperCase()];
    if (!spec) return undefined;
    const i = this.bySymbol.get(`${spec.indexExchange}:${spec.indexSymbol}`);
    if (i) return i.token;
    return (KITE_FALLBACK_INDEX_TOKENS as Record<string, number>)[spec.indexSymbol];
  }

  /** Case-insensitive search on trading symbol and name, best matches first. */
  public search(query: string, limit = 25): KiteInstrument[] {
    const q = query.trim().toUpperCase();
    if (q.length < 2) return [];
    const scored: Array<{ i: KiteInstrument; score: number }> = [];
    for (const i of this.byToken.values()) {
      const sym = i.tradingSymbol.toUpperCase();
      let score = -1;
      if (sym === q) score = 0;
      else if (sym.startsWith(q)) score = 1;
      else if (sym.includes(q)) score = 2;
      else if (i.name.toUpperCase().includes(q)) score = 3;
      if (score >= 0) scored.push({ i, score });
    }
    scored.sort((a, b) => a.score - b.score || a.i.tradingSymbol.length - b.i.tradingSymbol.length || a.i.tradingSymbol.localeCompare(b.i.tradingSymbol));
    return scored.slice(0, limit).map((s) => s.i);
  }

  // ------------------------------------------------------------ option chains

  /** Upcoming expiries (YYYY-MM-DD, today included) of an underlying's options, soonest first. */
  public getExpiries(underlying: string): string[] {
    const spec = KITE_UNDERLYINGS[underlying.toUpperCase()];
    if (!spec) return [];
    const today = istDate(this.now());
    const set = new Set<string>();
    for (const i of this.byToken.values()) {
      if (i.exchange === spec.exchange && i.name === spec.name && (i.type === 'CE' || i.type === 'PE') && i.expiry && i.expiry >= today) {
        set.add(i.expiry);
      }
    }
    return [...set].sort();
  }

  public getChain(underlying: string, expiry: string): ChainRow[] {
    const spec = KITE_UNDERLYINGS[underlying.toUpperCase()];
    if (!spec) return [];
    const rows = new Map<number, ChainRow>();
    for (const i of this.byToken.values()) {
      if (i.exchange !== spec.exchange || i.name !== spec.name || i.expiry !== expiry || i.strike === null) continue;
      if (i.type !== 'CE' && i.type !== 'PE') continue;
      const row = rows.get(i.strike) ?? { strike: i.strike };
      if (i.type === 'CE') row.ce = i;
      else row.pe = i;
      rows.set(i.strike, row);
    }
    return [...rows.values()].sort((a, b) => a.strike - b.strike);
  }

  /** Lot size of an underlying's options for an expiry, or undefined when unknown. */
  public lotSizeOf(underlying: string, expiry: string): number | undefined {
    return this.getChain(underlying, expiry).find((r) => r.ce || r.pe)?.ce?.lotSize ?? this.getChain(underlying, expiry).find((r) => r.pe)?.pe?.lotSize;
  }

  /** The feed's subscription shape for an instrument. */
  public toSubscription(token: number, mode?: 'ltp' | 'quote' | 'full') {
    return { exchangeSegment: appSegmentNameOf(token), securityId: String(token), ...(mode ? { mode } : {}) };
  }
}

function toRow(i: KiteInstrument): any[] {
  return [i.token, i.exchangeToken, i.tradingSymbol, i.name, i.lastPrice, i.expiry, i.strike, i.tickSize, i.lotSize, i.type, i.segment, i.exchange];
}

function fromRow(r: any[]): KiteInstrument {
  return {
    token: r[0], exchangeToken: r[1], tradingSymbol: r[2], name: r[3], lastPrice: r[4], expiry: r[5], strike: r[6],
    tickSize: r[7], lotSize: r[8], type: r[9], segment: r[10], exchange: r[11],
  };
}

/**
 * Indices, the nearest expiries of the option underlyings, and the cash equities named in `equitySymbols` (the radar
 * universe). Other equities are about 80% of the list and are only loaded on demand (`loadFullList`), because the core
 * set is cached in AsyncStorage, whose Android budget is about 6 MB for the whole app.
 */
export function selectCore(
  all: KiteInstrument[],
  today: string = istDate(Date.now()),
  equitySymbols: ReadonlySet<string> = new Set()
): KiteInstrument[] {
  const byUnderlying = new Map<string, Set<string>>();
  for (const i of all) {
    const spec = KITE_UNDERLYINGS[i.name];
    if (spec && i.exchange === spec.exchange && i.expiry && i.expiry >= today && (i.type === 'CE' || i.type === 'PE')) {
      const set = byUnderlying.get(i.name) ?? new Set<string>();
      set.add(i.expiry);
      byUnderlying.set(i.name, set);
    }
  }
  const nearest = new Map<string, Set<string>>();
  byUnderlying.forEach((exps, name) => nearest.set(name, new Set([...exps].sort().slice(0, CORE_EXPIRIES))));

  return all.filter((i) => {
    if (i.segment === 'INDICES') return true;
    if (i.type === 'EQ' && i.exchange === 'NSE' && i.segment === 'NSE') return equitySymbols.has(i.tradingSymbol.toUpperCase());
    const exps = nearest.get(i.name);
    return !!exps && !!i.expiry && exps.has(i.expiry) && (i.type === 'CE' || i.type === 'PE' || i.type === 'FUT') && KITE_UNDERLYINGS[i.name]?.exchange === i.exchange;
  });
}

export const kiteInstruments = new KiteInstrumentService();
