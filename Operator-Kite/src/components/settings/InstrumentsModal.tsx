import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Modal, View, Text, TextInput, TouchableOpacity, ScrollView, ActivityIndicator } from 'react-native';
import { createThemedStyles, useTheme } from '../../theme';
import { kiteInstruments, type KiteInstrument } from '../../services/kite/KiteInstrumentService';
import { KITE_MODES, type KiteMode } from '../../services/kite/kiteConstants';
import { parseTokenInput, useKiteWatchlist } from '../../hooks/kiteWatchlist';

type ListState = 'idle' | 'loading' | 'ready' | 'failed';

const MODE_HELP: Record<KiteMode, string> = {
  ltp: 'last price only',
  quote: 'price, volume, OHLC',
  full: 'quote plus market depth and OI',
};

function ModeChips({ value, onChange, idPrefix }: { value: KiteMode; onChange: (m: KiteMode) => void; idPrefix: string }) {
  const styles = useThemedStyles();
  return (
    <View style={styles.chips}>
      {KITE_MODES.map((m) => (
        <TouchableOpacity key={m} style={[styles.chip, value === m && styles.chipActive]} onPress={() => onChange(m)} testID={`${idPrefix}-${m}`}>
          <Text style={[styles.chipText, value === m && styles.chipTextActive]}>{m.toUpperCase()}</Text>
        </TouchableOpacity>
      ))}
    </View>
  );
}

interface Props {
  visible: boolean;
  onClose: () => void;
}

/**
 * Choose the instruments to watch: type an instrument token, or search Zerodha's instruments list. Each chosen
 * instrument gets a subscription mode (ltp, quote or full) and shows its latest price. The list is saved on the phone.
 */
export function InstrumentsModal({ visible, onClose }: Props) {
  const { colors } = useTheme();
  const styles = useThemedStyles();
  const { items, ltp, add, remove, setMode } = useKiteWatchlist();

  const [tab, setTab] = useState<'TOKEN' | 'SEARCH'>('TOKEN');
  const [addMode, setAddMode] = useState<KiteMode>('quote');
  const [tokenText, setTokenText] = useState('');
  const [tokenMessage, setTokenMessage] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [listState, setListState] = useState<ListState>('idle');
  const [fullState, setFullState] = useState<ListState>('idle');
  const [, bump] = useState(0);

  const loadCore = useCallback(async () => {
    setListState('loading');
    const ok = await kiteInstruments.ensureLoaded();
    setListState(ok ? 'ready' : 'failed');
  }, []);

  useEffect(() => {
    if (visible && listState === 'idle') void loadCore();
  }, [visible, listState, loadCore]);

  const loadFull = async () => {
    setFullState('loading');
    const ok = await kiteInstruments.loadFullList();
    setFullState(ok ? 'ready' : 'failed');
    if (ok) setListState('ready');
    bump((n) => n + 1);
  };

  const parsed = useMemo(() => (tokenText.trim() === '' ? null : parseTokenInput(tokenText)), [tokenText]);
  const resolved = parsed && parsed.ok ? kiteInstruments.getByToken(parsed.token) : undefined;
  const results: KiteInstrument[] = useMemo(
    () => (listState === 'ready' ? kiteInstruments.search(query, 25) : []),
    [query, listState, fullState]
  );
  const watched = useMemo(() => new Set(items.map((i) => i.token)), [items]);

  const addByToken = async () => {
    const p = parseTokenInput(tokenText);
    if (!p.ok) {
      setTokenMessage(p.error);
      return;
    }
    const item = await add(p.token, addMode, kiteInstruments.getByToken(p.token)?.tradingSymbol);
    setTokenMessage(`Added ${item.symbol} (${addMode.toUpperCase()}).`);
    setTokenText('');
  };

  const fullLoaded = kiteInstruments.isFullListLoaded();

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={styles.screen}>
        <View style={styles.header}>
          <Text style={styles.title}>Instruments</Text>
          <TouchableOpacity onPress={onClose} testID="instruments-close" hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
            <Text style={styles.close}>Close</Text>
          </TouchableOpacity>
        </View>
        <ScrollView contentContainerStyle={{ padding: 14, paddingBottom: 40 }} keyboardShouldPersistTaps="handled">
          <Text style={styles.sectionHeader}>YOUR INSTRUMENTS ({items.length})</Text>
          {items.length === 0 ? (
            <Text style={styles.muted} testID="watch-empty">
              Nothing added yet. Add an instrument below; it is saved on this phone and re-subscribed when the app starts.
            </Text>
          ) : null}
          {items.map((i) => (
            <View key={i.token} style={styles.row} testID={`watch-${i.token}`}>
              <View style={styles.rowTop}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.symbol}>{i.symbol}</Text>
                  <Text style={styles.meta}>token {i.token} · {i.mode.toUpperCase()}</Text>
                </View>
                <Text style={styles.ltp} testID={`watch-ltp-${i.token}`}>
                  {ltp[i.token] !== undefined ? ltp[i.token].toFixed(2) : '--'}
                </Text>
              </View>
              <View style={styles.rowTop}>
                <ModeChips value={i.mode} onChange={(m) => void setMode(i.token, m)} idPrefix={`mode-${i.token}`} />
                <TouchableOpacity onPress={() => void remove(i.token)} testID={`remove-${i.token}`}>
                  <Text style={[styles.link, { color: colors.bearish }]}>Remove</Text>
                </TouchableOpacity>
              </View>
            </View>
          ))}
          {items.length > 0 ? <Text style={styles.metaSmall}>A mode change applies to the instrument's shared subscription, wherever else the app uses it.</Text> : null}

          <Text style={styles.sectionHeader}>ADD AN INSTRUMENT</Text>
          <Text style={styles.metaSmall}>Mode for new instruments</Text>
          <ModeChips value={addMode} onChange={setAddMode} idPrefix="addmode" />
          <Text style={styles.metaSmall}>{addMode.toUpperCase()}: {MODE_HELP[addMode]}</Text>

          <View style={styles.tabs}>
            <TouchableOpacity style={[styles.tab, tab === 'TOKEN' && styles.tabActive]} onPress={() => setTab('TOKEN')} testID="tab-token">
              <Text style={[styles.tabText, tab === 'TOKEN' && styles.tabTextActive]}>By token</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.tab, tab === 'SEARCH' && styles.tabActive]} onPress={() => setTab('SEARCH')} testID="tab-search">
              <Text style={[styles.tabText, tab === 'SEARCH' && styles.tabTextActive]}>Search list</Text>
            </TouchableOpacity>
          </View>

          {tab === 'TOKEN' ? (
            <View>
              <TextInput
                style={styles.input}
                value={tokenText}
                onChangeText={(t) => {
                  setTokenText(t);
                  setTokenMessage(null);
                }}
                placeholder="Instrument token, e.g. 256265"
                placeholderTextColor={colors.textMuted}
                keyboardType="number-pad"
                testID="instr-token-input"
              />
              {parsed && !parsed.ok ? (
                <Text style={styles.error} testID="instr-token-error">
                  {parsed.error}
                </Text>
              ) : null}
              {parsed && parsed.ok ? (
                <Text style={styles.metaSmall} testID="instr-token-resolved">
                  {resolved ? `${resolved.tradingSymbol} · ${resolved.exchange} · ${resolved.type}` : 'Not in the loaded list. It can still be subscribed.'}
                </Text>
              ) : null}
              <TouchableOpacity style={styles.primary} onPress={() => void addByToken()} testID="instr-token-add">
                <Text style={styles.primaryText}>Add token</Text>
              </TouchableOpacity>
              {tokenMessage ? (
                <Text style={styles.metaSmall} testID="instr-token-message">
                  {tokenMessage}
                </Text>
              ) : null}
            </View>
          ) : (
            <View>
              <View style={styles.rowTop}>
                <Text style={styles.metaSmall} testID="list-status">
                  {listState === 'loading'
                    ? 'Loading Zerodha instruments...'
                    : listState === 'ready'
                      ? `${kiteInstruments.size()} instruments loaded${fullLoaded ? ' (full list)' : ' (core list)'}`
                      : listState === 'failed'
                        ? 'Could not download the instruments list.'
                        : 'Instruments list not loaded.'}
                </Text>
                {listState === 'loading' || fullState === 'loading' ? <ActivityIndicator size="small" color={colors.cyan} /> : null}
              </View>
              {listState === 'failed' ? (
                <TouchableOpacity style={styles.secondary} onPress={() => void loadCore()} testID="list-retry">
                  <Text style={styles.secondaryText}>Retry download</Text>
                </TouchableOpacity>
              ) : null}
              {listState === 'ready' && !fullLoaded ? (
                <TouchableOpacity style={styles.secondary} onPress={() => void loadFull()} disabled={fullState === 'loading'} testID="list-load-full">
                  <Text style={styles.secondaryText}>{fullState === 'loading' ? 'Downloading the full list...' : 'Load the full list (all contracts)'}</Text>
                </TouchableOpacity>
              ) : null}
              {fullState === 'failed' ? (
                <Text style={styles.error} testID="list-full-failed">
                  The full list could not be downloaded. Check your connection and try again.
                </Text>
              ) : null}
              <TextInput
                style={styles.input}
                value={query}
                onChangeText={setQuery}
                placeholder="Search symbol or name, e.g. RELIANCE"
                placeholderTextColor={colors.textMuted}
                autoCapitalize="characters"
                autoCorrect={false}
                testID="instr-search-input"
              />
              {listState === 'ready' && query.trim().length >= 2 && results.length === 0 ? (
                <Text style={styles.metaSmall} testID="instr-no-results">
                  No match. Load the full list to search option and futures contracts.
                </Text>
              ) : null}
              {results.map((r) => (
                <View key={r.token} style={styles.result} testID={`result-${r.token}`}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.symbol}>{r.tradingSymbol}</Text>
                    <Text style={styles.meta}>
                      {r.name ? `${r.name} · ` : ''}{r.exchange} · {r.type}{r.expiry ? ` · ${r.expiry}` : ''} · token {r.token}
                    </Text>
                  </View>
                  {watched.has(r.token) ? (
                    <Text style={styles.metaSmall}>Added</Text>
                  ) : (
                    <TouchableOpacity style={styles.addBtn} onPress={() => void add(r.token, addMode, r.tradingSymbol)} testID={`add-${r.token}`}>
                      <Text style={styles.addBtnText}>Add</Text>
                    </TouchableOpacity>
                  )}
                </View>
              ))}
            </View>
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}

const useThemedStyles = createThemedStyles((colors) => ({
  screen: { flex: 1, backgroundColor: colors.obsidian },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 14, borderBottomWidth: 1, borderBottomColor: colors.divider },
  title: { color: colors.textPrimary, fontSize: 18, fontWeight: '800' },
  close: { color: colors.cyan, fontSize: 13, fontWeight: '700' },
  sectionHeader: { color: colors.textMuted, fontSize: 11, fontWeight: '700', letterSpacing: 0.8, marginTop: 14, marginBottom: 8 },
  muted: { color: colors.textMuted, fontSize: 12, lineHeight: 17 },
  row: { backgroundColor: colors.card, borderRadius: 8, borderWidth: 1, borderColor: colors.cardBorder, padding: 10, marginBottom: 8 },
  rowTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 4 },
  symbol: { color: colors.textPrimary, fontSize: 13, fontWeight: '800' },
  meta: { color: colors.textSecondary, fontSize: 11, marginTop: 2 },
  metaSmall: { color: colors.textMuted, fontSize: 10, marginTop: 4, marginBottom: 4 },
  ltp: { color: colors.textPrimary, fontSize: 15, fontWeight: '800', fontFamily: 'monospace' },
  link: { fontSize: 11, fontWeight: '700' },
  chips: { flexDirection: 'row', gap: 6, marginVertical: 4 },
  chip: { backgroundColor: colors.surfaceSubtle, borderWidth: 1, borderColor: colors.cardBorder, borderRadius: 6, paddingHorizontal: 10, paddingVertical: 5 },
  chipActive: { backgroundColor: colors.surfaceHover, borderColor: colors.borderActive },
  chipText: { color: colors.textSecondary, fontSize: 10, fontWeight: '700' },
  chipTextActive: { color: colors.textPrimary },
  tabs: { flexDirection: 'row', gap: 8, marginTop: 10, marginBottom: 10 },
  tab: { flex: 1, backgroundColor: colors.surfaceSubtle, borderRadius: 6, paddingVertical: 9, alignItems: 'center', borderWidth: 1, borderColor: colors.cardBorder },
  tabActive: { backgroundColor: colors.surfaceHover, borderColor: colors.borderActive },
  tabText: { color: colors.textSecondary, fontSize: 12, fontWeight: '600' },
  tabTextActive: { color: colors.textPrimary, fontWeight: '800' },
  input: { backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.cardBorder, borderRadius: 6, paddingHorizontal: 10, paddingVertical: 8, color: colors.textPrimary, fontSize: 13, marginBottom: 6 },
  error: { color: colors.bearish, fontSize: 11, marginBottom: 6 },
  primary: { backgroundColor: colors.bullish, borderRadius: 6, paddingVertical: 10, alignItems: 'center', marginTop: 4 },
  primaryText: { color: colors.obsidian, fontSize: 12, fontWeight: '800' },
  secondary: { backgroundColor: colors.surfaceSubtle, borderWidth: 1, borderColor: colors.cardBorder, borderRadius: 6, paddingVertical: 9, alignItems: 'center', marginBottom: 8 },
  secondaryText: { color: colors.textPrimary, fontSize: 12, fontWeight: '700' },
  result: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: colors.card, borderRadius: 8, borderWidth: 1, borderColor: colors.cardBorder, padding: 10, marginBottom: 6 },
  addBtn: { backgroundColor: colors.surfaceHover, borderWidth: 1, borderColor: colors.borderActive, borderRadius: 6, paddingHorizontal: 14, paddingVertical: 7 },
  addBtnText: { color: colors.textPrimary, fontSize: 11, fontWeight: '800' },
}));
