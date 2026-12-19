import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { Text, TouchableOpacity } from 'react-native';
import { JournalRepository } from '../services/JournalRepository';
import { SignalPipeline, LatchPort } from '../engine/SignalPipeline';
import { StrategyEngine } from '../engine/StrategyEngine';
import { createNiftyOobtstStrategy } from '../engine/strategies';
import { getFeedHealth, FeedHealthBanner, CONNECTING_GRACE_MS, TOKEN_EXPIRED_MESSAGE } from '../components/common/FeedHealthBanner';
import { useRadarStore } from '../store/useRadarStore';
import { kiteAuth, type KiteAuthState } from '../services/kite/KiteAuthService';
import { kiteFeedSocket, type FeedTelemetryListener } from '../services/kite/KiteFeedSocket';
import { kiteVault, type StreamerTelemetry } from '../services/kite/KiteCredentialVault';
import type { SignalJournalItem } from '../types/mobile';

const validAuth: Pick<KiteAuthState, 'status' | 'message'> = { status: 'VALID', message: null };
const feedOf = (status: StreamerTelemetry['status'], lastError: string | null = null): Pick<StreamerTelemetry, 'status' | 'lastError'> => ({ status, lastError });

const entry = (id: string, over: Partial<SignalJournalItem> = {}): SignalJournalItem => ({
  id,
  timestamp: '09:31:00',
  strategyId: 'OOBTST_NIFTY',
  strategyName: '09:20 OOBTST NIFTY',
  symbol: 'NIFTY 24850 CE',
  signalType: 'BUY',
  entryPrice: 90,
  outcome: 'OPEN',
  ...over,
});

describe('JournalRepository', () => {
  const day = '2099-01-02';

  test('round-trips entries newest first and survives a new repository instance (restart)', async () => {
    const repo = new JournalRepository();
    await repo.save(entry('a-1', { stopLoss: 60, target: 120, notes: 'first' }), day);
    await repo.save(entry('b-2', { symbol: 'NIFTY 24800 PE' }), day);

    const restored = await new JournalRepository().loadForDate(day);
    expect(restored.map((e) => e.id)).toEqual(['b-2', 'a-1']);
    expect(restored[1]).toMatchObject({ stopLoss: 60, target: 120, notes: 'first', outcome: 'OPEN' });
    expect(restored[0]).not.toHaveProperty('stopLoss');
  });

  test('ignores duplicate ids and scopes by trade date', async () => {
    const repo = new JournalRepository();
    await repo.save(entry('dup-1', { notes: 'original' }), '2099-02-01');
    await repo.save(entry('dup-1', { notes: 'changed' }), '2099-02-01');
    await repo.save(entry('other-1'), '2099-02-02');

    const feb1 = await repo.loadForDate('2099-02-01');
    expect(feb1).toHaveLength(1);
    expect(feb1[0].notes).toBe('original');
    expect(await repo.loadForDate('2099-02-02')).toHaveLength(1);
  });

  test('pruneBefore removes only older sessions', async () => {
    const repo = new JournalRepository();
    await repo.save(entry('old-1'), '2098-01-01');
    await repo.save(entry('new-1'), '2098-06-01');
    await repo.pruneBefore('2098-03-01');
    expect(await repo.loadForDate('2098-01-01')).toEqual([]);
    expect(await repo.loadForDate('2098-06-01')).toHaveLength(1);
  });

  test('lists session dates newest first and the store selects a past day', async () => {
    const repo = new JournalRepository();
    await repo.save(entry('d-1'), '2097-05-01');
    await repo.save(entry('d-2'), '2097-05-03');
    await repo.save(entry('d-3'), '2097-05-03');

    const dates = await repo.getAvailableDates();
    expect(dates.indexOf('2097-05-03')).toBeLessThan(dates.indexOf('2097-05-01'));
    expect(new Set(dates).size).toBe(dates.length);

    await useRadarStore.getState().selectJournalDate('2097-05-03');
    expect(useRadarStore.getState().historicalJournal).toHaveLength(2);
    await useRadarStore.getState().selectJournalDate(null);
    expect(useRadarStore.getState().selectedJournalDate).toBeNull();
    expect(useRadarStore.getState().historicalJournal).toEqual([]);
  });
});

describe('SignalPipeline journal sink', () => {
  const latch = (): LatchPort => {
    const taken = new Set<string>();
    return {
      isAlertLatched: (k, s) => taken.has(`${k}|${s}`),
      acquireAlertLatch: async (k, s) => {
        taken.add(`${k}|${s}`);
        return true;
      },
    };
  };
  const state = {
    status: 'ACTIVE', activeLeg: 'CE', lastUpdated: '09:31:00',
    ceLeg: { symbol: 'NIFTY 24850 CE', strike: 24850, openPrice: 60, currentLtp: 92 },
    peLeg: { symbol: 'NIFTY 24800 PE', strike: 24800, openPrice: 64, currentLtp: 40 },
  } as any;
  const deps = {
    notifier: { notify20DCrossover: jest.fn(), notify180BreakoutTriggered: jest.fn(), notify0920StrangleEntry: jest.fn() },
    tacticalStrike: () => ({ recommendedCeStrike: 1 }),
  };

  test('each fired signal is persisted once, after the latch is taken', async () => {
    const sink = jest.fn(async () => {});
    const engine = new StrategyEngine(new SignalPipeline(latch(), () => 5, sink));
    engine.register(createNiftyOobtstStrategy(deps));

    await engine.evaluate({ istTime: 't', niftyOobtst: state });
    await engine.evaluate({ istTime: 't', niftyOobtst: state });

    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledWith(expect.objectContaining({ id: 'sig-oobtst-nifty-5', outcome: 'OPEN' }));
  });

  test('a failing sink does not drop the live journal entry', async () => {
    const sink = jest.fn(async () => {
      throw new Error('disk full');
    });
    const engine = new StrategyEngine(new SignalPipeline(latch(), () => 5, sink));
    engine.register(createNiftyOobtstStrategy(deps));
    expect(await engine.evaluate({ istTime: 't', niftyOobtst: state })).toHaveLength(1);
  });
});

describe('getFeedHealth', () => {
  test('stays quiet when healthy or when the market is closed', () => {
    expect(getFeedHealth(validAuth, feedOf('STREAMING'), 'REGULAR_HOURS', false)).toBeNull();
    expect(getFeedHealth(validAuth, feedOf('DISCONNECTED'), 'CLOSED', false)).toBeNull();
    expect(getFeedHealth(validAuth, feedOf('ERROR', 'x'), 'POST_MARKET', false)).toBeNull();
  });

  test('token problems always show and point to Settings or a fresh token', () => {
    expect(getFeedHealth({ status: 'UNCONFIGURED', message: null }, feedOf('DISCONNECTED'), 'CLOSED', false)).toMatchObject({ level: 'warning', action: 'SETTINGS' });
    expect(getFeedHealth({ status: 'INVALID', message: 'Zerodha does not accept this token.' }, feedOf('DISCONNECTED'), 'CLOSED', false)).toMatchObject({
      level: 'error',
      action: 'SETTINGS',
      message: 'Zerodha does not accept this token.',
    });
    expect(getFeedHealth({ status: 'EXPIRED', message: null }, feedOf('DISCONNECTED'), 'CLOSED', false)).toEqual({ level: 'error', message: TOKEN_EXPIRED_MESSAGE, action: 'TOKEN' });
    expect(getFeedHealth(validAuth, feedOf('TOKEN_EXPIRED'), 'CLOSED', false)).toMatchObject({ level: 'error', action: 'TOKEN' });
  });

  test('disconnects during market hours offer a retry with the error text', () => {
    const h = getFeedHealth(validAuth, feedOf('DISCONNECTED', 'Connection stalled (No ticks for 20s)'), 'REGULAR_HOURS', false);
    expect(h).toMatchObject({ level: 'error', action: 'RETRY' });
    expect(h?.message).toContain('Connection stalled');
  });

  test('an unreachable Zerodha during market hours is a warning with a retry, and silent when the market is closed', () => {
    expect(getFeedHealth({ status: 'UNREACHABLE', message: 'Cannot reach Zerodha.' }, feedOf('DISCONNECTED'), 'REGULAR_HOURS', false)).toMatchObject({ level: 'warning', action: 'RETRY' });
    expect(getFeedHealth({ status: 'UNREACHABLE', message: 'Cannot reach Zerodha.' }, feedOf('DISCONNECTED'), 'CLOSED', false)).toBeNull();
  });

  test('connecting only warns after the grace period', () => {
    expect(getFeedHealth(validAuth, feedOf('CONNECTING'), 'REGULAR_HOURS', false)).toBeNull();
    expect(getFeedHealth(validAuth, feedOf('CONNECTING'), 'REGULAR_HOURS', true)).toMatchObject({ level: 'warning', action: 'RETRY' });
  });
});

describe('FeedHealthBanner', () => {
  let telemetry: StreamerTelemetry;
  let pushTelemetry: FeedTelemetryListener | undefined;

  beforeEach(() => {
    jest.useFakeTimers();
    telemetry = { status: 'STREAMING', lastTickTime: null, packetsReceived: 0, latencyMs: null, lastError: null };
    pushTelemetry = undefined;
    jest.spyOn(kiteVault, 'getSession').mockResolvedValue(null);
    jest.spyOn(kiteAuth, 'getState').mockReturnValue({ status: 'VALID', mode: 'ENCTOKEN', userId: 'AB1234', userName: null, message: null, checkedAt: null });
    jest.spyOn(kiteFeedSocket, 'getTelemetry').mockImplementation(() => telemetry);
    jest.spyOn(kiteFeedSocket, 'addTelemetryListener').mockImplementation((listener) => {
      pushTelemetry = listener;
      return () => {
        pushTelemetry = undefined;
      };
    });
    useRadarStore.setState({ marketStatus: 'REGULAR_HOURS' });
  });
  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const texts = (tree: renderer.ReactTestRenderer) =>
    tree.root.findAllByType(Text).map((t) => String(t.props.children));

  test('renders nothing while streaming and shows a retry that restarts the feed when disconnected', () => {
    const retrySpy = jest.spyOn(kiteFeedSocket, 'retry').mockResolvedValue();
    let tree!: renderer.ReactTestRenderer;
    act(() => {
      tree = renderer.create(<FeedHealthBanner />);
    });
    expect(tree.toJSON()).toBeNull();

    act(() => pushTelemetry!({ ...telemetry, status: 'DISCONNECTED', lastError: 'Disconnected by user' }));
    expect(texts(tree).some((t) => t.includes('Live feed disconnected: Disconnected by user'))).toBe(true);

    act(() => {
      tree.root.findByType(TouchableOpacity).props.onPress();
    });
    expect(retrySpy).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  });

  test('connecting banner appears only after the grace period', () => {
    telemetry = { ...telemetry, status: 'CONNECTING' };
    let tree!: renderer.ReactTestRenderer;
    act(() => {
      tree = renderer.create(<FeedHealthBanner />);
    });
    expect(tree.toJSON()).toBeNull();
    act(() => {
      jest.advanceTimersByTime(CONNECTING_GRACE_MS + 10);
    });
    expect(tree.toJSON()).not.toBeNull();
    act(() => tree.unmount());
  });
});
