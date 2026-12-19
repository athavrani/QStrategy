import { KiteFeedSocket } from '../services/kite/KiteFeedSocket';
import { MarketDataService } from '../services/marketdata/MarketDataService';
import { OptionChainFeed } from '../services/marketdata/OptionChainFeed';
import { SignalPipeline, LatchPort } from '../engine/SignalPipeline';
import { StrategyEngine } from '../engine/StrategyEngine';
import { createNiftyOobtstStrategy } from '../engine/strategies';
import { instrumentKey } from '../services/marketdata/types';

const fixture = require('./fixtures/session-replay.json');

jest.mock('expo-secure-store', () => {
  const store = new Map<string, string>();
  return {
    getItemAsync: jest.fn(async (key: string) => store.get(key) || null),
    setItemAsync: jest.fn(async (key: string, val: string) => {
      store.set(key, val);
    }),
    deleteItemAsync: jest.fn(async (key: string) => {
      store.delete(key);
    }),
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'mock-when-unlocked',
  };
});
jest.mock('expo-local-authentication', () => ({
  hasHardwareAsync: jest.fn().mockResolvedValue(true),
  isEnrolledAsync: jest.fn().mockResolvedValue(true),
  authenticateAsync: jest.fn().mockResolvedValue({ success: true }),
}));
jest.mock('expo-haptics', () => ({
  impactAsync: jest.fn(),
  notificationAsync: jest.fn(),
  ImpactFeedbackStyle: { Medium: 'medium', Light: 'light' },
  NotificationFeedbackType: { Success: 'success', Error: 'error' },
}));

interface Tick {
  t: number;
  seg: number;
  id: number;
  ltp: number;
}

// The fixture uses synthetic ids and the app's segment codes; a Kite token carries its segment in the low byte.
const KITE_SEGMENT_OF_APP_SEGMENT: Record<number, number> = { 0: 9, 1: 1, 2: 2, 4: 4, 8: 5 };
const kiteToken = (seg: number, id: number) => id * 256 + KITE_SEGMENT_OF_APP_SEGMENT[seg];

// One Kite LTP packet: [token:int32][ltp in paise:int32]
function ltpPacket(token: number, ltp: number): Uint8Array {
  const p = new Uint8Array(8);
  const v = new DataView(p.buffer);
  v.setUint32(0, token);
  v.setInt32(4, Math.round(ltp * 100));
  return p;
}

// Concatenates one frame per timestamp, so the replay also exercises multi-packet frames.
function frameFor(ticks: Tick[]): ArrayBuffer {
  const parts = ticks.map((k) => ltpPacket(kiteToken(k.seg, k.id), k.ltp));
  const out = new Uint8Array(2 + parts.reduce((n, p) => n + 2 + p.length, 0));
  const view = new DataView(out.buffer);
  view.setUint16(0, parts.length);
  let off = 2;
  parts.forEach((p) => {
    view.setUint16(off, p.length);
    out.set(p, off + 2);
    off += 2 + p.length;
  });
  return out.buffer;
}

describe('Session replay regression (frames -> hub -> option feed -> engine -> journal)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  test('a recorded NIFTY session produces exactly the expected signals and final quotes', async () => {
    const { ce, pe } = fixture.legs;
    const ceToken = kiteToken(2, ce.securityId);
    const peToken = kiteToken(2, pe.securityId);
    const socket = new KiteFeedSocket({ observeAppState: false, getSession: async () => null, isStreamerEnabled: async () => false });
    const hub = new MarketDataService(socket);
    hub.start();

    const feed = new OptionChainFeed(
      {
        owner: 'replay',
        underlying: 'NIFTY',
        optionSegment: 'NSE_FNO',
        fallbackSpot: 24850,
        resolveExpiryYmd: () => '2026-10-27',
        selectCandidates: () => ({
          ceCandidates: [{ securityId: String(ceToken) }],
          peCandidates: [{ securityId: String(peToken) }],
        }),
      },
      {
        fetchChain: async () => ({
          spotPrice: 24850,
          oc: {
            [ce.strike]: { ceLtp: ce.open, peLtp: 0, ceOi: 1, peOi: 0, ceSecId: String(ceToken) },
            [pe.strike]: { ceLtp: 0, peLtp: pe.open, ceOi: 0, peOi: 1, peSecId: String(peToken) },
          },
        }),
        market: hub,
      }
    );
    await feed.sync();

    hub.onBatch((batch) => {
      Object.values(batch).forEach((p: any) => {
        if (p.exchangeSegment === 2 && typeof p.ltp === 'number') feed.updateFromTick(String(p.securityId), p.ltp);
      });
    });

    const taken = new Set<string>();
    const latch: LatchPort = {
      isAlertLatched: (k, s) => taken.has(`${k}|${s}`),
      acquireAlertLatch: async (k, s) => {
        taken.add(`${k}|${s}`);
        return true;
      },
    };
    const persisted: string[] = [];
    const engine = new StrategyEngine(
      new SignalPipeline(latch, () => 1, async (entry) => {
        persisted.push(entry.id);
      })
    );
    engine.register(
      createNiftyOobtstStrategy({
        notifier: { notify20DCrossover: jest.fn(), notify180BreakoutTriggered: jest.fn(), notify0920StrangleEntry: jest.fn() },
        tacticalStrike: () => ({ recommendedCeStrike: 0 }),
      })
    );

    const fired: Array<{ firedAtT: number; entry: any }> = [];
    let triggered = false;
    const times = [...new Set<number>(fixture.ticks.map((k: Tick) => k.t))].sort((a, b) => a - b);

    for (const t of times) {
      socket['handleFrame'](frameFor(fixture.ticks.filter((k: Tick) => k.t === t)));
      jest.advanceTimersByTime(300);

      const ceLtp = feed.getLiveOptionPrice(ce.strike, 'CE');
      if (ceLtp >= ce.open * 1.5) triggered = true;
      const state: any = {
        status: triggered ? 'ACTIVE' : 'ARMED',
        activeLeg: triggered ? 'CE' : null,
        lastUpdated: `t+${t}`,
        ceLeg: { symbol: `NIFTY ${ce.strike} CE`, strike: ce.strike, openPrice: ce.open, currentLtp: ceLtp },
        peLeg: { symbol: `NIFTY ${pe.strike} PE`, strike: pe.strike, openPrice: pe.open, currentLtp: pe.open },
      };

      const entries = await engine.evaluate({ istTime: `t+${t}`, niftyOobtst: state });
      entries.forEach((entry) => fired.push({ firedAtT: t, entry }));
    }

    expect(fired).toHaveLength(fixture.expected.signals.length);
    fixture.expected.signals.forEach((exp: any, i: number) => {
      expect(fired[i].firedAtT).toBe(exp.firedAtT);
      expect(fired[i].entry).toMatchObject({
        strategyId: exp.strategyId,
        symbol: exp.symbol,
        signalType: exp.signalType,
        entryPrice: exp.entryPrice,
        stopLoss: exp.stopLoss,
        outcome: 'OPEN',
      });
    });
    expect(persisted).toHaveLength(fixture.expected.signals.length);

    for (const [key, ltp] of Object.entries<number>(fixture.expected.finalLtp)) {
      const [seg, id] = key.split(':').map(Number);
      expect(hub.getQuoteByKey(`${seg}:${kiteToken(seg, id)}`)?.ltp).toBeCloseTo(ltp, 2);
    }
    expect(hub.getQuote('NSE_FNO', ceToken)?.ltp).toBeCloseTo(101, 2);
    expect(instrumentKey('NSE_FNO', ceToken)).toBe(`2:${ceToken}`);
  });
});
