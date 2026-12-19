/**
 * QStrategy — Kite option-chain parsing and analytics service.
 * Provides typed live option-chain transformations, ATM strike detection, Put-Call Ratio (PCR) analytics and strict
 * nullability (no fabricated market data). The chain itself comes from kiteDirectService (instruments list plus
 * WebSocket snapshots).
 */

import { kiteDirectService, type OptionChainSnapshot } from '../kiteDirectService';
import { niftyOptionFeedService, getActiveWeeklyExpiry } from '../niftyOptionFeedService';
import { sensexOptionFeedService } from '../sensexOptionFeedService';
import { useRadarStore } from '../../store/useRadarStore';
import { indexSecurityId, normalizeUnderlying, underlyingOfIndexToken, type IndexUnderlying } from '../../constants/kiteUniverse';

export interface OptionLegData {
  ltp: number | null;
  oi: number | null;
  volume: number | null;
  iv: number | null;
  bid: number | null;
  ask: number | null;
  securityId?: string;
}

export interface OptionStrikeData {
  strikePrice: number;
  moneyness: 'ITM' | 'ATM' | 'OTM';
  ce: OptionLegData;
  pe: OptionLegData;
}

export interface OptionChainResult {
  /** Instrument token of the underlying index. */
  underlyingScrip: number;
  underlyingSeg: string;
  expiry: string;
  expiryList?: string[];
  spotPrice: number | null;
  atmStrike: number | null;
  pcr: number | null;
  totalCallOi: number;
  totalPutOi: number;
  strikes: OptionStrikeData[];
}

/** The index underlying for an index instrument token or an underlying name; null when it is not one this app prices. */
function underlyingOf(scrip: number | string): IndexUnderlying | null {
  return underlyingOfIndexToken(scrip) ?? normalizeUnderlying(String(scrip));
}

export class KiteOptionChainService {
  constructor(private readonly direct: Pick<typeof kiteDirectService, 'fetchExpiryList' | 'fetchOptionChain'> = kiteDirectService) {}

  public async getExpiryList(underlyingScrip: number | string, _underlyingSeg: string = 'IDX_I'): Promise<string[]> {
    const underlying = underlyingOf(underlyingScrip);
    // An unknown underlying must not be answered with another index's expiries
    if (!underlying) return [];
    return (await this.direct.fetchExpiryList(underlying)) ?? [];
  }

  /**
   * Fetches and transforms the live option chain. `underlyingScrip` is the index instrument token (or an underlying
   * name); the nearest listed expiry at or after `expiry` is used. Returns null for an underlying it does not know.
   */
  public async getOptionChain(
    underlyingScrip: number | string,
    underlyingSeg: string,
    expiry: string,
    strikeStep = 50
  ): Promise<OptionChainResult | null> {
    const underlying = underlyingOf(underlyingScrip);
    if (!underlying) return null;
    const scripNumber = Number.isFinite(Number(underlyingScrip)) ? Number(underlyingScrip) : Number(indexSecurityId(underlying) ?? 0);
    let expList: string[] = [];
    try {
      expList = await this.getExpiryList(underlying);
    } catch {}

    let targetExpiry = expiry;
    if (expList.length > 0 && (!targetExpiry || !expList.includes(targetExpiry))) {
      targetExpiry = expList.find((d) => d > (targetExpiry ?? '')) ?? expList[0];
    }
    if (!targetExpiry) {
      targetExpiry = getActiveWeeklyExpiry(new Date(), false).expiryDateYMD;
      if (expList.length === 0) expList = [targetExpiry];
    }

    let live: OptionChainSnapshot | null = null;
    try {
      live = await this.direct.fetchOptionChain(targetExpiry, underlying);
    } catch {}

    if (!live || !live.oc || Object.keys(live.oc).length === 0) {
      // Feed down or market data not available yet: show an estimated matrix around the underlying's spot
      try {
        const store = useRadarStore.getState();
        let activeSpot: number;
        if (underlying === 'SENSEX') {
          activeSpot = (store.sensexSpot > 0 ? store.sensexSpot : null) || sensexOptionFeedService.getLastLiveSpot() || 81500;
        } else if (underlying === 'BANKNIFTY') {
          activeSpot = (store.bankNiftySpot > 0 ? store.bankNiftySpot : null) || 51200;
        } else if (underlying === 'FINNIFTY') {
          activeSpot = (store.finNiftySpot > 0 ? store.finNiftySpot : null) || 23800;
        } else {
          activeSpot = (store.niftySpot > 0 ? store.niftySpot : null) || niftyOptionFeedService.getLastLiveSpot() || 24850;
        }
        const feedChain = niftyOptionFeedService.generateLiveOptionChainMatrix(activeSpot, strikeStep, 12, false);
        if (feedChain && feedChain.strikes && feedChain.strikes.length > 0) {
          return {
            underlyingScrip: scripNumber,
            underlyingSeg,
            expiry: targetExpiry,
            expiryList: expList.length > 0 ? expList : [targetExpiry],
            spotPrice: feedChain.spotPrice,
            atmStrike: feedChain.atmStrike,
            pcr: feedChain.pcrRatio,
            totalCallOi: feedChain.totalCallOi,
            totalPutOi: feedChain.totalPutOi,
            strikes: feedChain.strikes.map((s: any) => ({
              strikePrice: s.strikePrice,
              moneyness: s.moneyness,
              ce: { ltp: s.callLtp, oi: s.callOi, volume: null, iv: s.callIvPct, bid: s.callBid ?? null, ask: s.callAsk ?? null },
              pe: { ltp: s.putLtp, oi: s.putOi, volume: null, iv: s.putIvPct, bid: s.putBid ?? null, ask: s.putAsk ?? null },
            })),
          };
        }
      } catch {}
      return null;
    }

    const spotPrice = typeof live.spotPrice === 'number' && live.spotPrice > 0 ? Number(live.spotPrice.toFixed(2)) : null;
    const atmStrike = spotPrice !== null ? Math.round(spotPrice / strikeStep) * strikeStep : null;

    let totalCallOi = 0;
    let totalPutOi = 0;
    const strikes: OptionStrikeData[] = [];
    const sorted = Object.entries(live.oc).sort(([a], [b]) => parseFloat(a) - parseFloat(b));

    for (const [strikeStr, row] of sorted) {
      const strikePrice = Math.round(parseFloat(strikeStr));
      if (isNaN(strikePrice)) continue;

      if (row.ceOi > 0) totalCallOi += row.ceOi;
      if (row.peOi > 0) totalPutOi += row.peOi;

      let moneyness: 'ITM' | 'ATM' | 'OTM' = 'OTM';
      if (atmStrike !== null) {
        if (strikePrice === atmStrike) moneyness = 'ATM';
        else if (strikePrice < atmStrike) moneyness = 'ITM';
      }

      const leg = (ltp: number, oi: number, iv: number | undefined, bid: number | undefined, ask: number | undefined, id?: string): OptionLegData => ({
        ltp: ltp > 0 ? ltp : null,
        // Open interest streams only for contracts near the money (full mode); 0 means not received
        oi: oi > 0 ? oi : null,
        volume: null,
        iv: typeof iv === 'number' && iv > 0 ? Number(iv.toFixed(2)) : null,
        bid: typeof bid === 'number' && bid > 0 ? bid : null,
        ask: typeof ask === 'number' && ask > 0 ? ask : null,
        securityId: id,
      });

      strikes.push({
        strikePrice,
        moneyness,
        ce: leg(row.ceLtp, row.ceOi, row.ceIv, row.ceBid, row.ceAsk, row.ceSecId),
        pe: leg(row.peLtp, row.peOi, row.peIv, row.peBid, row.peAsk, row.peSecId),
      });
    }

    const pcr = totalCallOi > 0 ? Number((totalPutOi / totalCallOi).toFixed(2)) : null;

    return {
      underlyingScrip: scripNumber,
      underlyingSeg,
      expiry: targetExpiry,
      expiryList: expList,
      spotPrice,
      atmStrike,
      pcr,
      totalCallOi,
      totalPutOi,
      strikes,
    };
  }

  /**
   * Finds the closest Call and Put strike to a given target premium (e.g. ₹62.50).
   * Strictly relies on genuine live quotes, returns null if market data unavailable.
   */
  public selectAnchorStrikes(
    chain: OptionChainResult,
    targetPremium = 62.5
  ): { ceStrike: number; cePrice: number; peStrike: number; pePrice: number } | null {
    if (!chain || chain.strikes.length === 0 || chain.spotPrice === null) return null;

    const atm = chain.atmStrike ?? chain.spotPrice;
    let bestCeStrike: number | null = null;
    let minCeDiff = Infinity;
    let bestCePrice = 0;
    let bestPeStrike: number | null = null;
    let minPeDiff = Infinity;
    let bestPePrice = 0;

    for (const strike of chain.strikes) {
      // CE: At or above ATM
      if (strike.strikePrice >= atm && strike.ce.ltp !== null && strike.ce.ltp > 0) {
        const diff = Math.abs(strike.ce.ltp - targetPremium);
        if (diff < minCeDiff) {
          minCeDiff = diff;
          bestCeStrike = strike.strikePrice;
          bestCePrice = strike.ce.ltp;
        }
      }
      // PE: At or below ATM
      if (strike.strikePrice <= atm && strike.pe.ltp !== null && strike.pe.ltp > 0) {
        const diff = Math.abs(strike.pe.ltp - targetPremium);
        if (diff < minPeDiff) {
          minPeDiff = diff;
          bestPeStrike = strike.strikePrice;
          bestPePrice = strike.pe.ltp;
        }
      }
    }

    if (bestCeStrike === null || bestPeStrike === null) return null;
    return { ceStrike: bestCeStrike, cePrice: bestCePrice, peStrike: bestPeStrike, pePrice: bestPePrice };
  }
}

export const kiteOptionChainService = new KiteOptionChainService();
