import { create } from 'zustand';
import {
  StockRadarItem,
  NiftyOvernightState,
  NiftyBreakout180State,
  TacticalStrikeSuggestion,
  MarketSessionStatus,
  SignalJournalItem,
} from '../types/mobile';
import { apiService, isSessionVolumeLive } from '../services/apiService';
import { alertLatchService } from '../services/alertLatchService';
import { strategyEngine, STRATEGY_IDS, applyClosedTrades, sumPoints } from '../engine';
import { journalRepository } from '../services/JournalRepository';
import { isNearTrigger, parseClockSeconds } from '../engine/clockTriggers';
import { btstCarryService } from '../services/BtstCarryService';
import type { CarryTrade } from '../engine/types';
import { kiteDirectService } from '../services/kiteDirectService';
import { kiteFeedSocket } from '../services/kite/KiteFeedSocket';
import { kiteInstruments } from '../services/kite/KiteInstrumentService';
import { marketData } from '../services/marketdata/MarketDataService';
import { candleRecorder } from '../services/candles/candleRecorderInstance';
import type { KiteSubscription } from '../services/kite/KiteFeedSocket';
import { indexSecurityId, indexSubscriptions, stockSecurityId, stockSubscriptions } from '../constants/kiteUniverse';
import { niftyOptionFeedService } from '../services/niftyOptionFeedService';
import { sensexOptionFeedService } from '../services/sensexOptionFeedService';
import { OobtstLiveState } from '../strategies/types';
import type { GapFLiveState } from '../strategies/GapFStrategy';
import { GAP_F_EXIT_SEC, GAP_F_SESSION_OPEN_SEC } from '../strategies/GapFStrategy';
import { gapFFeedService } from '../services/gapFFeedServiceInstance';
import { formatDateKeyIST } from '../constants/nseHolidays';
import { avgVolumeService } from '../services/AvgVolumeService';
import { prevCloseBook } from '../services/marketdata/PrevCloseBook';
import { chainSyncIntervalMs } from '../services/marketdata/lockSchedule';
import { DailyStrategyLockRecord } from '../db/schema';
import { dailyStrategyLockService } from '../services/DailyStrategyLockService';
import { nextSignalAt } from '../utils/radarSort';
import type { ManualLockResult } from '../services/marketdata/candleOpens';

interface RadarStoreState {
  // Market Global State
  sessionDate: string;
  marketStatus: MarketSessionStatus;
  istTime: string;
  isRefreshing: boolean;
  latchServiceInitialized: boolean;
  avgLoaded: boolean;
  niftySpot: number;
  bankNiftySpot: number;
  finNiftySpot: number;
  sensexSpot: number;
  feedStatus: 'ONLINE' | 'OFFLINE' | 'CONNECTING' | 'DISCONNECTED' | 'ERROR' | 'UNCONFIGURED';
  lastTickTime: string | null;
  feedError: string | null;

  // Strategy 1: 20D Volume Screener
  stocks: StockRadarItem[];
  selectedStock: StockRadarItem | null;
  tacticalStrike: TacticalStrikeSuggestion | null;

  // Strategy 2: NIFTY 09:20 Overnight (62.5)
  niftyOvernight: NiftyOvernightState | null;
  oobtstState: OobtstLiveState | null;
  oobtstTargetPremium: number;

  // Strategy 3: NIFTY 09:25 Breakout
  niftyBreakout180: NiftyBreakout180State | null;
  breakoutThreshold: number;

  // Strategy 4: SENSEX 09:20 OOBTST
  sensexOobtstState: OobtstLiveState | null;
  sensexOobtstTargetPremium: number;

  // Strategy 5: GAP-F (Gap + First 5-Min Candle)
  gapFState: GapFLiveState | null;

  // Audit Journal
  journal: SignalJournalItem[];
  /** Overnight OOBTST positions from earlier sessions awaiting their morning exit. */
  carryTrades: CarryTrade[];
  signalsTodayCount: number;
  netPointsCaptured: number;

  // Streamer Engine
  isStreamerInitialized: boolean;

  // Date-wise Historical Strike Locks
  availableLockDates: string[];
  selectedLockDate: string | null;
  historicalLocks: DailyStrategyLockRecord[];

  // Date-wise Journal History
  availableJournalDates: string[];
  selectedJournalDate: string | null;
  historicalJournal: SignalJournalItem[];

  // Actions
  initStreamer: () => void;
  refreshAll: (isManual?: boolean) => Promise<void>;
  ensureLatchReady: () => Promise<void>;
  loadCarryTrades: () => Promise<void>;
  selectStock: (ticker: string) => void;
  clearSelectedStock: () => void;
  setIstTime: (timeStr: string) => void;
  runClockEvaluation: () => void;
  /** Replays GAP-F from the recorded NIFTY candles and journals its entry and exit; runs from the app clock. */
  runGapFEvaluation: () => void;
  setOobtstTargetPremium: (target: number) => Promise<boolean>;
  setBreakoutThreshold: (target: number) => Promise<boolean>;
  setSensexOobtstTargetPremium: (target: number) => Promise<boolean>;
  /** Retry button on a failed 09:20 lock: locks on the latest live prices and re-evaluates the strategy. */
  /** Retry button on a failed lock: locks on the 09:20/09:21 (breakout: 09:25/09:26) candle open or the latest prices. */
  /** `relock` re-selects and re-locks a strategy that is already locked; without it the lock is retried after a failure. */
  retryStrategyLock: (which: 'NIFTY' | 'SENSEX' | 'BREAKOUT', relock?: boolean) => Promise<ManualLockResult>;
  fetchAvailableLockDates: () => Promise<string[]>;
  selectLockDate: (date: string | null) => Promise<void>;
  fetchAvailableJournalDates: () => Promise<string[]>;
  selectJournalDate: (date: string | null) => Promise<void>;
}

let latchReadyPromise: Promise<void> | null = null;
const lastStockTickAt = new Map<string, number>();
const STOCK_TICK_FRESH_MS = 15_000;
/** The instruments list is retried this often (up to this many times) when its download fails at start-up. */
const STREAMER_LOAD_RETRY_MS = 20_000;
const STREAMER_LOAD_RETRIES = 30;
const LOCK_WINDOW_START_SEC = 9 * 3600 + 19 * 60 + 58;
// Runs past the 09:20:05 lock and its candle-open fetch retries (deadline 09:21:05)
const LOCK_WINDOW_END_SEC = 9 * 3600 + 21 * 60 + 10;
let lastLockSyncAt = 0;
let gapFBusy = false;

function withNewEntries(prev: RadarStoreState, entries: SignalJournalItem[]): Partial<RadarStoreState> {
  return {
    journal: [...entries, ...prev.journal],
    signalsTodayCount: prev.journal.length + entries.length,
  };
}

export const useRadarStore = create<RadarStoreState>((set, get) => ({
  sessionDate: formatDateKeyIST(),
  marketStatus: 'REGULAR_HOURS',
  istTime: '--:--:--',
  isRefreshing: false,
  latchServiceInitialized: false,
  avgLoaded: false,
  niftySpot: 0,
  bankNiftySpot: 0,
  finNiftySpot: 0,
  sensexSpot: 0,
  feedStatus: 'CONNECTING',
  lastTickTime: null,
  feedError: null,
  isStreamerInitialized: false,

  stocks: [],
  selectedStock: null,
  tacticalStrike: null,

  niftyOvernight: null,
  oobtstState: null,
  oobtstTargetPremium: 62.50,
  niftyBreakout180: null,
  breakoutThreshold: 180.00,
  sensexOobtstState: null,
  sensexOobtstTargetPremium: 100.00,
  gapFState: null,

  journal: [],
  carryTrades: [],
  signalsTodayCount: 0,
  netPointsCaptured: 0,

  availableLockDates: [],
  selectedLockDate: null,
  historicalLocks: [],

  availableJournalDates: [],
  selectedJournalDate: null,
  historicalJournal: [],

  ensureLatchReady: () => {
    if (!latchReadyPromise) {
      latchReadyPromise = (async () => {
      await alertLatchService.initialize();
      set({ latchServiceInitialized: true });

      // Restore today's journal from SQLite; entries created while this ran are kept (merged by id)
      try {
        const persisted = await journalRepository.loadForDate(alertLatchService.getTodayISTDateString());
        if (persisted.length > 0) {
          set((prev) => {
            const known = new Set(prev.journal.map((j) => j.id));
            const journal = [...prev.journal, ...persisted.filter((j) => !known.has(j.id))];
            return { journal, signalsTodayCount: journal.length, netPointsCaptured: sumPoints(journal) };
          });
        }
      } catch {}

      // Point 7.1: Fallback - rebuild session journal from persisted SQLite latches when no journal rows exist
      if (get().journal.length === 0) {
        try {
          // Exit latches only guard trade exits; they are not entries
          const latches = (await alertLatchService.getAllSessionLatches()).filter((l) => !l.ticker.startsWith('EXIT_'));
          if (latches.length > 0) {
            const restoredJournal: SignalJournalItem[] = latches.map((item, idx) => {
              const strategyId = item.strategyId || '20D_CROSSOVER';
              if (strategyId === 'NIFTY_BREAKOUT_180') {
                return {
                  id: `sig-restored-breakout-${idx}-${item.crossoverTime}`,
                  timestamp: item.crossoverTime,
                  strategyId: 'NIFTY_BREAKOUT_180',
                  strategyName: 'NIFTY 09:25 ₹180 Breakout',
                  symbol: item.ticker.startsWith('NIFTY') ? item.ticker : `NIFTY ${item.ticker}`,
                  signalType: 'BUY' as const,
                  entryPrice: item.spotPrice || 180,
                  stopLoss: 160.00,
                  target: 220.00,
                  outcome: 'OPEN' as const,
                  notes: `🚀 09:25 Candle Open < ₹180 Breakout Triggered @ ₹${(item.spotPrice || 180).toFixed(2)}. Target: ₹220, SL: ₹160.`,
                };
              }
              if (strategyId === 'OOBTST_NIFTY') {
                return {
                  id: `sig-restored-oobtst-nifty-${idx}-${item.crossoverTime}`,
                  timestamp: item.crossoverTime,
                  strategyId: 'OOBTST_NIFTY',
                  strategyName: '09:20 OOBTST NIFTY',
                  symbol: item.ticker,
                  signalType: 'BUY' as const,
                  entryPrice: item.spotPrice,
                  stopLoss: +(item.spotPrice / 1.5).toFixed(2),
                  outcome: 'OPEN' as const,
                  notes: `⚡ 09:20 1.5X Trigger Breached for ${item.ticker} @ ₹${item.spotPrice.toFixed(2)}.`,
                };
              }
              if (strategyId === 'OOBTST_SENSEX') {
                return {
                  id: `sig-restored-oobtst-sensex-${idx}-${item.crossoverTime}`,
                  timestamp: item.crossoverTime,
                  strategyId: 'OOBTST_SENSEX',
                  strategyName: '09:20 OOBTST SENSEX',
                  symbol: item.ticker,
                  signalType: 'BUY' as const,
                  entryPrice: item.spotPrice,
                  stopLoss: +(item.spotPrice / 1.5).toFixed(2),
                  outcome: 'OPEN' as const,
                  notes: `⚡ Sensex 09:20 1.5X Trigger Breached for ${item.ticker} @ ₹${item.spotPrice.toFixed(2)}.`,
                };
              }
              // Default: 20D Volume Crossover
              const isGreen = item.state === 'GREEN';
              return {
                id: `sig-restored-crossover-${idx}-${item.crossoverTime}`,
                timestamp: item.crossoverTime,
                strategyId: '20D_CROSSOVER',
                strategyName: '20D Volume Crossover',
                symbol: item.ticker,
                signalType: (isGreen ? 'BUY' : 'SELL') as 'BUY' | 'SELL',
                entryPrice: item.spotPrice,
                outcome: 'OPEN' as const,
                notes: isGreen
                  ? `🟢 Crossed 100% of 20D Avg (${(item.volumeRatio * 100).toFixed(1)}% Vol). Bullish LTP > Open.`
                  : `🔴 Crossed 100% of 20D Avg (${(item.volumeRatio * 100).toFixed(1)}% Vol). Bearish LTP < Open (Distribution).`,
              };
            });
            set({ journal: restoredJournal.reverse(), signalsTodayCount: restoredJournal.length });
          }
        } catch {}
      }
      await get().loadCarryTrades();
      })().catch((err) => {
        latchReadyPromise = null;
        throw err;
      });
    }
    return latchReadyPromise;
  },

  loadCarryTrades: async () => {
    try {
      const { trades, journal } = await btstCarryService.load(alertLatchService.getTodayISTDateString());
      btstCarryService.watch(trades);
      set((prev) => {
        const known = new Set(prev.journal.map((j) => j.id));
        return { carryTrades: trades, journal: [...prev.journal, ...journal.filter((j) => !known.has(j.id))] };
      });
    } catch {
      // Carry data is best-effort; today's trading must not depend on it.
    }
  },

  refreshAll: async (isManual = false) => {
    // Only show pull-to-refresh spinner when user manually pulls down the list
    if (isManual) {
      set({ isRefreshing: true });
    }

    await get().ensureLatchReady();

    // Day rollover detection: if sessionDate !== today, reset daily caches & journal
    const todayIST = formatDateKeyIST();
    const isDayChange = get().sessionDate !== todayIST;
    if (isDayChange) {
      niftyOptionFeedService.resetAnchor(true);
      niftyOptionFeedService.resetBreakout180(true);
      sensexOptionFeedService.resetAnchor(true);
      kiteDirectService.resetPrevCloseIfNewDay(true);
      // Yesterday's quotes (day high, volume) must not survive into the new session
      marketData.clearSnapshots();
      set({
        sessionDate: todayIST,
        avgLoaded: false,
        journal: [],
        carryTrades: [],
        signalsTodayCount: 0,
        netPointsCaptured: 0,
        selectedJournalDate: null,
        historicalJournal: [],
        stocks: get().stocks.map((s) => ({
          ...s,
          todayTradedShares: 0,
          volumeRatio: 0,
          hasCrossed20D: false,
          crossoverTime: undefined,
          crossoverDirection: 'BULLISH',
          circleIndicator: 'GREY',
          signalAt: undefined,
        })),
      });
      // A session left open overnight must still pick up yesterday's BTST positions
      get().loadCarryTrades();
      get().fetchAvailableJournalDates().catch(() => {});
    }

    // Daily 20D average volume & previous session close computation:
    // Runs on day change or first refresh of the day; served instantly from cache within same day.
    avgVolumeService.refreshAll(todayIST, isDayChange).then((avgMap) => {
      if (!avgMap || avgMap.size === 0) return;
      set((prev) => ({
        avgLoaded: true,
        stocks: prev.stocks.map((s) => {
          const entry = avgMap.get(s.ticker.toUpperCase());
          if (!entry) return s;
          const newAvg = entry.avg20DVolume;
          if (entry.prevClose) prevCloseBook.set(s.ticker, entry.prevClose, 'HISTORY', s.spotPrice);
          const dynamicPrev = prevCloseBook.get(s.ticker)?.value;
          const avgShares = (newAvg && newAvg > 0) ? newAvg : s.avg20DTradedShares;
          const updatedPrevClose = (dynamicPrev && dynamicPrev > 0) ? dynamicPrev : s.prevClose;
          const ratio = s.todayTradedShares > 0 ? +(s.todayTradedShares / avgShares).toFixed(3) : 0;
          const hasCrossed = s.todayTradedShares >= avgShares && s.todayTradedShares > 0;
          const pctChange = prevCloseBook.percent(s.ticker, s.spotPrice, s.percentChange);
          return {
            ...s,
            avg20DTradedShares: avgShares,
            prevClose: updatedPrevClose,
            percentChange: pctChange,
            volumeRatio: ratio,
            hasCrossed20D: hasCrossed,
          };
        }),
      }));
    }).catch(() => {
      // Silently fail — catalog static values remain as fallback
    });

    try {
      await niftyOptionFeedService.loadSavedTargetPremium();
      await niftyOptionFeedService.loadSavedBreakoutThreshold();
      await niftyOptionFeedService.loadPersistedAnchor();
      await niftyOptionFeedService.loadPersistedCandleOpens();
      await niftyOptionFeedService.loadPersistedBreakoutState();
      await sensexOptionFeedService.loadSavedTargetPremium();
      await sensexOptionFeedService.loadPersistedAnchor();
      await sensexOptionFeedService.loadPersistedCandleOpens();
      await get().fetchAvailableLockDates();
      const [
        sessionRes,
        stocksRes,
        overnightRes,
        breakoutRes,
        niftyIndexQuoteRes,
        _chainRes,
        sensexIndexQuoteRes,
        _sensexChainRes,
        bankNiftyIndexQuoteRes,
        finNiftyIndexQuoteRes,
      ] =
        await Promise.allSettled([
          apiService.fetchMarketSession(),
          apiService.fetchStockRadarList(),
          apiService.fetchNiftyOvernightState(),
          apiService.fetchNiftyBreakout180State(),
          kiteDirectService.fetchNiftyIndexQuote(),
          niftyOptionFeedService.syncLiveOptionChain(),
          kiteDirectService.fetchSensexIndexQuote(),
          sensexOptionFeedService.syncLiveOptionChain(),
          kiteDirectService.fetchBankNiftyIndexQuote(),
          kiteDirectService.fetchFinNiftyIndexQuote(),
        ]);

      const session =
        sessionRes.status === 'fulfilled'
          ? sessionRes.value
          : {
              status: 'CLOSED' as const,
              istTime: new Date().toLocaleTimeString('en-IN'),
              isTradingDay: true,
            };
      const stocks = stocksRes.status === 'fulfilled' ? stocksRes.value : get().stocks;
      const overnight = overnightRes.status === 'fulfilled' ? overnightRes.value : get().niftyOvernight;
      const breakout = breakoutRes.status === 'fulfilled' ? breakoutRes.value : get().niftyBreakout180;
      const niftyIndexQuote = niftyIndexQuoteRes.status === 'fulfilled' ? niftyIndexQuoteRes.value : null;

      const telemetry = kiteDirectService.getTelemetry();

      const resolvedSpot = niftyIndexQuote && niftyIndexQuote.ltp > 0 ? niftyIndexQuote.ltp : get().niftySpot;
      const liveOobtst = niftyOptionFeedService.evaluateOobtst(resolvedSpot, session.istTime);

      const sensexIndexQuote = sensexIndexQuoteRes.status === 'fulfilled' ? sensexIndexQuoteRes.value : null;
      const resolvedSensexSpot = sensexIndexQuote && sensexIndexQuote.ltp > 0 ? sensexIndexQuote.ltp : (get().sensexSpot || 81000);
      const liveSensexOobtst = sensexOptionFeedService.evaluateSensexOobtst(resolvedSensexSpot, session.istTime);

      const bankNiftyIndexQuote = bankNiftyIndexQuoteRes.status === 'fulfilled' ? bankNiftyIndexQuoteRes.value : null;
      const resolvedBankNiftySpot = bankNiftyIndexQuote && bankNiftyIndexQuote.ltp > 0 ? bankNiftyIndexQuote.ltp : (get().bankNiftySpot || 51200);

      const finNiftyIndexQuote = finNiftyIndexQuoteRes.status === 'fulfilled' ? finNiftyIndexQuoteRes.value : null;
      const resolvedFinNiftySpot = finNiftyIndexQuote && finNiftyIndexQuote.ltp > 0 ? finNiftyIndexQuote.ltp : (get().finNiftySpot || 23800);

      const newJournalEntries = await strategyEngine.evaluate({
        istTime: session.istTime,
        stocks,
        breakout,
        niftyOobtst: liveOobtst,
        sensexOobtst: liveSensexOobtst,
        carry: get().carryTrades,
      });

      const volumeLive = isSessionVolumeLive();

      set((prev) => {
        const existingMap = new Map(prev.stocks.map((s) => [s.ticker, s]));
        const mergedStocks = stocks.map((newStock) => {
          const existing = existingMap.get(newStock.ticker);
          if (!existing) return newStock;

          // Websocket price wins while it is fresh; the REST snapshot is older and would pull the price back
          const tickAge = Date.now() - (lastStockTickAt.get(newStock.ticker) ?? 0);
          const spotPrice = (existing.spotPrice > 0 && tickAge < STOCK_TICK_FRESH_MS)
            ? existing.spotPrice
            : (newStock.isLiveQuote && newStock.spotPrice > 0)
              ? newStock.spotPrice
              : (existing.spotPrice > 0 ? existing.spotPrice : newStock.spotPrice);

          // One owner for the previous close: the REST refresh can offer a value but never overrides a better source
          const prevClose = prevCloseBook.get(newStock.ticker)?.value ?? existing.prevClose ?? newStock.prevClose ?? 0;

          const dayOpen = (newStock.dayOpen && newStock.dayOpen > 0 && newStock.isLiveQuote)
            ? newStock.dayOpen
            : (existing.dayOpen && existing.dayOpen > 0 ? existing.dayOpen : spotPrice);

          const dayHigh = Math.max(newStock.dayHigh || 0, existing.dayHigh || 0, spotPrice);
          const dayLow = Math.min(
            newStock.dayLow > 0 ? newStock.dayLow : spotPrice,
            existing.dayLow > 0 ? existing.dayLow : spotPrice
          );

          // Traded volume: Monotonic guarantee, never overwrite live volume with 0
          const todayTradedShares = volumeLive
            ? Math.max(newStock.todayTradedShares || 0, existing.todayTradedShares || 0)
            : 0;
          const cachedAvg = avgVolumeService.getCachedAvg(newStock.ticker);
          const avgShares = (cachedAvg && cachedAvg > 0)
            ? cachedAvg
            : (newStock.avg20DTradedShares > 0 ? newStock.avg20DTradedShares : (existing.avg20DTradedShares > 0 ? existing.avg20DTradedShares : 1));
          const volumeRatio = todayTradedShares > 0 ? +(todayTradedShares / avgShares).toFixed(3) : 0;
          const hasCrossed = todayTradedShares >= avgShares && todayTradedShares > 0;

          // Issue 3 Fix: Compute genuine price percentage change strictly with safe bounds (±25% max)
          const fallbackPct = existing.percentChange !== 0 ? existing.percentChange : newStock.percentChange;
          const percentChange = prevCloseBook.percent(newStock.ticker, spotPrice, fallbackPct);

          const isBullish = percentChange >= 0 || spotPrice >= dayOpen;
          let circleIndicator: 'GREEN' | 'RED' | 'AMBER' | 'GREY' = 'GREY';
          if (hasCrossed) {
            circleIndicator = isBullish ? 'GREEN' : 'RED';
          } else if (volumeRatio >= 0.8) {
            circleIndicator = 'AMBER';
          }

          return {
            ...newStock,
            spotPrice,
            prevClose,
            dayOpen,
            dayHigh,
            dayLow,
            percentChange,
            todayTradedShares,
            avg20DTradedShares: avgShares,
            volumeRatio,
            hasCrossed20D: hasCrossed,
            crossoverTime: hasCrossed ? (existing.crossoverTime || newStock.crossoverTime || new Date().toLocaleTimeString('en-IN')) : undefined,
            crossoverDirection: (isBullish ? 'BULLISH' : 'BEARISH') as 'BULLISH' | 'BEARISH',
            circleIndicator,
            signalAt: nextSignalAt(existing, circleIndicator),
          };
        });

        return {
          marketStatus: session.status,
          istTime: session.istTime,
          stocks: mergedStocks,
          niftySpot: resolvedSpot,
          bankNiftySpot: resolvedBankNiftySpot,
          finNiftySpot: resolvedFinNiftySpot,
          sensexSpot: resolvedSensexSpot,
          niftyOvernight: overnight,
          oobtstState: liveOobtst,
          sensexOobtstState: liveSensexOobtst,
          niftyBreakout180: breakout,
          oobtstTargetPremium: niftyOptionFeedService.getTargetPremium(),
          breakoutThreshold: niftyOptionFeedService.getBreakoutThreshold(),
          sensexOobtstTargetPremium: sensexOptionFeedService.getTargetPremium(),
          signalsTodayCount: prev.journal.length + newJournalEntries.length,
          feedStatus: telemetry.status,
          lastTickTime: telemetry.lastTickTime || session.istTime,
          journal: newJournalEntries.length > 0 ? [...newJournalEntries, ...prev.journal] : prev.journal,
          isRefreshing: false,
        };
      });
    } catch {
      set({ isRefreshing: false });
    }
  },

  selectStock: (ticker: string) => {
    const stock = get().stocks.find((s) => s.ticker === ticker);
    if (!stock) return;
    const tactical = apiService.calculateTacticalStrike(stock);
    set({ selectedStock: stock, tacticalStrike: tactical });
  },

  clearSelectedStock: () => {
    set({ selectedStock: null, tacticalStrike: null });
  },

  setIstTime: (timeStr: string) => {
    if (get().istTime === timeStr) return;
    set({ istTime: timeStr });
  },

  // Time-based triggers (09:20 lock, 09:25 lock, 09:45 exit, 15:30 BTST) must not wait for a tick or the 10 s poll.
  runClockEvaluation: () => {
    const s = get();
    const sec = parseClockSeconds(s.istTime);
    // 09:19:58 to 09:21:10 IST: the strike lock evaluates every second
    const inLockWindow = sec !== null && sec >= LOCK_WINDOW_START_SEC && sec <= LOCK_WINDOW_END_SEC;

    // The chains are refreshed from here too, so the background loop keeps quotes fresh when the 10 s UI poll is throttled.
    // From 09:19:00 every 2 s, so the 09:20 lock never starts from a quote that aged in the background.
    const syncEvery = chainSyncIntervalMs(sec);
    if (syncEvery !== null && Date.now() - lastLockSyncAt >= syncEvery) {
      lastLockSyncAt = Date.now();
      Promise.allSettled([
        niftyOptionFeedService.syncLiveOptionChain(),
        sensexOptionFeedService.syncLiveOptionChain(),
      ]).then(() => {
        // Outside the lock window nothing else re-evaluates between polls, so the screen would keep an old freshness badge.
        const now = get();
        if (!now.latchServiceInitialized || inLockWindow) return;
        const refreshed: Partial<RadarStoreState> = {};
        if (now.niftySpot > 0) refreshed.oobtstState = niftyOptionFeedService.evaluateOobtst(now.niftySpot, now.istTime);
        if (now.sensexSpot > 0) {
          refreshed.sensexOobtstState = sensexOptionFeedService.evaluateSensexOobtst(now.sensexSpot, now.istTime);
        }
        if (Object.keys(refreshed).length > 0) set(refreshed);
      });
    }

    // An open breakout trade is re-checked every second so its exit never waits for a tick or the poll
    const breakoutOpen = s.niftyBreakout180?.status === 'IN_TRADE';
    if (!s.latchServiceInitialized || !(inLockWindow || breakoutOpen || isNearTrigger(s.istTime))) return;

    const ist = s.istTime;
    const updates: Partial<RadarStoreState> = {};
    if (s.niftySpot > 0) {
      updates.niftyBreakout180 = niftyOptionFeedService.evaluateBreakout180(s.niftySpot, ist);
      updates.oobtstState = niftyOptionFeedService.evaluateOobtst(s.niftySpot, ist);
    }
    if (s.sensexSpot > 0) {
      updates.sensexOobtstState = sensexOptionFeedService.evaluateSensexOobtst(s.sensexSpot, ist);
    }
    if (Object.keys(updates).length === 0) return;
    set(updates);

    const state = get();
    strategyEngine
      .evaluate(
        {
          istTime: ist,
          carry: state.carryTrades,
          breakout: state.niftyBreakout180,
          niftyOobtst: state.oobtstState,
          sensexOobtst: state.sensexOobtstState,
        },
        [STRATEGY_IDS.BREAKOUT_180, STRATEGY_IDS.OOBTST_NIFTY, STRATEGY_IDS.OOBTST_SENSEX, STRATEGY_IDS.BTST_CARRY]
      )
      .then((entries) => {
        if (entries.length > 0) set((prev) => withNewEntries(prev, entries));
      })
      .catch(() => {});
  },

  runGapFEvaluation: () => {
    const s = get();
    if (!s.latchServiceInitialized || s.niftySpot <= 0 || gapFBusy) return;
    const sec = parseClockSeconds(s.istTime);
    // The exit time is included, so the 15:15 square-off is detected on the first second after it
    if (sec === null || sec < GAP_F_SESSION_OPEN_SEC || sec > GAP_F_EXIT_SEC + 60) return;

    gapFBusy = true;
    gapFFeedService
      .evaluate(s.istTime, s.niftySpot)
      .then(async (gapF) => {
        if (!gapF) return;
        const changed = JSON.stringify(gapF) !== JSON.stringify(get().gapFState);
        if (changed) set({ gapFState: gapF });
        if (!gapF.trade) return;
        const entries = await strategyEngine.evaluate({ istTime: s.istTime, gapF }, [STRATEGY_IDS.GAP_F]);
        if (entries.length > 0) set((prev) => withNewEntries(prev, entries));
      })
      .catch(() => {})
      .then(() => {
        gapFBusy = false;
      });
  },

  setOobtstTargetPremium: async (target: number) => {
    const ok = await niftyOptionFeedService.setTargetPremium(target);
    if (ok) {
      const spot = get().niftySpot || 24850;
      const ist = get().istTime !== '--:--:--' ? get().istTime : undefined;
      const updated = niftyOptionFeedService.evaluateOobtst(spot, ist);
      set({ oobtstTargetPremium: target, oobtstState: updated });
    }
    return ok;
  },

  setBreakoutThreshold: async (threshold: number) => {
    const ok = await niftyOptionFeedService.setBreakoutThreshold(threshold);
    if (ok) {
      const spot = get().niftySpot || 24850;
      const ist = get().istTime !== '--:--:--' ? get().istTime : undefined;
      const updated = niftyOptionFeedService.evaluateBreakout180(spot, ist);
      set({ breakoutThreshold: threshold, niftyBreakout180: updated });
    }
    return ok;
  },

  setSensexOobtstTargetPremium: async (target: number) => {
    const ok = await sensexOptionFeedService.setTargetPremium(target);
    if (ok) {
      const spot = get().sensexSpot || 81000;
      const ist = get().istTime !== '--:--:--' ? get().istTime : undefined;
      const updated = sensexOptionFeedService.evaluateSensexOobtst(spot, ist);
      set({ sensexOobtstTargetPremium: target, sensexOobtstState: updated });
    }
    return ok;
  },

  retryStrategyLock: async (which, relock = false) => {
    const ist = get().istTime !== '--:--:--' ? get().istTime : undefined;
    let result: ManualLockResult;
    let strategyId: string;

    if (which === 'SENSEX') {
      result = relock
        ? await sensexOptionFeedService.relock(get().sensexSpot, ist)
        : await sensexOptionFeedService.retryLock(get().sensexSpot, ist);
      const spot = get().sensexSpot || sensexOptionFeedService.getLastLiveSpot() || 81000;
      set({ sensexOobtstState: sensexOptionFeedService.evaluateSensexOobtst(spot, ist) });
      strategyId = STRATEGY_IDS.OOBTST_SENSEX;
    } else {
      if (which === 'NIFTY') {
        result = relock
          ? await niftyOptionFeedService.relock(get().niftySpot, ist)
          : await niftyOptionFeedService.retryLock(get().niftySpot, ist);
      } else {
        result = relock
          ? await niftyOptionFeedService.relockBreakout(get().niftySpot, ist)
          : await niftyOptionFeedService.retryBreakoutLock(get().niftySpot, ist);
      }
      const spot = get().niftySpot || niftyOptionFeedService.getLastLiveSpot() || 24850;
      if (which === 'NIFTY') set({ oobtstState: niftyOptionFeedService.evaluateOobtst(spot, ist) });
      else set({ niftyBreakout180: niftyOptionFeedService.evaluateBreakout180(spot, ist) });
      strategyId = which === 'NIFTY' ? STRATEGY_IDS.OOBTST_NIFTY : STRATEGY_IDS.BREAKOUT_180;
    }

    if (result.ok && get().latchServiceInitialized) {
      const state = get();
      strategyEngine
        .evaluate(
          {
            istTime: state.istTime,
            carry: state.carryTrades,
            breakout: state.niftyBreakout180,
            niftyOobtst: state.oobtstState,
            sensexOobtst: state.sensexOobtstState,
          },
          [strategyId]
        )
        .then((entries) => {
          if (entries.length > 0) set((prev) => withNewEntries(prev, entries));
        })
        .catch(() => {});
    }
    return result;
  },

  fetchAvailableLockDates: async () => {
    const dates = await dailyStrategyLockService.getAvailableLockDates();
    set({ availableLockDates: dates });
    return dates;
  },

  selectLockDate: async (date: string | null) => {
    if (!date) {
      set({ selectedLockDate: null, historicalLocks: [] });
      return;
    }
    const locks = await dailyStrategyLockService.getLocksForDate(date);
    set({ selectedLockDate: date, historicalLocks: locks });
  },

  fetchAvailableJournalDates: async () => {
    const today = formatDateKeyIST();
    const dates = (await journalRepository.getAvailableDates()).filter((d) => d !== today);
    set({ availableJournalDates: dates });
    return dates;
  },

  selectJournalDate: async (date: string | null) => {
    if (!date || date === formatDateKeyIST()) {
      set({ selectedJournalDate: null, historicalJournal: [] });
      return;
    }
    const items = await journalRepository.loadForDate(date);
    set({ selectedJournalDate: date, historicalJournal: items });
  },

  initStreamer: () => {
    if (get().isStreamerInitialized) return;
    set({ isStreamerInitialized: true });

    // 1. Stock and FINNIFTY tokens exist only in the instruments list (the other indexes have documented fallbacks),
    //    so the list is loaded before anything is subscribed. A failed download is retried in the background.
    marketData.start();
    let socketStarted = false;
    const subscribeUniverse = async (attempt: number): Promise<void> => {
      const loaded = await kiteInstruments.ensureLoaded().catch(() => false);
      // 2. The four indexes (NIFTY 50, NIFTY BANK, NIFTY FIN SERVICE, SENSEX) and the radar stocks, ref-counted under owner 'radar'
      const subscriptions: KiteSubscription[] = [...indexSubscriptions(), ...stockSubscriptions()];
      if (subscriptions.length > 0) marketData.watch('radar', subscriptions);
      if (!socketStarted) {
        socketStarted = true;
        kiteFeedSocket.start().catch(() => {});
      }
      if (!loaded && attempt < STREAMER_LOAD_RETRIES) {
        const timer = setTimeout(() => void subscribeUniverse(attempt + 1), STREAMER_LOAD_RETRY_MS);
        (timer as any)?.unref?.();
      }
    };
    subscribeUniverse(0)
      // One-minute candles of the indexes and nearby options, recorded from the same feed
      .then(() => candleRecorder.start())
      .catch(() => {});

    // 3. Micro-batch listener below; the feed batches ticks every 250 ms    // Register the high-frequency micro-batch listener (composite segment:securityId keys only)
    marketData.onBatch((tickBatch) => {
      let hasChanged = false;
      let spotChanged = false;
      let newNiftySpot = get().niftySpot;

      // Check if NIFTY spot tick arrived (segment 0: IDX_I)
      const indexTick = tickBatch[`0:${indexSecurityId('NIFTY')}`];
      if (indexTick && 'ltp' in indexTick && indexTick.ltp > 0 && indexTick.ltp !== newNiftySpot) {
        newNiftySpot = indexTick.ltp;
        spotChanged = true;
        hasChanged = true;
      }

      // Check if BANK NIFTY spot tick arrived (segment 0: IDX_I)
      let bankNiftySpotChanged = false;
      let newBankNiftySpot = get().bankNiftySpot;
      const bankNiftyTick = tickBatch[`0:${indexSecurityId('BANKNIFTY')}`];
      if (bankNiftyTick && 'ltp' in bankNiftyTick && bankNiftyTick.ltp > 0 && bankNiftyTick.ltp !== newBankNiftySpot) {
        newBankNiftySpot = bankNiftyTick.ltp;
        bankNiftySpotChanged = true;
        hasChanged = true;
      }

      // Check if FIN NIFTY spot tick arrived (segment 0: IDX_I)
      let finNiftySpotChanged = false;
      let newFinNiftySpot = get().finNiftySpot;
      const finNiftyTick = tickBatch[`0:${indexSecurityId('FINNIFTY')}`];
      if (finNiftyTick && 'ltp' in finNiftyTick && finNiftyTick.ltp > 0 && finNiftyTick.ltp !== newFinNiftySpot) {
        newFinNiftySpot = finNiftyTick.ltp;
        finNiftySpotChanged = true;
        hasChanged = true;
      }

      // Check if SENSEX spot tick arrived (segment 0: IDX_I)
      let sensexSpotChanged = false;
      let newSensexSpot = get().sensexSpot;
      const sensexTick = tickBatch[`0:${indexSecurityId('SENSEX')}`];
      if (sensexTick && 'ltp' in sensexTick && sensexTick.ltp > 0 && sensexTick.ltp !== newSensexSpot) {
        newSensexSpot = sensexTick.ltp;
        sensexSpotChanged = true;
        hasChanged = true;
      }

      let derivativeTickArrived = false;
      let sensexDerivativeTickArrived = false;
      // Check if derivative ticks arrived (NSE_FNO = 2, BSE_FNO = 8)
      for (const tick of Object.values(tickBatch)) {
        if (tick.ltp > 0 && tick.exchangeSegment === 2) {
          niftyOptionFeedService.updateOptionPriceFromTick(String(tick.securityId), tick.ltp, tick.bids?.[0]?.price, tick.offers?.[0]?.price);
          hasChanged = true;
          derivativeTickArrived = true;
        } else if (tick.ltp > 0 && tick.exchangeSegment === 8) {
          sensexOptionFeedService.updateOptionPriceFromTick(String(tick.securityId), tick.ltp, tick.bids?.[0]?.price, tick.offers?.[0]?.price);
          hasChanged = true;
          sensexDerivativeTickArrived = true;
        }
      }

      const currentStocks = get().stocks;
      let updatedStocks = currentStocks;
      const batchVolumeLive = isSessionVolumeLive();

      // Map ticks across constituent stocks if any are loaded
      if (currentStocks.length > 0) {
        let stockTickFound = false;
        const nextStocks = currentStocks.map((stock) => {
          const secId = stockSecurityId(stock.ticker);
          if (!secId) return stock;
          // Cash equity only (segment 1 NSE_EQ / 4 BSE_EQ); the composite key keeps index ticks out.
          const tick = tickBatch[`1:${secId}`] || tickBatch[`4:${secId}`];
          if (!tick) return stock;

          let stockUpdated = false;

          // 1. Capture live LTP & official PrevClose with sanity deviation check
          let spotPrice = stock.spotPrice;
          if (tick.ltp > 0) {
            const stockPrev = stock.prevClose ?? 0;
            const baseline: number = stock.spotPrice > 0 ? stock.spotPrice : (stockPrev > 0 ? stockPrev : tick.ltp);
            const deviationPct = Math.abs((tick.ltp - baseline) / baseline * 100);
            if (baseline <= 0 || deviationPct <= 50) {
              spotPrice = tick.ltp;
              lastStockTickAt.set(stock.ticker, Date.now());
              if (spotPrice !== stock.spotPrice) stockUpdated = true;
            }
          }

          // Previous close: the close field of a Kite quote packet is the previous session's close
          if (tick.dayClose !== undefined && tick.dayClose > 0) {
            if (prevCloseBook.set(stock.ticker, tick.dayClose, 'EXCHANGE', spotPrice)) stockUpdated = true;
          }

          // 2. Capture day open, high, low from Quote
          const dayOpen = (tick.dayOpen !== undefined && tick.dayOpen > 0) ? tick.dayOpen : stock.dayOpen;
          if (tick.dayOpen !== undefined && tick.dayOpen > 0 && dayOpen !== stock.dayOpen) stockUpdated = true;

          const tickHigh = (tick.dayHigh !== undefined && tick.dayHigh > 0) ? tick.dayHigh : 0;
          const tickLow = (tick.dayLow !== undefined && tick.dayLow > 0) ? tick.dayLow : 0;
          const dayHigh = Math.max(stock.dayHigh || 0, tickHigh, spotPrice);
          const dayLow = Math.min(
            stock.dayLow > 0 ? stock.dayLow : spotPrice,
            tickLow > 0 ? tickLow : spotPrice,
            spotPrice
          );

          // 4. Capture cumulative day volume (never reset to 0)
          const todayTradedShares = (batchVolumeLive && tick.volume !== undefined && tick.volume > 0) ? tick.volume : stock.todayTradedShares;
          if (batchVolumeLive && tick.volume !== undefined && tick.volume > 0 && todayTradedShares !== stock.todayTradedShares) stockUpdated = true;

          if (!stockUpdated) return stock;

          stockTickFound = true;
          hasChanged = true;

          const cachedAvg = avgVolumeService.getCachedAvg(stock.ticker);
          const avgShares = (cachedAvg && cachedAvg > 0) ? cachedAvg : (stock.avg20DTradedShares || 1);
          const ratio = todayTradedShares > 0 ? +(todayTradedShares / avgShares).toFixed(3) : 0;
          const hasCrossed = todayTradedShares >= avgShares && todayTradedShares > 0;

          const baselineClose = prevCloseBook.get(stock.ticker)?.value ?? 0;
          const pctChange = baselineClose > 0
            ? prevCloseBook.percent(stock.ticker, spotPrice, stock.percentChange)
            : stock.percentChange;

          const isBullish = pctChange >= 0 || spotPrice >= dayOpen;
          let circleIndicator: 'GREEN' | 'RED' | 'AMBER' | 'GREY' = 'GREY';
          if (hasCrossed) {
            circleIndicator = isBullish ? 'GREEN' : 'RED';
          } else if (ratio >= 0.8) {
            circleIndicator = 'AMBER';
          }

          return {
            ...stock,
            spotPrice,
            prevClose: baselineClose,
            dayOpen,
            dayHigh,
            dayLow,
            percentChange: pctChange,
            todayTradedShares,
            avg20DTradedShares: avgShares,
            volumeRatio: ratio,
            hasCrossed20D: hasCrossed,
            crossoverTime: hasCrossed ? (stock.crossoverTime || new Date().toLocaleTimeString('en-IN')) : stock.crossoverTime,
            crossoverDirection: (isBullish ? 'BULLISH' : 'BEARISH') as 'BULLISH' | 'BEARISH',
            circleIndicator,
            signalAt: nextSignalAt(stock, circleIndicator),
          };
        });

        if (stockTickFound) {
          updatedStocks = nextStocks;
        }
      }

      if (hasChanged) {
        const nowTime = new Date().toLocaleTimeString('en-IN');
        const stateUpdates: Partial<RadarStoreState> = {
          feedStatus: 'ONLINE',
          lastTickTime: nowTime,
        };

        if (updatedStocks !== currentStocks) {
          stateUpdates.stocks = updatedStocks;
        }

        if (spotChanged || derivativeTickArrived) {
          if (spotChanged) {
            stateUpdates.niftySpot = newNiftySpot;
          }
          const spot = spotChanged ? newNiftySpot : get().niftySpot;
          // Stop-loss, target and exit are checked on option ticks too, not only when the index moves
          if (spot > 0) {
            stateUpdates.niftyBreakout180 = niftyOptionFeedService.evaluateBreakout180(spot, get().istTime || nowTime);
          }
          stateUpdates.oobtstState = niftyOptionFeedService.evaluateOobtst(spot, get().istTime || nowTime);
        }

        if (bankNiftySpotChanged) {
          stateUpdates.bankNiftySpot = newBankNiftySpot;
        }

        if (finNiftySpotChanged) {
          stateUpdates.finNiftySpot = newFinNiftySpot;
        }

        if (sensexSpotChanged || sensexDerivativeTickArrived) {
          if (sensexSpotChanged) {
            stateUpdates.sensexSpot = newSensexSpot;
          }
          const spot = sensexSpotChanged ? newSensexSpot : get().sensexSpot;
          stateUpdates.sensexOobtstState = sensexOptionFeedService.evaluateSensexOobtst(spot, get().istTime || nowTime);
        }

        set(stateUpdates);

        // Option strategies react to ticks. The 20D crossover joins once real 20D averages are loaded;
        // before that, tick-derived crossings would be measured against placeholder averages.
        const optionsChanged = spotChanged || derivativeTickArrived || sensexSpotChanged || sensexDerivativeTickArrived;
        const crossoverReady = updatedStocks !== currentStocks && get().avgLoaded;
        if ((optionsChanged || crossoverReady) && get().latchServiceInitialized) {
          const state = get();
          const only: string[] = [];
          if (optionsChanged) {
            only.push(STRATEGY_IDS.BREAKOUT_180, STRATEGY_IDS.OOBTST_NIFTY, STRATEGY_IDS.OOBTST_SENSEX);
            if (state.carryTrades.length > 0) only.push(STRATEGY_IDS.BTST_CARRY);
          }
          if (crossoverReady) only.push(STRATEGY_IDS.VOLUME_CROSSOVER);
          strategyEngine
            .evaluate(
              {
                istTime: state.istTime !== '--:--:--' ? state.istTime : nowTime,
                stocks: crossoverReady ? state.stocks : undefined,
                carry: state.carryTrades,
                breakout: state.niftyBreakout180,
                niftyOobtst: state.oobtstState,
                sensexOobtst: state.sensexOobtstState,
              },
              only
            )
            .then((entries) => {
              if (entries.length > 0) set((prev) => withNewEntries(prev, entries));
            })
            .catch(() => {});
        }
      }
    });

    // 4. Register Telemetry Listener
    kiteFeedSocket.addTelemetryListener((telem) => {
      if ((telem.lastError ?? null) !== get().feedError) {
        set({ feedError: telem.lastError ?? null });
      }
      if (telem.status === 'STREAMING') {
        set({
          feedStatus: 'ONLINE',
          lastTickTime: telem.lastTickTime || get().lastTickTime,
        });
      } else if (telem.status === 'CONNECTING') {
        set({ feedStatus: 'CONNECTING' });
      } else if (telem.status === 'DISCONNECTED') {
        set({ feedStatus: 'DISCONNECTED' });
      } else if (telem.status === 'TOKEN_EXPIRED') {
        set({ feedStatus: 'OFFLINE' });
      } else if (telem.status === 'ERROR') {
        set({ feedStatus: 'ERROR' });
      }
    });
  },
}));

// Closed trades (SL, target, time exit) update the live journal rows and the net points total.
strategyEngine.onClosed((closed) => {
  useRadarStore.setState((prev) => {
    const journal = applyClosedTrades(prev.journal, closed);
    const closedIds = new Set(closed.map((c) => c.journalId).filter(Boolean));
    const carryTrades = closedIds.size > 0 ? prev.carryTrades.filter((t) => !closedIds.has(t.journalId)) : prev.carryTrades;
    if (carryTrades !== prev.carryTrades) btstCarryService.watch(carryTrades);
    return { journal, carryTrades, netPointsCaptured: sumPoints(journal) };
  });
});
