import {
  GAP_F_EXIT_SEC,
  buildFiveMinCandles,
  evaluateGapF,
  gapFAtmStrike,
  gapFPnlPoints,
  type GapFBar,
  type GapFLiveState,
} from '../strategies/GapFStrategy';
import { GapFFeedService, GAP_F_ENTRY_FRESH_SEC, type GapFFeedDeps } from '../services/GapFFeedService';
import { SignalPipeline, LatchPort } from '../engine/SignalPipeline';
import { StrategyEngine } from '../engine/StrategyEngine';
import { createGapFStrategy, STRATEGY_IDS, StrategyDeps } from '../engine/strategies';

const T = (h: number, m: number, s = 0) => h * 3600 + m * 60 + s;
// Midnight IST of a Friday: 2026-10-09 00:00 IST
const DAY_START = Date.UTC(2026, 9, 9) / 1000 - 5.5 * 3600;
const NOW_MS = (sec: number) => (DAY_START + sec) * 1000;

type Ohlc = [open: number, high: number, low: number, close: number];

/** Five one-minute bars shaped so the 5-min candle has exactly the given open/high/low/close. */
function candle(startSec: number, [open, high, low, close]: Ohlc): GapFBar[] {
  const mid = (high + low) / 2;
  const shape: Ohlc[] = [
    [open, Math.max(open, mid), Math.min(open, mid), mid],
    [mid, high, mid, mid],
    [mid, mid, low, mid],
    [mid, mid, mid, mid],
    [mid, Math.max(mid, close), Math.min(mid, close), close],
  ];
  return shape.map(([o, h, l, c], i) => ({ ts: DAY_START + startSec + i * 60, open: o, high: h, low: l, close: c }));
}

/** Candles from 09:15 in order, plus one extra minute so the last candle counts as final. */
function day(candles: Ohlc[], tail = true): GapFBar[] {
  const bars = candles.flatMap((c, i) => candle(T(9, 15) + i * 300, c));
  if (tail) {
    const at = T(9, 15) + candles.length * 300;
    const price = candles[candles.length - 1][3];
    bars.push({ ts: DAY_START + at, open: price, high: price, low: price, close: price });
  }
  return bars;
}

const PREV = 22217;
const base = (bars: GapFBar[], nowSec: number, over: Record<string, unknown> = {}) =>
  evaluateGapF({ prevClose: PREV, dayOpen: 22300, bars, spot: 0, nowSec, dayStartEpoch: DAY_START, ...over });

// The worked example of the strategy sheet: gap up 83 points, first candle 22,299.25 - 22,383.45, breakout at 09:35
const FIRST: Ohlc = [22300, 22383.45, 22299.25, 22350];
const INSIDE: Ohlc = [22350, 22380, 22340, 22370];
const WICK: Ohlc = [22370, 22390, 22360, 22375];
const BREAKOUT: Ohlc = [22375, 22395, 22362.5, 22393.8];

describe('gap and first candle', () => {
  test('a gap under 0.3% is no trade for the day', () => {
    const r = base(day([[22270, 22300, 22260, 22290], INSIDE]), T(9, 25));
    expect(r.status).toBe('NO_GAP');
    expect(r.gapPct).toBeCloseTo(0.24, 2);
  });

  test('the first recorded 09:15 minute is the open, not a stale quote open', () => {
    const r = base(day([FIRST]), T(9, 21), { dayOpen: 22217 });
    expect(r.gapPct).toBeCloseTo(0.37, 2);
    expect(r.status).toBe('ARMED');
  });

  test('waits for the first candle and marks its high and low lines', () => {
    expect(base([], T(9, 10)).status).toBe('WAITING');
    expect(base([], T(9, 17)).status).toBe('WAITING');
    const armed = base(day([FIRST]), T(9, 21));
    expect(armed).toMatchObject({ status: 'ARMED', direction: 'UP', highLine: 22383.45, lowLine: 22299.25 });
  });

  test('a candle only counts once its last minute has stopped changing', () => {
    const noTail = day([FIRST], false);
    expect(buildFiveMinCandles(noTail, DAY_START)).toHaveLength(0);
    expect(buildFiveMinCandles(day([FIRST]), DAY_START)).toHaveLength(1);
    const gappy = day([FIRST]).filter((b) => b.ts !== DAY_START + T(9, 17));
    expect(buildFiveMinCandles(gappy, DAY_START)).toHaveLength(0);
    expect(base(gappy, T(9, 30)).status).toBe('NO_DATA');
  });
});

describe('entry', () => {
  test('gap up: a wick above the line is not enough, the close above it buys the call', () => {
    expect(base(day([FIRST, INSIDE, WICK]), T(9, 31)).status).toBe('ARMED');

    const r = base(day([FIRST, INSIDE, WICK, BREAKOUT]), T(9, 36), { spot: 22395 });
    expect(r).toMatchObject({
      status: 'IN_TRADE',
      side: 'CE',
      entrySpot: 22393.8,
      entryAtSec: T(9, 35),
      slSpot: 22362.5,
      bookSpot: 22433.8,
    });
    expect(r.slPoints).toBeCloseTo(31.3, 2);
    expect(gapFAtmStrike(22393.8)).toBe(22400);
  });

  test('gap up ignores a close below the low line: no puts on a gap-up day', () => {
    const down: Ohlc = [22300, 22310, 22250, 22260];
    expect(base(day([FIRST, down]), T(9, 26)).status).toBe('ARMED');
  });

  test('gap down buys the put on a close below the low line, stop at the breakout candle high', () => {
    const first: Ohlc = [22100, 22150, 22090, 22120];
    const brk: Ohlc = [22110, 22126, 22070, 22080];
    const r = base(day([first, brk]), T(9, 26), { dayOpen: 22100, prevClose: 22217 });
    expect(r).toMatchObject({ status: 'IN_TRADE', direction: 'DOWN', side: 'PE', entrySpot: 22080, slSpot: 22126, bookSpot: 22040 });
  });

  test('no entry from a candle that closes at the 15:15 exit time', () => {
    const bars = day([FIRST]);
    const late = candle(GAP_F_EXIT_SEC - 300, BREAKOUT);
    const tail: GapFBar = { ts: DAY_START + GAP_F_EXIT_SEC, open: 1, high: 1, low: 1, close: 1 };
    expect(base([...bars, ...late, tail], GAP_F_EXIT_SEC + 10).status).toBe('NO_BREAKOUT');
  });
});

describe('exit rules', () => {
  const entered = day([FIRST, INSIDE, WICK, BREAKOUT]);
  const after = (rows: Array<[sec: number, high: number, low: number]>): GapFBar[] =>
    rows.map(([sec, high, low]) => ({ ts: DAY_START + sec, open: high, high, low, close: low }));

  test('stop loss at the breakout candle low', () => {
    const r = base([...entered, ...after([[T(9, 36), 22400, 22362.5]])], T(9, 37), { spot: 22370 });
    expect(r).toMatchObject({ status: 'SL_HIT', exitSpot: 22362.5 });
  });

  test('+40 points books half and moves the stop to cost; the stop then exits at entry', () => {
    const booked = base([...entered, ...after([[T(9, 36), 22434, 22390]])], T(9, 37), { spot: 22420 });
    expect(booked).toMatchObject({ status: 'HALF_BOOKED', halfBookedAtSec: T(9, 36) });

    // Dipping below the original stop does not matter once half is booked; only a return to cost exits
    const stillOn = base([...entered, ...after([[T(9, 36), 22434, 22390], [T(9, 37), 22420, 22395]])], T(9, 38), { spot: 22400 });
    expect(stillOn.status).toBe('HALF_BOOKED');

    const out = base([...entered, ...after([[T(9, 36), 22434, 22390], [T(9, 37), 22400, 22393]])], T(9, 38), { spot: 22393 });
    expect(out).toMatchObject({ status: 'COST_EXIT', exitSpot: 22393.8 });
  });

  test('a minute that reaches both the stop and the +40 level counts as stopped out', () => {
    const r = base([...entered, ...after([[T(9, 36), 22440, 22360]])], T(9, 37), { spot: 22400 });
    expect(r.status).toBe('SL_HIT');
  });

  test('the live price is checked between candles', () => {
    expect(base(entered, T(9, 36), { spot: 22362 }).status).toBe('SL_HIT');
    expect(base(entered, T(9, 36), { spot: 22434 }).status).toBe('HALF_BOOKED');
  });

  test('the rest exits at 15:15, and nothing after that moves the result', () => {
    const open = base(entered, T(15, 14, 59), { spot: 22450 });
    expect(open.status).toBe('HALF_BOOKED');
    const timed = base(entered, T(15, 15), { spot: 22450 });
    expect(timed).toMatchObject({ status: 'TIME_EXIT', exitAtSec: GAP_F_EXIT_SEC });
    const lateDrop = base([...entered, ...after([[T(15, 16), 22400, 22300]])], T(15, 17), { spot: 22300 });
    expect(lateDrop.status).toBe('TIME_EXIT');
  });

  test('P&L counts half at the booking level and half at the exit', () => {
    const trade = { symbol: 'S', strike: 22400, securityId: '1', segment: 'NSE_FNO' as const, entryPremium: 140, entryTime: '09:35:00' };
    expect(gapFPnlPoints({ ...trade, exitPremium: 120 }, false)).toBe(-20);
    expect(gapFPnlPoints({ ...trade, halfBookPremium: 180, exitPremium: 216 }, true)).toBe(58);
    expect(gapFPnlPoints({ ...trade, halfBookPremium: 180, exitPremium: 140 }, true)).toBe(20);
    expect(gapFPnlPoints(trade, true)).toBeUndefined();
  });
});

describe('GAP-F on the Signals tab', () => {
  const { describeGapF, GapFPlugin } = require('../strategies/plugins/GapFPlugin');
  const { strategyRegistry } = require('../strategies');

  test('is registered under its own Gap-F category', () => {
    expect(strategyRegistry.get('GAP_F')).toBe(GapFPlugin);
    expect(strategyRegistry.getByCategory('GAP_BREAKOUT').map((p: any) => p.id)).toEqual(['GAP_F']);
  });

  test('explains every stage of the day', () => {
    expect(describeGapF(undefined, '09:10:00')).toMatchObject({ status: 'PREPARING' });
    expect(describeGapF({ status: 'NO_GAP', gapPct: 0.24, direction: null }, 't')).toMatchObject({ status: 'COMPLETED', statusBadgeText: 'NO GAP • NO TRADE' });

    const armed = describeGapF({ status: 'ARMED', gapPct: 0.37, direction: 'UP', highLine: 22383.45, lowLine: 22299.25 }, 't');
    expect(armed).toMatchObject({ status: 'ARMED', statusBadgeText: 'LINES SET' });
    expect(armed.primaryMetricValue).toBe('5-min close > 22383.45 → buy ATM CE');

    const trade = { symbol: 'NIFTY 22400 CE', strike: 22400, securityId: '1', segment: 'NSE_FNO' as const, entryPremium: 140, entryTime: '09:35:00' };
    const live = describeGapF({
      status: 'IN_TRADE', gapPct: 0.37, direction: 'UP', side: 'CE', highLine: 22383.45, lowLine: 22299.25,
      entrySpot: 22393.8, slSpot: 22362.5, slPoints: 31.3, bookSpot: 22433.8, trade,
    }, 't');
    expect(live.headline).toBe('BUY NIFTY 22400 CE @ ₹140.00 (09:35:00)');
    expect(live.stopLoss).toBe('NIFTY 22362.50 (31.30 pts)');
    expect(live.target).toContain('Half at NIFTY 22433.80 (+40)');
  });
});

describe('GAP-F in the strategy engine', () => {
  const fakeLatch = (): LatchPort => {
    const taken = new Set<string>();
    return {
      isAlertLatched: (k, s) => taken.has(`${k}|${s}`),
      acquireAlertLatch: async (k, s) => !taken.has(`${k}|${s}`) && !!taken.add(`${k}|${s}`),
    };
  };
  const setup = () => {
    const notifyGapF = jest.fn();
    const deps = { notifier: { notifyGapF }, tacticalStrike: jest.fn() } as unknown as StrategyDeps;
    const engine = new StrategyEngine(new SignalPipeline(fakeLatch(), () => 99));
    engine.register(createGapFStrategy(deps));
    return { engine, notifyGapF };
  };

  const trade = { symbol: 'NIFTY 22400 CE', strike: 22400, securityId: '777', segment: 'NSE_FNO' as const, entryPremium: 140, entryTime: '09:35:00' };
  const live = (over: Partial<GapFLiveState> = {}): GapFLiveState => ({
    status: 'IN_TRADE', gapPct: 0.37, direction: 'UP', highLine: 22383.45, lowLine: 22299.25, side: 'CE',
    entrySpot: 22393.8, entryAtSec: T(9, 35), slSpot: 22362.5, slPoints: 31.3, bookSpot: 22433.8, trade,
    ...over,
  });

  test('journals one entry with the NIFTY levels in the notes, and alerts once', async () => {
    const { engine, notifyGapF } = setup();
    const out = await engine.evaluate({ istTime: '09:35:02', gapF: live() });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      strategyId: STRATEGY_IDS.GAP_F, strategyName: 'GAP-F Gap + First 5-Min Candle', symbol: 'NIFTY 22400 CE',
      signalType: 'BUY', entryPrice: 140, outcome: 'OPEN',
    });
    expect(out[0].notes).toContain('SL: NIFTY 22362.50 (31.30 pts)');
    expect(out[0].notes).toContain('Book half at NIFTY 22433.80 (+40)');
    expect(await engine.evaluate({ istTime: '09:35:03', gapF: live() })).toHaveLength(0);
    expect(notifyGapF).toHaveBeenCalledTimes(1);
  });

  test('nothing is journaled without a trade, or for a breakout that was missed', async () => {
    const { engine } = setup();
    expect(await engine.evaluate({ istTime: '09:35:02', gapF: live({ trade: undefined, missed: true }) })).toHaveLength(0);
    expect(await engine.evaluate({ istTime: '09:35:02', gapF: { status: 'ARMED', gapPct: 0.4, direction: 'UP' } })).toHaveLength(0);
    expect(await engine.evaluate({ istTime: '09:35:02' })).toHaveLength(0);
  });

  test('exit closes the trade once with blended points, only after the exit premium is known', async () => {
    const { engine } = setup();
    const closed: any[] = [];
    engine.onClosed((c) => closed.push(...c));
    await engine.evaluate({ istTime: '10:10:00', gapF: live({ status: 'COST_EXIT', halfBookedAtSec: T(9, 50), exitSpot: 22393.8 }) });
    expect(closed).toHaveLength(0);

    const done = live({
      status: 'COST_EXIT', halfBookedAtSec: T(9, 50), exitSpot: 22393.8,
      trade: { ...trade, halfBookPremium: 180, exitPremium: 140 },
    });
    await engine.evaluate({ istTime: '10:10:01', gapF: done });
    await engine.evaluate({ istTime: '10:10:02', gapF: done });
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ strategyId: STRATEGY_IDS.GAP_F, symbol: 'NIFTY 22400 CE', outcome: 'WIN', exitPrice: 140, pnlPoints: 20 });
  });

  test('stop loss before the half booking is a loss; 15:15 is a time exit', async () => {
    const { engine } = setup();
    const closed: any[] = [];
    engine.onClosed((c) => closed.push(...c));
    await engine.evaluate({ istTime: '09:40:00', gapF: live({ status: 'SL_HIT', trade: { ...trade, exitPremium: 118 } }) });
    expect(closed[0]).toMatchObject({ outcome: 'LOSS', pnlPoints: -22 });

    const next = setup();
    const closed2: any[] = [];
    next.engine.onClosed((c) => closed2.push(...c));
    await next.engine.evaluate({ istTime: '15:15:01', gapF: live({ status: 'TIME_EXIT', trade: { ...trade, exitPremium: 150 } }) });
    expect(closed2[0]).toMatchObject({ outcome: 'TIME_EXIT', pnlPoints: 10 });
  });
});

describe('GapFFeedService', () => {
  const store = new Map<string, string>();
  const OPEN_Q = { prevClose: PREV, dayOpen: 22300 };
  const ltps: Record<string, number> = { '777': 140 };

  function service(over: Partial<GapFFeedDeps> & { bars?: GapFBar[]; nowSec?: number } = {}) {
    const clock = { sec: over.nowSec ?? T(9, 35, 5) };
    const notify = jest.fn();
    const deps: GapFFeedDeps = {
      getBars: async () => over.bars ?? day([FIRST, INSIDE, WICK, BREAKOUT]),
      getIndexQuote: () => OPEN_Q,
      findContract: async (side, strike) => ({ symbol: `NIFTY ${strike} ${side}`, strike, securityId: '777' }),
      getLtp: (id) => ltps[id],
      storage: { getItem: async (k) => store.get(k) ?? null, setItem: async (k, v) => void store.set(k, v) },
      now: () => NOW_MS(clock.sec),
      notify,
      ...over,
    };
    return { svc: new GapFFeedService(deps), clock, notify };
  }
  const ist = (sec: number) => `${String(Math.floor(sec / 3600)).padStart(2, '0')}:${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')} IST`;

  beforeEach(() => {
    store.clear();
    ltps['777'] = 140;
  });

  test('buys the ATM call at the breakout and keeps the premium', async () => {
    const { svc } = service();
    const state = await svc.evaluate(ist(T(9, 35, 5)), 22395);
    expect(state?.status).toBe('IN_TRADE');
    expect(state?.trade).toMatchObject({ symbol: 'NIFTY 22400 CE', securityId: '777', entryPremium: 140, entryTime: '09:35:00' });

    ltps['777'] = 999;
    const again = await svc.evaluate(ist(T(9, 35, 6)), 22396);
    expect(again?.trade?.entryPremium).toBe(140);
  });

  test('waits for the contract premium while the breakout is still fresh', async () => {
    ltps['777'] = 0;
    const { svc, clock } = service();
    expect((await svc.evaluate(ist(T(9, 35, 5)), 22395))?.trade).toBeUndefined();
    ltps['777'] = 141;
    clock.sec = T(9, 35, 8);
    expect((await svc.evaluate(ist(T(9, 35, 8)), 22395))?.trade?.entryPremium).toBe(141);
  });

  test('a breakout found after the fresh window is marked missed and never journaled', async () => {
    const lateSec = T(9, 35) + GAP_F_ENTRY_FRESH_SEC + 1;
    const { svc } = service({ nowSec: lateSec });
    const state = await svc.evaluate(ist(lateSec), 22395);
    expect(state).toMatchObject({ status: 'IN_TRADE', missed: true });
    expect(state?.trade).toBeUndefined();
  });

  test('records the half-booking premium once and alerts once', async () => {
    const { svc, clock, notify } = service();
    await svc.evaluate(ist(T(9, 35, 5)), 22395);
    ltps['777'] = 180;
    clock.sec = T(9, 40);
    const booked = await svc.evaluate(ist(T(9, 40)), 22434);
    expect(booked?.status).toBe('HALF_BOOKED');
    expect(booked?.trade?.halfBookPremium).toBe(180);
    ltps['777'] = 200;
    clock.sec = T(9, 41);
    await svc.evaluate(ist(T(9, 41)), 22440);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain('BOOK HALF');
  });

  test('a restart in the middle of the trade keeps the entry premium', async () => {
    const first = service();
    await first.svc.evaluate(ist(T(9, 35, 5)), 22395);
    ltps['777'] = 175;

    const second = service({ nowSec: T(9, 50) });
    const state = await second.svc.evaluate(ist(T(9, 50)), 22400);
    expect(state?.trade?.entryPremium).toBe(140);
    expect(state?.missed).toBeUndefined();
  });

  test('settles once the exit premium is recorded and stops recomputing', async () => {
    const { svc, clock } = service();
    await svc.evaluate(ist(T(9, 35, 5)), 22395);
    ltps['777'] = 118;
    clock.sec = T(9, 40);
    const out = await svc.evaluate(ist(T(9, 40)), 22360);
    expect(out).toMatchObject({ status: 'SL_HIT' });
    expect(out?.trade?.exitPremium).toBe(118);

    ltps['777'] = 300;
    clock.sec = T(9, 41);
    expect((await svc.evaluate(ist(T(9, 41)), 22500))?.trade?.exitPremium).toBe(118);
  });

  test('a no-gap day settles after the first candle and loads no option data', async () => {
    const findContract = jest.fn();
    const { svc } = service({ getIndexQuote: () => ({ prevClose: PREV, dayOpen: 22270 }), bars: day([[22270, 22300, 22260, 22290], INSIDE]), findContract });
    expect((await svc.evaluate(ist(T(9, 27)), 22300))?.status).toBe('NO_GAP');
    expect(findContract).not.toHaveBeenCalled();
  });
});
