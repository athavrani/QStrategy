/**
 * Feeds GAP-F with market data and remembers the option contract it bought.
 *
 * The setup itself is replayed from the index's one-minute candles (see GapFStrategy); this service adds what the
 * candles cannot tell: which ATM contract was bought, at what premium, and the premium at the half-booking and exit.
 * That small record is kept per day, so an app restart in the middle of the trade carries on with the same numbers.
 */

import {
  GAP_F_CANDLE_SEC,
  GAP_F_SESSION_OPEN_SEC,
  clockOfSec,
  evaluateGapF,
  gapFAtmStrike,
  isGapFTerminal,
  type GapFBar,
  type GapFLiveState,
  type GapFSetup,
  type GapFTrade,
} from '../strategies/GapFStrategy';
import { parseClockSeconds } from '../engine/clockTriggers';
import { istDateKey, istDayStartEpoch } from './candles/candleTime';

/** A breakout found later than this after its candle closed is not alerted; the price is no longer the entry. */
export const GAP_F_ENTRY_FRESH_SEC = 120;
const BARS_REFRESH_MS = 5000;

export interface GapFContract {
  symbol: string;
  strike: number;
  securityId: string;
}

interface StoredTrade extends GapFTrade {
  missed?: false;
}
type StoredRecord = StoredTrade | { missed: true };

export interface GapFFeedDeps {
  /** One-minute NIFTY candles of today, oldest first. */
  getBars: (dayStartEpoch: number) => Promise<GapFBar[]>;
  getIndexQuote: () => { prevClose?: number; dayOpen?: number } | undefined;
  findContract: (side: 'CE' | 'PE', strike: number) => Promise<GapFContract | null>;
  getLtp: (securityId: string) => number | undefined;
  storage: { getItem(key: string): Promise<string | null>; setItem(key: string, value: string): Promise<void> };
  now: () => number;
  notify?: (title: string, body: string) => unknown;
}

const FIRST_CANDLE_END_SEC = GAP_F_SESSION_OPEN_SEC + GAP_F_CANDLE_SEC;

export class GapFFeedService {
  private date = '';
  private bars: GapFBar[] = [];
  private barsAt = 0;
  private record: StoredRecord | null = null;
  private recordLoaded = false;
  private last: GapFLiveState | null = null;
  private settled = false;

  constructor(private readonly deps: GapFFeedDeps) {}

  getState(): GapFLiveState | null {
    return this.last;
  }

  /** Replays today's setup against the latest candles and price. Call about once a second while the market is open. */
  async evaluate(istTime: string, spot: number): Promise<GapFLiveState | null> {
    const nowMs = this.deps.now();
    const today = istDateKey(nowMs);
    if (today !== this.date) this.reset(today);
    if (this.settled && this.last) return this.last;

    const nowSec = parseClockSeconds(istTime);
    if (nowSec === null) return this.last;
    const dayStart = istDayStartEpoch(nowMs);

    if (nowSec >= FIRST_CANDLE_END_SEC && (this.barsAt === 0 || nowMs - this.barsAt >= BARS_REFRESH_MS)) {
      this.bars = await this.deps.getBars(dayStart).catch(() => this.bars);
      this.barsAt = nowMs;
    }

    const quote = this.deps.getIndexQuote();
    const setup = evaluateGapF({
      prevClose: quote?.prevClose ?? 0,
      dayOpen: quote?.dayOpen,
      bars: this.bars,
      spot,
      nowSec,
      dayStartEpoch: dayStart,
    });

    const record = await this.syncRecord(setup, nowSec);
    this.last = this.compose(setup, record);
    this.settled = this.isSettled(setup, record, nowSec);
    return this.last;
  }

  private reset(date: string): void {
    this.date = date;
    this.bars = [];
    this.barsAt = 0;
    this.record = null;
    this.recordLoaded = false;
    this.last = null;
    this.settled = false;
  }

  private storageKey(): string {
    return `@qstrategy_gapf_${this.date}`;
  }

  private async persist(): Promise<void> {
    if (this.record) await this.deps.storage.setItem(this.storageKey(), JSON.stringify(this.record)).catch(() => {});
  }

  /** Creates the day's trade record at the breakout and keeps its premiums up to date. */
  private async syncRecord(setup: GapFSetup, nowSec: number): Promise<StoredRecord | null> {
    if (!setup.side || setup.entryAtSec === undefined || setup.entrySpot === undefined) return this.record;

    if (!this.recordLoaded) {
      this.recordLoaded = true;
      const raw = await this.deps.storage.getItem(this.storageKey()).catch(() => null);
      try {
        this.record = raw ? (JSON.parse(raw) as StoredRecord) : null;
      } catch {
        this.record = null;
      }
    }

    if (!this.record) {
      if (nowSec - setup.entryAtSec > GAP_F_ENTRY_FRESH_SEC) {
        this.record = { missed: true };
        await this.persist();
        return this.record;
      }
      const contract = await this.deps.findContract(setup.side, gapFAtmStrike(setup.entrySpot));
      const premium = contract ? this.deps.getLtp(contract.securityId) : undefined;
      if (!contract || !(premium && premium > 0)) return null;
      this.record = {
        symbol: contract.symbol,
        strike: contract.strike,
        securityId: contract.securityId,
        segment: 'NSE_FNO',
        entryPremium: premium,
        entryTime: clockOfSec(setup.entryAtSec),
      };
      await this.persist();
    }

    const rec = this.record;
    if (rec.missed) return rec;

    const ltp = this.deps.getLtp(rec.securityId);
    if (setup.halfBookedAtSec !== undefined && rec.halfBookPremium === undefined && ltp && ltp > 0) {
      rec.halfBookPremium = ltp;
      await this.persist();
      if (setup.status === 'HALF_BOOKED') {
        try {
          this.deps.notify?.(
            `🎯 GAP-F: BOOK HALF ${rec.symbol}`,
            `NIFTY reached ${setup.bookSpot?.toFixed(2)} (+40). Book half at ~₹${ltp.toFixed(2)} and move the stop to cost (NIFTY ${setup.entrySpot.toFixed(2)}). Exit the rest by 15:15.`
          );
        } catch {
          // A failed notification must not stop the record from being kept
        }
      }
    }
    if (isGapFTerminal(setup.status) && rec.exitPremium === undefined && ltp && ltp > 0) {
      rec.exitPremium = ltp;
      await this.persist();
    }
    return rec;
  }

  private compose(setup: GapFSetup, record: StoredRecord | null): GapFLiveState {
    if (!record) return setup;
    if (record.missed) return { ...setup, missed: true };
    const { missed: _missed, ...trade } = record;
    return { ...setup, trade };
  }

  /** Nothing further can change today: no trade is possible, or the trade is over and its exit price is recorded. */
  private isSettled(setup: GapFSetup, record: StoredRecord | null, nowSec: number): boolean {
    // Before the first candle closes the gap comes from the quote's open, which may not be final yet
    if (setup.status === 'NO_GAP') return nowSec >= FIRST_CANDLE_END_SEC;
    if (setup.status === 'NO_BREAKOUT') return true;
    if (isGapFTerminal(setup.status)) return !!record && (record.missed === true || record.exitPremium !== undefined);
    return false;
  }
}
