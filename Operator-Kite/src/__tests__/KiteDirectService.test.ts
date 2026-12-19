import { Linking } from 'react-native';
import { KiteDirectService, FULL_MODE_STRIKES } from '../services/kiteDirectService';
import { MarketDataService } from '../services/marketdata/MarketDataService';
import { RequestPacer } from '../services/marketdata/RequestPacer';
import { prevCloseBook } from '../services/marketdata/PrevCloseBook';
import {
  FAKE_SESSION,
  FAKE_TOKENS,
  FakeFeed,
  NEAR_EXPIRY,
  NEXT_EXPIRY,
  loadFakeInstrumentsIntoSingleton,
  optionToken,
  pkt,
} from './helpers/kiteHarness';

const NIFTY_SPOT = 24012;

function build(options: { session?: any; snapshot?: (token: number, feed: FakeFeed) => any; timeoutMs?: number; preloaded?: number } = {}) {
  const feed: FakeFeed = new FakeFeed({ snapshot: (token) => options.snapshot?.(token, feed) });
  for (let i = 0; i < (options.preloaded ?? 0); i++) feed.modes.set(9_000_000 + i, 'quote');
  const market = new MarketDataService(feed as any);
  market.start();
  const rest = { getHistorical: jest.fn() };
  const pacer = { schedule: jest.fn((job: () => Promise<any>) => job()) };
  const svc = new KiteDirectService({
    market,
    rest: rest as any,
    pacer: pacer as unknown as RequestPacer,
    getSession: async () => (options.session === undefined ? FAKE_SESSION : options.session),
    snapshotTimeoutMs: options.timeoutMs ?? 100,
  });
  return { svc, feed, market, rest, pacer };
}

/** What Kite pushes right after a subscription: every instrument has a price; full-mode ones also carry depth and OI. */
const standardSnapshot = (token: number, feed: FakeFeed) => {
  if (token === FAKE_TOKENS.nifty) return pkt(token, NIFTY_SPOT, { dayOpen: 23950, dayHigh: 24100, dayLow: 23900, dayClose: 23980 });
  if (token === FAKE_TOKENS.sensex) return pkt(token, 79520, { dayClose: 79400 });
  if (token === FAKE_TOKENS.adani) return pkt(token, 2657.5, { dayOpen: 2715, dayHigh: 2724.8, dayLow: 2650, dayClose: 2692, volume: 2489000 });
  if ((token & 0xff) === 2 || (token & 0xff) === 5) {
    const ltp = 10 + (token % 97);
    return feed.modes.get(token) === 'full'
      ? pkt(token, ltp, { mode: 'full', oi: 1000 + (token % 10), bids: [{ price: ltp - 0.5, quantity: 5, orders: 1 }], offers: [{ price: ltp + 0.5, quantity: 5, orders: 1 }] })
      : pkt(token, ltp);
  }
  return undefined;
};

beforeAll(async () => {
  await loadFakeInstrumentsIntoSingleton();
});

describe('KiteDirectService configuration', () => {
  it('is not configured without a complete session and returns no data', async () => {
    const { svc, feed } = build({ session: null, snapshot: standardSnapshot });
    await svc.initialize();
    expect(svc.isConfigured()).toBe(false);
    expect(svc.getTelemetry().status).toBe('UNCONFIGURED');
    expect(await svc.fetchDirectBatchQuotes(['ADANIENT'])).toEqual({});
    expect(await svc.fetchNiftyIndexQuote()).toBeNull();
    expect(await svc.fetchOptionChain(NEAR_EXPIRY, 'NIFTY')).toBeNull();
    expect(feed.subscribeCalls).toHaveLength(0);
  });

  it('is configured with a stored session and picks up a session saved later', async () => {
    let session: any = null;
    const { svc } = build({ snapshot: standardSnapshot });
    (svc as any).getSession = async () => session;
    await svc.initialize();
    expect(svc.isConfigured()).toBe(false);
    session = FAKE_SESSION;
    expect(await svc.refreshConfiguration()).toBe(true);
    expect(svc.isConfigured()).toBe(true);
    expect(svc.getTelemetry()).toMatchObject({ status: 'ONLINE', userId: 'AB1234' });
  });
});

describe('KiteDirectService stock and index snapshots', () => {
  beforeEach(() => prevCloseBook.ensureDay(true));

  it('builds stock quotes from the first WebSocket tick and releases its temporary subscription', async () => {
    const { svc, feed } = build({ snapshot: standardSnapshot });
    const quotes = await svc.fetchDirectBatchQuotes(['ADANIENT', 'UNKNOWNCO']);
    expect(Object.keys(quotes)).toEqual(['ADANIENT']);
    expect(quotes.ADANIENT).toMatchObject({
      securityId: String(FAKE_TOKENS.adani),
      symbol: 'ADANIENT',
      ltp: 2657.5,
      open: 2715,
      high: 2724.8,
      low: 2650,
      prevClose: 2692,
      close: 2692,
      netChange: -34.5,
      changePercent: -1.28,
      volume: 2489000,
    });
    expect(feed.modes.has(FAKE_TOKENS.adani)).toBe(false);
    expect(prevCloseBook.get('ADANIENT')).toMatchObject({ value: 2692, source: 'EXCHANGE' });
  });

  it('reads an instrument the feed already holds without subscribing it again', async () => {
    const { svc, feed } = build({ snapshot: standardSnapshot });
    feed.subscribeOwned('radar', [{ exchangeSegment: 'NSE_EQ', securityId: String(FAKE_TOKENS.adani) }]);
    await new Promise((r) => setTimeout(r, 20));
    const calls = feed.subscribeCalls.length;
    const quotes = await svc.fetchDirectBatchQuotes(['ADANIENT']);
    expect(quotes.ADANIENT.ltp).toBe(2657.5);
    expect(feed.subscribeCalls).toHaveLength(calls);
    expect(feed.modes.has(FAKE_TOKENS.adani)).toBe(true);
  });

  it('rejects an implausible previous close and keeps the book value', async () => {
    const { svc } = build({ snapshot: (t) => (t === FAKE_TOKENS.adani ? pkt(t, 2657.5, { dayClose: 10 }) : undefined) });
    const quotes = await svc.fetchDirectBatchQuotes(['ADANIENT']);
    expect(quotes.ADANIENT.prevClose).toBe(2692);
    expect(prevCloseBook.get('ADANIENT')?.source).toBe('CATALOG');
  });

  it('returns nothing for a ticker that never ticks, after the timeout', async () => {
    const { svc } = build({ snapshot: () => undefined, timeoutMs: 20 });
    expect(await svc.fetchDirectBatchQuotes(['ADANIENT'])).toEqual({});
  });

  it('returns nothing while the feed is down instead of reading stale quotes', async () => {
    const { svc, feed } = build({ snapshot: standardSnapshot });
    feed.connected = false;
    expect(await svc.fetchDirectBatchQuotes(['ADANIENT'])).toEqual({});
    expect(feed.subscribeCalls).toHaveLength(0);
  });

  it('reports index quotes and day stats, with the previous session close as close', async () => {
    const { svc } = build({ snapshot: standardSnapshot });
    expect(await svc.fetchNiftyIndexQuote()).toEqual({ ltp: NIFTY_SPOT, open: 23950, high: 24100, low: 23900, close: 23980 });
    expect(await svc.fetchIndexDayStats(FAKE_TOKENS.nifty, 'IDX_I')).toEqual({ prevClose: 23980, open: 23950, high: 24100 });
    // an index with only a price has no day stats rather than a stats row of zeros
    const sensex = await svc.fetchSensexIndexQuote();
    expect(sensex).toMatchObject({ ltp: 79520, close: 79400, open: 79520 });
    expect(await svc.fetchIndexDayStats(FAKE_TOKENS.sensex)).toEqual({ prevClose: 79400, open: 0, high: 0 });
    expect(await svc.fetchBankNiftyIndexQuote()).toBeNull();
  });
});

describe('KiteDirectService option chain', () => {
  it('lists upcoming expiries of an index underlying only', async () => {
    const { svc } = build({ snapshot: standardSnapshot });
    expect(await svc.fetchExpiryList('NIFTY')).toEqual([NEAR_EXPIRY, NEXT_EXPIRY]);
    expect(await svc.fetchExpiryList('NIFTY 50')).toEqual([NEAR_EXPIRY, NEXT_EXPIRY]);
    expect(await svc.fetchExpiryList('SENSEX')).toEqual([NEAR_EXPIRY]);
    expect(await svc.fetchExpiryList('RELIANCE')).toBeNull();
  });

  it('builds the chain from WebSocket ticks: full mode near spot, quote mode beyond', async () => {
    const { svc, feed } = build({ snapshot: standardSnapshot });
    const chain = await svc.fetchOptionChain(NEAR_EXPIRY, 'NIFTY');

    expect(chain?.spotPrice).toBe(NIFTY_SPOT);
    const near = chain!.oc[24000];
    expect(near.ceSecId).toBe(String(optionToken('NIFTY', NEAR_EXPIRY, 24000, 'CE')));
    expect(near.peSecId).toBe(String(optionToken('NIFTY', NEAR_EXPIRY, 24000, 'PE')));
    expect(near.ceLtp).toBeGreaterThan(0);
    expect(near.ceOi).toBeGreaterThan(0);
    expect(near.ceBid).toBe(near.ceLtp - 0.5);
    expect(near.ceAsk).toBe(near.ceLtp + 0.5);
    expect(near.ceUpdatedTime).toBeGreaterThan(0);

    const far = chain!.oc[23000];
    expect(far.ceLtp).toBeGreaterThan(0);
    expect(far.ceOi).toBe(0);
    expect(far.ceBid).toBeUndefined();

    const reach = FULL_MODE_STRIKES * 50;
    for (const strike of Object.keys(chain!.oc).map(Number)) {
      const expected = Math.abs(strike - NIFTY_SPOT) <= reach ? 'full' : 'quote';
      expect(feed.modes.get(optionToken('NIFTY', NEAR_EXPIRY, strike, 'CE'))).toBe(expected);
    }
    expect(Object.keys(chain!.oc)).toHaveLength(41);
  });

  it('syncs cheaply: a second call sends no subscription and reads the latest snapshot', async () => {
    const { svc, feed } = build({ snapshot: standardSnapshot });
    await svc.fetchOptionChain(NEAR_EXPIRY, 'NIFTY');
    const calls = feed.subscribeCalls.length;

    const token = optionToken('NIFTY', NEAR_EXPIRY, 24000, 'CE');
    feed.emit({ [`2:${token}`]: pkt(token, 88.5, { mode: 'full', bids: [{ price: 88, quantity: 1, orders: 1 }], offers: [{ price: 89, quantity: 1, orders: 1 }] }) });
    const again = await svc.fetchOptionChain(NEAR_EXPIRY, 'NIFTY');

    expect(feed.subscribeCalls).toHaveLength(calls);
    expect(again!.oc[24000]).toMatchObject({ ceLtp: 88.5, ceBid: 88, ceAsk: 89 });
  });

  it('upgrades contracts that enter the full-mode window when spot moves', async () => {
    const { svc, feed } = build({ snapshot: standardSnapshot });
    await svc.fetchOptionChain(NEAR_EXPIRY, 'NIFTY');
    const edge = optionToken('NIFTY', NEAR_EXPIRY, 24950, 'CE');
    expect(feed.modes.get(edge)).toBe('quote');

    feed.emit({ [`0:${FAKE_TOKENS.nifty}`]: pkt(FAKE_TOKENS.nifty, 24500, { dayClose: 23980 }) });
    await svc.fetchOptionChain(NEAR_EXPIRY, 'NIFTY');
    expect(feed.modes.get(edge)).toBe('full');
  });

  it('uses the next listed expiry for a date that is not listed and the nearest when none is asked', async () => {
    const { svc } = build({ snapshot: standardSnapshot });
    const first = await svc.fetchOptionChain(undefined, 'NIFTY');
    expect(first!.oc[24000].ceSecId).toBe(String(optionToken('NIFTY', NEAR_EXPIRY, 24000, 'CE')));
    const between = new Date(Date.parse(`${NEAR_EXPIRY}T00:00:00Z`) + 86400e3).toISOString().slice(0, 10);
    const next = await svc.fetchOptionChain(between, 'NIFTY');
    expect(next!.oc[24000].ceSecId).toBe(String(optionToken('NIFTY', NEXT_EXPIRY, 24000, 'CE')));
  });

  it('keeps an underlying on one expiry: the older chain is released', async () => {
    const { svc, feed } = build({ snapshot: standardSnapshot });
    await svc.fetchOptionChain(NEAR_EXPIRY, 'NIFTY');
    const nearToken = optionToken('NIFTY', NEAR_EXPIRY, 24000, 'CE');
    expect(feed.modes.has(nearToken)).toBe(true);
    await svc.fetchOptionChain(NEXT_EXPIRY, 'NIFTY');
    expect(feed.modes.has(nearToken)).toBe(false);
    expect(feed.modes.has(optionToken('NIFTY', NEXT_EXPIRY, 24000, 'CE'))).toBe(true);
  });

  it('stays under the 3000-instrument limit and keeps the nearest strikes', async () => {
    const { svc, feed } = build({ snapshot: standardSnapshot, preloaded: 2790 });
    const chain = await svc.fetchOptionChain(NEAR_EXPIRY, 'NIFTY');
    expect(feed.getSubscriptionCount()).toBeLessThanOrEqual(3000 - 150 + 1 + 1);
    expect(chain!.oc[24000].ceLtp).toBeGreaterThan(0);
    expect(chain!.oc[23000].ceLtp).toBe(0);
  });

  it('returns null while the feed is down, so stale prices are not stamped as fresh', async () => {
    const { svc, feed } = build({ snapshot: standardSnapshot });
    await svc.fetchOptionChain(NEAR_EXPIRY, 'NIFTY');
    feed.connected = false;
    expect(await svc.fetchOptionChain(NEAR_EXPIRY, 'NIFTY')).toBeNull();
  });

  it('returns null when the spot has not ticked', async () => {
    const { svc } = build({ snapshot: (t, feed) => (t === FAKE_TOKENS.nifty ? undefined : standardSnapshot(t, feed)), timeoutMs: 20 });
    expect(await svc.fetchOptionChain(NEAR_EXPIRY, 'NIFTY')).toBeNull();
  });

  it('lists contracts without subscribing anything', async () => {
    const { svc, feed } = build({ snapshot: standardSnapshot });
    const res = await svc.fetchChainContracts(NEAR_EXPIRY, 'SENSEX');
    expect(res?.expiry).toBe(NEAR_EXPIRY);
    expect(res?.oc[80000]).toEqual({
      ceSecId: String(optionToken('SENSEX', NEAR_EXPIRY, 80000, 'CE')),
      peSecId: String(optionToken('SENSEX', NEAR_EXPIRY, 80000, 'PE')),
    });
    expect(feed.subscribeCalls).toHaveLength(0);
  });
});

describe('KiteDirectService historical candles', () => {
  const candle = (ts: number, open: number, oi = 0) => ({ ts, open, high: open + 5, low: open - 5, close: open + 1, volume: 10, oi });

  it('requests IST windows from Kite and returns the arrays the lock code reads, through the shared pacer', async () => {
    const { svc, rest, pacer } = build();
    const t0920 = Date.UTC(2026, 10, 11, 9, 20) / 1000 - 19800;
    rest.getHistorical.mockResolvedValue([candle(t0920, 62), candle(t0920 + 60, 64)]);

    const bars = await svc.fetchHistoricalIntraday(String(FAKE_TOKENS.adani), '2026-11-11 09:20:00', '2026-11-11 09:22:00', 'NSE_FNO', 'OPTIDX', '1', true);

    expect(pacer.schedule).toHaveBeenCalledTimes(1);
    expect(rest.getHistorical).toHaveBeenCalledWith(
      FAKE_TOKENS.adani,
      'minute',
      Date.UTC(2026, 10, 11, 9, 20) - 19800e3,
      Date.UTC(2026, 10, 11, 9, 22) - 19800e3,
      { oi: true }
    );
    expect(bars).toEqual({
      open: [62, 64],
      high: [67, 69],
      low: [57, 59],
      close: [63, 65],
      volume: [10, 10],
      start_Time: [t0920, t0920 + 60],
      open_interest: [0, 0],
    });
    expect(svc.getLastIntradayFailure()).toBeNull();
  });

  it('maps the interval argument and reads daily candles for a date range', async () => {
    const { svc, rest } = build();
    rest.getHistorical.mockResolvedValue([]);
    await svc.fetchHistoricalIntraday('5', '2026-11-11 09:15:00', '2026-11-11 10:00:00', 'IDX_I', 'INDEX', '5');
    expect(rest.getHistorical).toHaveBeenLastCalledWith(5, '5minute', expect.any(Number), expect.any(Number), { oi: false });

    const daily = await svc.fetchHistoricalDaily(FAKE_TOKENS.reliance, '2026-10-01', '2026-11-10');
    expect(rest.getHistorical).toHaveBeenLastCalledWith(
      FAKE_TOKENS.reliance,
      'day',
      Date.UTC(2026, 9, 1) - 19800e3,
      Date.UTC(2026, 10, 10, 23, 59, 59) - 19800e3,
      { oi: false }
    );
    expect(daily).toMatchObject({ open: [], start_Time: [] });
  });

  it('fails without a session and never calls Kite', async () => {
    const { svc, rest } = build({ session: null });
    expect(await svc.fetchHistoricalIntraday('1', '2026-11-11 09:20:00', '2026-11-11 09:21:00')).toBeNull();
    expect(svc.getLastIntradayFailure()).toBe('Zerodha is not connected');
    expect(rest.getHistorical).not.toHaveBeenCalled();
  });
});

describe('KiteDirectService launchKiteApp', () => {
  it('opens Kite on the web', async () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(true as any);
    const { svc } = build();
    await svc.launchKiteApp('NIFTY 25100 CE', '123', 'SELL');
    expect(open).toHaveBeenCalledWith('https://kite.zerodha.com');
    open.mockRestore();
  });

  it('does not throw when the browser cannot be opened', async () => {
    const open = jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no browser'));
    const { svc } = build();
    await expect(svc.launchKiteApp('NIFTY')).resolves.toBeUndefined();
    open.mockRestore();
  });
});
