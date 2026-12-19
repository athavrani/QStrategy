import React, { useEffect, useState } from 'react';
import { View, Text, TouchableOpacity } from 'react-native';
import { createThemedStyles } from '../../theme';
import { kiteWatchlist } from '../../hooks/kiteWatchlist';
import { InstrumentsModal } from './InstrumentsModal';

/** A small button that opens the Instruments modal; used in Settings and on the market screens. */
export function InstrumentsButton({ compact = false }: { compact?: boolean }) {
  const styles = useThemedStyles();
  const [open, setOpen] = useState(false);
  const [count, setCount] = useState(() => kiteWatchlist.list().length);
  useEffect(() => {
    const off = kiteWatchlist.subscribe((list) => setCount(list.length));
    kiteWatchlist.load().then((list) => setCount(list.length)).catch(() => {});
    return off;
  }, []);
  return (
    <>
      <TouchableOpacity style={compact ? styles.compact : styles.btn} onPress={() => setOpen(true)} testID="instruments-open" accessibilityLabel="Open instruments">
        <Text style={styles.text}>{compact ? `Instruments (${count})` : `Choose instruments (${count} watched)`}</Text>
      </TouchableOpacity>
      {open ? <InstrumentsModal visible onClose={() => setOpen(false)} /> : null}
    </>
  );
}

/** Settings card: pick the instruments to stream, by token or from Zerodha's instruments list. */
export function InstrumentsCard() {
  const styles = useThemedStyles();
  return (
    <View style={styles.card}>
      <Text style={styles.sub}>
        Choose which instruments to stream: type an instrument token, or search Zerodha's instruments list. For each one
        you pick the feed mode (ltp, quote or full) and see its latest price.
      </Text>
      <InstrumentsButton />
    </View>
  );
}

const useThemedStyles = createThemedStyles((colors) => ({
  card: { backgroundColor: colors.card, borderRadius: 8, borderWidth: 1, borderColor: colors.cardBorder, padding: 14, marginBottom: 16 },
  sub: { color: colors.textMuted, fontSize: 11, lineHeight: 16, marginBottom: 10 },
  btn: { backgroundColor: colors.surfaceHover, borderWidth: 1, borderColor: colors.cardBorder, borderRadius: 6, paddingVertical: 11, alignItems: 'center' },
  compact: { backgroundColor: colors.surfaceSubtle, borderWidth: 1, borderColor: colors.cardBorder, borderRadius: 6, paddingHorizontal: 10, paddingVertical: 5 },
  text: { color: colors.cyan, fontSize: 12, fontWeight: '700' },
}));
