/**
 * Zerodha Kite order client: place, modify, cancel, order book and positions, on top of KiteRestClient.
 *
 * Safety rules built in:
 *  - an optional gate can veto placing and modifying orders (the live client uses it for the daily arm switch);
 *  - requests are never cached or merged, and a placement is never retried;
 *  - when the outcome of a placement is unknown (timeout, network error, 5xx) the order is looked up in the order book
 *    by its tag instead of being sent again. Kite has no client order id, so the app's correlation id travels as the
 *    order `tag` (letters and digits only, at most 20 characters);
 *  - Zerodha has no sandbox: every order that passes the gate is a real order.
 */

import { KiteApiError } from '../services/kite/KiteAuthService';
import { kiteRest, parseKiteTimestamp, type KitePosition, type KiteRestClient, type KiteVariety } from '../services/kite/KiteRestClient';
import { kiteInstruments } from '../services/kite/KiteInstrumentService';
import { isLiveArmed } from './liveArm';

export type TransactionType = 'BUY' | 'SELL';
export type KiteExchange = 'NSE' | 'BSE' | 'NFO' | 'BFO';
export type ProductType = 'MIS' | 'NRML' | 'CNC';
export type OrderType = 'MARKET' | 'LIMIT' | 'SL' | 'SL-M';
export type Validity = 'DAY' | 'IOC';

export const KITE_EXCHANGES: readonly KiteExchange[] = ['NSE', 'BSE', 'NFO', 'BFO'];
export const KITE_PRODUCTS: readonly ProductType[] = ['MIS', 'NRML', 'CNC'];
export const KITE_ORDER_TYPES: readonly OrderType[] = ['MARKET', 'LIMIT', 'SL', 'SL-M'];

export interface OrderRequest {
  /** Sent as the Kite order tag: 1 to 20 letters or digits. */
  correlationId?: string;
  transactionType: TransactionType;
  exchange: KiteExchange;
  tradingSymbol: string;
  product: ProductType;
  orderType: OrderType;
  validity: Validity;
  quantity: number;
  price?: number;
  triggerPrice?: number;
  disclosedQuantity?: number;
  /** Instrument token, kept on the stored record so the order can be tied to a feed subscription. */
  instrumentToken?: string;
}

/**
 * An order as the app stores it. Field names follow the local SQLite columns: `exchangeSegment` holds the Kite
 * exchange (NSE, BSE, NFO, BFO), `productType` the Kite product (MIS, NRML, CNC) and `securityId` the Kite
 * instrument token.
 */
export interface BrokerOrder {
  orderId: string;
  /** The Kite order tag; the app's own orders carry their correlation id here. */
  correlationId: string | null;
  status: string;
  transactionType: string;
  exchangeSegment: string;
  productType: string;
  orderType: string;
  validity: string;
  securityId: string;
  tradingSymbol: string | null;
  quantity: number;
  price: number;
  triggerPrice: number;
  filledQty: number;
  remainingQuantity: number;
  averageTradedPrice: number;
  createTime: string | null;
  updateTime: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export type PlaceOutcome =
  | { kind: 'PLACED'; orderId: string; status: string; correlationId: string }
  /** Zerodha or the client refused the order; nothing was placed. */
  | { kind: 'REJECTED'; error: string; code: string | null; correlationId: string }
  /** The result is not known; look the order up by correlationId before doing anything else. */
  | { kind: 'UNKNOWN'; error: string; correlationId: string };

export type CallResult<T> = { ok: true; data: T } | { ok: false; status: number; error: string; code: string | null };

/** Statuses that mean the order is still working or on its way to the exchange. */
export const OPEN_ORDER_STATUSES = [
  'OPEN',
  'TRIGGER PENDING',
  'OPEN PENDING',
  'VALIDATION PENDING',
  'PUT ORDER REQ RECEIVED',
  'MODIFY PENDING',
  'MODIFY VALIDATION PENDING',
  'CANCEL PENDING',
  'AMO REQ RECEIVED',
  'UPDATE',
];
export const isOpenOrderStatus = (status: string): boolean => OPEN_ORDER_STATUSES.includes(status);

/** Open orders that have not reached the exchange (or are mid-change); Kite refuses to cancel them. */
const NOT_AT_EXCHANGE = ['OPEN PENDING', 'VALIDATION PENDING', 'PUT ORDER REQ RECEIVED', 'MODIFY PENDING', 'MODIFY VALIDATION PENDING', 'CANCEL PENDING'];
export const isCancellableStatus = (status: string): boolean => isOpenOrderStatus(status) && !NOT_AT_EXCHANGE.includes(status);

/** The order has traded in full. */
export const isCompleteStatus = (status: string): boolean => status === 'COMPLETE';
/** The order will never trade. */
export const isDeadStatus = (status: string): boolean => status === 'REJECTED' || status === 'CANCELLED' || status === 'EXPIRED';

const TAG_RE = /^[A-Za-z0-9]{1,20}$/;
const SYMBOL_RE = /^[A-Za-z0-9&_-]{1,40}$/;

/** Letters and digits only, at most 20 characters: the Kite tag rule. */
export function generateCorrelationId(prefix = 'QS'): string {
  const time = Date.now().toString(36);
  const rand = Math.floor(Math.random() * 36 ** 4).toString(36).padStart(4, '0');
  return `${prefix}${time}${rand}`.replace(/[^A-Za-z0-9]/g, '').slice(0, 20);
}

/** Returns a message for the first problem found, or null when the request is well formed. */
export function validateOrderRequest(req: OrderRequest): string | null {
  if (!SYMBOL_RE.test(String(req.tradingSymbol ?? '').trim())) return 'Trading symbol is missing or is not a Zerodha trading symbol.';
  if (!KITE_EXCHANGES.includes(req.exchange)) return 'Exchange must be NSE, BSE, NFO or BFO.';
  if (!KITE_PRODUCTS.includes(req.product)) return 'Product must be MIS, NRML or CNC.';
  if (!KITE_ORDER_TYPES.includes(req.orderType)) return 'Order type must be MARKET, LIMIT, SL or SL-M.';
  if (req.validity !== 'DAY' && req.validity !== 'IOC') return 'Validity must be DAY or IOC.';
  if (!Number.isInteger(req.quantity) || req.quantity <= 0) return 'Quantity must be a whole number above zero.';
  if (req.disclosedQuantity !== undefined && (!Number.isInteger(req.disclosedQuantity) || req.disclosedQuantity < 0)) {
    return 'Disclosed quantity must be a whole number.';
  }
  const needsPrice = req.orderType === 'LIMIT' || req.orderType === 'SL';
  const needsTrigger = req.orderType === 'SL' || req.orderType === 'SL-M';
  if (needsPrice && !(typeof req.price === 'number' && req.price > 0)) return 'A price above zero is required for this order type.';
  if (needsTrigger && !(typeof req.triggerPrice === 'number' && req.triggerPrice > 0)) {
    return 'A trigger price above zero is required for this order type.';
  }
  if ((req.orderType === 'MARKET' || req.orderType === 'SL-M') && req.price !== undefined && req.price !== 0) {
    return 'This order type must not carry a price.';
  }
  if (req.correlationId !== undefined && !TAG_RE.test(req.correlationId)) {
    return 'Order tag must be 1-20 letters or digits.';
  }
  return null;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);
const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** Kite timestamps are IST without an offset ("2026-12-18 09:15:00"); the app stores ISO UTC. */
function toIso(v: unknown): string | null {
  const t = text(v);
  if (!t) return null;
  const secs = parseKiteTimestamp(t);
  return Number.isFinite(secs) ? new Date(secs * 1000).toISOString() : t;
}

/** Maps a Kite order (from the order book or an order postback) to the app's record. */
export function normalizeOrder(raw: any): BrokerOrder {
  const exchange = String(raw?.exchange ?? '');
  const tradingSymbol = text(raw?.tradingsymbol);
  const token = raw?.instrument_token ?? (tradingSymbol ? kiteInstruments.getBySymbol(exchange, tradingSymbol)?.token : undefined);
  return {
    orderId: String(raw?.order_id ?? ''),
    correlationId: text(raw?.tag) ?? (Array.isArray(raw?.tags) ? text(raw.tags[0]) : null),
    status: String(raw?.status ?? 'UNKNOWN'),
    transactionType: String(raw?.transaction_type ?? ''),
    exchangeSegment: exchange,
    productType: String(raw?.product ?? ''),
    orderType: String(raw?.order_type ?? ''),
    validity: String(raw?.validity ?? ''),
    securityId: token !== undefined ? String(token) : '',
    tradingSymbol,
    quantity: num(raw?.quantity),
    price: num(raw?.price),
    triggerPrice: num(raw?.trigger_price),
    filledQty: num(raw?.filled_quantity),
    remainingQuantity: num(raw?.pending_quantity),
    averageTradedPrice: num(raw?.average_price),
    createTime: toIso(raw?.order_timestamp),
    updateTime: toIso(raw?.exchange_update_timestamp ?? raw?.exchange_timestamp),
    errorCode: null,
    errorMessage: text(raw?.status_message_raw) ?? text(raw?.status_message),
  };
}

export interface OrderClientOptions {
  /** Returns a reason to refuse placing or modifying an order, or null to allow it. Cancelling is never gated. */
  gate?: () => string | null;
  sleep?: (ms: number) => Promise<void>;
  /** Pause before each look-up after an unknown placement outcome. */
  lookupDelayMs?: number;
  lookupAttempts?: number;
  rest?: Pick<KiteRestClient, 'placeOrder' | 'modifyOrder' | 'cancelOrder' | 'getOrders' | 'getPositions' | 'getTrades'>;
}

export type OrderChange = { orderType: OrderType; validity: Validity; quantity?: number; price?: number; triggerPrice?: number };

/** What a failed Kite call means for the caller. A 5xx or a network failure may still have reached the exchange. */
function describeFailure(err: unknown): { status: number; error: string; code: string | null; uncertain: boolean } {
  if (err instanceof KiteApiError) {
    return { status: err.status, error: err.message, code: err.errorType ?? null, uncertain: err.kind === 'NETWORK' || err.status >= 500 };
  }
  return { status: 0, error: (err as any)?.message || 'Network error.', code: null, uncertain: true };
}

export class KiteOrderClient {
  private readonly gate: () => string | null;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly lookupDelayMs: number;
  private readonly lookupAttempts: number;
  private readonly rest: NonNullable<OrderClientOptions['rest']>;

  constructor(options: OrderClientOptions = {}) {
    this.gate = options.gate ?? (() => null);
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.lookupDelayMs = options.lookupDelayMs ?? 1500;
    this.lookupAttempts = options.lookupAttempts ?? 3;
    this.rest = options.rest ?? kiteRest;
  }

  /** Places one order. Never retries; an unclear outcome is reported as UNKNOWN. */
  async placeOrder(req: OrderRequest, opts: { closing?: boolean } = {}): Promise<PlaceOutcome> {
    const correlationId = req.correlationId ?? generateCorrelationId();
    const invalid = validateOrderRequest({ ...req, correlationId });
    if (invalid) return { kind: 'REJECTED', error: invalid, code: null, correlationId };

    // Closing orders skip the arm gate: they only reduce exposure, and must work after the arm window ends.
    const off = opts.closing ? null : this.gate();
    if (off) return { kind: 'REJECTED', error: off, code: null, correlationId };

    try {
      const orderId = await this.rest.placeOrder({
        variety: 'regular',
        exchange: req.exchange,
        tradingsymbol: req.tradingSymbol.trim(),
        transaction_type: req.transactionType,
        quantity: req.quantity,
        product: req.product,
        order_type: req.orderType,
        price: req.price,
        trigger_price: req.triggerPrice,
        validity: req.validity,
        disclosed_quantity: req.disclosedQuantity,
        tag: correlationId,
      });
      return { kind: 'PLACED', orderId, status: 'PUT ORDER REQ RECEIVED', correlationId };
    } catch (err) {
      const f = describeFailure(err);
      // A client error means Zerodha refused the order. A server or network error may have been processed.
      if (f.uncertain) return { kind: 'UNKNOWN', error: f.error, correlationId };
      return { kind: 'REJECTED', error: f.error, code: f.code, correlationId };
    }
  }

  /** Places an order and, when the outcome is unclear, looks it up by its tag before reporting UNKNOWN. */
  async placeAndConfirm(req: OrderRequest, opts: { closing?: boolean } = {}): Promise<PlaceOutcome> {
    const outcome = await this.placeOrder(req, opts);
    if (outcome.kind !== 'UNKNOWN') return outcome;

    for (let i = 0; i < this.lookupAttempts; i++) {
      await this.sleep(this.lookupDelayMs);
      const found = await this.getOrderByCorrelationId(outcome.correlationId);
      if (found.ok && found.data) {
        return { kind: 'PLACED', orderId: found.data.orderId, status: found.data.status, correlationId: outcome.correlationId };
      }
    }
    return outcome;
  }

  /**
   * Places an order that closes or protects a position the app holds. It must be a SELL, can never be larger than
   * the quantity held, and is not blocked by the arm switch, so protection still works after the arm window ends.
   */
  async placeClosingOrder(req: OrderRequest, heldQty: number): Promise<PlaceOutcome> {
    const correlationId = req.correlationId ?? generateCorrelationId('QSX');
    const refuse = (error: string): PlaceOutcome => ({ kind: 'REJECTED', error, code: null, correlationId });
    if (req.transactionType !== 'SELL') return refuse('A closing order must be a SELL.');
    if (!(heldQty > 0)) return refuse('There is nothing held to close.');
    if (req.quantity > heldQty) return refuse(`A closing order cannot be larger than the ${heldQty} held.`);
    return this.placeAndConfirm({ ...req, correlationId }, { closing: true });
  }

  /** Changes the quantity or prices of a closing order, never above the quantity held. */
  async modifyClosingOrder(orderId: string, change: OrderChange, heldQty: number, variety: KiteVariety = 'regular') {
    if (change.quantity !== undefined && change.quantity > heldQty) {
      return { ok: false as const, status: 0, error: `A closing order cannot be larger than the ${heldQty} held.`, code: null };
    }
    return this.modifyOrder(orderId, change, { closing: true, variety });
  }

  async cancelOrder(orderId: string, variety: KiteVariety = 'regular'): Promise<CallResult<{ orderId: string; status: string }>> {
    try {
      const id = await this.rest.cancelOrder(variety, orderId);
      return { ok: true, data: { orderId: id, status: 'CANCELLED' } };
    } catch (err) {
      const f = describeFailure(err);
      return { ok: false, status: f.status, error: f.error, code: f.code };
    }
  }

  async modifyOrder(
    orderId: string,
    change: OrderChange,
    opts: { closing?: boolean; variety?: KiteVariety } = {}
  ): Promise<CallResult<{ orderId: string; status: string }>> {
    const refused = opts.closing ? null : this.gate();
    if (refused) return { ok: false, status: 0, error: refused, code: null };
    try {
      const id = await this.rest.modifyOrder(opts.variety ?? 'regular', orderId, {
        order_type: change.orderType,
        validity: change.validity,
        quantity: change.quantity,
        price: change.price,
        trigger_price: change.triggerPrice,
      });
      return { ok: true, data: { orderId: id, status: 'MODIFY PENDING' } };
    } catch (err) {
      const f = describeFailure(err);
      return { ok: false, status: f.status, error: f.error, code: f.code };
    }
  }

  async getOrders(): Promise<CallResult<BrokerOrder[]>> {
    try {
      return { ok: true, data: (await this.rest.getOrders()).map(normalizeOrder) };
    } catch (err) {
      const f = describeFailure(err);
      return { ok: false, status: f.status, error: f.error, code: f.code };
    }
  }

  /** ok with data null means the order book has no order with that tag (yet). The newest match wins. */
  async getOrderByCorrelationId(correlationId: string): Promise<CallResult<BrokerOrder | null>> {
    const res = await this.getOrders();
    if (!res.ok) return res;
    const matches = res.data.filter((o) => o.correlationId === correlationId);
    return { ok: true, data: matches.length ? matches[matches.length - 1] : null };
  }

  async getTrades(): Promise<CallResult<any[]>> {
    try {
      return { ok: true, data: await this.rest.getTrades() };
    } catch (err) {
      const f = describeFailure(err);
      return { ok: false, status: f.status, error: f.error, code: f.code };
    }
  }

  /** Net positions (what is held now, including carried-over ones). */
  async getPositions(): Promise<CallResult<KitePosition[]>> {
    try {
      return { ok: true, data: (await this.rest.getPositions()).net };
    } catch (err) {
      const f = describeFailure(err);
      return { ok: false, status: f.status, error: f.error, code: f.code };
    }
  }
}

/** Placing and modifying live orders are refused unless live trading is armed for today. */
export const liveOrderClient = new KiteOrderClient({
  gate: () => (isLiveArmed() ? null : 'Live trading is not armed. Arm it in Settings first.'),
});

/** True when a failed call means the Zerodha token is no longer accepted (Kite answers 403 TokenException). */
export const isTokenFailure = (res: { status: number; code: string | null }): boolean => res.status === 403 || res.code === 'TokenException';
