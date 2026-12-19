import { useRadarStore } from '../store/useRadarStore';
import { strategyEngine, STRATEGY_IDS } from '../engine';
import { kiteFeedSocket } from '../services/kite/KiteFeedSocket';
import { FAKE_TOKENS, loadFakeInstrumentsIntoSingleton } from './helpers/kiteHarness';

jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async () => null),
  setItemAsync: jest.fn(async () => {}),
  deleteItemAsync: jest.fn(async () => {}),
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'mock-when-unlocked',
}));
jest.mock('expo-local-authentication', () => ({
  hasHardwareAsync: jest.fn().mockResolvedValue(true),
  isEnrolledAsync: jest.fn().mockResolvedValue(true),
  authenticateAsync: jest.fn().mockResolvedValue({ success: true }),
}));
const stock = () =>
  ({
    ticker: 'RELIANCE', name: 'Reliance', indices: ['NIFTY 50'], sector: 'Energy',
    spotPrice: 2640, prevClose: 2600, percentChange: 1.5, dayOpen: 2630, dayHigh: 2645, dayLow: 2625,
    todayTradedShares: 100, avg20DTradedShares: 1000, volumeRatio: 0.1, hasCrossed20D: false,
    circleIndicator: 'GREY', crossoverDirection: 'BULLISH', lastUpdated: '', isLiveQuote: true,
  }) as any;

/** One Kite quote packet (44 bytes) inside a one-packet frame; prices are in paise. */
function tick(volume: number): ArrayBuffer {
  const packet = new Uint8Array(44);
  const v = new DataView(packet.buffer);
  v.setUint32(0, FAKE_TOKENS.reliance);
  v.setInt32(4, 265000); // ltp
  v.setUint32(8, 1); // last traded quantity
  v.setInt32(12, 264800); // average price
  v.setUint32(16, volume);
  v.setUint32(20, 1); // total buy
  v.setUint32(24, 1); // total sell
  v.setInt32(28, 263000); // open
  v.setInt32(32, 265500); // high
  v.setInt32(36, 262500); // low
  v.setInt32(40, 260000); // previous close
  const frame = new Uint8Array(2 + 2 + packet.length);
  const fv = new DataView(frame.buffer);
  fv.setUint16(0, 1);
  fv.setUint16(2, packet.length);
  frame.set(packet, 4);
  return frame.buffer;
}
describe('20D crossover on ticks (gated on loaded averages)', () => {
  let evaluate: jest.SpyInstance;

  beforeAll(async () => {
    await loadFakeInstrumentsIntoSingleton();
    jest.useFakeTimers();
    evaluate = jest.spyOn(strategyEngine, 'evaluate').mockResolvedValue([]);
    useRadarStore.setState({ isStreamerInitialized: false });
    useRadarStore.getState().initStreamer();
  });

  afterAll(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    evaluate.mockClear();
    jest.setSystemTime(new Date('2026-10-21T05:30:00Z')); // Wed 11:00 IST, session live
  });

  const pushTick = (volume: number) => {
    (kiteFeedSocket as any).handleFrame(tick(volume));
    jest.advanceTimersByTime(300);
  };

  test('does not evaluate the crossover while averages are not loaded', () => {
    useRadarStore.setState({ stocks: [stock()], latchServiceInitialized: true, avgLoaded: false });
    pushTick(5000);
    expect(evaluate).not.toHaveBeenCalled();
  });

  test('evaluates the crossover only after averages are loaded, passing the updated stocks', () => {
    useRadarStore.setState({ stocks: [stock()], latchServiceInitialized: true, avgLoaded: true });
    pushTick(5000);

    expect(evaluate).toHaveBeenCalledTimes(1);
    const [ctx, only] = evaluate.mock.calls[0];
    expect(only).toEqual([STRATEGY_IDS.VOLUME_CROSSOVER]);
    expect(ctx.stocks[0]).toMatchObject({ ticker: 'RELIANCE', todayTradedShares: 5000, hasCrossed20D: true });
  });

  test('ignores pre-open volume, which belongs to the previous session', () => {
    jest.setSystemTime(new Date('2026-10-21T03:00:00Z')); // 08:30 IST
    useRadarStore.setState({ stocks: [stock()], latchServiceInitialized: true, avgLoaded: true });
    pushTick(5000);
    expect(useRadarStore.getState().stocks[0]).toMatchObject({ todayTradedShares: 100, hasCrossed20D: false });
  });

  test('waits for the latch to be ready', () => {
    useRadarStore.setState({ stocks: [stock()], latchServiceInitialized: false, avgLoaded: true });
    pushTick(6000);
    expect(evaluate).not.toHaveBeenCalled();
  });
});
