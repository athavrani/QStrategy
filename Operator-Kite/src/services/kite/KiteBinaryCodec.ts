/**
 * Zerodha Kite WebSocket binary codec.
 *
 * Frame layout (big-endian): [packetCount:int16] then packetCount x ([length:int16][packet bytes]).
 * A frame of exactly one byte is a heartbeat. Packet length identifies the packet type:
 *   8   LTP                       28  index quote        32  index full
 *   44  quote (no depth)          184 full (with market depth)
 * Prices are integers in paise: divide by 100, by 10^7 for currency (CDS) and 10^4 for BCD.
 * Cross-checked against https://kite.trade/docs/connect/v3/websocket/ and the reference desktop app's parser.
 */

import { appSegmentOfToken, isIndexToken, priceDivisorOf, type KiteMode } from './kiteConstants';

export interface KiteDepthEntry {
  quantity: number;
  price: number;
  orders: number;
}

/**
 * A decoded quote packet. The field names follow the app's market-data vocabulary (ltp, dayOpen, dayHigh, ...)
 * so the snapshot store and the existing consumers read it unchanged.
 */
export interface KiteTickPacket {
  /** Kite instrument_token. */
  token: number;
  /** Same value as `token`; the app's market layer calls it securityId. */
  securityId: number;
  /** App segment code (see kiteConstants), not Kite's own segment id. */
  exchangeSegment: number;
  /** Mode implied by the packet length. */
  mode: KiteMode;
  /** False for index instruments, which cannot be traded. */
  tradable: boolean;
  ltp: number;
  ltq?: number;
  atp?: number;
  volume?: number;
  totalBuyQty?: number;
  totalSellQty?: number;
  dayOpen?: number;
  dayHigh?: number;
  dayLow?: number;
  /** Close of the previous session. */
  dayClose?: number;
  /** Absolute change from the previous close (indices only). */
  change?: number;
  /** Last traded time, epoch seconds (full mode). */
  ltt?: number;
  /** Exchange timestamp, epoch seconds (full mode and index full). */
  exchTs?: number;
  oi?: number;
  oiDayHigh?: number;
  oiDayLow?: number;
  bids?: KiteDepthEntry[];
  offers?: KiteDepthEntry[];
}

export interface KiteFrameResult {
  ticks: KiteTickPacket[];
  /** True for the 1-byte keep-alive frame. */
  heartbeat: boolean;
  /** Packets that were skipped: unknown length, or cut off by the end of the frame. */
  skipped: number;
  /** Set when the frame itself is damaged (truncated header or a packet longer than the frame). */
  malformed: boolean;
}

export const KITE_PACKET_LTP = 8;
export const KITE_PACKET_INDEX_QUOTE = 28;
export const KITE_PACKET_INDEX_FULL = 32;
export const KITE_PACKET_QUOTE = 44;
export const KITE_PACKET_FULL = 184;

const DEPTH_ENTRY_BYTES = 12;
const DEPTH_ENTRIES_PER_SIDE = 5;

function readDepth(view: DataView, start: number, divisor: number): KiteDepthEntry[] {
  const out: KiteDepthEntry[] = [];
  for (let i = 0; i < DEPTH_ENTRIES_PER_SIDE; i++) {
    const at = start + i * DEPTH_ENTRY_BYTES;
    out.push({
      quantity: view.getUint32(at, false),
      price: view.getInt32(at + 4, false) / divisor,
      orders: view.getUint16(at + 8, false), // the 2 bytes after this are padding
    });
  }
  return out;
}

/** Decodes one packet that starts at `start` and is `length` bytes long, or returns null for an unknown length. */
export function decodeKitePacket(view: DataView, start: number, length: number): KiteTickPacket | null {
  if (
    length !== KITE_PACKET_LTP &&
    length !== KITE_PACKET_INDEX_QUOTE &&
    length !== KITE_PACKET_INDEX_FULL &&
    length !== KITE_PACKET_QUOTE &&
    length !== KITE_PACKET_FULL
  ) {
    return null;
  }

  const token = view.getUint32(start, false);
  const d = priceDivisorOf(token);
  const price = (offset: number) => view.getInt32(start + offset, false) / d;
  const uint = (offset: number) => view.getUint32(start + offset, false);

  const base = {
    token,
    securityId: token,
    exchangeSegment: appSegmentOfToken(token),
    tradable: !isIndexToken(token),
    ltp: price(4),
  };

  switch (length) {
    case KITE_PACKET_LTP:
      return { ...base, mode: 'ltp' };

    case KITE_PACKET_INDEX_QUOTE:
    case KITE_PACKET_INDEX_FULL:
      return {
        ...base,
        mode: length === KITE_PACKET_INDEX_FULL ? 'full' : 'quote',
        dayHigh: price(8),
        dayLow: price(12),
        dayOpen: price(16),
        dayClose: price(20),
        change: price(24),
        ...(length === KITE_PACKET_INDEX_FULL ? { exchTs: uint(28) } : {}),
      };

    default: {
      const quote: KiteTickPacket = {
        ...base,
        mode: length === KITE_PACKET_FULL ? 'full' : 'quote',
        ltq: uint(8),
        atp: price(12),
        volume: uint(16),
        totalBuyQty: uint(20),
        totalSellQty: uint(24),
        dayOpen: price(28),
        dayHigh: price(32),
        dayLow: price(36),
        dayClose: price(40),
      };
      if (length === KITE_PACKET_FULL) {
        quote.ltt = uint(44);
        quote.oi = uint(48);
        quote.oiDayHigh = uint(52);
        quote.oiDayLow = uint(56);
        quote.exchTs = uint(60);
        quote.bids = readDepth(view, start + 64, d);
        quote.offers = readDepth(view, start + 64 + DEPTH_ENTRIES_PER_SIDE * DEPTH_ENTRY_BYTES, d);
      }
      return quote;
    }
  }
}

/** Decodes a whole binary frame. Never throws: damaged input yields fewer ticks and sets `malformed`/`skipped`. */
export function decodeKiteFrame(buffer: ArrayBuffer): KiteFrameResult {
  const result: KiteFrameResult = { ticks: [], heartbeat: false, skipped: 0, malformed: false };
  if (!buffer || buffer.byteLength === 0) return result;
  if (buffer.byteLength === 1) {
    result.heartbeat = true;
    return result;
  }
  if (buffer.byteLength < 2) return result;

  const view = new DataView(buffer);
  const count = view.getUint16(0, false);
  let offset = 2;

  for (let i = 0; i < count; i++) {
    if (offset + 2 > buffer.byteLength) {
      result.malformed = true;
      result.skipped += count - i;
      break;
    }
    const length = view.getUint16(offset, false);
    offset += 2;
    if (offset + length > buffer.byteLength) {
      // A packet longer than what was received: it and everything after it cannot be trusted
      result.malformed = true;
      result.skipped += count - i;
      break;
    }
    const tick = decodeKitePacket(view, offset, length);
    if (tick) result.ticks.push(tick);
    else result.skipped++;
    offset += length;
  }
  return result;
}

/** Subscription / mode messages the Kite WebSocket accepts (`{a, v}` JSON). */
export function buildSubscribeMessage(tokens: number[]): string {
  return JSON.stringify({ a: 'subscribe', v: tokens });
}

export function buildUnsubscribeMessage(tokens: number[]): string {
  return JSON.stringify({ a: 'unsubscribe', v: tokens });
}

export function buildModeMessage(mode: KiteMode, tokens: number[]): string {
  return JSON.stringify({ a: 'mode', v: [mode, tokens] });
}

export type KiteTextMessage =
  | { type: 'order'; data: unknown }
  | { type: 'error'; data: string }
  | { type: 'message'; data: string }
  | { type: 'unknown'; data: unknown };

/** Parses a text (non-market-data) frame. Returns null when the text is not valid JSON. */
export function parseKiteTextMessage(text: string): KiteTextMessage | null {
  try {
    const json = JSON.parse(text);
    if (!json || typeof json !== 'object') return null;
    if (json.type === 'order' || json.type === 'error' || json.type === 'message') {
      return { type: json.type, data: json.data } as KiteTextMessage;
    }
    return { type: 'unknown', data: json };
  } catch {
    return null;
  }
}
