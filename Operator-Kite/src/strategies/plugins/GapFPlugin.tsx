import React from 'react';
import { View, Text, TouchableOpacity } from 'react-native';
import * as Haptics from 'expo-haptics';
import { BaseStrategyPlugin, StrategyContext, StrategySignalOutput } from '../types';
import { GAP_F_BOOK_POINTS, GAP_F_MIN_GAP_PCT, type GapFLiveState } from '../GapFStrategy';
import { useTheme, createThemedStyles } from '../../theme';

const money = (n: number | undefined): string => (n === undefined ? '--' : `₹${n.toFixed(2)}`);
const pts = (n: number | undefined): string => (n === undefined ? '--' : n.toFixed(2));

/** Maps the replayed GAP-F state to what the Signals card shows. */
export function describeGapF(g: GapFLiveState | undefined, istTime: string): StrategySignalOutput {
  const base = { lastUpdated: istTime, primaryMetricLabel: 'BREAKOUT TRIGGER', primaryMetricValue: '--' };
  if (!g || g.status === 'WAITING') {
    return {
      ...base,
      status: 'PREPARING',
      statusBadgeText: 'WAITING 09:20',
      badgeTone: 'purple',
      headline: g?.gapPct != null ? `Gap ${g.gapPct.toFixed(2)}% at the open • waiting for the first 5-min candle` : 'Waiting for the 09:15 open and the first 5-min candle',
    };
  }
  if (g.status === 'NO_DATA') {
    return { ...base, status: 'IDLE', statusBadgeText: 'NO DATA', badgeTone: 'bearish', headline: 'The first 5-min candle was not fully recorded, so no lines can be drawn today.' };
  }
  if (g.status === 'NO_GAP') {
    return {
      ...base,
      status: 'COMPLETED',
      statusBadgeText: 'NO GAP • NO TRADE',
      badgeTone: 'warning',
      headline: `Gap ${g.gapPct?.toFixed(2)}% is under ${GAP_F_MIN_GAP_PCT}%. No trade today.`,
    };
  }

  const up = g.direction === 'UP';
  const gap = `${(g.gapPct ?? 0) >= 0 ? '+' : ''}${(g.gapPct ?? 0).toFixed(2)}%`;
  const lines = `High ${pts(g.highLine)} • Low ${pts(g.lowLine)}`;
  const trigger = up ? `5-min close > ${pts(g.highLine)} → buy ATM CE` : `5-min close < ${pts(g.lowLine)} → buy ATM PE`;
  const common = {
    ...base,
    primaryMetricValue: trigger,
    stopLoss: g.slSpot !== undefined ? `NIFTY ${pts(g.slSpot)} (${pts(g.slPoints)} pts)` : undefined,
    target: g.bookSpot !== undefined ? `Half at NIFTY ${pts(g.bookSpot)} (+${GAP_F_BOOK_POINTS}), rest by 15:15` : undefined,
  };
  const bought = g.trade ? `BUY ${g.trade.symbol} @ ${money(g.trade.entryPremium)} (${g.trade.entryTime})` : `Breakout at NIFTY ${pts(g.entrySpot)}`;

  switch (g.status) {
    case 'ARMED':
      return { ...common, status: 'ARMED', statusBadgeText: 'LINES SET', badgeTone: 'warning', headline: `Gap ${gap} ${up ? 'up' : 'down'} • ${lines}`, invariantNotice: 'Only a 5-min candle CLOSE outside the line counts. A wick is not enough.' };
    case 'IN_TRADE':
      return { ...common, status: 'TRIGGERED', statusBadgeText: g.missed ? 'BREAKOUT MISSED' : 'IN TRADE 🚀', badgeTone: g.missed ? 'warning' : 'cyan', headline: g.missed ? `Breakout at NIFTY ${pts(g.entrySpot)} was found too late to alert. No trade taken.` : bought };
    case 'HALF_BOOKED':
      return { ...common, status: 'ACTIVE', statusBadgeText: 'HALF BOOKED 🎯', badgeTone: 'bullish', headline: `${bought} • half booked at ${money(g.trade?.halfBookPremium)}`, stopLoss: `Cost (NIFTY ${pts(g.entrySpot)})` };
    case 'SL_HIT':
      return { ...common, status: 'SL_HIT', statusBadgeText: 'SL HIT 🛑', badgeTone: 'bearish', headline: `${bought} • stopped out${g.trade?.exitPremium ? ` at ${money(g.trade.exitPremium)}` : ''}` };
    case 'COST_EXIT':
      return { ...common, status: 'COMPLETED', statusBadgeText: 'RESTED AT COST', badgeTone: 'bullish', headline: `${bought} • rest stopped at cost${g.trade?.exitPremium ? ` (${money(g.trade.exitPremium)})` : ''}` };
    case 'TIME_EXIT':
      return { ...common, status: 'TIME_EXIT', statusBadgeText: '15:15 EXIT ⏱️', badgeTone: 'warning', headline: `${bought} • closed at 15:15${g.trade?.exitPremium ? ` (${money(g.trade.exitPremium)})` : ''}` };
    default:
      return { ...common, status: 'COMPLETED', statusBadgeText: 'NO BREAKOUT', badgeTone: 'warning', headline: `Gap ${gap} • no 5-min close outside the first candle by 15:15` };
  }
}

export const GapFPlugin: BaseStrategyPlugin = {
  id: 'GAP_F',
  name: 'GAP-F · Gap + First 5-Min Candle',
  tagline: 'NIFTY gap ≥ 0.3% • first 5-min candle breakout • ATM option buying',
  icon: '⚡',
  category: 'GAP_BREAKOUT',
  executionStyle: 'CANDLE_BREAKOUT',
  operatingWindow: { startIST: '09:15:00', endIST: '15:15:00', isOvernightAllowed: false },

  evaluate: (ctx: StrategyContext): StrategySignalOutput => describeGapF(ctx.gapFLiveState, ctx.istTime),

  renderCard: ({ state, onViewDetails }) => <GapFCard state={state} onViewDetails={onViewDetails} />,
};

function GapFCard({ state, onViewDetails }: { state: StrategySignalOutput; onViewDetails?: (id: string) => void }) {
  const { colors } = useTheme();
  const styles = useThemedStyles();
  const tone = {
    bullish: [colors.bullish, colors.bullishGlow],
    bearish: [colors.bearish, colors.bearishGlow],
    warning: [colors.warning, colors.warningGlow],
    cyan: [colors.cyan, colors.cyanGlow],
    purple: [colors.purple, colors.purpleGlow],
  }[state.badgeTone];

  return (
    <TouchableOpacity
      activeOpacity={0.92}
      style={styles.card}
      testID="gapf-card"
      onPress={() => {
        Haptics.selectionAsync();
        onViewDetails?.('GAP_F');
      }}
    >
      <View style={styles.header}>
        <View style={styles.titleRow}>
          <Text style={styles.icon}>⚡</Text>
          <View style={{ flexShrink: 1 }}>
            <Text style={styles.title}>GAP-F · Gap + First 5-Min Candle</Text>
            <Text style={styles.sub}>NIFTY ATM option • 09:15 – 15:15 IST</Text>
          </View>
        </View>
        <View style={[styles.badge, { backgroundColor: tone[1] }]}>
          <Text style={[styles.badgeText, { color: tone[0] }]}>{state.statusBadgeText}</Text>
        </View>
      </View>

      <Text style={styles.headline}>{state.headline}</Text>

      <View style={styles.box}>
        <Text style={styles.label}>{state.primaryMetricLabel}</Text>
        <Text style={styles.value}>{state.primaryMetricValue}</Text>
      </View>

      {(state.stopLoss || state.target) && (
        <View style={styles.box}>
          {state.stopLoss && <Text style={styles.rule}>SL: {state.stopLoss}</Text>}
          {state.target && <Text style={styles.rule}>{state.target}</Text>}
        </View>
      )}

      {state.invariantNotice && (
        <View style={styles.notice}>
          <Text style={styles.noticeText}>{state.invariantNotice}</Text>
        </View>
      )}

      <Text style={styles.footer}>Alerts and journal only • updated {state.lastUpdated}</Text>
      <Text style={styles.detailsLink}>View all 5 steps in detail ›</Text>
    </TouchableOpacity>
  );
}

const useThemedStyles = createThemedStyles((colors) => ({
  card: { backgroundColor: colors.card, borderRadius: 10, borderWidth: 1, borderColor: colors.cardBorder, padding: 14, marginBottom: 12 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, gap: 8 },
  titleRow: { flexDirection: 'row', alignItems: 'center', flexShrink: 1 },
  icon: { fontSize: 20, marginRight: 8 },
  title: { color: colors.textPrimary, fontSize: 15, fontWeight: '700' },
  sub: { color: colors.textMuted, fontSize: 11 },
  badge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 4 },
  badgeText: { fontSize: 11, fontWeight: '700' },
  headline: { color: colors.textSecondary, fontSize: 12, marginBottom: 10 },
  box: { backgroundColor: colors.surface, padding: 10, borderRadius: 6, borderWidth: 1, borderColor: colors.cardBorder, marginBottom: 8 },
  label: { color: colors.textMuted, fontSize: 9, fontWeight: '700', marginBottom: 2 },
  value: { color: colors.textPrimary, fontSize: 13, fontWeight: '700' },
  rule: { color: colors.textPrimary, fontSize: 12, fontWeight: '600', marginBottom: 2 },
  notice: { backgroundColor: 'rgba(245, 158, 11, 0.1)', borderWidth: 1, borderColor: 'rgba(245, 158, 11, 0.25)', borderRadius: 4, paddingVertical: 4, paddingHorizontal: 8, marginBottom: 8 },
  noticeText: { color: colors.warning, fontSize: 10, fontWeight: '600' },
  footer: { color: colors.textMuted, fontSize: 10, paddingTop: 8, borderTopWidth: 1, borderTopColor: colors.divider },
  detailsLink: { color: colors.cyan, fontSize: 12, fontWeight: '700', marginTop: 8 },
}));
