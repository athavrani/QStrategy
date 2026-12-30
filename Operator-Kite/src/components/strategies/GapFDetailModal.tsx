// =====================================================================
// GAP-F (Gap + First 5-Min Candle) 5-Step Detail Modal
// Full-screen drilldown matching the OOBTST / Breakout layout & theme
// Step 1: Gap check at 09:15 (>= 0.3% vs previous close)
// Step 2: First 5-min candle lines (09:15-09:20)
// Step 3: Breakout watch (5-min CLOSE outside the line, gap direction only)
// Step 4: Entry (ATM option) and the stop at the breakout candle
// Step 5: Exit management (half at +40, stop to cost, rest out by 15:15)
// =====================================================================

import React from 'react';
import { View, Text, Modal, ScrollView, TouchableOpacity, SafeAreaView, StatusBar } from 'react-native';
import * as Haptics from 'expo-haptics';
import { useTheme, createThemedStyles } from '../../theme';
import {
  GAP_F_BOOK_POINTS,
  GAP_F_MIN_GAP_PCT,
  clockOfSec,
  gapFPnlPoints,
  isGapFTerminal,
  type GapFLiveState,
} from '../../strategies/GapFStrategy';

interface GapFDetailModalProps {
  visible: boolean;
  onClose: () => void;
  istTime: string;
  state: GapFLiveState | null;
  niftySpot?: number;
}

type StepState = 'DONE' | 'ACTIVE' | 'PENDING' | 'SKIPPED';

const f2 = (n: number | null | undefined): string => (n == null ? '--' : n.toFixed(2));
const rupee = (n: number | null | undefined): string => (n == null ? '--' : `₹${n.toFixed(2)}`);
const signed = (n: number | null | undefined): string => (n == null ? '--' : `${n >= 0 ? '+' : ''}${n.toFixed(2)}`);

/** Which of the five steps the day is on and how each one stands. */
export function gapFSteps(g: GapFLiveState | null): { current: number; steps: StepState[] } {
  const status = g?.status ?? 'WAITING';
  const hasGap = g?.gapPct != null;
  const noTrade = status === 'NO_GAP';
  const hasLines = g?.highLine !== undefined;
  const entered = g?.side !== undefined;
  const live = status === 'IN_TRADE' || status === 'HALF_BOOKED';
  const over = isGapFTerminal(status);

  const steps: StepState[] = [
    hasGap || noTrade ? 'DONE' : 'ACTIVE',
    noTrade ? 'SKIPPED' : hasLines ? 'DONE' : hasGap ? 'ACTIVE' : 'PENDING',
    noTrade ? 'SKIPPED' : entered ? 'DONE' : hasLines ? (status === 'NO_BREAKOUT' ? 'SKIPPED' : 'ACTIVE') : 'PENDING',
    noTrade || status === 'NO_BREAKOUT' ? 'SKIPPED' : entered ? (g?.missed ? 'SKIPPED' : over || status === 'HALF_BOOKED' ? 'DONE' : 'ACTIVE') : 'PENDING',
    noTrade || status === 'NO_BREAKOUT' || g?.missed ? 'SKIPPED' : over ? 'DONE' : live ? 'ACTIVE' : 'PENDING',
  ];
  const active = steps.findIndex((s) => s === 'ACTIVE');
  return { steps, current: active >= 0 ? active + 1 : 5 };
}

export function GapFDetailModal({ visible, onClose, istTime, state, niftySpot = 0 }: GapFDetailModalProps) {
  const { colors, isDark } = useTheme();
  const styles = useThemedStyles();
  const g = state;
  const { steps, current } = gapFSteps(g);

  const up = g?.direction === 'UP';
  const status = g?.status ?? 'WAITING';
  const trade = g?.trade;
  const triggerLine = up ? g?.highLine : g?.lowLine;
  const toTrigger = triggerLine !== undefined && niftySpot > 0 ? (up ? triggerLine - niftySpot : niftySpot - triggerLine) : undefined;
  const halfBooked = g?.halfBookedAtSec !== undefined;
  const pnl = trade ? gapFPnlPoints(trade, halfBooked) : undefined;

  const stepCard = (n: number) => [styles.stepCard, steps[n - 1] === 'ACTIVE' && styles.stepCardActive, steps[n - 1] === 'SKIPPED' && styles.stepCardSkipped];
  const badge = (n: number) => ({ DONE: '✅ DONE', ACTIVE: '🕒 LIVE', PENDING: '⏳ PENDING', SKIPPED: '⛔ SKIPPED' })[steps[n - 1]];

  const row = (label: string, value: string, color?: string) => (
    <View style={styles.row} key={label}>
      <Text style={styles.rowLabel}>{label}</Text>
      <Text style={[styles.rowValue, color ? { color } : null]}>{value}</Text>
    </View>
  );

  const header = (n: number, title: string, sub: string) => (
    <View style={styles.stepHeader}>
      <View style={styles.stepNumberBadge}>
        <Text style={styles.stepNumberText}>STEP {n}</Text>
      </View>
      <View style={{ flex: 1, marginLeft: 8 }}>
        <Text style={styles.stepTitle}>{title}</Text>
        <Text style={styles.stepSub}>{sub}</Text>
      </View>
      <View style={styles.stepLockBadge}>
        <Text style={styles.stepLockText}>{badge(n)}</Text>
      </View>
    </View>
  );

  return (
    <Modal visible={visible} animationType="slide" transparent={false} onRequestClose={onClose}>
      <SafeAreaView style={styles.safeArea} testID="gapf-detail">
        <StatusBar barStyle={isDark ? 'light-content' : 'dark-content'} backgroundColor={colors.obsidian} />

        <View style={styles.headerBar}>
          <TouchableOpacity
            style={styles.backBtn}
            onPress={() => {
              Haptics.selectionAsync();
              onClose();
            }}
          >
            <Text style={styles.backBtnText}>✕ Close</Text>
          </TouchableOpacity>
          <View style={{ alignItems: 'center' }}>
            <Text style={styles.headerTitle}>⚡ GAP-F</Text>
            <Text style={styles.headerSubtitle}>Gap + First 5-Min Candle • 5 Steps</Text>
          </View>
          <View style={[styles.stagePill, { backgroundColor: colors.cyanGlow }]}>
            <Text style={[styles.stagePillText, { color: colors.cyan }]}>STEP {current}/5</Text>
          </View>
        </View>

        <ScrollView style={styles.body} showsVerticalScrollIndicator={false}>
          <View style={styles.metaBanner}>
            <View>
              <Text style={styles.metaLabel}>STATUS</Text>
              <Text style={styles.metaValue}>{status.replace('_', ' ')}</Text>
            </View>
            <View style={{ alignItems: 'flex-end' }}>
              <Text style={styles.metaLabel}>NIFTY • {istTime}</Text>
              <Text style={styles.metaValue}>{niftySpot > 0 ? f2(niftySpot) : '--'}</Text>
            </View>
          </View>

          {/* STEP 1 */}
          <View style={stepCard(1)}>
            {header(1, `Gap check at 09:15 (≥ ${GAP_F_MIN_GAP_PCT}%)`, "Today's open against yesterday's close")}
            {row('Previous close', f2(g?.prevClose))}
            {row("Today's open", f2(g?.open))}
            {row('Gap', g?.prevClose && g.open ? `${signed(g.open - g.prevClose)} pts` : '--')}
            {row(
              'Gap %',
              g?.gapPct != null ? `${signed(g.gapPct)}%` : '--',
              g?.gapPct != null ? (Math.abs(g.gapPct) >= GAP_F_MIN_GAP_PCT ? colors.bullish : colors.warning) : undefined
            )}
            <Text style={styles.verdict}>
              {status === 'NO_GAP'
                ? `⛔ Gap is under ${GAP_F_MIN_GAP_PCT}%. No trade today. No trade is also a good trade.`
                : g?.direction
                  ? `✅ Setup ON: gap ${up ? 'UP → calls only' : 'DOWN → puts only'} today.`
                  : status === 'NO_DATA'
                    ? '⚠️ The open or previous close is not available yet.'
                    : 'Waiting for the 09:15 open.'}
            </Text>
          </View>

          {/* STEP 2 */}
          <View style={stepCard(2)}>
            {header(2, 'First 5-min candle lines (09:15–09:20)', 'The "fight zone": its high and low are the two lines')}
            {g?.firstCandle ? (
              <>
                <View style={styles.linesRow}>
                  <View style={[styles.lineBox, up && styles.lineBoxActive]}>
                    <Text style={styles.rowLabel}>HIGH LINE{up ? ' (TRIGGER)' : ''}</Text>
                    <Text style={[styles.lineValue, { color: colors.bullish }]}>{f2(g.highLine)}</Text>
                  </View>
                  <View style={[styles.lineBox, g.direction === 'DOWN' && styles.lineBoxActive]}>
                    <Text style={styles.rowLabel}>LOW LINE{g.direction === 'DOWN' ? ' (TRIGGER)' : ''}</Text>
                    <Text style={[styles.lineValue, { color: colors.bearish }]}>{f2(g.lowLine)}</Text>
                  </View>
                </View>
                {row('Open / Close', `${f2(g.firstCandle.open)} / ${f2(g.firstCandle.close)}`)}
                {row('Range', `${f2(g.firstCandle.high - g.firstCandle.low)} pts`)}
              </>
            ) : (
              <Text style={styles.muted}>
                {status === 'NO_GAP'
                  ? 'Not needed today.'
                  : status === 'NO_DATA'
                    ? 'The first candle was not fully recorded (the app needs to be running from 09:15).'
                    : 'Lines are drawn when the 09:15–09:20 candle closes.'}
              </Text>
            )}
          </View>

          {/* STEP 3 */}
          <View style={stepCard(3)}>
            {header(
              3,
              up ? 'Breakout watch: close above the high line' : g?.direction === 'DOWN' ? 'Breakout watch: close below the low line' : 'Breakout watch',
              'Only a 5-min CLOSE outside the line counts; a wick does not'
            )}
            {triggerLine !== undefined && steps[2] !== 'SKIPPED' && (
              <>
                {row('Trigger', `${up ? '>' : '<'} ${f2(triggerLine)} → buy ATM ${up ? 'CE' : 'PE'}`, up ? colors.bullish : colors.bearish)}
                {!g?.side && toTrigger !== undefined && row('NIFTY to trigger', `${f2(Math.max(0, toTrigger))} pts`, colors.cyan)}
              </>
            )}
            {g?.watched && g.watched.length > 0 ? (
              g.watched.map((c) => (
                <View style={styles.candleRow} key={c.startSec}>
                  <Text style={styles.candleTime}>
                    {clockOfSec(c.startSec).slice(0, 5)}–{clockOfSec(c.startSec + 300).slice(0, 5)}
                  </Text>
                  <Text style={styles.candleClose}>close {f2(c.close)}</Text>
                  <Text style={[styles.candleVerdict, { color: c.outside ? colors.bullish : c.wickOnly ? colors.warning : colors.textMuted }]}>
                    {c.outside ? '✅ closed outside' : c.wickOnly ? '〰️ wick only' : 'inside'}
                  </Text>
                </View>
              ))
            ) : (
              <Text style={styles.muted}>{steps[2] === 'SKIPPED' ? 'Not needed today.' : 'No 5-min candle after the first one has closed yet.'}</Text>
            )}
            {status === 'NO_BREAKOUT' && <Text style={styles.verdict}>⛔ No 5-min close outside the first candle by 15:15. No trade.</Text>}
            {g?.direction && steps[2] !== 'SKIPPED' && (
              <Text style={styles.muted}>{up ? 'Gap-up day: calls only. A close below the low line is ignored.' : 'Gap-down day: puts only. A close above the high line is ignored.'}</Text>
            )}
          </View>

          {/* STEP 4 */}
          <View style={stepCard(4)}>
            {header(4, 'Entry: ATM option, stop at the breakout candle', 'ATM = strike nearest to NIFTY at the breakout close')}
            {g?.missed ? (
              <Text style={styles.verdict}>
                ⚠️ Breakout at NIFTY {f2(g.entrySpot)} ({g.entryAtSec ? clockOfSec(g.entryAtSec) : '--'}) was found more than 2 minutes after its candle closed, so no trade was taken. The price is no longer the entry.
              </Text>
            ) : g?.side && trade ? (
              <>
                {row('Contract', trade.symbol, up ? colors.bullish : colors.bearish)}
                {row('Entry premium', rupee(trade.entryPremium))}
                {row('Entry time', trade.entryTime)}
                {row('NIFTY at entry', f2(g.entrySpot))}
                {row(up ? 'Stop (breakout candle low)' : 'Stop (breakout candle high)', `NIFTY ${f2(g.slSpot)} • ${f2(g.slPoints)} pts`, colors.bearish)}
                <Text style={styles.muted}>Never widen the stop. Keep size small so one stop is a small, planned loss.</Text>
              </>
            ) : g?.side ? (
              <Text style={styles.muted}>Breakout confirmed at NIFTY {f2(g.entrySpot)}. Waiting for the option price…</Text>
            ) : (
              <Text style={styles.muted}>{steps[3] === 'SKIPPED' ? 'No entry today.' : 'Entry happens at the breakout candle close.'}</Text>
            )}
          </View>

          {/* STEP 5 */}
          <View style={stepCard(5)}>
            {header(5, `Exit: half at +${GAP_F_BOOK_POINTS}, stop to cost, rest by 15:15`, 'Whichever comes first: the stop or 15:15')}
            {g?.side && !g.missed ? (
              <>
                {row(`Half-booking level (+${GAP_F_BOOK_POINTS})`, `NIFTY ${f2(g.bookSpot)}`, colors.cyan)}
                {row('Half booked', halfBooked ? `✅ ${clockOfSec(g.halfBookedAtSec as number)}${trade?.halfBookPremium ? ` @ ${rupee(trade.halfBookPremium)}` : ''}` : 'Not yet')}
                {row('Stop now', halfBooked ? `Cost (NIFTY ${f2(g.entrySpot)})` : `NIFTY ${f2(g.slSpot)}`)}
                {isGapFTerminal(status) && (
                  <>
                    {row(
                      'Result',
                      status === 'SL_HIT' ? '🛑 Stop-loss hit' : status === 'COST_EXIT' ? '↩️ Rest stopped at cost' : '⏱️ 15:15 time exit',
                      status === 'SL_HIT' ? colors.bearish : colors.warning
                    )}
                    {row('Exit premium', rupee(trade?.exitPremium))}
                    {row('P&L (option points)', pnl === undefined ? '--' : `${signed(pnl)} pts`, pnl === undefined ? undefined : pnl >= 0 ? colors.bullish : colors.bearish)}
                  </>
                )}
              </>
            ) : (
              <Text style={styles.muted}>{steps[4] === 'SKIPPED' ? 'No position to manage today.' : 'Starts once the entry is taken.'}</Text>
            )}
          </View>

          <Text style={styles.footer}>Alerts and journal only. Orders are not placed by this strategy. For education only; F&O trading involves risk.</Text>
          <View style={{ height: 40 }} />
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}

const useThemedStyles = createThemedStyles((colors) => ({
  safeArea: { flex: 1, backgroundColor: colors.obsidian },
  headerBar: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 12,
    borderBottomWidth: 1, borderBottomColor: colors.divider, backgroundColor: colors.surface,
  },
  backBtn: { paddingVertical: 6, paddingHorizontal: 10, backgroundColor: colors.surfaceSubtle, borderRadius: 6 },
  backBtnText: { color: colors.textSecondary, fontSize: 12, fontWeight: '700' },
  headerTitle: { color: colors.textPrimary, fontSize: 15, fontWeight: '800', letterSpacing: 0.5 },
  headerSubtitle: { color: colors.textMuted, fontSize: 11, marginTop: 2 },
  stagePill: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6 },
  stagePillText: { fontSize: 11, fontWeight: '800' },
  body: { flex: 1, padding: 12 },
  metaBanner: {
    flexDirection: 'row', justifyContent: 'space-between', backgroundColor: colors.surface, borderRadius: 8, borderWidth: 1,
    borderColor: colors.cardBorder, padding: 10, marginBottom: 10,
  },
  metaLabel: { color: colors.textMuted, fontSize: 9, fontWeight: '700' },
  metaValue: { color: colors.textPrimary, fontSize: 14, fontWeight: '800', marginTop: 2 },
  stepCard: { backgroundColor: colors.card, borderRadius: 10, borderWidth: 1, borderColor: colors.cardBorder, padding: 12, marginBottom: 10 },
  stepCardActive: { borderColor: 'rgba(6, 182, 212, 0.4)' },
  stepCardSkipped: { opacity: 0.55 },
  stepHeader: { flexDirection: 'row', alignItems: 'center', marginBottom: 10 },
  stepNumberBadge: { backgroundColor: 'rgba(16, 185, 129, 0.15)', paddingHorizontal: 6, paddingVertical: 3, borderRadius: 4 },
  stepNumberText: { color: colors.bullish, fontSize: 10, fontWeight: '800' },
  stepTitle: { color: colors.textPrimary, fontSize: 13, fontWeight: '700' },
  stepSub: { color: colors.textMuted, fontSize: 10, marginTop: 1 },
  stepLockBadge: { backgroundColor: 'rgba(255, 255, 255, 0.08)', paddingHorizontal: 6, paddingVertical: 3, borderRadius: 4 },
  stepLockText: { color: colors.textSecondary, fontSize: 9, fontWeight: '700' },
  row: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 4 },
  rowLabel: { color: colors.textMuted, fontSize: 11, fontWeight: '600' },
  rowValue: { color: colors.textPrimary, fontSize: 12, fontWeight: '700', flexShrink: 1, textAlign: 'right' },
  verdict: { color: colors.textSecondary, fontSize: 11, fontWeight: '600', marginTop: 8 },
  muted: { color: colors.textMuted, fontSize: 11, marginTop: 6 },
  linesRow: { flexDirection: 'row', gap: 8, marginBottom: 8 },
  lineBox: { flex: 1, backgroundColor: colors.surface, borderRadius: 6, borderWidth: 1, borderColor: colors.cardBorder, padding: 8, alignItems: 'center' },
  lineBoxActive: { borderColor: colors.cyan },
  lineValue: { fontSize: 15, fontWeight: '800', marginTop: 2 },
  candleRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 4, borderTopWidth: 1, borderTopColor: colors.divider },
  candleTime: { color: colors.textMuted, fontSize: 11, fontWeight: '600', width: 96 },
  candleClose: { color: colors.textPrimary, fontSize: 11, fontWeight: '700' },
  candleVerdict: { fontSize: 11, fontWeight: '700', textAlign: 'right', width: 110 },
  footer: { color: colors.textMuted, fontSize: 10, textAlign: 'center', marginTop: 4 },
}));
