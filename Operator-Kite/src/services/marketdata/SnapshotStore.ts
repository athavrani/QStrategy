import type { KiteTickPacket } from '../kite/KiteBinaryCodec';
import type { InstrumentKey, Quote } from './types';

const POSITIVE_FIELDS = ['ltp', 'atp', 'volume', 'dayOpen', 'dayHigh', 'dayLow', 'dayClose'] as const;

/** Latest merged quote per instrument. Quotes are immutable; every update yields a new object. */
export class SnapshotStore {
  private quotes = new Map<InstrumentKey, Quote>();

  apply(key: InstrumentKey, packet: KiteTickPacket, recvTs: number): Quote {
    const p = packet as unknown as Record<string, number | undefined>;
    const prev = this.quotes.get(key);
    const next: { -readonly [K in keyof Quote]: Quote[K] } = {
      ...(prev ?? {}),
      key,
      exchangeSegment: packet.exchangeSegment,
      securityId: packet.securityId,
      recvTs,
    };

    // Zero means "not supplied" in partial packets, so only positive values overwrite.
    for (const field of POSITIVE_FIELDS) {
      const v = p[field];
      if (typeof v === 'number' && v > 0) next[field] = v;
    }
    // Kite's close field is the previous session's close
    if (typeof p.dayClose === 'number' && p.dayClose > 0) next.prevClose = p.dayClose;
    if (typeof p.oi === 'number' && p.oi >= 0) next.oi = p.oi;
    if (typeof p.ltt === 'number' && p.ltt > 0) next.exchTs = p.ltt;
    else if (typeof p.exchTs === 'number' && p.exchTs > 0) next.exchTs = p.exchTs;
    // Depth arrives in full mode only; a packet that carries depth replaces the old best bid and offer, even with none
    if (Array.isArray(packet.bids)) next.bid = packet.bids[0]?.price > 0 ? packet.bids[0].price : undefined;
    if (Array.isArray(packet.offers)) next.ask = packet.offers[0]?.price > 0 ? packet.offers[0].price : undefined;

    this.quotes.set(key, next);
    return next;
  }

  get(key: InstrumentKey): Quote | undefined {
    return this.quotes.get(key);
  }

  size(): number {
    return this.quotes.size;
  }

  clear(): void {
    this.quotes.clear();
  }
}
