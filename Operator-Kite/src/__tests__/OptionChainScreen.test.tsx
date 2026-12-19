import React from 'react';
import { FlatList, Text, TouchableOpacity } from 'react-native';
import renderer, { act } from 'react-test-renderer';
import { OptionChainScreen, formatOi, UNDERLYING_PRESETS } from '../screens/OptionChainScreen';
import { mergeLiveHigh } from '../utils/indexDayStats';
import { KiteOptionChainService, OptionChainResult, OptionStrikeData } from '../services/kite/KiteOptionChainService';
import { kiteInstruments } from '../services/kite/KiteInstrumentService';
import { kiteFeedSocket } from '../services/kite/KiteFeedSocket';
import type { KiteTickPacket } from '../services/kite/KiteBinaryCodec';
import { niftyOptionFeedService } from '../services/niftyOptionFeedService';
import { sensexOptionFeedService } from '../services/sensexOptionFeedService';

jest.setTimeout(25000);

// Index instrument tokens come from the instruments list (its documented fallbacks until the list is downloaded)
const indexToken = (underlying: 'NIFTY' | 'BANKNIFTY' | 'SENSEX'): number => {
  const token = kiteInstruments.indexToken(underlying);
  if (!token) throw new Error(`no instrument token for ${underlying}`);
  return token;
};

let activeTrees: renderer.ReactTestRenderer[] = [];

beforeEach(() => {
  jest.useFakeTimers();
  activeTrees = [];
});

afterEach(async () => {
  for (const t of activeTrees) {
    try {
      await act(async () => {
        t.unmount();
      });
    } catch {}
  }
  activeTrees = [];
  jest.runOnlyPendingTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const textsOf = (tree: renderer.ReactTestRenderer) =>
  tree.root.findAllByType(Text).map((t) => {
    const c = t.props.children;
    return Array.isArray(c) ? c.join('') : String(c ?? '');
  });

const chipFor = (tree: renderer.ReactTestRenderer, label: string) =>
  tree.root.findAllByType(TouchableOpacity).find((op) => op.findAllByType(Text).some((t) => t.props.children === label));

async function mountScreen(): Promise<renderer.ReactTestRenderer> {
  let tree!: renderer.ReactTestRenderer;
  await act(async () => {
    tree = renderer.create(<OptionChainScreen />);
  });
  activeTrees.push(tree);
  return tree;
}

describe('Option Chain: formatOi Indian Notation', () => {
  test('handles null, undefined, 0, or negative OI gracefully', () => {
    expect(formatOi(undefined)).toBe('—');
    expect(formatOi(null)).toBe('—');
    expect(formatOi(0)).toBe('—');
    expect(formatOi(-100)).toBe('—');
  });

  test('formats numbers into k, Lakhs (L), and Crores (Cr)', () => {
    expect(formatOi(500)).toBe('500');
    expect(formatOi(45000)).toBe('45k');
    expect(formatOi(1250000)).toBe('12.5L');
    expect(formatOi(15000000)).toBe('1.50Cr');
  });
});

describe('Option Chain: underlying presets', () => {
  test('lists the four indexes with their strike steps', () => {
    expect(UNDERLYING_PRESETS.map((p) => [p.symbol, p.strikeStep])).toEqual([
      ['NIFTY', 50],
      ['BANKNIFTY', 100],
      ['FINNIFTY', 50],
      ['SENSEX', 100],
    ]);
  });

  test('preset tokens match the instruments-list index tokens', () => {
    for (const p of UNDERLYING_PRESETS.filter((x) => x.symbol !== 'FINNIFTY')) {
      expect(p.scripId).toBe(indexToken(p.symbol as 'NIFTY' | 'BANKNIFTY' | 'SENSEX'));
    }
  });
});

describe('Option Chain: 13-Strike Range and Moneyness', () => {
  function generateMockStrikes(atmStrike: number, step: number, countEachSide: number): OptionStrikeData[] {
    const list: OptionStrikeData[] = [];
    for (let i = -countEachSide; i <= countEachSide; i++) {
      const strikePrice = atmStrike + i * step;
      list.push({
        strikePrice,
        moneyness: i === 0 ? 'ATM' : i < 0 ? 'ITM' : 'OTM',
        ce: {
          ltp: Math.max(1, 200 - i * 15),
          oi: 50000 + i * 1000,
          volume: 10000,
          iv: 14.5,
          bid: null,
          ask: null,
        },
        pe: {
          ltp: Math.max(1, 200 + i * 15),
          oi: 60000 - i * 1000,
          volume: 8000,
          iv: 15.2,
          bid: null,
          ask: null,
        },
      });
    }
    return list;
  }

  test('default strike slicing selects exactly 13 strikes (6 ITM + 1 ATM + 6 OTM)', async () => {
    const mockStrikes = generateMockStrikes(25000, 50, 15); // 31 strikes total
    const mockChain: OptionChainResult = {
      underlyingScrip: indexToken('NIFTY'),
      underlyingSeg: 'IDX_I',
      spotPrice: 25010,
      atmStrike: 25000,
      strikes: mockStrikes,
      pcr: 1.15,
      totalCallOi: 1000000,
      totalPutOi: 1150000,
      expiry: '2026-10-22',
      expiryList: ['2026-10-22', '2026-10-29'],
    };

    jest.spyOn(KiteOptionChainService.prototype, 'getOptionChain').mockResolvedValue(mockChain);

    const tree = await mountScreen();

    // Let the effect resolve
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });

    const flatList = tree.root.findByType(FlatList);
    const displayedData = flatList.props.data as OptionStrikeData[];

    // Expect exactly 13 strikes: 6 below ATM, 1 ATM, 6 above ATM
    expect(displayedData.length).toBe(13);

    // 6 strikes below ATM
    const belowAtm = displayedData.filter((s) => s.strikePrice < 25000);
    expect(belowAtm.length).toBe(6);
    expect(belowAtm.map((s) => s.strikePrice)).toEqual([
      24700, 24750, 24800, 24850, 24900, 24950,
    ]);

    // 1 ATM strike
    const atm = displayedData.filter((s) => s.strikePrice === 25000);
    expect(atm.length).toBe(1);
    expect(atm[0].strikePrice).toBe(25000);

    // 6 strikes above ATM
    const aboveAtm = displayedData.filter((s) => s.strikePrice > 25000);
    expect(aboveAtm.length).toBe(6);
    expect(aboveAtm.map((s) => s.strikePrice)).toEqual([
      25050, 25100, 25150, 25200, 25250, 25300,
    ]);
  });

  test('FlatList uses getItemLayout with 54px row height for smooth 60fps rendering', async () => {
    const mockStrikes = generateMockStrikes(25000, 50, 10);
    const mockChain: OptionChainResult = {
      underlyingScrip: indexToken('NIFTY'),
      underlyingSeg: 'IDX_I',
      spotPrice: 25000,
      atmStrike: 25000,
      strikes: mockStrikes,
      pcr: 1.0,
      totalCallOi: 500000,
      totalPutOi: 500000,
      expiry: '2026-10-22',
      expiryList: ['2026-10-22'],
    };

    jest.spyOn(KiteOptionChainService.prototype, 'getOptionChain').mockResolvedValue(mockChain);

    const tree = await mountScreen();

    await act(async () => {
      jest.advanceTimersByTime(1000);
    });

    const flatList = tree.root.findByType(FlatList);
    const layout = flatList.props.getItemLayout(null, 5);
    expect(layout).toEqual({
      length: 54,
      offset: 54 * 5,
      index: 5,
    });
  });

  test('renders strike range toggle showing ±6 (13) by default', async () => {
    jest.spyOn(KiteOptionChainService.prototype, 'getOptionChain').mockResolvedValue(null);
    jest.spyOn(niftyOptionFeedService, 'syncLiveOptionChain').mockResolvedValue(undefined as any);
    const tree = await mountScreen();

    const texts = textsOf(tree);

    expect(texts.some((txt) => txt.includes('±6 (13)'))).toBe(true);
    expect(texts.some((txt) => txt.includes('STRIKE'))).toBe(true);
  });

  test('switches spot price correctly when changing tab from NIFTY to BANKNIFTY and SENSEX', async () => {
    const niftyStrikes = generateMockStrikes(25000, 50, 5);
    const bankNiftyStrikes = generateMockStrikes(51200, 100, 5);
    const sensexStrikes = generateMockStrikes(81400, 100, 5);
    const bankNiftyToken = indexToken('BANKNIFTY');
    const sensexToken = indexToken('SENSEX');

    const getOptionChainSpy = jest.spyOn(KiteOptionChainService.prototype, 'getOptionChain').mockImplementation(
      async (scripId: number | string) => {
        if (scripId === bankNiftyToken) {
          return {
            underlyingScrip: bankNiftyToken,
            underlyingSeg: 'IDX_I',
            spotPrice: 51250,
            atmStrike: 51200,
            strikes: bankNiftyStrikes,
            pcr: 0.95,
            totalCallOi: 400000,
            totalPutOi: 380000,
            expiry: '2026-10-22',
            expiryList: ['2026-10-22'],
          };
        }
        if (scripId === sensexToken) {
          return {
            underlyingScrip: sensexToken,
            underlyingSeg: 'IDX_I',
            spotPrice: 81400,
            atmStrike: 81400,
            strikes: sensexStrikes,
            pcr: 1.05,
            totalCallOi: 300000,
            totalPutOi: 315000,
            expiry: '2026-10-23',
            expiryList: ['2026-10-23'],
          };
        }
        return {
          underlyingScrip: indexToken('NIFTY'),
          underlyingSeg: 'IDX_I',
          spotPrice: 25010,
          atmStrike: 25000,
          strikes: niftyStrikes,
          pcr: 1.15,
          totalCallOi: 1000000,
          totalPutOi: 1150000,
          expiry: '2026-10-22',
          expiryList: ['2026-10-22'],
        };
      }
    );

    const tree = await mountScreen();

    await act(async () => {
      jest.advanceTimersByTime(1000);
    });

    // 1. Initial NIFTY check
    let texts = textsOf(tree);
    expect(texts.some((txt) => txt.includes('25,010'))).toBe(true);

    // 2. Tap BANKNIFTY chip
    const bankNiftyChip = chipFor(tree, 'BANKNIFTY');
    expect(bankNiftyChip).toBeDefined();

    await act(async () => {
      bankNiftyChip?.props.onPress();
    });
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });

    // 3. Verify BANKNIFTY spot price is shown and NIFTY spot is NOT shown
    texts = textsOf(tree);
    expect(texts.some((txt) => txt.includes('51,250'))).toBe(true);
    expect(texts.some((txt) => txt.includes('25,010'))).toBe(false);
    expect(getOptionChainSpy).toHaveBeenCalledWith(bankNiftyToken, expect.any(String), expect.any(String), 100);

    // 4. Tap SENSEX chip
    const sensexChip = chipFor(tree, 'SENSEX');
    expect(sensexChip).toBeDefined();

    await act(async () => {
      sensexChip?.props.onPress();
    });
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });

    // 5. Verify SENSEX spot price is shown and NIFTY / BANKNIFTY spots are NOT shown
    texts = textsOf(tree);
    expect(texts.some((txt) => txt.includes('81,400'))).toBe(true);
    expect(texts.some((txt) => txt.includes('25,010'))).toBe(false);
    expect(texts.some((txt) => txt.includes('51,250'))).toBe(false);
  });
});

describe('Option Chain: empty and failed loads', () => {
  test('an empty chain triggers one live sync of the selected underlying and one retry', async () => {
    const get = jest.spyOn(KiteOptionChainService.prototype, 'getOptionChain').mockResolvedValue(null);
    const niftySync = jest.spyOn(niftyOptionFeedService, 'syncLiveOptionChain').mockResolvedValue(undefined as any);
    const sensexSync = jest.spyOn(sensexOptionFeedService, 'syncLiveOptionChain').mockResolvedValue(undefined as any);

    const tree = await mountScreen();
    await act(async () => {
      jest.advanceTimersByTime(100);
    });
    expect(niftySync).toHaveBeenCalledWith('NIFTY');
    expect(sensexSync).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledTimes(2);
    expect(textsOf(tree)).toContain('Option Chain Unavailable');

    await act(async () => {
      chipFor(tree, 'SENSEX')?.props.onPress();
    });
    await act(async () => {
      jest.advanceTimersByTime(100);
    });
    expect(sensexSync).toHaveBeenCalledTimes(1);
  });

  test('a failed load shows the error message instead of crashing', async () => {
    jest.spyOn(KiteOptionChainService.prototype, 'getOptionChain').mockRejectedValue(new Error('Kite is unreachable'));
    const tree = await mountScreen();
    await act(async () => {
      jest.advanceTimersByTime(100);
    });
    const texts = textsOf(tree);
    expect(texts).toContain('Option Chain Unavailable');
    expect(texts).toContain('Kite is unreachable');
  });
});

describe('Option Chain: index day stats strip', () => {
  const stubFeed = () => {
    const listeners = new Set<(ticks: Record<string, KiteTickPacket>) => void>();
    const subscribe = jest.spyOn(kiteFeedSocket, 'subscribeOwned').mockImplementation(() => {});
    const unsubscribe = jest.spyOn(kiteFeedSocket, 'unsubscribeOwned').mockImplementation(() => {});
    subscribe.mockClear();
    unsubscribe.mockClear();
    jest.spyOn(kiteFeedSocket, 'addTickListener').mockImplementation((l: any) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    });
    const emit = async (...ticks: Array<Partial<KiteTickPacket> & { token: number }>) => {
      const batch: Record<string, KiteTickPacket> = {};
      for (const t of ticks) batch[`0:${t.token}`] = { securityId: t.token, exchangeSegment: 0, mode: 'quote', tradable: false, ltp: 0, ...t } as KiteTickPacket;
      await act(async () => {
        listeners.forEach((l) => l(batch));
      });
    };
    const statsSubscriptions = () => subscribe.mock.calls.filter(([owner]) => owner === 'option-chain-stats');
    return { emit, subscribe, unsubscribe, statsSubscriptions };
  };

  beforeEach(() => {
    jest.spyOn(KiteOptionChainService.prototype, 'getOptionChain').mockResolvedValue(null as any);
    jest.spyOn(niftyOptionFeedService, 'syncLiveOptionChain').mockResolvedValue(undefined as any);
    jest.spyOn(sensexOptionFeedService, 'syncLiveOptionChain').mockResolvedValue(undefined as any);
  });

  test('shows previous close, open and high of the selected index and follows the index when it changes', async () => {
    const feed = stubFeed();
    const niftyToken = indexToken('NIFTY');
    const bankNiftyToken = indexToken('BANKNIFTY');

    const tree = await mountScreen();
    await act(async () => {
      jest.advanceTimersByTime(100);
    });

    expect(feed.statsSubscriptions()).toHaveLength(1);
    expect(feed.statsSubscriptions()[0][1]).toEqual([{ exchangeSegment: 'IDX_I', securityId: String(niftyToken), mode: 'quote' }]);

    await feed.emit({ token: niftyToken, dayClose: 24900, dayOpen: 24950, dayHigh: 25080 });
    let texts = textsOf(tree);
    expect(texts).toEqual(expect.arrayContaining(['PREV CLOSE', 'OPEN', 'HIGH']));
    expect(texts.some((t) => t.includes('24,900'))).toBe(true);
    expect(texts.some((t) => t.includes('24,950'))).toBe(true);
    expect(texts.some((t) => t.includes('25,080'))).toBe(true);

    // A tick of another index must not leak into this strip
    await feed.emit({ token: bankNiftyToken, dayClose: 51000, dayOpen: 51100, dayHigh: 51400 });
    expect(textsOf(tree).some((t) => t.includes('51,400'))).toBe(false);

    await act(async () => {
      chipFor(tree, 'BANKNIFTY')?.props.onPress();
    });
    await act(async () => {
      jest.advanceTimersByTime(100);
    });

    expect(feed.unsubscribe).toHaveBeenCalledWith('option-chain-stats', [{ exchangeSegment: 'IDX_I', securityId: String(niftyToken), mode: 'quote' }]);
    expect(feed.statsSubscriptions()[1][1]).toEqual([{ exchangeSegment: 'IDX_I', securityId: String(bankNiftyToken), mode: 'quote' }]);
    // The previous index's numbers are gone until the new index ticks
    expect(textsOf(tree).some((t) => t.includes('25,080'))).toBe(false);

    await feed.emit({ token: bankNiftyToken, dayClose: 51000, dayOpen: 51100, dayHigh: 51400 });
    texts = textsOf(tree);
    expect(texts.some((t) => t.includes('51,400'))).toBe(true);
    expect(texts.some((t) => t.includes('25,080'))).toBe(false);
  });

  test('releases the index subscription when the screen unmounts', async () => {
    const feed = stubFeed();
    const tree = await mountScreen();
    expect(feed.unsubscribe).not.toHaveBeenCalled();
    await act(async () => {
      tree.unmount();
    });
    expect(feed.unsubscribe).toHaveBeenCalledWith('option-chain-stats', [expect.objectContaining({ securityId: String(indexToken('NIFTY')) })]);
  });

  test('shows dashes when no tick has arrived or the tick carries no values', async () => {
    const feed = stubFeed();
    const tree = await mountScreen();
    const strip = tree.root.findByProps({ testID: 'index-day-stats' });
    const dashes = () => strip.findAllByType(Text).map((t) => String(t.props.children)).filter((v) => v.includes('—')).length;
    expect(dashes()).toBe(3);

    await feed.emit({ token: indexToken('NIFTY'), dayClose: 0, dayOpen: 0, dayHigh: 0 });
    expect(dashes()).toBe(3);
  });

  test('mergeLiveHigh lifts the high only when the live spot exceeds it', () => {
    const stats = { prevClose: 100, open: 101, high: 105 };
    expect(mergeLiveHigh(stats, 104)).toBe(stats);
    expect(mergeLiveHigh(stats, 106)).toEqual({ prevClose: 100, open: 101, high: 106 });
    expect(mergeLiveHigh(stats, null)).toBe(stats);
    expect(mergeLiveHigh(null, 106)).toBeNull();
    expect(mergeLiveHigh({ ...stats, high: 0 }, 106)?.high).toBe(0);
  });
});
