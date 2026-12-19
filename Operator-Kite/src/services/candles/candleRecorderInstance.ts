import AsyncStorage from '@react-native-async-storage/async-storage';
import { CandleRecorder } from './CandleRecorder';
import { candleRepository } from './CandleRepository';
import { marketData } from '../marketdata/MarketDataService';
import { kiteDirectService } from '../kiteDirectService';
import { niftyOptionFeedService } from '../niftyOptionFeedService';
import { sensexOptionFeedService } from '../sensexOptionFeedService';
import { indexSecurityId } from '../../constants/kiteUniverse';

/** The app's recorder, wired to the live feed, Zerodha and the on-device database. */
export const candleRecorder = new CandleRecorder({
  repo: candleRepository,
  market: marketData,
  fetchExpiryList: (underlying) => kiteDirectService.fetchExpiryList(underlying),
  // Contracts only: the recorder subscribes the ones it needs itself, so the chain is not streamed here
  fetchChain: (expiry, underlying) => kiteDirectService.fetchChainContracts(expiry, underlying),
  fetchCandles: (secId, segment, instrument, fromDate, toDate, withOi) =>
    kiteDirectService.fetchHistoricalIntraday(secId, fromDate, toDate, segment, instrument, '1', withOi),
  indexSecurityId,
  getLockedContracts: () => [
    ...niftyOptionFeedService
      .getLockedContracts()
      .map((c) => ({ ...c, underlying: 'NIFTY', segment: 'NSE_FNO' as const })),
    ...sensexOptionFeedService
      .getLockedContracts()
      .map((c) => ({ ...c, underlying: 'SENSEX', segment: 'BSE_FNO' as const })),
  ],
  storage: AsyncStorage,
  now: () => Date.now(),
  sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
});
