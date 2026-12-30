import AsyncStorage from '@react-native-async-storage/async-storage';
import { GapFFeedService } from './GapFFeedService';
import { candleRepository } from './candles/CandleRepository';
import { istDateKey } from './candles/candleTime';
import { marketData } from './marketdata/MarketDataService';
import { instrumentKey } from './marketdata/types';
import { notificationService } from './notificationService';
import { indexSecurityId } from '../constants/kiteUniverse';

/** The app's GAP-F feed, wired to the recorded NIFTY candles, the live quotes and the notification channel. */
export const gapFFeedService = new GapFFeedService({
  getBars: async (dayStartEpoch) => {
    const id = indexSecurityId('NIFTY');
    if (!id) return [];
    return candleRepository.getCandles(instrumentKey('IDX_I', id), dayStartEpoch);
  },
  getIndexQuote: () => {
    const id = indexSecurityId('NIFTY');
    const q = id ? marketData.getQuote('IDX_I', id) : undefined;
    return q ? { prevClose: q.prevClose, dayOpen: q.dayOpen } : undefined;
  },
  // The candle recorder tracks the options around the money and saves them, so the ATM contract is found there
  findContract: async (side, strike) => {
    const rows = await candleRepository.getInstruments(istDateKey(Date.now()));
    const hit = rows.find((r) => r.underlying === 'NIFTY' && r.kind === side && r.strike === strike);
    return hit ? { symbol: `NIFTY ${strike} ${side}`, strike, securityId: hit.securityId } : null;
  },
  getLtp: (securityId) => marketData.getQuote('NSE_FNO', securityId)?.ltp,
  storage: AsyncStorage,
  now: () => Date.now(),
  notify: (title, body) => notificationService.notifyGapF(title, body),
});
