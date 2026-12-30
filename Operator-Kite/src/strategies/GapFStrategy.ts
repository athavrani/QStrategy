/**
 * GAP-F — Gap + First 5-Min Candle (NIFTY ATM option buying, intraday, trend-following).
 *
 * 1. 09:15  Gap = open vs previous close. |gap| >= 0.3% arms the setup, otherwise no trade today.
 * 2. 09:20  The first 5-min candle's high and low are the two lines.
 * 3. Gap up   -> first 5-min candle that CLOSES above the high line buys the ATM call.
 *    Gap down -> first 5-min candle that CLOSES below the low line buys the ATM put. A wick is not enough.
 * 4. Stop loss = low (call) / high (put) of the breakout candle, measured on NIFTY.
 * 5. +40 NIFTY points: book half and move the stop to entry. The rest exits at 15:15 or on the stop.
 *
 * Everything here is a pure function of the previous close, the day open and the one-minute candles of the index.
 * The state is replayed from those candles on every call, so a restart of the app cannot change the outcome.
 */

export const GAP_F_MIN_GAP_PCT = 0.3;
export const GAP_F_BOOK_POINTS = 40;
export const GAP_F_SESSION_OPEN_SEC = 9 * 3600 + 15 * 60;
export const GAP_F_EXIT_SEC = 15 * 3600 + 15 * 60;
export const GAP_F_CANDLE_SEC = 300;
export const GAP_F_STRIKE_STEP = 50;

/** How long after the first candle closes a missing candle is treated as "still loading" rather than "no data". */
const DATA_GRACE_SEC = 90;

export interface GapFBar {
  /** Epoch seconds at which the minute starts. */
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface GapFCandle {
  /** Seconds after IST midnight at which the 5-min candle starts. */
  startSec: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export type GapFStatus =
  | 'WAITING'
  | 'NO_DATA'
  | 'NO_GAP'
  | 'ARMED'
  | 'IN_TRADE'
  | 'HALF_BOOKED'
  | 'SL_HIT'
  | 'COST_EXIT'
  | 'TIME_EXIT'
  | 'NO_BREAKOUT';

export interface GapFWatchedCandle {
  startSec: number;
  high: number;
  low: number;
  close: number;
  /** Closed outside the line in the gap's direction: the breakout. */
  outside: boolean;
  /** Pushed through the line but closed back inside: not enough. */
  wickOnly: boolean;
}

export interface GapFSetup {
  status: GapFStatus;
  /** Percent gap of the open against the previous close; null until both are known. */
  gapPct: number | null;
  direction: 'UP' | 'DOWN' | null;
  prevClose?: number;
  open?: number;
  firstCandle?: { open: number; high: number; low: number; close: number };
  /** The 5-min candles checked against the line, the latest few, ending at the breakout candle if there is one. */
  watched?: GapFWatchedCandle[];
  highLine?: number;
  lowLine?: number;
  side?: 'CE' | 'PE';
  /** NIFTY close of the breakout candle. */
  entrySpot?: number;
  /** Seconds after IST midnight at which the breakout candle closed. */
  entryAtSec?: number;
  slSpot?: number;
  slPoints?: number;
  bookSpot?: number;
  halfBookedAtSec?: number;
  exitSpot?: number;
  exitAtSec?: number;
}

export interface GapFInput {
  prevClose: number;
  dayOpen?: number;
  bars: GapFBar[];
  /** Latest NIFTY price; checked against the stop and the +40 level between candles. */
  spot: number;
  /** Seconds after IST midnight. */
  nowSec: number;
  /** Epoch seconds of IST midnight of the trading day. */
  dayStartEpoch: number;
}

const TERMINAL: GapFStatus[] = ['SL_HIT', 'COST_EXIT', 'TIME_EXIT'];

export const isGapFTerminal = (status: GapFStatus): boolean => TERMINAL.includes(status);

const round2 = (n: number): number => +n.toFixed(2);

export function clockOfSec(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return [h, m, s].map((v) => String(v).padStart(2, '0')).join(':');
}

/** Strike nearest to the NIFTY price. */
export function gapFAtmStrike(spot: number): number {
  return Math.round(spot / GAP_F_STRIKE_STEP) * GAP_F_STRIKE_STEP;
}

/**
 * Groups one-minute bars into 5-min candles from 09:15. A candle is returned only when all five of its minutes
 * are present AND the first minute of the next candle exists, which proves the last minute has stopped changing.
 */
export function buildFiveMinCandles(bars: GapFBar[], dayStartEpoch: number): GapFCandle[] {
  const byStart = new Map<number, GapFBar[]>();
  const seen = new Set<number>();
  for (const b of bars) {
    const sec = b.ts - dayStartEpoch;
    if (sec < GAP_F_SESSION_OPEN_SEC) continue;
    seen.add(sec);
    const start = GAP_F_SESSION_OPEN_SEC + Math.floor((sec - GAP_F_SESSION_OPEN_SEC) / GAP_F_CANDLE_SEC) * GAP_F_CANDLE_SEC;
    const list = byStart.get(start) ?? [];
    list.push(b);
    byStart.set(start, list);
  }

  const candles: GapFCandle[] = [];
  for (const [startSec, list] of byStart) {
    if (list.length !== 5 || !seen.has(startSec + GAP_F_CANDLE_SEC)) continue;
    list.sort((a, b) => a.ts - b.ts);
    candles.push({
      startSec,
      open: list[0].open,
      high: Math.max(...list.map((b) => b.high)),
      low: Math.min(...list.map((b) => b.low)),
      close: list[list.length - 1].close,
    });
  }
  return candles.sort((a, b) => a.startSec - b.startSec);
}

export function evaluateGapF(input: GapFInput): GapFSetup {
  const { prevClose, bars, spot, nowSec, dayStartEpoch } = input;
  const waiting: GapFSetup = { status: 'WAITING', gapPct: null, direction: null };
  if (nowSec < GAP_F_SESSION_OPEN_SEC) return waiting;

  const sorted = [...bars].sort((a, b) => a.ts - b.ts);
  // The first recorded 09:15 minute is the open; the quote's open can still be the previous session's in the first seconds
  const open = sorted.find((b) => b.ts - dayStartEpoch >= GAP_F_SESSION_OPEN_SEC)?.open ?? (input.dayOpen && input.dayOpen > 0 ? input.dayOpen : undefined);
  const firstCandleEnd = GAP_F_SESSION_OPEN_SEC + GAP_F_CANDLE_SEC;
  if (!(prevClose > 0) || !open || !(open > 0)) {
    return { ...waiting, status: nowSec < firstCandleEnd + DATA_GRACE_SEC ? 'WAITING' : 'NO_DATA' };
  }

  const gap = ((open - prevClose) / prevClose) * 100;
  const gapPct = round2(gap);
  const known = { prevClose: round2(prevClose), open: round2(open) };
  if (Math.abs(gap) < GAP_F_MIN_GAP_PCT - 1e-9) return { status: 'NO_GAP', gapPct, direction: null, ...known };
  const direction = gap > 0 ? 'UP' : 'DOWN';
  const setup: GapFSetup = { status: 'WAITING', gapPct, direction, ...known };

  const candles = buildFiveMinCandles(sorted, dayStartEpoch).filter((c) => nowSec >= c.startSec + GAP_F_CANDLE_SEC);
  const first = candles.find((c) => c.startSec === GAP_F_SESSION_OPEN_SEC);
  if (!first) {
    return { ...setup, status: nowSec < firstCandleEnd + DATA_GRACE_SEC ? 'WAITING' : 'NO_DATA' };
  }

  const highLine = first.high;
  const lowLine = first.low;
  const firstCandle = { open: first.open, high: first.high, low: first.low, close: first.close };
  const armed: GapFSetup = { ...setup, status: 'ARMED', highLine, lowLine, firstCandle };

  // Only a close counts, and only after the first candle; a candle ending at the exit time has nothing left to ride
  const eligible = candles.filter((c) => c.startSec > GAP_F_SESSION_OPEN_SEC && c.startSec + GAP_F_CANDLE_SEC < GAP_F_EXIT_SEC);
  const outside = (c: GapFCandle): boolean => (direction === 'UP' ? c.close > highLine : c.close < lowLine);
  const breakout = eligible.find(outside);
  const checked = breakout ? eligible.slice(0, eligible.indexOf(breakout) + 1) : eligible;
  armed.watched = checked.slice(-8).map((c) => ({
    startSec: c.startSec,
    high: c.high,
    low: c.low,
    close: c.close,
    outside: outside(c),
    wickOnly: !outside(c) && (direction === 'UP' ? c.high > highLine : c.low < lowLine),
  }));
  if (!breakout) return nowSec >= GAP_F_EXIT_SEC ? { ...armed, status: 'NO_BREAKOUT' } : armed;

  const up = direction === 'UP';
  const entrySpot = breakout.close;
  const entryAtSec = breakout.startSec + GAP_F_CANDLE_SEC;
  const slSpot = up ? breakout.low : breakout.high;
  const bookSpot = up ? entrySpot + GAP_F_BOOK_POINTS : entrySpot - GAP_F_BOOK_POINTS;
  const trade: GapFSetup = {
    ...armed,
    status: 'IN_TRADE',
    side: up ? 'CE' : 'PE',
    entrySpot: round2(entrySpot),
    entryAtSec,
    slSpot: round2(slSpot),
    slPoints: round2(Math.abs(entrySpot - slSpot)),
    bookSpot: round2(bookSpot),
  };

  // Minutes after entry, then the live price as a final zero-width point
  const path: Array<{ sec: number; high: number; low: number }> = sorted
    .map((b) => ({ sec: b.ts - dayStartEpoch, high: b.high, low: b.low }))
    .filter((p) => p.sec >= entryAtSec && p.sec < GAP_F_EXIT_SEC);
  if (spot > 0 && nowSec >= entryAtSec && nowSec < GAP_F_EXIT_SEC) path.push({ sec: nowSec, high: spot, low: spot });

  const beyond = (level: number, p: { high: number; low: number }, favourable: boolean): boolean =>
    favourable === up ? p.high >= level : p.low <= level;

  for (const p of path) {
    if (trade.status === 'IN_TRADE') {
      // A minute that reaches both levels is counted as stopped out: the order inside a minute is unknown
      if (beyond(slSpot, p, false)) return { ...trade, status: 'SL_HIT', exitSpot: trade.slSpot, exitAtSec: p.sec };
      if (beyond(bookSpot, p, true)) {
        trade.status = 'HALF_BOOKED';
        trade.halfBookedAtSec = p.sec;
      }
    } else if (beyond(entrySpot, p, false)) {
      return { ...trade, status: 'COST_EXIT', exitSpot: trade.entrySpot, exitAtSec: p.sec };
    }
  }

  if (nowSec >= GAP_F_EXIT_SEC) {
    return { ...trade, status: 'TIME_EXIT', exitSpot: spot > 0 ? round2(spot) : undefined, exitAtSec: GAP_F_EXIT_SEC };
  }
  return trade;
}

export interface GapFTrade {
  symbol: string;
  strike: number;
  securityId: string;
  segment: 'NSE_FNO';
  entryPremium: number;
  /** Clock time (IST) of the breakout candle close. */
  entryTime: string;
  halfBookPremium?: number;
  exitPremium?: number;
}

/** What the engine reads: the replayed setup plus the option contract bought for it. */
export interface GapFLiveState extends GapFSetup {
  trade?: GapFTrade;
  /** The breakout was found too late to alert, so no trade is journaled for it. */
  missed?: boolean;
}

/** Option points for the whole position: half exits at the +40 level, the rest at the final exit. */
export function gapFPnlPoints(trade: GapFTrade, halfBooked: boolean): number | undefined {
  if (trade.exitPremium === undefined) return undefined;
  const rest = trade.exitPremium - trade.entryPremium;
  if (!halfBooked || trade.halfBookPremium === undefined) return round2(rest);
  return round2(0.5 * (trade.halfBookPremium - trade.entryPremium) + 0.5 * rest);
}
