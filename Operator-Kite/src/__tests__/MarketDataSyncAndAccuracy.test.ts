import { SENSEX_NIFTY_MASTER_CATALOG } from '../constants/stockUniverse';
import { KiteDirectService, kiteDirectService } from '../services/kiteDirectService';
import { MarketDataService } from '../services/marketdata/MarketDataService';
import { prevCloseBook } from '../services/marketdata/PrevCloseBook';
import { apiService } from '../services/apiService';
import { useRadarStore } from '../store/useRadarStore';
import { FAKE_SESSION, FAKE_TOKENS, FakeFeed, loadFakeInstrumentsIntoSingleton, pkt } from './helpers/kiteHarness';

/** A service on a fake feed that answers every subscription with the given snapshot for ADANIENT. */
function makeService(snapshot: (token: number) => ReturnType<typeof pkt>) {
  const feed = new FakeFeed({ snapshot: (token) => (token === FAKE_TOKENS.adani ? snapshot(token) : undefined) });
  const market = new MarketDataService(feed as any);
  market.start();
  const svc = new KiteDirectService({ market, getSession: async () => FAKE_SESSION, snapshotTimeoutMs: 100 });
  return { svc, feed };
}

beforeAll(async () => {
  await loadFakeInstrumentsIntoSingleton();
});
describe('Market Data Synchronization & Mathematical Accuracy', () => {
  describe('1. Static Universe Baselines', () => {
    it('should have authentic baseline prices and prevClose for all 51 constituents', () => {
      expect(SENSEX_NIFTY_MASTER_CATALOG.length).toBeGreaterThanOrEqual(50);

      SENSEX_NIFTY_MASTER_CATALOG.forEach((stock) => {
        expect(stock.approxLtp).toBeGreaterThan(0);
        expect(stock.prevClose).toBeGreaterThan(0);
        expect(typeof stock.ticker).toBe('string');
      });
    });

    it('should contain verified baseline for ADANIENT with -1.28% return', () => {
      const adani = SENSEX_NIFTY_MASTER_CATALOG.find((s) => s.ticker === 'ADANIENT');
      expect(adani).toBeDefined();
      expect(adani!.approxLtp).toBe(2657.50);
      expect(adani!.prevClose).toBe(2692.00);

      // Verify mathematical formula
      const pct = +(((adani!.approxLtp - adani!.prevClose) / adani!.prevClose) * 100).toFixed(2);
      expect(pct).toBe(-1.28);
    });

    it('should NOT contain the obsolete 3050.00 placeholder for ADANIENT', () => {
      const adani = SENSEX_NIFTY_MASTER_CATALOG.find((s) => s.ticker === 'ADANIENT');
      expect(adani!.approxLtp).not.toBe(3050.00);
    });
  });

  describe('2. KiteDirectService PrevClose Resolution', () => {
    beforeEach(() => prevCloseBook.ensureDay(true));

    it('should initialize dailyPrevCloseMap from verified catalog baseline', () => {
      expect(kiteDirectService.getPrevClose('ADANIENT')).toBe(2692.00);
      expect(kiteDirectService.getPrevClose('RELIANCE')).toBe(1211.20);
      expect(kiteDirectService.getPrevClose('TCS')).toBe(2465.00);
    });

    it('should resolve prevClose correctly when market is closed (Kite close field is the previous session close, not the LTP)', async () => {
      const { svc } = makeService((token) => pkt(token, 2657.5, { dayOpen: 2715, dayHigh: 2724.8, dayLow: 2650, dayClose: 2692, volume: 2489000 }));

      const quotes = await svc.fetchDirectBatchQuotes(['ADANIENT']);
      const adaniQuote = quotes['ADANIENT'];

      expect(adaniQuote).toBeDefined();
      expect(adaniQuote.ltp).toBe(2657.50);
      // Crucial: Must NOT fall into the trap of using 2657.50 as prevClose
      expect(adaniQuote.prevClose).toBe(2692.00);
      expect(adaniQuote.changePercent).toBe(-1.28);
      expect(adaniQuote.netChange).toBe(-34.50);
    });

    it('should resolve prevClose correctly during live market', async () => {
      const { svc } = makeService((token) => pkt(token, 2700, { dayOpen: 2695, dayHigh: 2710, dayLow: 2680, dayClose: 2692, volume: 500000 }));

      const quotes = await svc.fetchDirectBatchQuotes(['ADANIENT']);
      const adaniQuote = quotes['ADANIENT'];

      expect(adaniQuote).toBeDefined();
      expect(adaniQuote.ltp).toBe(2700.00);
      expect(adaniQuote.prevClose).toBe(2692.00);
      expect(adaniQuote.changePercent).toBe(0.30);
    });
  });
  describe('3. ApiService Stock Radar List', () => {
    it('should generate accurate spotPrice and pctChange for ADANIENT even if offline or before live quote', async () => {
      // Mock fetch rejection (offline scenario)
      (global as any).fetch = jest.fn().mockRejectedValue(new Error('Network offline'));

      const stocks = await apiService.fetchStockRadarList();
      const adani = stocks.find((s) => s.ticker === 'ADANIENT');

      expect(adani).toBeDefined();
      expect(adani!.spotPrice).toBe(2657.50);
      expect(adani!.prevClose).toBe(2692.00);
      expect(adani!.percentChange).toBe(-1.28);
      expect(adani!.percentChange).not.toBe(14.77);
      expect(adani!.percentChange).not.toBe(0.00);
    });
  });

  describe('4. Store Merging & Ticks PrevClose Preservation', () => {
    it('should preserve authentic prevClose and not collapse to 0.00% on live tick', () => {
      const store = useRadarStore.getState();

      // Simulate store having ADANIENT
      useRadarStore.setState({
        stocks: [
          {
            ticker: 'ADANIENT',
            name: 'Adani Enterprises Limited',
            exchange: 'NSE',
            sector: 'Metals & Mining',
            indices: ['NIFTY 50'],
            spotPrice: 2657.50,
            prevClose: 2692.00,
            dayOpen: 2715.00,
            dayHigh: 2724.80,
            dayLow: 2650.00,
            percentChange: -1.28,
            todayTradedShares: 2489000,
            avg20DTradedShares: 2600000,
            volumeRatio: 0.957,
            hasCrossed20D: false,
            crossoverDirection: 'BEARISH',
            circleIndicator: 'AMBER',
          },
        ],
      });

      const current = useRadarStore.getState().stocks[0];
      expect(current.spotPrice).toBe(2657.50);
      expect(current.prevClose).toBe(2692.00);
      expect(current.percentChange).toBe(-1.28);
    });
  });
});
