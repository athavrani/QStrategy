/**
 * Kite REST client: historical candles, orders, positions, trades.
 *
 * Requests go through KiteAuthService.request, so the enctoken web endpoints and the official api.kite.trade endpoints
 * are chosen by the stored session and token failures are classified in one place. Paths and parameters follow the
 * official docs (https://kite.trade/docs/connect/v3/); the reference desktop app posts orders to the same
 * `orders/{variety}` path on the web OMS. Live checks showed `/quote*` is NOT served to an enctoken, so no
 * feature relies on it: live prices come from the WebSocket.
 */

import { kiteAuth, KiteApiError, type KiteAuthService } from './KiteAuthService';
import { kiteVault, type KiteSession } from './KiteCredentialVault';

export type KiteInterval = 'minute' | '3minute' | '5minute' | '10minute' | '15minute' | '30minute' | '60minute' | 'day';

export interface KiteCandle {
  /** Epoch seconds at which the candle starts. */
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** Open interest; 0 unless requested with oi=1. */
  oi: number;
}

/** Parses Kite's candle timestamp, e.g. "2026-12-18T09:15:00+0530", to epoch seconds. Returns NaN when malformed. */
export function parseKiteTimestamp(text: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:([+-])(\d{2}):?(\d{2}))?$/.exec(text ?? '');
  if (!m) return NaN;
  const [, y, mo, d, h, mi, s, sign, oh, om] = m;
  const offsetMin = sign ? (sign === '-' ? -1 : 1) * (Number(oh) * 60 + Number(om)) : 330; // no offset: Kite times are IST
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)) / 1000 - offsetMin * 60;
}

/** `yyyy-mm-dd hh:mm:ss` in IST, the format the historical API takes for from/to. */
export function formatKiteDateTime(ms: number): string {
  return new Date(ms + 5.5 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
}

export function parseCandles(rows: unknown): KiteCandle[] {
  if (!Array.isArray(rows)) return [];
  const out: KiteCandle[] = [];
  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 6) continue;
    const ts = parseKiteTimestamp(String(r[0]));
    const nums = [r[1], r[2], r[3], r[4]].map(Number);
    if (!Number.isFinite(ts) || nums.some((n) => !Number.isFinite(n))) continue;
    out.push({ ts, open: nums[0], high: nums[1], low: nums[2], close: nums[3], volume: Number(r[5]) || 0, oi: Number(r[6]) || 0 });
  }
  return out;
}

export type KiteVariety = 'regular' | 'amo' | 'co' | 'iceberg' | 'auction';

export interface KiteOrderParams {
  variety?: KiteVariety;
  exchange: string;
  tradingsymbol: string;
  transaction_type: 'BUY' | 'SELL';
  quantity: number;
  product: 'MIS' | 'CNC' | 'NRML';
  order_type: 'MARKET' | 'LIMIT' | 'SL' | 'SL-M';
  price?: number;
  trigger_price?: number;
  validity?: 'DAY' | 'IOC' | 'TTL';
  disclosed_quantity?: number;
  tag?: string;
}

export interface KiteOrder {
  order_id: string;
  status: string;
  tradingsymbol: string;
  exchange: string;
  transaction_type: string;
  quantity: number;
  filled_quantity: number;
  pending_quantity: number;
  average_price: number;
  price: number;
  trigger_price: number;
  order_type: string;
  product: string;
  variety?: string;
  status_message?: string | null;
  order_timestamp?: string;
  tag?: string | null;
  instrument_token?: number;
}

export interface KitePosition {
  tradingsymbol: string;
  exchange: string;
  instrument_token: number;
  product: string;
  quantity: number;
  average_price: number;
  last_price: number;
  pnl: number;
  buy_quantity?: number;
  sell_quantity?: number;
}

const form = (params: Record<string, string | number | undefined>): string =>
  Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');

const FORM_HEADERS = { 'Content-Type': 'application/x-www-form-urlencoded' };

export interface KiteRestDeps {
  auth?: Pick<KiteAuthService, 'request' | 'reportTokenRejected'>;
  getSession?: () => Promise<KiteSession | null>;
}

export class KiteRestClient {
  private readonly auth: NonNullable<KiteRestDeps['auth']>;
  private readonly getSession: () => Promise<KiteSession | null>;

  constructor(deps: KiteRestDeps = {}) {
    this.auth = deps.auth ?? kiteAuth;
    this.getSession = deps.getSession ?? (() => kiteVault.getSession());
  }

  private async call(path: string, init?: { method?: string; body?: string; headers?: Record<string, string> }): Promise<any> {
    const session = await this.getSession();
    if (!session) throw new KiteApiError('No Zerodha token saved', 'TOKEN');
    try {
      return await this.auth.request(session, path, init);
    } catch (err) {
      if (err instanceof KiteApiError && err.kind === 'TOKEN') this.auth.reportTokenRejected(err.message);
      throw err;
    }
  }

  /** Candles of an instrument. `from` and `to` are epoch ms. */
  public async getHistorical(
    token: number,
    interval: KiteInterval,
    fromMs: number,
    toMs: number,
    opts: { oi?: boolean; continuous?: boolean } = {}
  ): Promise<KiteCandle[]> {
    const q = form({ from: formatKiteDateTime(fromMs), to: formatKiteDateTime(toMs), oi: opts.oi ? 1 : undefined, continuous: opts.continuous ? 1 : undefined });
    const json = await this.call(`/instruments/historical/${token}/${interval}?${q.replace(/%20/g, '+').replace(/%3A/g, ':')}`);
    return parseCandles(json?.data?.candles);
  }

  public async placeOrder(p: KiteOrderParams): Promise<string> {
    const variety = p.variety ?? 'regular';
    const body = form({
      exchange: p.exchange,
      tradingsymbol: p.tradingsymbol,
      transaction_type: p.transaction_type,
      quantity: p.quantity,
      product: p.product,
      order_type: p.order_type,
      price: p.price,
      trigger_price: p.trigger_price,
      validity: p.validity,
      disclosed_quantity: p.disclosed_quantity,
      tag: p.tag,
    });
    const json = await this.call(`/orders/${variety}`, { method: 'POST', body, headers: FORM_HEADERS });
    const id = json?.data?.order_id;
    if (!id) throw new KiteApiError('Zerodha accepted the request but returned no order id', 'HTTP');
    return String(id);
  }

  public async modifyOrder(
    variety: KiteVariety,
    orderId: string,
    changes: { quantity?: number; price?: number; trigger_price?: number; order_type?: string; validity?: string }
  ): Promise<string> {
    const json = await this.call(`/orders/${variety}/${encodeURIComponent(orderId)}`, { method: 'PUT', body: form(changes), headers: FORM_HEADERS });
    return String(json?.data?.order_id ?? orderId);
  }

  public async cancelOrder(variety: KiteVariety, orderId: string): Promise<string> {
    const json = await this.call(`/orders/${variety}/${encodeURIComponent(orderId)}`, { method: 'DELETE' });
    return String(json?.data?.order_id ?? orderId);
  }

  public async getOrders(): Promise<KiteOrder[]> {
    const json = await this.call('/orders');
    return Array.isArray(json?.data) ? json.data : [];
  }

  public async getPositions(): Promise<{ net: KitePosition[]; day: KitePosition[] }> {
    const json = await this.call('/portfolio/positions');
    return { net: Array.isArray(json?.data?.net) ? json.data.net : [], day: Array.isArray(json?.data?.day) ? json.data.day : [] };
  }

  public async getTrades(): Promise<any[]> {
    const json = await this.call('/trades');
    return Array.isArray(json?.data) ? json.data : [];
  }
}

export const kiteRest = new KiteRestClient();
