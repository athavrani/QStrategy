/**
 * Test doubles for the Kite market-data path. Nothing here touches the network: instruments come from a small
 * generated CSV, the feed is an in-memory object that pushes Kite's snapshot tick after a subscription, and every
 * token and credential is an obviously fake value.
 */

import { KiteInstrumentService, kiteInstruments } from '../../services/kite/KiteInstrumentService';
import { appSegmentOfToken, type KiteMode } from '../../services/kite/kiteConstants';
import type { KiteTickPacket } from '../../services/kite/KiteBinaryCodec';
import type { KiteSubscription } from '../../services/kite/KiteFeedSocket';

export const FAKE_SESSION = { mode: 'ENCTOKEN' as const, enctoken: 'fake-enctoken', userId: 'AB1234' };

/** A Kite-style token: the low byte is the Kite segment (1 NSE, 2 NFO, 4 BSE, 5 BFO, 9 indices). */
export const tokenOf = (serial: number, kiteSegment: number): number => serial * 256 + kiteSegment;

export const FAKE_TOKENS = {
  nifty: tokenOf(777, 9),
  bank: tokenOf(779, 9),
  fin: tokenOf(780, 9),
  sensex: tokenOf(778, 9),
  adani: tokenOf(1001, 1),
  reliance: tokenOf(1002, 1),
};

const istDay = (offsetDays: number): string => new Date(Date.now() + 5.5 * 3600e3 + offsetDays * 86400e3).toISOString().slice(0, 10);

export const NEAR_EXPIRY = istDay(3);
export const NEXT_EXPIRY = istDay(10);

/** Option token of a generated contract; serial spaces keep NIFTY (NFO, 2) and SENSEX (BFO, 5) apart. */
export const optionToken = (underlying: 'NIFTY' | 'SENSEX', expiry: string, strike: number, type: 'CE' | 'PE'): number => {
  const serial = (expiry === NEAR_EXPIRY ? 100000 : 200000) + strike * 2 + (type === 'CE' ? 0 : 1);
  return tokenOf(serial, underlying === 'NIFTY' ? 2 : 5);
};

export function fakeCsv(): string {
  const rows: string[] = [
    'instrument_token,exchange_token,tradingsymbol,name,last_price,expiry,strike,tick_size,lot_size,instrument_type,segment,exchange',
    `${FAKE_TOKENS.nifty},1,NIFTY 50,"NIFTY 50",0,,0,0,1,EQ,INDICES,NSE`,
    `${FAKE_TOKENS.bank},2,NIFTY BANK,"NIFTY BANK",0,,0,0,1,EQ,INDICES,NSE`,
    `${FAKE_TOKENS.fin},3,NIFTY FIN SERVICE,"NIFTY FIN SERVICE",0,,0,0,1,EQ,INDICES,NSE`,
    `${FAKE_TOKENS.sensex},4,SENSEX,"SENSEX",0,,0,0,1,EQ,INDICES,BSE`,
    `${FAKE_TOKENS.adani},5,ADANIENT,"ADANI ENTERPRISES",0,,0,0.05,1,EQ,NSE,NSE`,
    `${FAKE_TOKENS.reliance},6,RELIANCE,"RELIANCE INDUSTRIES",0,,0,0.05,1,EQ,NSE,NSE`,
  ];
  for (const expiry of [NEAR_EXPIRY, NEXT_EXPIRY]) {
    for (let strike = 23000; strike <= 25000; strike += 50) {
      for (const type of ['CE', 'PE'] as const) {
        rows.push(`${optionToken('NIFTY', expiry, strike, type)},9,NIFTY${expiry}${strike}${type},"NIFTY",0,${expiry},${strike},0.05,75,${type},NFO-OPT,NFO`);
      }
    }
  }
  for (let strike = 79000; strike <= 82000; strike += 100) {
    for (const type of ['CE', 'PE'] as const) {
      rows.push(`${optionToken('SENSEX', NEAR_EXPIRY, strike, type)},9,SENSEX${NEAR_EXPIRY}${strike}${type},"SENSEX",0,${NEAR_EXPIRY},${strike},0.05,20,${type},BFO-OPT,BFO`);
    }
  }
  return rows.join('\n');
}

/** An instruments service backed by the generated CSV, with no network and no persistent cache. */
export function makeFakeInstrumentService(): KiteInstrumentService {
  const store = new Map<string, string>();
  return new KiteInstrumentService({
    fetchImpl: async () => ({ ok: true, text: async () => fakeCsv() }),
    storage: {
      getItem: async (k: string) => store.get(k) ?? null,
      setItem: async (k: string, v: string) => {
        store.set(k, v);
      },
    },
  });
}

/** Loads the generated list into the app-wide instruments singleton, which the universe helpers read. */
export async function loadFakeInstrumentsIntoSingleton(): Promise<void> {
  const original = (global as any).fetch;
  (global as any).fetch = jest.fn(async () => ({ ok: true, text: async () => fakeCsv() }));
  try {
    await kiteInstruments.loadFullList();
  } finally {
    (global as any).fetch = original;
  }
}

export function pkt(token: number, ltp: number, extra: Partial<KiteTickPacket> = {}): KiteTickPacket {
  return {
    token,
    securityId: token,
    exchangeSegment: appSegmentOfToken(token),
    mode: 'quote',
    tradable: (token & 0xff) !== 9,
    ltp,
    ...extra,
  };
}

export interface FakeFeedOptions {
  /** The snapshot Kite would push for a token right after subscribing; undefined means no tick arrives. */
  snapshot?: (token: number) => KiteTickPacket | undefined;
}

type TickListener = (batch: Record<string, KiteTickPacket>) => void;

/** In-memory stand-in for KiteFeedSocket, ref-counting owners like the real one. */
export class FakeFeed {
  connected = true;
  modes = new Map<number, KiteMode>();
  owners = new Map<number, Set<string>>();
  subscribeCalls: Array<{ owner: string; subs: KiteSubscription[] }> = [];
  private listeners = new Set<TickListener>();

  constructor(private readonly options: FakeFeedOptions = {}) {}

  isConnected = () => this.connected;
  getMode = (token: number) => this.modes.get(token);
  getSubscriptionCount = () => this.modes.size;

  addTickListener = (l: TickListener) => {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  };

  subscribeOwned = (owner: string, subs: KiteSubscription[]) => {
    this.subscribeCalls.push({ owner, subs });
    const fresh: number[] = [];
    for (const s of subs) {
      const token = Number(s.securityId);
      const owners = this.owners.get(token) ?? new Set<string>();
      owners.add(owner);
      this.owners.set(token, owners);
      const rank = (m?: KiteMode) => (m === 'full' ? 2 : m === 'quote' ? 1 : 0);
      const current = this.modes.get(token);
      if (current === undefined) {
        this.modes.set(token, s.mode ?? 'quote');
        fresh.push(token);
      } else if (s.mode && rank(s.mode) > rank(current)) {
        this.modes.set(token, s.mode);
      }
    }
    if (fresh.length > 0 && this.options.snapshot) {
      const timer = setTimeout(() => {
        const batch: Record<string, KiteTickPacket> = {};
        for (const token of fresh) {
          const p = this.options.snapshot?.(token);
          if (p) batch[`${p.exchangeSegment}:${p.token}`] = p;
        }
        if (Object.keys(batch).length > 0) this.emit(batch);
      }, 0);
      (timer as any)?.unref?.();
    }
  };

  unsubscribeOwned = (owner: string, subs: KiteSubscription[]) => {
    for (const s of subs) {
      const token = Number(s.securityId);
      const owners = this.owners.get(token);
      if (!owners) continue;
      owners.delete(owner);
      if (owners.size === 0) {
        this.owners.delete(token);
        this.modes.delete(token);
      }
    }
  };

  releaseOwner = (owner: string) => {
    this.owners.forEach((owners, token) => {
      if (owners.has(owner)) this.unsubscribeOwned(owner, [{ exchangeSegment: '', securityId: String(token) }]);
    });
  };

  emit(batch: Record<string, KiteTickPacket>): void {
    this.listeners.forEach((l) => l(batch));
  }
}
