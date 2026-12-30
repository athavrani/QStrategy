import type { StockRadarItem, NiftyBreakout180State } from '../types/mobile';
import type { OobtstLiveState } from '../strategies/types';
import type { GapFLiveState } from '../strategies/GapFStrategy';
import type { AcquireAlertLatchDetails, CrossoverTriggerState } from '../services/alertLatchService';

/** An overnight (BTST) position carried from an earlier session that still needs its morning exit. */
export interface CarryTrade {
  journalId: string;
  strategyId: string;
  symbol: string;
  tradeDate: string;
  entryPrice: number;
  slPrice: number;
  securityId: string;
  segment: 'NSE_FNO' | 'BSE_FNO';
}

/** Inputs a strategy may read. Missing inputs mean "nothing to detect" for that strategy. */
export interface EngineContext {
  istTime: string;
  stocks?: StockRadarItem[];
  breakout?: NiftyBreakout180State | null;
  niftyOobtst?: OobtstLiveState | null;
  sensexOobtst?: OobtstLiveState | null;
  gapF?: GapFLiveState | null;
  carry?: CarryTrade[];
}

/** What an order for this signal needs to know about the instrument. Absent when the strategy cannot name it. */
export interface ExecutionHint {
  securityId: string;
  exchangeSegment: 'NSE_FNO' | 'BSE_FNO';
  tradingSymbol: string;
  lotSize: number;
  /** INTRADAY squares off the same day; MARGIN carries the position overnight. */
  productType: 'INTRADAY' | 'MARGIN';
}

export interface SignalEvent {
  /** Prefix of the journal entry id; a timestamp is appended. */
  idPrefix: string;
  strategyId: string;
  strategyName: string;
  symbol: string;
  signalType: 'BUY' | 'SELL';
  entryPrice: number;
  stopLoss?: number;
  target?: number;
  timestamp: string;
  latch: {
    key: string;
    side: CrossoverTriggerState;
    details: AcquireAlertLatchDetails;
  };
  /** Instrument details for order execution; strategies that are alert-only leave this out. */
  execution?: ExecutionHint;
  /** Runs only after the latch is acquired, so expensive work is skipped for suppressed duplicates. */
  materialize: () => { notes: string; notify?: () => void };
}

export interface EngineStrategy {
  id: string;
  detect(ctx: EngineContext): SignalEvent[];
  /** Detects trades that ended (stop-loss, target, time exit). Optional for entry-only strategies. */
  detectExits?(ctx: EngineContext): ExitEvent[];
}

export type TradeOutcome = 'WIN' | 'LOSS' | 'TIME_EXIT';

export interface ClosedTrade {
  strategyId: string;
  symbol: string;
  outcome: TradeOutcome;
  exitPrice: number;
  pnlPoints: number;
  timestamp: string;
  notes: string;
  /** Set for trades carried from an earlier session; matches that session's journal row. */
  tradeDate?: string;
  journalId?: string;
}

export interface ExitEvent extends ClosedTrade {
  /** Once-per-session guard so an exit is recorded exactly once, even after a restart. */
  latch: SignalEvent['latch'];
  notify?: () => void;
}
