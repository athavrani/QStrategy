import { kiteInstruments } from '../services/kite/KiteInstrumentService';
import { appSegmentNameOf } from '../services/kite/kiteConstants';
import {
  KITE_EXCHANGES,
  KITE_PRODUCTS,
  validateOrderRequest,
  type KiteExchange,
  type OrderRequest,
  type ProductType,
} from './KiteOrderClient';
import type { ExecutableSignal, ExecutionSettings, ExecutableStrategyId } from './types';
import { EXECUTABLE_STRATEGIES } from './types';

const TICK = 0.05;

export function isExecutableStrategy(id: string): id is ExecutableStrategyId {
  return (EXECUTABLE_STRATEGIES as readonly string[]).includes(id);
}

/** Rounds up to the option tick size (0.05) so a buy limit is never below the buffered price. */
export function roundUpToTick(price: number): number {
  return Number((Math.ceil(price / TICK - 1e-9) * TICK).toFixed(2));
}

/**
 * Stable per signal, so recording the same signal twice updates one row instead of adding another.
 * It is also the Kite order tag of the live order, so it is letters and digits only and at most 20 characters.
 */
export function paperCorrelationId(journalId: string): string {
  const clean = journalId.replace(/[^a-zA-Z0-9]/g, '');
  return `QSP${clean.slice(-17)}`;
}

/** Accepts a Kite exchange or the app's market-data segment names (NSE_FNO, BSE_FNO, NSE_EQ, BSE_EQ). */
export function toKiteExchange(segment: string | null | undefined): KiteExchange | null {
  const s = String(segment ?? '').trim().toUpperCase();
  if ((KITE_EXCHANGES as readonly string[]).includes(s)) return s as KiteExchange;
  switch (s) {
    case 'NSE_FNO':
      return 'NFO';
    case 'BSE_FNO':
      return 'BFO';
    case 'NSE_EQ':
      return 'NSE';
    case 'BSE_EQ':
      return 'BSE';
    default:
      return null;
  }
}

/** Accepts a Kite product or the intraday/carry names the strategies use (INTRADAY -> MIS, MARGIN -> NRML). */
export function toKiteProduct(product: string | null | undefined): ProductType | null {
  const p = String(product ?? '').trim().toUpperCase();
  if ((KITE_PRODUCTS as readonly string[]).includes(p)) return p as ProductType;
  if (p === 'INTRADAY') return 'MIS';
  if (p === 'MARGIN') return 'NRML';
  return null;
}

/** The market-data segment name of an instrument token, for looking up its live quote. */
export function quoteSegmentOf(securityId: string | number): string {
  const token = Number(securityId);
  return Number.isInteger(token) && token > 0 ? appSegmentNameOf(token) : 'NSE_EQ';
}

export type MappingResult = { ok: true; request: OrderRequest; lots: number } | { ok: false; reason: string };

/** Builds the entry order for a signal, or says why it cannot be built. Entry orders are buy limit orders. */
export function buildOrderRequest(signal: ExecutableSignal, settings: ExecutionSettings): MappingResult {
  if (!isExecutableStrategy(signal.strategyId)) return { ok: false, reason: 'This strategy is alert-only.' };
  if (signal.side !== 'BUY') return { ok: false, reason: 'Only BUY entries are executed.' };
  if (!signal.hint) return { ok: false, reason: 'No instrument data for this signal (instrument token missing).' };
  if (!(signal.entryPrice > 0)) return { ok: false, reason: 'Signal has no valid entry price.' };

  const hint = signal.hint;
  // The instruments list is the source of truth for the trading symbol and exchange of a token.
  const inst = kiteInstruments.getByToken(Number(hint.securityId));
  const exchange = inst ? toKiteExchange(inst.exchange) : toKiteExchange(hint.exchangeSegment);
  const product = toKiteProduct(hint.productType);
  if (!exchange) return { ok: false, reason: `Unsupported exchange for this signal (${hint.exchangeSegment}).` };
  if (!product) return { ok: false, reason: `Unsupported product for this signal (${hint.productType}).` };

  const lots = settings.strategies[signal.strategyId].lots;
  const request: OrderRequest = {
    correlationId: paperCorrelationId(signal.journalId),
    transactionType: 'BUY',
    exchange,
    tradingSymbol: inst?.tradingSymbol ?? hint.tradingSymbol,
    product,
    orderType: 'LIMIT',
    validity: 'DAY',
    quantity: lots * hint.lotSize,
    price: roundUpToTick(signal.entryPrice * (1 + settings.limitBufferPct / 100)),
    instrumentToken: String(hint.securityId),
  };

  const invalid = validateOrderRequest(request);
  return invalid ? { ok: false, reason: invalid } : { ok: true, request, lots };
}

export interface DayTotals {
  orders: number;
  value: number;
}

/** First limit that the order would break, or null. Totals cover today's already planned orders. */
export function checkLimits(request: OrderRequest, lots: number, today: DayTotals, settings: ExecutionSettings): string | null {
  const { limits } = settings;
  const value = (request.price ?? 0) * request.quantity;
  if (lots > limits.maxLotsPerOrder) return `${lots} lots is above the ${limits.maxLotsPerOrder}-lot limit per order.`;
  if (today.orders >= limits.maxOrdersPerDay) return `Daily limit of ${limits.maxOrdersPerDay} orders reached.`;
  if (value > limits.maxOrderValue) return `Order value ₹${Math.round(value)} is above the ₹${limits.maxOrderValue} per-order limit.`;
  if (today.value + value > limits.maxDailyValue) {
    return `Today's total would be ₹${Math.round(today.value + value)}, above the ₹${limits.maxDailyValue} daily limit.`;
  }
  return null;
}

const OPEN_MINUTES = 9 * 60 + 15;
const CLOSE_MINUTES = 15 * 60 + 25;

/** Orders are only planned during market hours, 09:15 to 15:25 IST on trading days. */
export function marketHoursBlock(now: Date, isTradingDay: (d: Date) => boolean): string | null {
  if (!isTradingDay(now)) return 'The market is closed today.';
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  if (minutes < OPEN_MINUTES || minutes >= CLOSE_MINUTES) return 'Outside order hours (09:15 to 15:25 IST).';
  return null;
}

/** Rounds down to the option tick size (0.05); used for the limit price of a sell stop-loss. */
export function roundDownToTick(price: number): number {
  return Number((Math.floor(price / TICK + 1e-9) * TICK).toFixed(2));
}
