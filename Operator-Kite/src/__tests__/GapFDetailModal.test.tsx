import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { GapFDetailModal, gapFSteps } from '../components/strategies/GapFDetailModal';
import { evaluateGapF, type GapFBar, type GapFLiveState } from '../strategies/GapFStrategy';

const T = (h: number, m: number) => h * 3600 + m * 60;
const DAY_START = Date.UTC(2026, 9, 9) / 1000 - 5.5 * 3600;

type Ohlc = [number, number, number, number];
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

const textOf = (tree: renderer.ReactTestRenderer): string =>
  tree.root.findAll((n) => (n.type as unknown) === 'Text').map((n) => n.children.join('')).join(' | ');

describe('GAP-F detail steps', () => {
  test('watched candles tell a wick from a close outside the line', () => {
    const candles: Ohlc[] = [
      [22300, 22383.45, 22299.25, 22350],
      [22350, 22380, 22340, 22370],
      [22370, 22390, 22360, 22375], // wick above the high line, closes inside
      [22375, 22395, 22362.5, 22393.8], // closes above
    ];
    const bars = candles.flatMap((c, i) => candle(T(9, 15) + i * 300, c));
    bars.push({ ts: DAY_START + T(9, 35), open: 22393.8, high: 22393.8, low: 22393.8, close: 22393.8 });
    const r = evaluateGapF({ prevClose: 22217, bars, spot: 22395, nowSec: T(9, 36), dayStartEpoch: DAY_START });

    expect(r).toMatchObject({ prevClose: 22217, open: 22300, firstCandle: { high: 22383.45, low: 22299.25, close: 22350 } });
    expect(r.watched?.map((c) => [c.outside, c.wickOnly])).toEqual([[false, false], [false, true], [true, false]]);
  });

  test('steps follow the day: waiting, armed, in trade, finished, and no-gap skips the rest', () => {
    expect(gapFSteps(null)).toEqual({ current: 1, steps: ['ACTIVE', 'PENDING', 'PENDING', 'PENDING', 'PENDING'] });
    expect(gapFSteps({ status: 'WAITING', gapPct: 0.4, direction: 'UP' }).current).toBe(2);
    expect(gapFSteps({ status: 'ARMED', gapPct: 0.4, direction: 'UP', highLine: 1, lowLine: 0 })).toEqual({
      current: 3, steps: ['DONE', 'DONE', 'ACTIVE', 'PENDING', 'PENDING'],
    });
    const trade = { symbol: 'S', strike: 1, securityId: '1', segment: 'NSE_FNO' as const, entryPremium: 1, entryTime: 't' };
    const inTrade: GapFLiveState = { status: 'IN_TRADE', gapPct: 0.4, direction: 'UP', highLine: 1, lowLine: 0, side: 'CE', trade };
    expect(gapFSteps(inTrade)).toEqual({ current: 4, steps: ['DONE', 'DONE', 'DONE', 'ACTIVE', 'ACTIVE'] });
    expect(gapFSteps({ ...inTrade, status: 'SL_HIT' }).steps).toEqual(['DONE', 'DONE', 'DONE', 'DONE', 'DONE']);
    expect(gapFSteps({ status: 'NO_GAP', gapPct: 0.2, direction: null }).steps).toEqual(['DONE', 'SKIPPED', 'SKIPPED', 'SKIPPED', 'SKIPPED']);
    expect(gapFSteps({ ...inTrade, missed: true, trade: undefined }).steps[3]).toBe('SKIPPED');
  });
});

describe('GapFDetailModal', () => {
  const trade = {
    symbol: 'NIFTY 22400 CE', strike: 22400, securityId: '1', segment: 'NSE_FNO' as const,
    entryPremium: 140, entryTime: '09:35:00', halfBookPremium: 180, exitPremium: 140,
  };
  const state: GapFLiveState = {
    status: 'COST_EXIT', gapPct: 0.37, direction: 'UP', prevClose: 22217, open: 22300,
    firstCandle: { open: 22300, high: 22383.45, low: 22299.25, close: 22350 }, highLine: 22383.45, lowLine: 22299.25,
    watched: [{ startSec: T(9, 30), high: 22395, low: 22362.5, close: 22393.8, outside: true, wickOnly: false }],
    side: 'CE', entrySpot: 22393.8, entryAtSec: T(9, 35), slSpot: 22362.5, slPoints: 31.3, bookSpot: 22433.8,
    halfBookedAtSec: T(9, 50), exitSpot: 22393.8, exitAtSec: T(10, 5), trade,
  };

  const render = (s: GapFLiveState | null) => {
    let tree!: renderer.ReactTestRenderer;
    act(() => {
      tree = renderer.create(<GapFDetailModal visible onClose={() => {}} istTime="10:05:00 IST" state={s} niftySpot={22395} />);
    });
    return textOf(tree);
  };

  test('shows all five steps with the numbers of a finished trade', () => {
    const t = render(state);
    for (const n of [1, 2, 3, 4, 5]) expect(t).toContain(`STEP ${n}`);
    expect(t).toContain('+83.00 pts');
    expect(t).toContain('22383.45');
    expect(t).toContain('09:30–09:35');
    expect(t).toContain('✅ closed outside');
    expect(t).toContain('NIFTY 22400 CE');
    expect(t).toContain('₹140.00');
    expect(t).toContain('NIFTY 22362.50 • 31.30 pts');
    expect(t).toContain('Rest stopped at cost');
    expect(t).toContain('+20.00 pts');
  });

  test('before any data it still renders every step', () => {
    const t = render(null);
    expect(t).toContain('STEP 1/5');
    expect(t).toContain('Waiting for the 09:15 open');
  });

  test('a no-gap day says so and skips the rest', () => {
    const t = render({ status: 'NO_GAP', gapPct: 0.24, direction: null, prevClose: 22217, open: 22270 });
    expect(t).toContain('No trade today');
    expect(t).toContain('SKIPPED');
  });
});
