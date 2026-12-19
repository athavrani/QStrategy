/**
 * Zerodha Kite constants: endpoints, subscription modes and segment handling.
 *
 * Two connection profiles exist and they are NOT interchangeable:
 *  - ENCTOKEN: the web-session token of kite.zerodha.com, as used by the reference desktop app. Undocumented.
 *  - ACCESS_TOKEN: Kite Connect's documented api_key + access_token pair.
 * See KITE_AUTH_NOTES.md for the differences and the risks.
 */

export type KiteMode = 'ltp' | 'quote' | 'full';
export const KITE_MODES: readonly KiteMode[] = ['ltp', 'quote', 'full'];

export type KiteAuthMode = 'ENCTOKEN' | 'ACCESS_TOKEN';

/** Kite allows 3000 instruments on one WebSocket connection. */
export const KITE_MAX_SUBSCRIPTIONS = 3000;

export interface KiteEndpoints {
  /** Base URL of the REST API (no trailing slash). */
  rest: string;
  /** WebSocket base URL (no query string). */
  ws: string;
}

/** Documented Kite Connect endpoints (https://kite.trade/docs/connect/v3/). */
export const KITE_OFFICIAL_ENDPOINTS: KiteEndpoints = {
  rest: 'https://api.kite.trade',
  ws: 'wss://ws.kite.trade',
};

/** Endpoints used by the Kite web front-end, which the reference desktop app connects to. Undocumented. */
export const KITE_WEB_ENDPOINTS: KiteEndpoints = {
  rest: 'https://kite.zerodha.com/oms',
  ws: 'wss://ws.zerodha.com',
};

/** Fixed query values the web front-end sends; they are part of the reference app's WebSocket URL. */
export const KITE_WEB_WS_PARAMS = {
  api_key: 'kitefront',
  'user-agent': 'kite3-web',
  version: '3.0.0',
} as const;

// Segment id = instrument_token & 0xff (kiteconnect client libraries use the same table).
export const KITE_SEG_NSE = 1;
export const KITE_SEG_NFO = 2;
export const KITE_SEG_CDS = 3;
export const KITE_SEG_BSE = 4;
export const KITE_SEG_BFO = 5;
export const KITE_SEG_BCD = 6;
export const KITE_SEG_MCX = 7;
export const KITE_SEG_MCXSX = 8;
export const KITE_SEG_INDICES = 9;

/**
 * App-level segment codes, kept from the app's market-data layer so the snapshot store, option-chain feed and
 * strategies need no change: 0 index, 1 NSE cash, 2 NSE F&O, 3 currency, 4 BSE cash, 5 MCX, 7 BSE currency, 8 BSE F&O.
 */
const APP_SEGMENT_BY_KITE: Record<number, number> = {
  [KITE_SEG_INDICES]: 0,
  [KITE_SEG_NSE]: 1,
  [KITE_SEG_NFO]: 2,
  [KITE_SEG_CDS]: 3,
  [KITE_SEG_BSE]: 4,
  [KITE_SEG_MCX]: 5,
  [KITE_SEG_BCD]: 7,
  [KITE_SEG_BFO]: 8,
};

export function kiteSegmentOf(token: number): number {
  return token & 0xff;
}

/** App segment code for a Kite instrument token; unmapped Kite segments map to 100 + their Kite id. */
export function appSegmentOfToken(token: number): number {
  const seg = kiteSegmentOf(token);
  return APP_SEGMENT_BY_KITE[seg] ?? 100 + seg;
}

/** Price divisor for a token's segment: currency 10^7, BCD 10^4, everything else 100 (prices are in paise). */
export function priceDivisorOf(token: number): number {
  const seg = kiteSegmentOf(token);
  if (seg === KITE_SEG_CDS) return 10000000;
  if (seg === KITE_SEG_BCD) return 10000;
  return 100;
}

export function isIndexToken(token: number): boolean {
  return kiteSegmentOf(token) === KITE_SEG_INDICES;
}

export const APP_SEGMENT_NAMES: Record<number, string> = {
  0: 'IDX_I',
  1: 'NSE_EQ',
  2: 'NSE_FNO',
  3: 'NSE_CURRENCY',
  4: 'BSE_EQ',
  5: 'MCX_COMM',
  7: 'BSE_CURRENCY',
  8: 'BSE_FNO',
};

export function appSegmentNameOf(token: number): string {
  const code = appSegmentOfToken(token);
  return APP_SEGMENT_NAMES[code] ?? `SEG_${code}`;
}

/**
 * Index instrument tokens that are stable and appear in Kite's own examples. The instruments list is the source of
 * truth and replaces these at runtime; they only let the feed subscribe before the list has been downloaded.
 */
export const KITE_FALLBACK_INDEX_TOKENS = {
  'NIFTY 50': 256265,
  'NIFTY BANK': 260105,
  SENSEX: 265,
} as const;
