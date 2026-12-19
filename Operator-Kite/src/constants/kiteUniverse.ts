// =====================================================================
// Kite market universe: the four indexes and the 50-stock radar list.
// Instrument tokens are never stored here. They are resolved at runtime from the Zerodha instruments list, which is
// the only source of truth (exchanges reuse tokens between contracts, so a hardcoded token would go stale).
// =====================================================================

import { SENSEX_NIFTY_MASTER_CATALOG } from './stockUniverse';
import { kiteInstruments, KITE_UNDERLYINGS } from '../services/kite/KiteInstrumentService';
import type { KiteSubscription } from '../services/kite/KiteFeedSocket';

export type IndexUnderlying = 'NIFTY' | 'BANKNIFTY' | 'FINNIFTY' | 'SENSEX';

/** The indexes the radar streams, in display order. */
export const INDEX_UNDERLYINGS: readonly IndexUnderlying[] = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'SENSEX'];

/** Tickers of the radar stocks (NIFTY 50 and SENSEX constituents). */
export const KITE_STOCK_TICKERS: readonly string[] = SENSEX_NIFTY_MASTER_CATALOG.map((s) => s.ticker);

/** Symbols a renamed or demerged stock may be listed under; tried only when the catalog ticker is not in the list. */
const TICKER_ALIASES: Record<string, string[]> = {
  ZOMATO: ['ETERNAL'],
  ETERNAL: ['ZOMATO'],
  TATAMOTORS: ['TMPV'],
};

// The instruments cache keeps only these equities (plus indices and option chains); everything else loads on demand.
kiteInstruments.setEquityUniverse([...KITE_STOCK_TICKERS, ...Object.values(TICKER_ALIASES).flat()]);

/** Maps the names screens and strategies use for an underlying to the instruments-list key. */
export function normalizeUnderlying(name: string | undefined | null): IndexUnderlying | null {
  const clean = (name || 'NIFTY').toUpperCase().trim();
  if (clean === 'NIFTY' || clean === 'NIFTY 50') return 'NIFTY';
  if (clean === 'BANKNIFTY' || clean === 'NIFTY BANK' || clean === 'BANK NIFTY') return 'BANKNIFTY';
  if (clean === 'FINNIFTY' || clean === 'FIN NIFTY' || clean === 'NIFTY FIN SERVICE') return 'FINNIFTY';
  if (clean === 'SENSEX' || clean === 'BSE SENSEX') return 'SENSEX';
  return null;
}

/** Instrument token of an index as a string; undefined for FINNIFTY until the instruments list has loaded. */
export function indexSecurityId(underlying: string): string | undefined {
  const key = normalizeUnderlying(underlying);
  if (!key || !KITE_UNDERLYINGS[key]) return undefined;
  const token = kiteInstruments.indexToken(key);
  return token ? String(token) : undefined;
}

/** The index an instrument token belongs to, or null when it is not one of the four. */
export function underlyingOfIndexToken(securityId: string | number): IndexUnderlying | null {
  const id = String(securityId);
  return INDEX_UNDERLYINGS.find((u) => indexSecurityId(u) === id) ?? null;
}

let stockCache = new Map<string, string | undefined>();
let stockCacheSize = -1;

/** Instrument token of a radar stock as a string, or undefined while the instruments list does not know the ticker. */
export function stockSecurityId(ticker: string): string | undefined {
  const size = kiteInstruments.size();
  if (size !== stockCacheSize) {
    stockCache = new Map();
    stockCacheSize = size;
  }
  const clean = ticker.trim().toUpperCase();
  if (stockCache.has(clean)) return stockCache.get(clean);
  let token = kiteInstruments.equityToken(clean);
  for (const alias of TICKER_ALIASES[clean] ?? []) {
    if (token) break;
    token = kiteInstruments.equityToken(alias);
  }
  const id = token ? String(token) : undefined;
  if (size > 0) stockCache.set(clean, id);
  return id;
}

export function indexSubscriptions(): KiteSubscription[] {
  const subs: KiteSubscription[] = [];
  for (const u of INDEX_UNDERLYINGS) {
    const id = indexSecurityId(u);
    if (id) subs.push(kiteInstruments.toSubscription(Number(id)));
  }
  return subs;
}

export function stockSubscriptions(): KiteSubscription[] {
  const subs: KiteSubscription[] = [];
  for (const ticker of KITE_STOCK_TICKERS) {
    const id = stockSecurityId(ticker);
    if (id) subs.push(kiteInstruments.toSubscription(Number(id)));
  }
  return subs;
}
